/**
 * sessionsService — the SESSIONS / CHAT-SESSION service.
 *
 * Owns *all* session discovery, transcript state, the claude live-tail
 * subscription, and the interactive-PTY (Resume / New) lifecycle at MODULE
 * scope (two `useSyncExternalStore`-bridged singletons), so a live session's
 * transcript + live-tail survive `SessionsView` being unmounted/hidden. This is
 * Stage 1 of the services refactor (docs/redesign/ARCHITECTURE-REVIEW.md §2.3):
 * data-fetch + subscriptions + PTY lifecycle move OUT of the view, which becomes
 * a thin consumer of the hooks below. Keep-alive PTY semantics are preserved —
 * the `term` identity lives in the store; the view still renders one MOUNTED
 * `<TerminalPane>` (display:none while a transcript is peeked) so the PTY is
 * never SIGKILLed by a remount. Later phases can move these singletons into the
 * main process without changing the hook surface.
 *
 * ── Hooks ──────────────────────────────────────────────────────────────────
 *
 *  useSessions(opts?): SessionsList
 *    opts?: { provider?: ProviderFilter; query?: string; active?: boolean }
 *    → {
 *        list, shown, groups, groupOrder, liveCount, total,
 *        providerCount(p), loading, refresh()
 *      }
 *    One shared `sessionsDiscover()` seed + 45s poll + refresh on window re-activation
 *    (main skips the CLI spawn when no store changed; poll gated on `active`, so a
 *    hidden tab stops rescanning the FS; an immediate refresh fires on
 *    reactivation). `provider`/`query` filter + mtime-sort + time-bucket the
 *    shared list per-subscriber (cheap, memoized) — the discovery pipeline itself
 *    is single-instance regardless of how many views subscribe.
 *
 *  useSessionTranscript(sessionRef, channel?): SessionTranscript
 *    sessionRef: SessionMeta | null   (drives which session is open)
 *    channel: who is reading. Omitted = the Sessions tab. Any other name (an office
 *    character's "your session" tab) gets its own open transcript, so the two never
 *    replace each other's; it is dropped when its last reader unmounts.
 *    → { session, messages, streaming, loading, workspace }
 *    Owns the backlog fetch + claude live-tail append + the monotonic open-token
 *    (stale-open guard) as a SERVICE concern. Passing a new non-null ref opens it
 *    (idempotent — re-passing the already-open session is a no-op); passing null
 *    does NOT tear the transcript down (that would defeat survive-unmount) — use
 *    the `backToTerminal` action to deselect explicitly.
 *
 *  useSessionActions(): SessionActions
 *    → {
 *        term, exportNote, connect{open,offices,officeSel,err,busy},
 *        open(session), resume(session), confirmResume(), cancelResume(),
 *        setOfficeSel(slug), newSession(), interject(cwd,text), exportTrace(cwd),
 *        backToTerminal(), closeTerm(), clearExportNote()
 *      }
 *    The imperative surface. `open(session)` selects+opens a transcript (same as
 *    passing a ref to useSessionTranscript). `resume(session)` opens the
 *    connect-into-office bar; `confirmResume()` binds it and swaps in a live
 *    Operate PTY. `newSession()` spawns a fresh interactive PTY. All PTY-replacing
 *    actions gate behind the app's native destructive-confirm so a running
 *    session is never dropped silently. All action fns are stable references.
 *
 * Backend contract: window.api (src/preload/index.ts). onSessionData returns an
 * unsubscribe fn; it is installed ONCE at module load and intentionally never
 * torn down, so the live-tail keeps filling the store while the view is unmounted.
 */

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import {
  type SessionMeta,
  type SessionMsg,
  type ProviderFilter,
  type GroupId,
  baseName,
  keyOf,
  groupOf
} from '../components/sessions/types'
import { isWindowActive, subscribeWindowActive } from './windowFocus'

// Re-exported so the migrated view imports its vocabulary from one place.
export type { SessionMeta, SessionMsg, ProviderFilter, GroupId }

/** Fixed render order of the time-bucket sections. */
export const GROUP_ORDER: GroupId[] = ['live', 'today', 'yesterday', 'earlier']

/** A pixel office (Resume-into-office target). */
export interface Office {
  slug: string
  id: number
  name: string
}

/** A live interactive PTY (Resume/New) — identity lives here so it survives unmount. */
export interface TermState {
  id: string
  cwd: string
  command?: string
  name?: string
  /** What connecting the folder changed, when the user should know (reconnect, tracked file). */
  note?: string
}

/** Transient export result surfaced in the transcript header. */
export interface ExportNote {
  kind: 'ok' | 'error'
  text: string
}

// ───────────────────────────────── tiny store ──────────────────────────────

interface Store<T> {
  get: () => T
  set: (patch: Partial<T> | ((s: T) => Partial<T>)) => void
  subscribe: (listener: () => void) => () => void
}

function createStore<T extends object>(initial: T): Store<T> {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    set: (patch) => {
      const p = typeof patch === 'function' ? (patch as (s: T) => Partial<T>)(state) : patch
      state = { ...state, ...p }
      for (const l of listeners) l()
    },
    subscribe: (l) => {
      listeners.add(l)
      return () => {
        listeners.delete(l)
      }
    }
  }
}

// ─────────────────────────────── discovery store ───────────────────────────

interface DiscoveryState {
  list: SessionMeta[]
  loading: boolean
  /** The last scan took longer than SCAN_TIMEOUT_MS (or failed) — the list may be
   *  stale/empty. A late result still lands and clears this. */
  stalled: boolean
}

const discoveryStore = createStore<DiscoveryState>({ list: [], loading: true, stalled: false })

/** Cap on how long the list shows "Scanning sessions…" before it gives up and says
 *  so (the CLI scan can hang on a huge or locked store). */
export const SCAN_TIMEOUT_MS = 20_000

let discoverInflight: Promise<void> | null = null

function sameSession(a: SessionMeta, b: SessionMeta): boolean {
  return (
    a.id === b.id && a.provider === b.provider && a.file === b.file && a.cwd === b.cwd &&
    a.title === b.title && a.mtime === b.mtime && a.msgs === b.msgs && a.live === b.live &&
    a.sizeKb === b.sizeKb && a.project === b.project
  )
}

/**
 * Reconcile a fresh scan against the current list: unchanged rows keep their OLD
 * object (so memoised rows skip re-rendering), and a scan that changed nothing
 * returns the current array itself (so the store doesn't notify at all).
 */
export function reconcileSessions(prev: SessionMeta[], next: SessionMeta[]): SessionMeta[] {
  const byKey = new Map(prev.map((s) => [keyOf(s), s]))
  let same = prev.length === next.length
  const out = next.map((s, i) => {
    const old = byKey.get(keyOf(s))
    const keep = old && sameSession(old, s) ? old : s
    if (keep !== prev[i]) same = false
    return keep
  })
  return same ? prev : out
}

/** Rescan the filesystem for sessions across all providers (deduped in-flight).
 *  `force` bypasses main's unchanged-stores skip (the user's explicit Refresh). */
async function discover(force = false): Promise<void> {
  if (discoverInflight) return discoverInflight
  const scan = (async () => {
    try {
      const l = (await window.api.sessionsDiscover(force)) as SessionMeta[]
      const cur = discoveryStore.get()
      const list = reconcileSessions(cur.list, Array.isArray(l) ? l : [])
      if (list !== cur.list || cur.loading || cur.stalled) discoveryStore.set({ list, loading: false, stalled: false })
    } catch (e) {
      console.error('[sessionsService.discover]', e)
      discoveryStore.set({ loading: false, stalled: true })
    }
  })()
  // Time-box the spinner: after SCAN_TIMEOUT_MS stop "Scanning…" and flag the scan
  // as stalled. The scan itself keeps going; a late result still lands above.
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      if (discoveryStore.get().loading) discoveryStore.set({ loading: false, stalled: true })
      resolve()
    }, SCAN_TIMEOUT_MS)
  })
  discoverInflight = Promise.race([scan, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
    discoverInflight = null
  })
  return discoverInflight
}

// Reference-counted active poll: runs only while ≥1 subscriber wants it live.
// Every scan used to spawn `autodev sessions --all` (~360 ms of CPU) every 5 s —
// ~7% of a core while the tab was open. Now: a 45 s safety poll, an immediate scan
// when the tab is shown or the window becomes active again, and main skips the
// spawn entirely when no session store changed (sessionStoreFingerprint.ts).
const POLL_MS = 45_000
let activeCount = 0
let pollTimer: ReturnType<typeof setInterval> | null = null
let unsubActive: (() => void) | null = null

function retainActivePoll(): void {
  activeCount += 1
  if (activeCount === 1) {
    void discover() // immediate refresh on (re)activation
    if (!pollTimer) pollTimer = setInterval(() => { if (isWindowActive()) void discover() }, POLL_MS)
    // Catch up the moment the user comes back to the window.
    if (!unsubActive) unsubActive = subscribeWindowActive(() => { if (isWindowActive()) void discover() })
  }
}

function releaseActivePoll(): void {
  activeCount = Math.max(0, activeCount - 1)
  if (activeCount === 0) {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = null
    if (unsubActive) unsubActive()
    unsubActive = null
  }
}

/** The user's explicit Refresh: always rescans (bypasses the unchanged skip). */
function forceDiscover(): Promise<void> {
  // After a stalled scan, show "Scanning…" again while the retry runs.
  if (discoveryStore.get().stalled) discoveryStore.set({ loading: true, stalled: false })
  return discover(true)
}

// ─────────────────────────────── transcript store ──────────────────────────

interface ConnectState {
  open: boolean
  offices: Office[]
  officeSel: string
  err: string
  busy: boolean
  /** Ticked: office messages may start a turn in the session being connected. */
  wake: boolean
  /** Does that session act without asking (characterFolderCheck)? Drives the warning. */
  bypasses: boolean | 'unknown'
  /** The session a pending Resume-into-office bar is bound to. */
  target: SessionMeta | null
}

/** One open transcript. */
interface TranscriptCore {
  current: SessionMeta | null
  messages: SessionMsg[]
  streaming: boolean
  loading: boolean
  /** The last open threw before it had the messages (shown instead of "empty"). */
  failed?: boolean
  workspace: { exists: boolean } | null
}

interface TranscriptState extends TranscriptCore {
  exportNote: ExportNote | null
  term: TermState | null
  connect: ConnectState
}

const EMPTY_CONNECT: ConnectState = { open: false, offices: [], officeSel: '', err: '', busy: false, wake: true, bypasses: 'unknown', target: null }

const transcriptStore = createStore<TranscriptState>({
  current: null,
  messages: [],
  streaming: false,
  loading: false,
  workspace: null,
  exportNote: null,
  term: null,
  connect: EMPTY_CONNECT
})

/** A reader of transcripts with one session open at a time. */
interface Channel {
  store: { get: () => TranscriptCore; set: (patch: Partial<TranscriptCore>) => void; subscribe: (l: () => void) => () => void }
  /** The claude live-tail file currently open (null for non-claude sessions). */
  selFile: string | null
  /** Monotonic open token: an open awaits a per-provider backlog (a CLI subprocess
   *  for non-claude, variable latency), so opening A then B can let a slow A resolve
   *  last and overwrite B's transcript. Each open bumps this; after every await we
   *  bail if a newer open has started. */
  openSeq: number
  /** Mounted readers (named channels only). */
  readers: number
}

const main: Channel = { store: transcriptStore, selFile: null, openSeq: 0, readers: 0 }
const channels = new Map<string, Channel>()

function channelFor(name?: string): Channel {
  if (!name) return main
  let ch = channels.get(name)
  if (!ch) {
    ch = {
      store: createStore<TranscriptCore>({ current: null, messages: [], streaming: false, loading: false, workspace: null }),
      selFile: null, openSeq: 0, readers: 0
    }
    channels.set(name, ch)
  }
  return ch
}
const allChannels = (): Channel[] => [main, ...channels.values()]

const MAX_MESSAGES = 1000
const capped = (m: SessionMsg[]): SessionMsg[] => (m.length > MAX_MESSAGES ? m.slice(-MAX_MESSAGES) : m)

// Live tail — installed ONCE, never torn down, so incoming claude lines keep
// filling the store even while SessionsView is unmounted/hidden.
if (typeof window !== 'undefined' && window.api?.onSessionData) {
  window.api.onSessionData(({ file, msgs: incoming }: { file: string; msgs: unknown[] }) => {
    for (const ch of allChannels()) {
      if (file !== ch.selFile) continue
      ch.store.set({ messages: capped([...ch.store.get().messages, ...(incoming as SessionMsg[])]) })
    }
  })
}

/** Point a channel's live tail at `file`; main stops watching a file once no channel
 *  reads it (it keeps one watcher + one offset per file). */
async function setTail(ch: Channel, file: string | null): Promise<void> {
  const prev = ch.selFile
  ch.selFile = file
  if (prev && prev !== file && !allChannels().some((c) => c.selFile === prev)) await window.api.sessionClose(prev)
}

function readBacklog(s: SessionMeta): Promise<SessionMsg[]> {
  return window.api.sessionBacklog({ file: s.file, provider: s.provider, id: s.id, cwd: s.cwd }) as Promise<SessionMsg[]>
}

/** Open a session's transcript: backlog fetch + claude live-tail + stale guard. */
async function openIn(ch: Channel, s: SessionMeta): Promise<void> {
  const seq = ++ch.openSeq
  const file = s.provider === 'claude' && s.file ? s.file : null
  // Already open and loaded in another channel: start from what it holds. A second
  // backlog read would move main's shared tail offset under the first reader.
  const twin = file ? allChannels().find((c) => c !== ch && c.selFile === file && !c.store.get().loading) : undefined
  ch.store.set({ current: s, messages: twin ? twin.store.get().messages : [], streaming: !!s.live, loading: !twin, failed: false, workspace: null })
  try {
    await setTail(ch, file)
    if (!twin) {
      const backlog = await readBacklog(s)
      if (seq !== ch.openSeq) return
      ch.store.set({ messages: backlog, loading: false })
    }
    if (file && seq === ch.openSeq) await window.api.sessionOpen(file)
  } catch (e) {
    console.error('[sessionsService.openSession]', e)
    if (seq === ch.openSeq) ch.store.set({ loading: false, failed: ch.store.get().messages.length === 0 })
  }
  if (ch !== main) return // only the Sessions tab's composer asks this
  try {
    const info = (await window.api.workspaceInfo(s.cwd)) as { exists: boolean }
    if (seq !== ch.openSeq) return
    ch.store.set({ workspace: { exists: !!info?.exists } })
  } catch {
    if (seq === ch.openSeq) ch.store.set({ workspace: { exists: false } })
  }
}

/** Open a session in the Sessions tab.
 *  NOTE: never clear `term` here — the terminal and transcript are visually
 *  mutually exclusive, but the view keeps the PTY pane MOUNTED (hidden) so
 *  peeking another session never silently kills a running Resume/New PTY. */
function openSession(s: SessionMeta): Promise<void> {
  transcriptStore.set((st) => ({ exportNote: null, connect: { ...st.connect, open: false } }))
  return openIn(main, s)
}

/** Re-read a session that has no live tail (its store was written since). */
async function rereadIn(ch: Channel, s: SessionMeta): Promise<void> {
  const seq = ch.openSeq
  try {
    const next = await readBacklog(s)
    if (seq === ch.openSeq && next.length) ch.store.set({ messages: next, loading: false })
  } catch (e) { console.error('[sessionsService.reread]', e) }
}

/** Stop the Sessions tab's live tail (no transcript open there any more). */
async function closeMainTail(): Promise<void> {
  main.openSeq++
  await setTail(main, null)
}

/** Return to a live terminal hidden behind a peeked transcript (keeps `term`). */
async function backToTerminal(): Promise<void> {
  await closeMainTail()
  transcriptStore.set((st) => ({
    current: null,
    messages: [],
    exportNote: null,
    connect: { ...st.connect, open: false }
  }))
}

/** End the live PTY session & close the pane. */
function closeTerm(): void {
  transcriptStore.set({ term: null })
}

/** Spawn a fresh interactive claude PTY in a picked folder (confirm-gated). */
async function newSession(): Promise<void> {
  const cwd = (await window.api.pickFolder()) as string | null
  if (!cwd) return
  const term = transcriptStore.get().term
  // Replacing a live `term` remounts the pane → its cleanup kills the PTY. Never
  // do that silently: gate behind the app's native destructive-confirm dialog.
  if (
    term &&
    !(await window.api.confirmDialog(
      `End the live "${term.name ?? 'claude'}" session?`,
      `Starting a new session in\n${cwd}\nwill terminate the session running in\n${term.cwd}`
    ))
  )
    return
  await closeMainTail()
  transcriptStore.set({ current: null, messages: [], term: { id: `pty-${Date.now()}`, cwd } })
}

/** Open the Resume-into-office connect bar for a claude session. */
async function resume(session: SessionMeta): Promise<void> {
  // The stored choice comes before any office call. A folder the attach check
  // refuses (home, AutoDev's own) can still have sessionWake:false, and the bar
  // must not show that no as a tick — or a later Connect would override it.
  let wake = true
  let bypasses: boolean | 'unknown' = 'unknown'
  try {
    const chk = await window.api.characterFolderCheck(session.cwd)
    if (chk.wakeRefused) wake = false
    if (chk.ok && 'bypasses' in chk && chk.bypasses !== undefined) bypasses = chk.bypasses
  } catch { /* a fresh folder starts ticked */ }
  const st = (await window.api.officeStatus()) as { connected: boolean }
  if (!st.connected) {
    const ok = await window.api.officeAutoConnect()
    if (!ok) {
      transcriptStore.set((s) => ({
        connect: { ...s.connect, open: true, err: 'Connect a pixel-office first (Office tab).', wake, bypasses, target: session }
      }))
      return
    }
  }
  let offs: Office[] = []
  try {
    offs = (await window.api.officeOffices()) as Office[]
  } catch (e) {
    transcriptStore.set((s) => ({
      connect: {
        ...s.connect,
        open: true,
        offices: [],
        err: String((e as Error)?.message ?? e) || 'Could not load your offices — reconnect.',
        wake,
        bypasses,
        target: session
      }
    }))
    return
  }
  transcriptStore.set({
    connect: { open: true, offices: offs, officeSel: offs[0]?.slug ?? '', err: '', busy: false, wake, bypasses, target: session }
  })
}

/** Bind the selected office and swap in a live Operate PTY (confirm-gated). */
async function confirmResume(): Promise<void> {
  const c = transcriptStore.get().connect
  const sel = c.target
  const off = c.offices.find((o) => o.slug === c.officeSel)
  if (!off || !sel) return
  const term = transcriptStore.get().term
  if (
    term &&
    !(await window.api.confirmDialog(
      `End the live "${term.name ?? 'claude'}" session?`,
      `Resuming this session will terminate the session running in\n${term.cwd}`
    ))
  )
    return
  transcriptStore.set((s) => ({ connect: { ...s.connect, busy: true, err: '' } }))
  const r = (await window.api.officeConnectSession(off.slug, off.id, sel.cwd, sel.id, sel.title, c.wake)) as {
    cwd: string
    sessionId: string
    agentName: string
    message?: string
    error?: string
  }
  if (r?.error) {
    transcriptStore.set((s) => ({ connect: { ...s.connect, busy: false, err: r.error as string } }))
    return
  }
  await closeMainTail()
  transcriptStore.set((s) => ({
    current: null,
    messages: [],
    connect: { ...s.connect, busy: false, open: false },
    term: {
      id: `op-${Date.now()}`,
      cwd: r.cwd,
      command: `claude --resume ${r.sessionId}`,
      name: `${r.agentName} · live`,
      ...(r.message ? { note: r.message } : {})
    }
  }))
}

/** Dismiss the Resume-into-office bar without binding. */
function cancelResume(): void {
  transcriptStore.set((s) => ({ connect: { ...s.connect, open: false } }))
}

/** Update the selected office in the Resume bar. */
function setOfficeSel(slug: string): void {
  transcriptStore.set((s) => ({ connect: { ...s.connect, officeSel: slug } }))
}

/** The tick on the Resume bar: may office messages start a turn in this session? */
function setWake(on: boolean): void {
  transcriptStore.set((s) => ({ connect: { ...s.connect, wake: on } }))
}

/**
 * Queue a message into a session's workspace TODO.md (the closest real write —
 * no api injects into a read transcript). Rejects a non-AutoDev cwd; the {error}
 * is surfaced so the composer keeps the draft instead of discarding it.
 */
async function interject(cwd: string, text: string): Promise<{ error?: string }> {
  const r = (await window.api.sendAgentMessage(cwd, text)) as { ok: true } | { error: string }
  if ('error' in r) return { error: r.error }
  return {}
}

/** Export a session's trace (grok native trace / backup zip) to a chosen file. */
async function exportTrace(cwd: string): Promise<void> {
  const cur = transcriptStore.get().current
  transcriptStore.set({ exportNote: null })
  const defName =
    cur && cur.cwd === cwd ? `${cur.provider}-${cur.id.slice(0, 8)}.trace.txt` : `${baseName(cwd)}.trace.txt`
  const out = (await window.api.saveFile(defName)) as string | null
  if (!out) return
  const r = await window.api.exportTrace(cwd, out)
  if ('error' in r) {
    transcriptStore.set({ exportNote: { kind: 'error', text: r.error } })
    return
  }
  transcriptStore.set({
    exportNote: { kind: 'ok', text: r.note ? `Exported to ${r.output} — ${r.note}` : `Exported to ${r.output}` }
  })
}

/** Clear the transient export note. */
function clearExportNote(): void {
  transcriptStore.set({ exportNote: null })
}

// ───────────────────────────────────── hooks ───────────────────────────────

export interface SessionsList {
  /** Raw discovered sessions (unfiltered). */
  list: SessionMeta[]
  /** Filtered (provider + query) and mtime-desc sorted. */
  shown: SessionMeta[]
  /** `shown` bucketed by time group. */
  groups: Record<GroupId, SessionMeta[]>
  /** Fixed render order of the groups. */
  groupOrder: GroupId[]
  /** Count of live sessions across the whole (unfiltered) list. */
  liveCount: number
  /** Total discovered sessions. */
  total: number
  /** Count of sessions for a provider filter (`'all'` = everything). */
  providerCount: (p: ProviderFilter) => number
  loading: boolean
  /** The last scan timed out or failed (see SCAN_TIMEOUT_MS). */
  stalled: boolean
  /** Force an immediate rescan. */
  refresh: () => Promise<void>
}

export function useSessions(opts?: {
  provider?: ProviderFilter
  query?: string
  active?: boolean
}): SessionsList {
  const provider = opts?.provider ?? 'all'
  const query = opts?.query ?? ''
  const active = opts?.active ?? true

  const { list, loading, stalled } = useSyncExternalStore(discoveryStore.subscribe, discoveryStore.get)

  // Always seed once on mount so a hidden (inactive) view still has data.
  useEffect(() => {
    void discover()
  }, [])

  // Poll only while active (a hidden tab stops rescanning the FS).
  useEffect(() => {
    if (!active) return
    retainActivePoll()
    return () => releaseActivePoll()
  }, [active])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return list
      .filter((s) => provider === 'all' || s.provider === provider)
      .filter(
        (s) =>
          !q ||
          s.title.toLowerCase().includes(q) ||
          s.cwd.toLowerCase().includes(q) ||
          s.id.toLowerCase().includes(q)
      )
      .sort((a, b) => b.mtime - a.mtime)
  }, [list, provider, query])

  const groups = useMemo(() => {
    const map: Record<GroupId, SessionMeta[]> = { live: [], today: [], yesterday: [], earlier: [] }
    for (const s of shown) map[groupOf(s)].push(s)
    return map
  }, [shown])

  const liveCount = useMemo(() => list.filter((s) => s.live).length, [list])

  const providerCount = useCallback(
    (p: ProviderFilter) => (p === 'all' ? list.length : list.filter((s) => s.provider === p).length),
    [list]
  )

  return {
    list,
    shown,
    groups,
    groupOrder: GROUP_ORDER,
    liveCount,
    total: list.length,
    providerCount,
    loading,
    stalled,
    refresh: forceDiscover
  }
}

export interface SessionTranscript {
  session: SessionMeta | null
  messages: SessionMsg[]
  /** True while the open session is live (drives the STREAMING/typing UI). */
  streaming: boolean
  /** True while the backlog is being fetched. */
  loading: boolean
  /** True when the open failed before any message was read. */
  failed: boolean
  /** Whether the open session's cwd is a writable AutoDev workspace, or null while probing. */
  workspace: { exists: boolean } | null
}

export function useSessionTranscript(sessionRef: SessionMeta | null, channel?: string): SessionTranscript {
  const ch = channelFor(channel)
  const snap = useSyncExternalStore(ch.store.subscribe, ch.store.get, ch.store.get)

  useEffect(() => {
    if (!channel) return
    ch.readers++
    // A remount (StrictMode, or the name was dropped in between) finds its entry gone.
    channels.set(channel, ch)
    return () => {
      if (--ch.readers > 0) return
      channels.delete(channel)
      ch.openSeq++
      void setTail(ch, null)
      ch.store.set({ current: null, messages: [], loading: false })
    }
  }, [ch, channel])

  const refKey = sessionRef ? keyOf(sessionRef) : null
  useEffect(() => {
    if (!sessionRef) return // null never tears down — deselect via backToTerminal()
    const cur = ch.store.get().current
    if (!cur || keyOf(cur) !== keyOf(sessionRef)) void (channel ? openIn(ch, sessionRef) : openSession(sessionRef))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refKey, ch])

  // Only claude transcripts have a live tail; a named channel re-reads the others
  // whenever its caller sees a newer write.
  const rereadAt = channel && sessionRef && sessionRef.provider !== 'claude' ? sessionRef.mtime : 0
  const lastRead = useRef({ key: refKey, at: rereadAt })
  useEffect(() => {
    const prev = lastRead.current
    lastRead.current = { key: refKey, at: rereadAt }
    if (sessionRef && prev.key === refKey && rereadAt > prev.at) void rereadIn(ch, sessionRef)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refKey, rereadAt, ch])

  return {
    session: snap.current,
    messages: snap.messages,
    streaming: snap.streaming,
    loading: snap.loading,
    failed: !!snap.failed,
    workspace: snap.workspace
  }
}

export interface SessionConnectBar {
  open: boolean
  offices: Office[]
  officeSel: string
  err: string
  busy: boolean
  /** Ticked unless this folder already has a stored no. */
  wake: boolean
  /** Does the session act without asking? true / false / 'unknown'. */
  bypasses: boolean | 'unknown'
}

export interface SessionActions {
  /** The live interactive PTY (Resume/New), or null. Survives view unmount. */
  term: TermState | null
  /** Transient export result for the transcript header. */
  exportNote: ExportNote | null
  /** Resume-into-office connect bar state. */
  connect: SessionConnectBar
  /** Select + open a session's transcript (same effect as passing a ref to useSessionTranscript). */
  open: (session: SessionMeta) => Promise<void>
  /** Open the Resume-into-office connect bar for a claude session. */
  resume: (session: SessionMeta) => Promise<void>
  /** Bind the selected office and swap in a live Operate PTY. */
  confirmResume: () => Promise<void>
  /** Dismiss the Resume bar. */
  cancelResume: () => void
  /** Change the selected office in the Resume bar. */
  setOfficeSel: (slug: string) => void
  /** Tick or untick “messages start a turn automatically” on the Resume bar. */
  setWake: (on: boolean) => void
  /** Spawn a fresh interactive claude PTY in a picked folder. */
  newSession: () => Promise<void>
  /** Queue a message into a session workspace's TODO.md. */
  interject: (cwd: string, text: string) => Promise<{ error?: string }>
  /** Export a session's trace to a chosen file. */
  exportTrace: (cwd: string) => Promise<void>
  /** Deselect the transcript, returning to a hidden live terminal (keeps the PTY). */
  backToTerminal: () => Promise<void>
  /** End the live PTY & close the pane. */
  closeTerm: () => void
  /** Clear the export note. */
  clearExportNote: () => void
}

export function useSessionActions(): SessionActions {
  const snap = useSyncExternalStore(transcriptStore.subscribe, transcriptStore.get)
  return {
    term: snap.term,
    exportNote: snap.exportNote,
    connect: {
      open: snap.connect.open,
      offices: snap.connect.offices,
      officeSel: snap.connect.officeSel,
      err: snap.connect.err,
      busy: snap.connect.busy,
      wake: snap.connect.wake,
      bypasses: snap.connect.bypasses
    },
    open: openSession,
    resume,
    confirmResume,
    cancelResume,
    setOfficeSel,
    setWake,
    newSession,
    interject,
    exportTrace,
    backToTerminal,
    closeTerm,
    clearExportNote
  }
}
