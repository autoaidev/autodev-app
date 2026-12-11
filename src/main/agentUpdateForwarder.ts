/**
 * Renderer forwarding for AgentManager's `agentUpdated` events (the `agent:updated`
 * IPC channel). Main-process consumers (notifications, tray, quit-guard) keep
 * listening to the RAW manager event; only the renderer copy goes through here.
 *
 * Live profiling showed ~60 sends/min of 4–7 KB with 84 % byte-identical to the
 * previous send for the same agent, each waking a minimised renderer. So:
 *
 *  1. DEDUPE — a state whose serialization equals what the renderer last got for
 *     that path is dropped. "What the renderer last got" includes states it pulled
 *     itself (`agents:list`, `agent:state`): when such a pull returns something
 *     DIFFERENT from the last push, the path's entry is invalidated so the next
 *     push always goes through (e.g. hooks 'working' → time-decayed 'idle' seen by
 *     a list poll → 'working' again must not be deduped against the old 'working').
 *  2. HIDDEN COALESCING — while the window is hidden/minimised, at most one send
 *     per path per `coalesceMs` (trailing: the newest state wins). Showing the
 *     window flushes every pending state immediately.
 *
 * Pure (no electron import) so it is unit-testable with fake timers.
 */

type State = { path: string }

export interface ForwarderOptions {
  send: (state: State) => void
  /** Trailing window per path while hidden. */
  coalesceMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

export const HIDDEN_COALESCE_MS = 2000

export class AgentUpdateForwarder {
  private _lastSent = new Map<string, string>()
  private _pending = new Map<string, State>()
  private _timers = new Map<string, unknown>()
  private _hidden = false
  private readonly _send: (s: State) => void
  private readonly _ms: number
  private readonly _set: (fn: () => void, ms: number) => unknown
  private readonly _clear: (t: unknown) => void
  /** Counters for diagnostics/tests. */
  stats = { pushed: 0, sent: 0, deduped: 0, coalesced: 0 }

  constructor(o: ForwarderOptions) {
    this._send = o.send
    this._ms = o.coalesceMs ?? HIDDEN_COALESCE_MS
    this._set = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this._clear = o.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout))
  }

  get hidden(): boolean { return this._hidden }

  /** A fresh state from the manager. */
  push(state: State): void {
    if (!state || typeof state.path !== 'string') return
    this.stats.pushed++
    const p = state.path
    if (!this._hidden) { this._deliver(state); return }
    // Hidden: keep only the newest state; send it at the end of the window.
    if (this._pending.has(p)) this.stats.coalesced++
    this._pending.set(p, state)
    if (!this._timers.has(p)) {
      this._timers.set(p, this._set(() => {
        this._timers.delete(p)
        const s = this._pending.get(p)
        this._pending.delete(p)
        if (s) this._deliver(s)
      }, this._ms))
    }
  }

  /** Window hidden/minimised (true) or shown/restored (false). Showing flushes. */
  setHidden(hidden: boolean): void {
    const was = this._hidden
    this._hidden = !!hidden
    if (was && !this._hidden) this.flush()
  }

  /** Send every pending (coalesced) state now. */
  flush(): void {
    for (const t of this._timers.values()) { try { this._clear(t) } catch { /* ignore */ } }
    this._timers.clear()
    const pend = Array.from(this._pending.values())
    this._pending.clear()
    for (const s of pend) this._deliver(s)
  }

  /**
   * The renderer received `state` out-of-band (an `agents:list` / `agent:state`
   * reply). If it differs from our last push for that path, forget the push so the
   * next state for that path is always sent.
   */
  noteDelivered(state: State | null | undefined): void {
    if (!state || typeof state.path !== 'string') return
    // A coalesced state still waiting (hidden window) is OLDER than this one — let
    // the trailing send carry the fresher state instead of regressing the renderer.
    if (this._pending.has(state.path)) this._pending.set(state.path, state)
    const last = this._lastSent.get(state.path)
    if (last !== undefined && last !== serialize(state)) this._lastSent.delete(state.path)
  }

  /** Drop every per-path entry whose path is no longer tracked. */
  prune(livePaths: Iterable<string>): void {
    const live = new Set(livePaths)
    for (const p of Array.from(this._lastSent.keys())) if (!live.has(p)) this._lastSent.delete(p)
    for (const p of Array.from(this._pending.keys())) {
      if (live.has(p)) continue
      this._pending.delete(p)
      const t = this._timers.get(p)
      if (t !== undefined) { try { this._clear(t) } catch { /* ignore */ } this._timers.delete(p) }
    }
  }

  /** Forget the dedupe entry for one path (or all), e.g. after a renderer reload. */
  forget(path?: string): void {
    if (path === undefined) this._lastSent.clear()
    else this._lastSent.delete(path)
  }

  private _deliver(state: State): void {
    const key = serialize(state)
    if (this._lastSent.get(state.path) === key) { this.stats.deduped++; return }
    this._lastSent.set(state.path, key)
    this.stats.sent++
    this._send(state)
  }
}

function serialize(s: unknown): string {
  try { return JSON.stringify(s) } catch { return String(Math.random()) /* never dedupe an unserialisable state */ }
}

/**
 * `.autodev` directory entries whose churn never changes AgentState: lock files
 * heartbeated by the CLI (`hook-forwarder.lock`, `ws-presence.lock`,
 * `mcp-operate.lock`, …) and their atomic-write temporaries
 * (`<name>.lock.<pid>.<hex>.tmp`). readState reads settings.json,
 * hooks-events.jsonl and output/ — never a lock file — so these events only
 * produced byte-identical states. A null filename (platform didn't say) is NOT
 * noise: we can't tell, so it still refreshes.
 */
export function isWatchNoise(filename: string | Buffer | null | undefined): boolean {
  if (filename == null) return false
  const f = String(filename)
  return /\.lock$/i.test(f) || /\.lock\.[^/\\]*\.tmp$/i.test(f)
}
