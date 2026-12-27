/**
 * services/agentStore.ts — the SINGLE source of truth for the live agent fleet.
 *
 * ── Why this exists ──────────────────────────────────────────────────────────
 * Before Stage 1 the fleet array was fetched, subscribed and polled THREE times
 * independently — App.tsx (counts), views/AgentsView.tsx (append-unknown merge +
 * log buffer) and views/FleetView.tsx (trackElapsed merge). Each mounted its own
 * `listAgents()` seed, its own `onAgentsChanged`/`onAgentUpdated` listeners and
 * its own 5s `setInterval`, and state lived-and-died with the view's mount. This
 * module collapses all of that into ONE module-level store exposed through hooks,
 * so the data outlives any single view and every consumer sees one coherent list.
 *
 * ── One of everything ────────────────────────────────────────────────────────
 *  • ONE seed            — window.api.listAgents() on first hook mount
 *  • ONE onAgentsChanged — full reload (structure changed: add/remove)
 *  • ONE onAgentUpdated  — canonical merge: in-place patch by path, append-unknown
 *  • ONE 5s poll         — reconciled reload (keeps refs stable when unchanged)
 *  • ONE elapsed tracker — trackElapsed() maintains per-agent current-task "since"
 *                          (union of FleetView's startedRef logic), ticked by a
 *                          slow clock so "elapsed" stays live without re-fetching.
 *
 * ── Ref-counted lifecycle ────────────────────────────────────────────────────
 * The seed + subscriptions + intervals start on the FIRST hook mount and stop on
 * the LAST unmount (with a micro-deferred teardown so React 18 StrictMode's
 * mount→unmount→mount and rapid tab flips don't thrash the socket/poll).
 *
 * ── Public API (each hook documented at its definition) ──────────────────────
 *  useAgents(): AgentState[]                      — the whole fleet, live
 *  useAgent(path): AgentState | undefined         — one agent, re-renders only on ITS change
 *  useFleetCounts(): { running, needsYou, total } — the nav/shell tallies
 *  useAgentElapsed(path): number | null           — ms in the current task (null if not working)
 *  getAgents() / getAgent(path) / getElapsedMs(path) — imperative reads (event handlers)
 *  actions: start(path, provider?) · stop(path) · restart(path, { freshBackend? }) · remove(path) · openFolder(path)
 *
 * Pure model (AgentState, ATTENTION_STATES, helpers) lives in ./model — this file
 * owns only data-fetch, subscriptions, merge and lifecycle. No JSX, no design
 * tokens: it is the data layer the views consume.
 *
 * NOTE: the per-agent streamed LOG buffer (onAgentLog) that AgentsView keeps is a
 * separate concern (a text ring buffer, not part of AgentState) and is NOT owned
 * here — only the AgentState fetch/subscribe/poll loop is unified. A future
 * logStore can mirror this pattern; the AgentState loop each view ran is replaced.
 */
import { useEffect, useSyncExternalStore } from 'react'
import { needsUserAttention, agentEqual, runsElsewhere, startRefusal, unseenRetrySettled, retryStartKind, type AgentState } from './model'
import { isWindowActive, subscribeWindowActive } from './windowFocus'
import { OutputWatch, type OutputSnapshot } from './outputWatch'

/* ------------------------------------------------------------------ config -- */

const POLL_MS = 5000 // full reconciled reload cadence (matches the 3 legacy loops)
const CLOCK_MS = 15000 // elapsed-clock tick (matches FleetView's `now` clock)
const RESTART_GAP_MS = 400 // let a child fully exit before respawn (AgentsView parity)

/** Minimal shape of the preload bridge this store touches. */
type Api = {
  listAgents: () => Promise<AgentState[]>
  agentState: (path: string) => Promise<unknown>
  startAgent: (path: string, provider?: string) => Promise<unknown>
  stopAgent: (path: string, keepLeader?: boolean) => Promise<unknown>
  removeAgentFolder: (path: string) => Promise<unknown>
  ptyKill: (id: string) => Promise<unknown>
  openPath: (p: string) => Promise<unknown>
  onAgentsChanged: (cb: () => void) => () => void
  onAgentUpdated: (cb: (s: AgentState) => void) => () => void
  watchAgentOutput?: (paths: string[]) => Promise<OutputSnapshot>
}
const api = (): Api => (window as unknown as { api: Api }).api

/* ------------------------------------------------------------- module state -- */

type Counts = { running: number; needsYou: number; total: number }

let agents: AgentState[] = [] // stable ref — only replaced when the data changes
let byPath = new Map<string, AgentState>() // rebuilt each commit; entry refs stay stable
let counts: Counts = { running: 0, needsYou: 0, total: 0 } // stable ref when unchanged

// Elapsed tracking (union of FleetView.trackElapsed): path → the current task and
// the ms timestamp we FIRST observed it. Elapsed resets on relaunch (no per-task
// start time is surfaced by the backend) and is recomputed against `nowTs`.
const started = new Map<string, { task: string; since: number }>()
let nowTs = Date.now()

// Two notify channels so the 15s elapsed clock doesn't re-render list/count
// consumers — only elapsed subscribers wake on a tick.
const dataListeners = new Set<() => void>()
const elapsedListeners = new Set<() => void>()

// Each agent's latest-output snapshot lives OUTSIDE the fleet list: it changes
// whenever an agent writes output (up to ~1/s), and when it was part of list
// equality every such change re-rendered every agents/fleet consumer. Only the
// Activity pane reads it (useAgentLastOutput). See model.agentEqual.
// Main only ships it for paths that pane WATCHES (outputWatch → IPC
// `agent:watchOutput`); a state for an unwatched path has no `lastOutput` key.
const lastOutputs = new Map<string, string | undefined>()
const outputListeners = new Set<() => void>()

/** Record `a.lastOutput`; true when it differs from what we had for that path.
 *  A state WITHOUT the key (path not watched by main) leaves the entry alone. */
function absorbOutput(a: AgentState): boolean {
  if (!('lastOutput' in a)) return false
  if (lastOutputs.has(a.path) && lastOutputs.get(a.path) === a.lastOutput) return false
  lastOutputs.set(a.path, a.lastOutput)
  return true
}
function notifyOutput(): void {
  outputListeners.forEach((cb) => cb())
}

const outputWatch = new OutputWatch({
  invoke: (paths) => api().watchAgentOutput?.(paths),
  onSnapshot: (snap) => {
    let changed = false
    for (const p of Object.keys(snap)) {
      if (lastOutputs.has(p) && lastOutputs.get(p) === snap[p]) continue
      lastOutputs.set(p, snap[p])
      changed = true
    }
    if (changed) notifyOutput()
  }
})

// Lifecycle: subscriptions + intervals live only while ≥1 hook is mounted.
let refCount = 0
let unsubChanged: (() => void) | null = null
let unsubUpdated: (() => void) | null = null
let unsubActive: (() => void) | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null
let clockTimer: ReturnType<typeof setInterval> | null = null
let stopTimer: ReturnType<typeof setTimeout> | null = null
let started_ = false // whether the underlying loop is currently active

/* ------------------------------------------------------------------ commit -- */

function notifyData(): void {
  dataListeners.forEach((cb) => cb())
}
function notifyElapsed(): void {
  elapsedListeners.forEach((cb) => cb())
}

/** Recompute the nav/shell tallies, reusing the old ref when the values match. */
function computeCounts(list: AgentState[]): Counts {
  let running = 0
  let needsYou = 0
  for (const a of list) {
    if (a.running) running++
    // "need you" = genuinely awaiting the user (re-auth / rate-limit / pending
    // choice), NOT crashed/stalled/stopped failures — see needsUserAttention.
    if (needsUserAttention(a)) needsYou++
  }
  if (running === counts.running && needsYou === counts.needsYou && list.length === counts.total) {
    return counts // stable ref → useFleetCounts won't re-render
  }
  return { running, needsYou, total: list.length }
}

/**
 * The elapsed tracker — verbatim union of FleetView.trackElapsed. For every agent
 * that is working ON a named task, remember when we first saw THIS task; drop the
 * record the moment it stops working or the task text changes. Prunes agents that
 * left the fleet. Returns true when anything changed (so we can wake elapsed subs).
 */
function trackElapsed(list: AgentState[]): boolean {
  let changed = false
  const live = new Set<string>()
  const t = Date.now()
  for (const a of list) {
    const working = a.running || a.activity === 'working'
    const task = a.currentTask ?? ''
    if (working && task) {
      live.add(a.path)
      const cur = started.get(a.path)
      if (!cur || cur.task !== task) {
        started.set(a.path, { task, since: t })
        changed = true
      }
    } else if (started.delete(a.path)) {
      changed = true
    }
  }
  for (const key of Array.from(started.keys()))
    if (!live.has(key) && started.delete(key)) changed = true
  return changed
}

/** Adopt a new fleet array as the canonical snapshot and wake subscribers. */
function commit(next: AgentState[]): void {
  if (next === agents) {
    // No structural change to the list, but elapsed bookkeeping may still shift
    // (e.g. a task string changed in place). Keep it consistent.
    if (trackElapsed(agents)) notifyElapsed()
    return
  }
  agents = next
  const map = new Map<string, AgentState>()
  for (const a of next) map.set(a.path, a)
  byPath = map
  counts = computeCounts(next)
  trackElapsed(next)
  notifyData()
  notifyElapsed()
}

/**
 * Full reload reconcile: follow the incoming list order (parity with the legacy
 * setAgents(list)) but REUSE the existing object for any agent whose fields are
 * unchanged, so useSyncExternalStore refs stay stable and a 5s poll that returns
 * identical data triggers zero re-renders.
 */
function reconcile(list: AgentState[]): AgentState[] {
  let outChanged = false
  for (const a of list) if (absorbOutput(a)) outChanged = true
  if (lastOutputs.size > list.length) {
    const keep = new Set(list.map((a) => a.path))
    for (const k of Array.from(lastOutputs.keys())) if (!keep.has(k)) lastOutputs.delete(k)
  }
  if (outChanged) notifyOutput()
  const next = list.map((incoming) => {
    const prev = byPath.get(incoming.path)
    return prev && agentEqual(prev, incoming) ? prev : incoming
  })
  const sameAsCurrent =
    next.length === agents.length && next.every((a, i) => a === agents[i])
  return sameAsCurrent ? agents : next
}

let reloading = false
let loaded = false // the fleet was asked for at least once
async function reload(): Promise<void> {
  if (reloading) return
  reloading = true
  try {
    const list = await api().listAgents()
    commit(reconcile(Array.isArray(list) ? list : []))
  } catch {
    /* transient — keep the last good snapshot (parity with FleetView) */
  } finally {
    reloading = false
    if (!loaded) { loaded = true; dataListeners.forEach((cb) => cb()) }
  }
}

/** onAgentUpdated merge: in-place patch by path, append when unknown. */
function applyUpdate(s: AgentState): void {
  if (!s || !s.path) return
  if (absorbOutput(s)) notifyOutput()
  const idx = agents.findIndex((a) => a.path === s.path)
  if (idx === -1) {
    commit([...agents, s])
    return
  }
  if (agentEqual(agents[idx], s)) {
    // Fields identical, but the task-elapsed clock may need the fresh observation.
    if (trackElapsed(agents)) notifyElapsed()
    return
  }
  const next = agents.slice()
  next[idx] = s
  commit(next)
}

/* --------------------------------------------------------------- lifecycle -- */

// Visibility gating: a hidden window (app in the tray / another workspace) doesn't
// need the 5s reconcile poll or the elapsed clock — pushed onAgentUpdated events
// still keep state fresh the moment they arrive. Pausing the fixed-cadence timers
// while hidden stops several polls stacking in the background during a demo.
function startTimers(): void {
  // Guard every tick on isWindowActive() (focus AND visible AND not systemIdle):
  // on a headless VNC box the doc is "visible" forever, so without the idle fold
  // this 5s poll (per-agent file read + /proc) would run full-cadence while nobody
  // is present. Pushed onAgentUpdated events keep state fresh meanwhile.
  if (pollTimer == null) pollTimer = setInterval(() => { if (isWindowActive()) void reload() }, POLL_MS)
  if (clockTimer == null)
    clockTimer = setInterval(() => {
      if (!isWindowActive()) return // no elapsed-clock re-renders while idle/hidden
      nowTs = Date.now()
      notifyElapsed()
    }, CLOCK_MS)
}

function stopTimers(): void {
  if (pollTimer) clearInterval(pollTimer)
  if (clockTimer) clearInterval(clockTimer)
  pollTimer = null
  clockTimer = null
}

function onVisibility(): void {
  if (!started_) return
  if (document.visibilityState === 'visible') {
    void reload() // catch up on anything missed while hidden
    startTimers()
  } else {
    stopTimers()
  }
}

function startLoop(): void {
  if (started_) return
  started_ = true
  // Re-assert the watched-output set: main may still hold a previous renderer's.
  outputWatch.request(true)
  void reload() // ONE seed
  unsubChanged = api().onAgentsChanged(() => { if (isWindowActive()) void reload() })
  unsubUpdated = api().onAgentUpdated((s) => applyUpdate(s))
  document.addEventListener('visibilitychange', onVisibility)
  // visibilitychange never fires on a headless VNC box's idle→active transition
  // (the doc stays "visible"), so also subscribe to the folded focus+visible+idle
  // signal: stop the timers when nobody's present, and refresh the instant they return.
  unsubActive = subscribeWindowActive(() => {
    if (!started_) return
    if (isWindowActive()) { void reload(); startTimers() } else { stopTimers() }
  })
  // Only run the fixed-cadence timers while the window is actually active.
  if (isWindowActive()) startTimers()
}

function stopLoop(): void {
  if (!started_) return
  started_ = false
  unsubChanged?.()
  unsubUpdated?.()
  unsubChanged = null
  unsubUpdated = null
  unsubActive?.()
  unsubActive = null
  document.removeEventListener('visibilitychange', onVisibility)
  stopTimers()
}

/** Shared ref-count entry used by every hook's `subscribe`. */
function acquire(): void {
  refCount++
  if (stopTimer) {
    clearTimeout(stopTimer)
    stopTimer = null
  }
  if (refCount === 1) startLoop()
}

function release(): void {
  refCount = Math.max(0, refCount - 1)
  if (refCount === 0 && !stopTimer) {
    // Defer teardown one tick so StrictMode's mount→unmount→mount and fast tab
    // switches don't tear down and re-seed the whole loop needlessly.
    stopTimer = setTimeout(() => {
      stopTimer = null
      if (refCount === 0) stopLoop()
    }, 0)
  }
}

function subscribeData(cb: () => void): () => void {
  acquire()
  dataListeners.add(cb)
  return () => {
    dataListeners.delete(cb)
    release()
  }
}

function subscribeOutput(cb: () => void): () => void {
  acquire()
  outputListeners.add(cb)
  return () => {
    outputListeners.delete(cb)
    release()
  }
}

function subscribeElapsed(cb: () => void): () => void {
  acquire()
  elapsedListeners.add(cb)
  return () => {
    elapsedListeners.delete(cb)
    release()
  }
}

/* ------------------------------------------------------------- imperative --- */

/** Current fleet snapshot without subscribing (for one-shot event handlers). */
export function getAgents(): AgentState[] {
  return agents
}

/** One agent by workspace path, or undefined. */
export function getAgent(path: string): AgentState | undefined {
  return byPath.get(path)
}

/** Milliseconds spent in the current task (null when not working on one). */
export function getElapsedMs(path: string): number | null {
  const rec = started.get(path)
  return rec ? Math.max(0, nowTs - rec.since) : null
}

/**
 * Force an immediate reconciled reload of the fleet. Used after an out-of-band
 * mutation the backend doesn't push a `changed` event for (e.g. registering a
 * freshly-created workspace via `agents:add`), so the new agent shows up at once
 * instead of waiting for the 5s poll. A no-op reconcile (identical data) triggers
 * zero re-renders, so calling it defensively is cheap.
 */
export function refreshAgents(): void {
  void reload()
}

/* ----------------------------------------------------------------- actions -- */

/**
 * Lifecycle actions. Each drives the real preload bridge, then triggers a reload
 * so the snapshot reflects the change even before the next `agent:updated` event.
 * `remove` does NOT prompt — the caller owns confirmation UX (the store is data
 * only) — but it does kill the agent's taken-over terminal PTY so no shell leaks
 * (mirrors AgentsView's teardown).
 */
export const actions = {
  start(path: string, provider?: string): Promise<string | void> {
    return Promise.resolve(api().startAgent(path, provider)).then((r) => {
      void reload()
      // `{ error }` is a refusal (runs elsewhere, own session, move in flight).
      // Callers show it at the button; swallowing it made the click a no-op.
      return startRefusal(r)
    })
  },
  stop(path: string): Promise<void> {
    return Promise.resolve(api().stopAgent(path)).then(() => void reload())
  },
  async restart(path: string, opts?: { freshBackend?: boolean }): Promise<string | void> {
    try {
      // keepLeader: preserve an always-open grok agent's warm leader/keepalive
      // across the stop→gap→start bounce so the fresh loop re-attaches without a
      // cold reload. No-op for the toggle-OFF / non-grok path (main ignores it).
      // Main drops the leader anyway when the agent's last turn failed;
      // `freshBackend` drops it always ("Restart with fresh backend").
      await api().stopAgent(path, opts?.freshBackend !== true)
    } catch {
      /* may not be running */
    }
    await new Promise((r) => setTimeout(r, RESTART_GAP_MS))
    // A refusal from agent:start is returned, not swallowed. The button shows it.
    return actions.start(path)
  },
  /**
   * "I've signed in — retry", for every screen (Agents banner, office banner, Fleet).
   * Looks again before it starts anything:
   *  - 'elsewhere' — the office has the character online and no loop runs here:
   *    nothing is started (a second copy would steal its office connection).
   *  - 'resumed'   — it is no longer waiting for a sign-in (a recent CLI carries on
   *    by itself once the login is back): nothing to restart.
   *  - 'restarted' — it runs here and still waits: stop and start it.
   *  - 'locked'    — an unseen loop on this computer already holds the folder.
   *    The CLI's workspace lock refuses the second loop (exit 75). That is not
   *    a restart.
   */
  async retryAfterSignIn(path: string): Promise<'restarted' | 'resumed' | 'elsewhere' | 'locked'> {
    let fresh: AgentState | null = null
    try { fresh = ((await api().agentState(path)) as AgentState | undefined) ?? null } catch { /* fall through to the last known state */ }
    const a = fresh ?? getAgent(path)
    if (runsElsewhere(a)) { void reload(); return 'elsewhere' }
    if (a && a.activity !== 'needs-auth') { void reload(); return 'resumed' }
    // Online, no loop found here, and not "another computer": the loop is in
    // this folder where /proc cannot see it. A second start is what the lock refuses.
    const unseen = !!a && a.online === true && a.localLoop !== true && !a.officeOperate && !runsElsewhere(a)
    const err = await actions.restart(path)
    if (err) {
      const kind = retryStartKind(err)
      if (kind === 'elsewhere') return 'elsewhere'
      if (kind === 'locked') return 'locked'
      throw new Error(err)
    }
    if (unseen) {
      // The child stays "running" through the CLI's lock wait (~4.5s), then
      // exits 75. Wait that out before claiming "Restarted".
      const deadline = Date.now() + 6_500
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200))
        let next: AgentState | null = null
        try { next = ((await api().agentState(path)) as AgentState | undefined) ?? null } catch { next = null }
        if (unseenRetrySettled(next) === 'locked') { void reload(); return 'locked' }
      }
    }
    return 'restarted'
  },
  async remove(path: string): Promise<void> {
    await api().removeAgentFolder(path)
    void api().ptyKill(`agent-term:${path}`)
    void reload()
  },
  openFolder(path: string): Promise<void> {
    return Promise.resolve(api().openPath(path)).then(() => undefined)
  }
}

/* ------------------------------------------------------------------- hooks -- */

/**
 * useAgents() → AgentState[]
 * The whole live fleet. Re-renders when any agent is added, removed or changed;
 * a poll that returns identical data does NOT re-render (stable snapshot ref).
 */
export function useAgents(): AgentState[] {
  return useSyncExternalStore(subscribeData, getAgents)
}

/** Has the fleet been fetched once? (An empty useAgents() then means: no agents.) */
export function useAgentsLoaded(): boolean {
  return useSyncExternalStore(subscribeData, () => loaded)
}

/**
 * useAgent(path) → AgentState | undefined
 * A single agent. Re-renders ONLY when that agent's own fields change (its object
 * ref is preserved across commits that don't touch it), so a detail view keyed to
 * one agent is undisturbed by fleet-wide churn.
 */
export function useAgent(path: string | undefined): AgentState | undefined {
  return useSyncExternalStore(subscribeData, () => (path ? byPath.get(path) : undefined))
}

/**
 * useAgentLastOutput(path) → string | undefined
 * The agent's latest-output snapshot. Read it through THIS hook, not
 * `agent.lastOutput`: the list keeps an agent's object when only its output
 * changed (so the fleet doesn't re-render), which leaves that field stale.
 */
export function useAgentLastOutput(path: string | undefined): string | undefined {
  // Ask main to ship this agent's lastOutput while the reader is mounted.
  useEffect(() => (path ? outputWatch.acquire(path) : undefined), [path])
  return useSyncExternalStore(subscribeOutput, () => (path ? lastOutputs.get(path) : undefined))
}

/**
 * useFleetCounts() → { running, needsYou, total }
 * The nav-bar / shell tallies (running loops · agents needing you · fleet size).
 * The returned object ref is stable while the numbers hold, so the shell re-renders
 * only when a tally actually moves.
 */
export function useFleetCounts(): Counts {
  return useSyncExternalStore(subscribeData, () => counts)
}

/**
 * useAgentElapsed(path) → number | null
 * Milliseconds the agent has spent in its CURRENT task, or null when it isn't
 * working on one. Ticks live off the store's slow clock (no extra fetch); pair
 * with model.formatElapsed for display.
 */
export function useAgentElapsed(path: string | undefined): number | null {
  return useSyncExternalStore(subscribeElapsed, () => (path ? getElapsedMs(path) : null))
}
