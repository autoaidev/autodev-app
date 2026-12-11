/**
 * services/outputWatch.ts — which agents' `lastOutput` the renderer is showing.
 *
 * The ~4 KB latest-output snapshot used to ride on EVERY `agents:list` row and
 * `agent:updated` push for every agent, though only the Activity pane (AgentDetail
 * → agentStore.useAgentLastOutput) reads it. Now each mounted reader ref-counts
 * its path here; the set is mirrored to main (IPC `agent:watchOutput`, which
 * REPLACES main's set — so a reloaded renderer resets it), and main includes
 * lastOutput only for watched paths. The reply seeds each watched path's current
 * snapshot so the pane fills immediately; afterwards the normal list/update flow
 * keeps it exactly as fresh as before.
 *
 * Sync is deferred one microtask-ish tick and skipped when the set is unchanged,
 * so StrictMode mount→unmount→mount and quick tab flips cost no IPC.
 * Pure (no window access) for unit tests.
 */

export type OutputSnapshot = Record<string, string | undefined>

export interface OutputWatchOptions {
  invoke: (paths: string[]) => Promise<OutputSnapshot> | OutputSnapshot | undefined
  onSnapshot: (snap: OutputSnapshot) => void
  schedule?: (fn: () => void) => void
}

export class OutputWatch {
  private _refs = new Map<string, number>()
  private _lastKey: string | null = null
  private _scheduled = false
  private readonly _o: OutputWatchOptions
  private readonly _schedule: (fn: () => void) => void

  constructor(o: OutputWatchOptions) {
    this._o = o
    this._schedule = o.schedule ?? ((fn) => { setTimeout(fn, 0) })
  }

  /** Start watching `path` (ref-counted). Returns the matching release. */
  acquire(path: string): () => void {
    const n = this._refs.get(path) ?? 0
    this._refs.set(path, n + 1)
    if (n === 0) this.request()
    let done = false
    return () => { if (!done) { done = true; this._release(path) } }
  }

  has(path: string): boolean { return this._refs.has(path) }

  paths(): string[] { return Array.from(this._refs.keys()).sort() }

  /** Mirror the set to main on the next tick. `force` resends even if unchanged
   *  (store (re)start: main may still hold a previous renderer's set). */
  request(force = false): void {
    if (force) this._lastKey = null
    if (this._scheduled) return
    this._scheduled = true
    this._schedule(() => { this._scheduled = false; this._sync() })
  }

  private _release(path: string): void {
    const n = this._refs.get(path) ?? 0
    if (n <= 1) { this._refs.delete(path); this.request() } else this._refs.set(path, n - 1)
  }

  private _sync(): void {
    const paths = this.paths()
    const key = paths.join('\n')
    if (key === this._lastKey) return
    this._lastKey = key
    let res: Promise<OutputSnapshot> | OutputSnapshot | undefined
    try { res = this._o.invoke(paths) } catch { this._lastKey = null; return }
    Promise.resolve(res).then((snap) => {
      if (!snap || typeof snap !== 'object') return
      // Only seed paths still watched (one may have unmounted mid-flight).
      const kept: OutputSnapshot = {}
      let any = false
      for (const p of Object.keys(snap)) if (this._refs.has(p)) { kept[p] = snap[p]; any = true }
      if (any) this._o.onSnapshot(kept)
    }, () => { this._lastKey = null /* retry on the next change */ })
  }
}
