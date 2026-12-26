/**
 * services/termRegistry.ts — the SINGLE owner of open Operate/log PTY terminals.
 *
 * ── Why this exists ──────────────────────────────────────────────────────────
 * Before Stage 1 the open-terminal list lived in OfficeView local state (`terms`,
 * `activeTermId`, `endedIds`), so it lived-and-died with that view's mount and the
 * "stop everything" command was a DOM `office:stop-all` CustomEvent that only
 * worked *because* keep-alive kept OfficeView mounted to receive it. This module
 * hoists that state to a module-level registry so:
 *   • the term list (and its live PTYs) survive OfficeView unmount, and
 *   • `stopAll()` becomes a REAL, addressable command — it kills the PTYs itself
 *     via `window.api.ptyKill(id)` (the PTY is spawned in main keyed by the term
 *     id, see TerminalPane) rather than relying on a mounted pane to unmount.
 *
 * ── Keep-alive rule (unchanged, now enforced here) ───────────────────────────
 * A live PTY is NEVER killed except on an explicit `close(id)` / `stopAll()`, or a
 * CONFIRMED office deletion (`reconcilePresence` after ABSENT_POLLS_TO_REAP straight
 * absent polls). A single transient absent poll must NOT reap. Log terms are
 * view-only (closing one does not stop the tracked loop — that is
 * `window.api.officeStopOffice`), so `close`/`stopAll` never `ptyKill` a log term.
 *
 * ── Term id encoding (load-bearing) ──────────────────────────────────────────
 * Operate PTY ids:  `op-<officeSlug>-<agentId>`  (a re-operated ENDED pane gets a
 *                    `#<generation>` suffix so React mounts a FRESH pane → new PTY).
 * Log ids:          `log-<officeSlug>-<agentId>`.
 * Session ids:      `session-<officeSlug>-<agentId>` — a read-only view of the user's
 *                    OWN agent session (a character run by it). Nothing of ours runs
 *                    behind it: closing it only closes the view.
 * Ids embed the office slug so terms bucket back to their office even while that
 * office is momentarily absent from a poll (keeps the pane's stable React key so a
 * live PTY is never remounted/killed). Because slugs may contain '-', bucketing
 * resolves each id against the LONGEST known slug (`acme` never swallows `acme-2`).
 *
 * ────────────────────────────────────────────────────────────── public API ──
 * Commands (addressable — callable from anywhere, no view need be mounted):
 *   operate(officeSlug, agent): Promise<{ ok: true; id; reused? } | { error }>
 *       Prepare + open an interactive Operate PTY for one character. Focuses an
 *       existing live pane; re-mints a generation-suffixed id for an ENDED one.
 *   openLogs(officeSlug, officeName, entries): string
 *       Register read-only log terms for a freshly spawned office; returns the id
 *       to focus (''). Does NOT spawn loops — that is officeService/spawnOffice.
 *   close(id): void          — close ONE term (ptyKill if it is a pty; log = view-only).
 *   stopAll(): void          — kill+remove EVERY Operate PTY (log terms untouched).
 *   closeLogsForOffice(slug) — drop an office's log terms (loop stop is separate).
 *   closeLogsForPaths(paths) — drop the log terms of specific loops (hosted-office removal).
 *   setActiveTerm(id) · markEnded(id, end?) · clearNotice()
 *   reconcilePresence(presentSlugs): void
 *       Feed the set of office slugs present in the latest poll. Reaps the orphan
 *       Operate PTYs of an office that has been absent ABSENT_POLLS_TO_REAP polls
 *       (confirmed server-side deletion) and raises a one-line notice.
 *
 * Imperative reads (event handlers): listForOffice(slug) · getTerms() ·
 *   getActiveId() · getEndedIds() · hasLiveTerms() · getNotice() · getSnapshot()
 *
 * Hook:
 *   useTerms(officeSlug?) → { terms, activeId, endedIds, exitById, notice }
 *       Live snapshot for rendering. With a slug, `terms` is scoped to that office
 *       (longest-match bucketed); without, it is every open term. `endedIds` and
 *       `exitById` feed TerminalTabs; `notice` surfaces a reap/removal message.
 *
 * No JSX, no design tokens — this is the PTY-lifecycle data layer the office view
 * consumes. The streamed log TEXT buffer is a separate concern (services/logBuffer).
 */
import { useMemo, useSyncExternalStore } from 'react'
import type { OpenTerm } from '../TerminalTabs'
import { providerToCommand } from '../components/office/officeTypes'
import type { OfficeAgent } from '../components/office/officeTypes'
import { remapPath, type PathRemap } from '../lib/workspace'
import { providerFromLaunch, type DirectPtyLaunch } from '../../../shared/ptyLaunch'
import type { SessionEnd } from '../../../shared/sessionEnd'

/**
 * Consecutive polls an office owning a live Operate PTY must be absent from the
 * agent list before we treat it as truly deleted (vs a transient blip) and reap
 * its orphaned terminals. Mirrors OfficeView.ABSENT_POLLS_TO_REAP.
 */
export const ABSENT_POLLS_TO_REAP = 3

const REMOVED_NOTICE =
  'An office you were operating was removed on the server — its live terminal was closed.'

/** Minimal shape of the preload bridge this registry touches. */
type Api = {
  officeOperate: (
    officeSlug: string,
    agentId: string,
    agentSlug: string,
    provider?: string,
    name?: string,
    separate?: boolean
  ) => Promise<{ ok?: boolean; cwd?: string; mcpUrl?: string; command?: string; launch?: DirectPtyLaunch; error?: string; note?: string; previousLoop?: { path: string; provider?: string }; restartPrevious?: { path: string; provider?: string } }>
  officeEnsureWorkspace: (
    officeSlug: string,
    agentId: string,
    agentSlug: string,
    provider?: string
  ) => Promise<{ ok?: boolean; cwd?: string; error?: string }>
  officeConnectOwnSession: typeof window.api.officeConnectOwnSession
  ptyKill: (id: string) => Promise<unknown>
}
const api = (): Api => (window as unknown as { api: Api }).api

/* ------------------------------------------------------------- module state -- */

let terms: OpenTerm[] = [] // stable ref — replaced only on change
let activeId = ''
let endedIds: ReadonlySet<string> = new Set() // new Set only when it changes
/** Why an ended pane stopped. Cleared when the pane is reopened or dropped. */
let exitById: Readonly<Record<string, SessionEnd>> = {}
let notice = ''

/** Every office slug we have ever minted a term for — the bucketing dictionary. */
const seenSlugs = new Set<string>()
/** Consecutive-absence counter per pty-owning slug (for reconcilePresence). */
const absence = new Map<string, number>()

const listeners = new Set<() => void>()

/** The public snapshot — one stable object rebuilt only when something changes. */
export interface TermSnapshot {
  terms: OpenTerm[]
  activeId: string
  endedIds: ReadonlySet<string>
  exitById: Readonly<Record<string, SessionEnd>>
  notice: string
}
let snapshot: TermSnapshot = { terms, activeId, endedIds, exitById, notice }

function emit(): void {
  snapshot = { terms, activeId, endedIds, exitById, notice }
  listeners.forEach((cb) => cb())
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/** Stable snapshot for useSyncExternalStore. */
export function getSnapshot(): TermSnapshot {
  return snapshot
}

/* --------------------------------------------------------------- bucketing -- */

/**
 * The office slug that OWNS a term id — the longest known slug `s` such that the
 * id starts with `op-<s>-`, `log-<s>-` or `session-<s>-`. Longest-first so `acme` never swallows
 * an `acme-2` term. Returns '' when no known slug matches (unbucketed).
 */
function ownerSlug(id: string): string {
  let best = ''
  for (const s of seenSlugs) {
    if (s.length <= best.length) continue
    if (id.startsWith(`op-${s}-`) || id.startsWith(`log-${s}-`) || id.startsWith(`session-${s}-`)) best = s
  }
  return best
}

/** Terms owned by `officeSlug` (each term resolved to exactly ONE office). */
export function listForOffice(officeSlug: string): OpenTerm[] {
  return terms.filter((t) => ownerSlug(t.id) === officeSlug)
}

/* ----------------------------------------------------------- ended/active --- */

function dropEnded(ids: Iterable<string>): void {
  const next = new Set(endedIds)
  let changed = false
  let exits: Record<string, SessionEnd> | null = null
  for (const id of ids) {
    if (next.delete(id)) changed = true
    if (id in exitById) {
      exits = exits ?? { ...exitById }
      delete exits[id]
    }
  }
  if (changed) endedIds = next
  if (exits) exitById = exits
}

/** Pick the fallback active id after `removed` ids leave, given the next list. */
function reactive(next: OpenTerm[], removed: Set<string>): void {
  if (removed.has(activeId)) activeId = next.length ? next[next.length - 1].id : ''
}

/* ------------------------------------------------------------------ commands */

/**
 * Open (or focus) an interactive Operate PTY for one character. Focuses an
 * existing LIVE pane; for an ENDED pane it drops the stale term and mints a
 * generation-suffixed id so React mounts a fresh pane (a reused id never remounts,
 * so it would never respawn the PTY). Returns the prepared workspace on success.
 */
export async function operate(
  officeSlug: string,
  agent: OfficeAgent,
  opts?: { separate?: boolean }
): Promise<{ ok: true; id: string; reused?: boolean; note?: string } | { error: string; restartPrevious?: { path: string; provider?: string } }> {
  seenSlugs.add(officeSlug)
  const baseId = `op-${officeSlug}-${agent.id}`
  const existing = terms.find((t) => t.id === baseId || t.id.startsWith(`${baseId}#`))
  if (existing && !endedIds.has(existing.id)) {
    activeId = existing.id
    emit()
    return { ok: true, id: existing.id, reused: true }
  }
  // Pass the character's display name through so the tracked Agents-tab row
  // (registered main-side in the office:operate handler, Change 1) shows the real
  // name ("Project manager") rather than its slug.
  const r = await api().officeOperate(officeSlug, agent.id, agent.slug, agent.provider, agent.name, opts?.separate === true)
  if (r?.error || !r?.cwd) {
    return {
      error: r?.error || 'Could not prepare the operate workspace',
      ...(r?.restartPrevious ? { restartPrevious: r.restartPrevious } : {})
    }
  }
  if (existing) {
    terms = terms.filter((t) => t.id !== existing.id)
    dropEnded([existing.id])
  }
  const id = existing ? `${baseId}#${Date.now()}` : baseId
  terms = [
    ...terms,
    {
      id,
      kind: 'pty',
      cwd: r.cwd,
      mcpUrl: r.mcpUrl,
      name: `${agent.name} · ${agent.office}`,
      agentId: agent.id,
      // Prefer the main-resolved resume command (grok --resume <id> / claude
      // --continue) so Operate re-opens the existing session; fall back to the bare
      // provider command when main didn't supply one (ADD 2).
      command: r.command || providerToCommand(agent.provider),
      ...(r.launch?.file ? { launch: r.launch } : {}),
      ...(r.previousLoop ? { previousLoop: r.previousLoop } : {}),
      // A character with no provider of its own is launched on the default runner.
      // The `-p` argument is that runner (grok-acp), which the card string may not say.
      provider: providerFromLaunch(r.launch) || agent.provider
    }
  ]
  dropEnded([id])
  activeId = id
  emit()
  return { ok: true, id, ...(r.note ? { note: String(r.note) } : {}) }
}

/**
 * Open (or focus) an interactive `grok login --device-code` terminal for a
 * needs-auth grok character. Prepares the character's OWN scratch workspace (so
 * the login writes grok's credentials where the loop/operate will read them) via
 * ensureWorkspace — which does NOT launch a provider — then opens a PTY running the
 * interactive device-code login. Distinct id (`op-<slug>-<id>-login`) so it never
 * collides with the character's Operate pane; buckets to the office (op- prefix) so
 * stopAll/reap treat it like any Operate PTY.
 */
export async function login(
  officeSlug: string,
  agent: OfficeAgent
): Promise<{ ok: true; id: string; reused?: boolean } | { error: string }> {
  seenSlugs.add(officeSlug)
  const id = `op-${officeSlug}-${agent.id}-login`
  const existing = terms.find((t) => t.id === id)
  if (existing && !endedIds.has(existing.id)) {
    activeId = existing.id
    emit()
    return { ok: true, id: existing.id, reused: true }
  }
  const r = await api().officeEnsureWorkspace(officeSlug, agent.id, agent.slug, agent.provider)
  if (r?.error || !r?.cwd) return { error: r?.error || 'Could not prepare the workspace for login' }
  if (existing) { terms = terms.filter((t) => t.id !== existing.id); dropEnded([existing.id]) }
  terms = [
    ...terms,
    {
      id,
      kind: 'pty',
      cwd: r.cwd,
      name: `${agent.name} · sign in to grok`,
      agentId: agent.id,
      command: 'grok login --device-code',
      provider: agent.provider
    }
  ]
  dropEnded([id])
  activeId = id
  emit()
  return { ok: true, id }
}

/**
 * Register read-only log terms for a spawned office (one per returned loop) and
 * return the first id to focus (or '' if none). Idempotent per id. Does NOT start
 * the loops or seed the log text buffer — officeService owns the spawn call and
 * services/logBuffer lazily owns the bytes.
 */
export function openLogs(
  officeSlug: string,
  officeName: string,
  entries: Array<{ agentId: string; name: string; path: string; provider?: string }>,
  opts?: { focus?: boolean }
): string {
  seenSlugs.add(officeSlug)
  let firstId = ''
  let changed = false
  const next = terms.slice()
  for (const e of entries) {
    const id = `log-${officeSlug}-${e.agentId}`
    if (!firstId) firstId = id
    if (next.some((t) => t.id === id)) continue
    next.push({
      id,
      kind: 'log',
      name: `${e.name} · ${officeName}`,
      agentId: e.agentId,
      path: e.path,
      provider: e.provider
    })
    changed = true
  }
  if (changed) terms = next
  // `focus: false` (a background auto-start) only takes focus when nothing has it,
  // so a pane the user is reading is never yanked away.
  const focus = opts?.focus !== false || !activeId
  if (firstId && focus) activeId = firstId
  if (changed || (firstId && focus)) emit()
  return firstId
}

const connecting = new Map<string, Promise<ConnectOwnResult>>()
export type ConnectOwnResult = { ask: string } | { ok: true; id: string; reused?: boolean } | { readOnly: true; open: 'yes' | 'unknown'; reason: string } | { error: string }

/**
 * "Connect" on a character run by the user's own session while none is running: main
 * checks that its conversation isn't open anywhere and hands back the command that
 * carries it on; it runs in an ordinary Operate pane. One at a time per character — a
 * second click joins the first. `readOnly` = nothing was started.
 */
export function connectOwnSession(officeSlug: string, agent: OfficeAgent, opts?: { evenIfRecent?: boolean }): Promise<ConnectOwnResult> {
  seenSlugs.add(officeSlug)
  const baseId = `op-${officeSlug}-${agent.id}`
  const pending = connecting.get(baseId)
  if (pending) return pending
  const isPane = (t: OpenTerm): boolean => t.id === baseId || t.id.startsWith(`${baseId}#`)
  const live = terms.find((t) => isPane(t) && !endedIds.has(t.id))
  if (live) { setActiveTerm(live.id); return Promise.resolve({ ok: true, id: live.id, reused: true }) }
  const run = (async (): Promise<ConnectOwnResult> => {
    const r = await api().officeConnectOwnSession(officeSlug, agent.id, agent.slug, agent.provider, agent.name, opts?.evenIfRecent === true)
    if (!('ok' in r)) return r
    const ended = terms.filter(isPane).map((t) => t.id)
    const id = `${baseId}#${Date.now()}`
    // Its read-only view gives way to the real thing.
    terms = [
      ...terms.filter((t) => !isPane(t) && t.id !== `session-${officeSlug}-${agent.id}`),
      { id, kind: 'pty', cwd: r.cwd, name: `${agent.name} · ${agent.office}`, agentId: agent.id, command: r.command, provider: r.provider, ownSession: true }
    ]
    dropEnded(ended)
    activeId = id
    emit()
    return { ok: true, id }
  })().finally(() => connecting.delete(baseId))
  connecting.set(baseId, run)
  return run
}

/**
 * Open (or re-point) the read-only view of the user's own session in `cwd`, for a
 * character it runs. Starts and touches nothing. `focus: false` leaves the active tab.
 */
export function openSession(officeSlug: string, agent: Pick<OfficeAgent, 'id' | 'name' | 'office' | 'provider'>, cwd: string, opts?: { focus?: boolean; setUp?: boolean }): string {
  seenSlugs.add(officeSlug)
  const id = `session-${officeSlug}-${agent.id}`
  const term: OpenTerm = { id, kind: 'session', name: `${agent.name} · ${agent.office}`, agentId: agent.id, cwd, provider: agent.provider, ownSession: opts?.setUp === true }
  const cur = terms.find((t) => t.id === id)
  const same = !!cur && cur.cwd === cwd && cur.ownSession === term.ownSession && cur.name === term.name && cur.provider === term.provider
  if (!same) terms = cur ? terms.map((t) => (t.id === id ? term : t)) : [...terms, term]
  const focus = opts?.focus !== false && activeId !== id
  if (focus) activeId = id
  if (!same || focus) emit()
  return id
}

/**
 * Close ONE term. A pty is killed authoritatively via ptyKill(id) (works even
 * with no pane mounted); a log term is view-only (the tracked loop keeps running —
 * stop it with officeService/officeStopOffice).
 */
export function close(id: string): void {
  const t = terms.find((x) => x.id === id)
  if (!t) return
  if (t.kind === 'pty') void api().ptyKill(id)
  const next = terms.filter((x) => x.id !== id)
  terms = next
  reactive(next, new Set([id]))
  dropEnded([id])
  emit()
}

/**
 * Kill and remove EVERY Operate PTY across all offices — the real "Stop all"
 * command (was the `office:stop-all` DOM broadcast). Log terms are left mounted:
 * tracked loops keep running until an explicit office stop.
 */
export function stopAll(): void {
  const removed = new Set(terms.filter((t) => t.kind === 'pty').map((t) => t.id))
  if (!removed.size) return
  for (const id of removed) void api().ptyKill(id)
  const next = terms.filter((t) => t.kind !== 'pty')
  terms = next
  reactive(next, removed)
  dropEnded(removed)
  emit()
}

/**
 * Drop an office's read-only log terms (used by officeService.stopOffice after the
 * loops are stopped server-side). View-only: no ptyKill — the loops were already
 * stopped by the office API, these are just their log panes.
 */
export function closeLogsForOffice(officeSlug: string): void {
  const prefix = `log-${officeSlug}-`
  const removed = new Set(terms.filter((t) => t.kind === 'log' && t.id.startsWith(prefix)).map((t) => t.id))
  if (!removed.size) return
  const next = terms.filter((t) => !removed.has(t.id))
  terms = next
  reactive(next, removed)
  dropEnded(removed)
  emit()
}

/**
 * Drop the read-only log terms streaming the given loop paths (a character the
 * hosted office removed). View-only, like closeLogsForOffice — the loop was
 * already stopped in main. Returns the closed terms so the caller can name them.
 */
export function closeLogsForPaths(paths: Iterable<string>): OpenTerm[] {
  const want = new Set(paths)
  const hit = terms.filter((t) => t.kind === 'log' && !!t.path && want.has(t.path))
  if (!hit.length) return []
  const removed = new Set(hit.map((t) => t.id))
  const next = terms.filter((t) => !removed.has(t.id))
  terms = next
  reactive(next, removed)
  dropEnded(removed)
  emit()
  return hit
}

/** Focus a tab. No-op if the id is not open. */
export function setActiveTerm(id: string): void {
  if (id === activeId) return
  if (!terms.some((t) => t.id === id)) return
  activeId = id
  emit()
}

/**
 * Point existing log panes at new workspace paths (after a workspace-folder move the
 * same office character's loop restarts under a different folder). `pathFor` maps a
 * log term (office slug + agent id) to its CURRENT tracked path, or undefined to
 * leave it. A retargeted pane is un-ended so the restarted loop's output shows.
 */
export function retargetLogs(pathFor: (officeSlug: string, agentId: string) => string | undefined): void {
  let changed = false
  const revived: string[] = []
  const next = terms.map((t) => {
    if (t.kind !== 'log' || !t.path) return t
    const slug = ownerSlug(t.id)
    if (!slug) return t
    const p = pathFor(slug, t.agentId)
    if (!p || p === t.path) return t
    changed = true
    revived.push(t.id)
    return { ...t, path: p }
  })
  if (!changed) return
  terms = next
  dropEnded(revived)
  emit()
}

/**
 * Apply an explicit old→new path map from a workspace-folder move (authoritative —
 * no office presence needed): log panes follow their loop's new folder (and are
 * un-ended so the restarted loop's output shows); Operate panes' recorded cwd
 * follows too (display + any re-open). Exact path match first, then parent folder.
 */
export function remapPaths(map: readonly PathRemap[]): void {
  if (!map.length) return
  let changed = false
  const revived: string[] = []
  const next = terms.map((t) => {
    if (t.kind === 'log' && t.path) {
      const p = remapPath(t.path, map)
      if (!p || p === t.path) return t
      changed = true
      revived.push(t.id)
      return { ...t, path: p }
    }
    if (t.kind === 'pty' && t.cwd) {
      const c = remapPath(t.cwd, map)
      if (!c || c === t.cwd) return t
      changed = true
      return { ...t, cwd: c }
    }
    return t
  })
  if (!changed) return
  terms = next
  dropEnded(revived)
  emit()
}

/** Mark a term's PTY as exited (the pane stays mounted). `end` is the exit code and the last lines. */
/** A loop stopped so this pane could start, if the handoff actually stopped one. */
export function previousLoopOf(id: string): { path: string; provider?: string } | null {
  return terms.find((t) => t.id === id)?.previousLoop ?? null
}

export function markEnded(id: string, end?: SessionEnd): void {
  // A late exit for a tab the user already closed must not resurrect that id.
  if (!terms.some((t) => t.id === id)) return
  const already = endedIds.has(id)
  const prev = exitById[id]
  const same = !!end && !!prev
    && prev.exitCode === end.exitCode
    && prev.summary === end.summary
    && prev.detail === end.detail
    && prev.needsGrokSignIn === end.needsGrokSignIn
    && prev.reason === end.reason
    && prev.message === end.message
  if (already && (!end || same)) return
  if (!already) endedIds = new Set(endedIds).add(id)
  if (end) exitById = { ...exitById, [id]: end }
  emit()
}

/** Acknowledge/clear the current notice (e.g. after showing the reap message). */
export function clearNotice(): void {
  if (!notice) return
  notice = ''
  emit()
}

/**
 * Feed the office slugs present in the latest agent poll. For every office that
 * owns a live Operate PTY but is absent from the poll, count CONSECUTIVE absences;
 * once an office has been absent ABSENT_POLLS_TO_REAP straight polls (confirmed
 * server-side deletion — a single blip must NOT reap, that would break keep-alive)
 * reap its orphaned Operate PTYs (ptyKill + remove, scoped to that slug) and raise
 * a notice. Log terms are left untouched (officeStopOffice owns those).
 */
export function reconcilePresence(presentSlugs: Set<string>): void {
  // Slugs that currently own at least one pty term.
  const ptyOwners = new Map<string, string[]>()
  for (const t of terms) {
    if (t.kind !== 'pty') continue
    const slug = ownerSlug(t.id)
    if (!slug) continue
    const arr = ptyOwners.get(slug) ?? []
    arr.push(t.id)
    ptyOwners.set(slug, arr)
  }

  let reaped: Set<string> | null = null
  for (const [slug, ids] of ptyOwners) {
    if (presentSlugs.has(slug)) {
      absence.delete(slug)
      continue
    }
    const n = (absence.get(slug) ?? 0) + 1
    if (n < ABSENT_POLLS_TO_REAP) {
      absence.set(slug, n)
      continue
    }
    absence.delete(slug)
    reaped = reaped ?? new Set<string>()
    for (const id of ids) {
      reaped.add(id)
      void api().ptyKill(id)
    }
  }
  // Drop counters for offices that no longer own any pty term (closed / reaped).
  for (const slug of Array.from(absence.keys())) if (!ptyOwners.has(slug)) absence.delete(slug)

  if (reaped && reaped.size) {
    const next = terms.filter((t) => !reaped!.has(t.id))
    terms = next
    reactive(next, reaped)
    dropEnded(reaped)
    notice = REMOVED_NOTICE
    emit()
  }
}

/* ------------------------------------------------------------- imperative --- */

export function getTerms(): OpenTerm[] {
  return terms
}
export function getActiveId(): string {
  return activeId
}
export function getEndedIds(): ReadonlySet<string> {
  return endedIds
}
export function getNotice(): string {
  return notice
}
/** Any open term (pty or log) — the office empty-poll keep-alive guard reads this.
 *  A session view keeps nothing alive, so it doesn't count. */
export function hasLiveTerms(): boolean {
  return terms.some((t) => t.kind !== 'session')
}

/* ------------------------------------------------------------------- hooks -- */

/**
 * useTerms(officeSlug?) → { terms, activeId, endedIds, exitById, notice }
 * Live registry snapshot for rendering the terminal panes. With `officeSlug`,
 * `terms` is scoped to that office (longest-match bucketed) so switching offices
 * never mixes another office's panes; without it, every open term is returned.
 * The result object is memoised, so it is a stable reference between renders that
 * don't change the registry. `endedIds` plugs straight into <TerminalTabs>.
 */
export function useTerms(officeSlug?: string): TermSnapshot {
  const snap = useSyncExternalStore(subscribe, getSnapshot)
  return useMemo<TermSnapshot>(
    () => ({
      terms: officeSlug ? snap.terms.filter((t) => ownerSlug(t.id) === officeSlug) : snap.terms,
      activeId: snap.activeId,
      endedIds: snap.endedIds,
      exitById: snap.exitById,
      notice: snap.notice
    }),
    [snap, officeSlug]
  )
}
