/**
 * services/officeService.ts — the SINGLE owner of the pixel-office connection,
 * the office/character list, and the per-character conversation streams.
 *
 * ── Why this exists ──────────────────────────────────────────────────────────
 * Before Stage 1 this all lived in view state: OfficeView owned the connection
 * probe, the 8s `officeAgents()` poll, the flat→offices fold, the auth-expiry /
 * empty-poll keep-alive guards, and a 5s `officeMessages()` poll for the focused
 * character; ChatTab independently ran its OWN 4s `officeMessages()` poll for the
 * same conversation. So the office data lived-and-died with a view mount and the
 * SAME conversation was fetched twice. This module collapses that into ONE store:
 *   • ONE connection probe (officeStatus + autoConnect), resolved once.
 *   • ONE 8s office-list poll, folded to offices, with the normalize(id→string)
 *     and empty-poll keep-alive guards applied ONCE at the ingest boundary.
 *   • ONE conversation poll PER (office, character), SHARED by every consumer
 *     (OfficeView's stream + room AND ChatTab) — subscribe twice, fetch once.
 *
 * ── Keep-alive / auth-expiry semantics (now service-level concerns) ──────────
 * A running Operate PTY must never be torn down by a data blip:
 *   • Empty poll: an `officeAgents()` that returns [] while termRegistry has live
 *     terms is REJECTED — the last-known list is kept and a soft notice is set.
 *   • Auth expiry: an auth error tries `officeAutoConnect()` recovery first; if
 *     that fails while live terms exist, we surface a soft "needs reconnect" notice
 *     and stay connected (never bounce to the login form under a live PTY); only
 *     with NO live terms do we drop to `connected:false` + the expired error.
 * Whether terms are live is asked of services/termRegistry (the PTY owner), so the
 * two stores stay decoupled — officeService reads it, never the reverse.
 *
 * ── Ref-counted lifecycle ────────────────────────────────────────────────────
 * The connection probe + poll start on the FIRST hook mount and stop on the LAST
 * unmount (deferred one tick so StrictMode's mount→unmount→mount and fast tab
 * flips don't thrash the socket/poll). The list poll only TICKS while connected
 * and visible (setVisible mirrors OfficeView's `visible` prop); a window `focus`
 * triggers an immediate refresh.
 *
 * ────────────────────────────────────────────────────────────── public API ──
 * Hooks:
 *   useOffice() → {
 *     offices, agents, connected, ready, loaded, loading, listError, authError,
 *     base, email, baseUrlPlaceholder,
 *     connect(base,email,password), disconnect(), reconnect(), refresh(), setVisible(v)
 *   }
 *       The office list (folded from the flat character list) plus connection
 *       state and the connect/disconnect/reconnect/refresh actions. `listError` is
 *       the soft keep-alive notice; `authError` is the hard expiry (only ever set
 *       when NO live terms exist).
 *
 *   useOfficeAgents(officeSlug) → { group, agents, onlineCount, loaded }
 *       The characters in ONE office, selected from the shared list. The
 *       normalize(id→string) + empty-poll guards live in the store, not here.
 *
 *   useOfficeMessages(officeSlug, ref, { active? }) →
 *       { messages, loading, error, resolvedAgentId }
 *       The live conversation for ONE character (`ref` = its office-agent id OR
 *       slug), SHARED by OfficeView's stream/room and ChatTab. Consumers own their
 *       own scroll (this hook is at-bottom-safe: it never forces a scroll and
 *       preserves the last transcript on a transient poll error). `active:false`
 *       (a hidden/off-screen consumer) pauses ITS polling while keeping the last
 *       transcript — the shared poll keeps running only while ≥1 active consumer
 *       is watching. An empty `ref` yields an inert empty snapshot (no fetch).
 *
 * Command (addressable, not a hook):
 *   steer(agentId, text) → Promise<{ ok: true } | { error }>
 *       Deliver a live instant-message (NOT a queued TODO task). On success it
 *       optimistically echoes a `you` message into any open conversation for that
 *       agent, reconciled by the next poll.
 *
 * Imperative reads (event handlers): getOffices() · getOfficeAgents(slug) ·
 *   getConnection().
 *
 * No JSX, no design tokens — this is the office data layer the views consume.
 * The interactive Operate/log terminals are owned by services/termRegistry; the
 * streamed log TEXT buffer by services/logBuffer.
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import {
  normalizeAgents,
  canonicalAgentRef,
  isAuthError,
  type OfficeAgent,
  type OfficeGroup,
  type ChatMessage,
  type RawOfficeAgent
} from '../components/office/officeTypes'
import * as termRegistry from './termRegistry'
import type { SteerReach, SteerResult } from '../components/agent/sendOutcome'
import { agentEqual, reuseUnchanged } from './officeAgentEqual'
import { leaderFirst, isLeaderRow } from '../lib/leader'
import { LeaderGuard, leaderIdOf, pinLeaderRows } from '../../../shared/leaderGuard'
import { isWindowActive, subscribeWindowActive } from './windowFocus'
import { mergeRoom, reconcileEchoes, roomEntries, type RoomRow } from '../components/office/roomMerge'
import { asSsoDiscovery, signInWallMessage, SSO_REQUIRED, type SsoDiscovery } from '../../../shared/ssoAuth'

/* ------------------------------------------------------------------ config -- */

const POLL_MS = 8000 // office-list cadence (matches OfficeView)
const MSG_POLL_MS = 4000 // conversation cadence (tighter of OfficeView 5s / ChatTab 4s)

const EXPIRED = 'Your office session expired — please sign in again.'
const SOFT_RECONNECT = 'Office session needs reconnect — your running session is unaffected.'
const EMPTY_KEEP = 'Office list came back empty — keeping your running session.'
const PARTIAL_KEEP = 'Some offices didn’t load — keeping your running session.'

/** Minimal shape of the preload bridge this store touches. */
type Api = {
  getSettings: () => Promise<{ officeBaseUrl?: string }>
  officeStatus: () => Promise<{ connected: boolean; base?: string; email?: string; notice?: string; renewal?: string }>
  officeAutoConnect: () => Promise<boolean>
  officeLogin: (base: string, email: string, password: string) => Promise<{ ok?: boolean; error?: string; errorCode?: string; idpName?: string | null }>
  /** Email → does this organization use single sign-on? Failure is `failed: true`, not an exception. */
  officeSsoDiscover?: (base: string, email: string) => Promise<SsoDiscovery>
  officeOAuth?: (base: string, via?: 'google' | 'github') => Promise<{ ok?: boolean; error?: string; notice?: string }>
  officeLogout: () => Promise<unknown>
  officeAgents: (fresh?: boolean) => Promise<Array<RawOfficeAgent & { avatarSprite?: number }>>
  officeSprites?: (indices: number[]) => Promise<Record<number, string>>
  officeRoomFeed: (
    officeSlug: string,
    after?: string | null,
    token?: string | null
  ) => Promise<
    | {
        ok: true
        messages: Array<ChatMessage & { agentId: string }>
        after: string | null
        narration: Array<ChatMessage & { agentId: string }>
        token: string
        delta: boolean
      }
    | { error: string }
  >
  officeOffices: () => Promise<
    Array<{
      slug: string
      id: number
      name: string
      lastActivityAt?: string | null
      createdAt?: string | null
      agentsCount?: number | null
      onlineAgentsCount?: number | null
      withLeader?: boolean | null
      role?: 'owner' | 'member' | null
      leaderSupported?: boolean
    }>
  >
  officeSetLeader: (
    officeSlug: string,
    agentId: string | null
  ) => Promise<
    | { ok: true; leaderAgentId: string | null; changed: boolean; lostRace: boolean; withLeader: boolean | null }
    | { error: string; status?: number; unsupported?: boolean }
  >
  officeSteer: (agentId: string, text: string) => Promise<{ ok?: boolean; queued?: boolean; reach?: SteerReach; messageId?: string; error?: string }>
  officeUpdateCharacter: (
    agentId: string,
    patch: { provider?: string; model?: string; name?: string; fileBrowserEnabled?: boolean }
  ) => Promise<{ ok?: boolean; provider?: string; model?: string; name?: string; error?: string }>
  officeDeleteAgent: (officeSlug: string, agentId: string) => Promise<{ ok?: boolean; error?: string }>
  officeMessages: (
    officeSlug: string,
    agentRef: string
  ) => Promise<
    | { ok?: boolean; agentId?: string; agentName?: string; messages?: ChatMessage[] }
    | { error: string }
  >
}
const api = (): Api => (window as unknown as { api: Api }).api

/* ===========================================================================
 * OFFICE + CONNECTION STORE
 * ======================================================================== */

export interface OfficeConnection {
  ready: boolean // connection probe finished (true even when not connected)
  connected: boolean
  base: string
  email: string
  baseUrlPlaceholder: string
  loaded: boolean // at least one successful list fetch
  loading: boolean // initial load / manual refresh in flight (NOT background polls)
  listError: string // soft keep-alive notice
  authError: string // hard expiry — only set when NO live terms exist
  /**
   * A session that WAS signed in stopped working (expired / refused), and nothing has
   * replaced it yet. `authError` cannot say this: a failed sign-in ATTEMPT (wrong
   * password, cancelled browser sign-in) and a sign-out that left a note set it too.
   * Cleared by a successful sign-in or an explicit sign-out.
   */
  sessionEnded: boolean
  /** Keychain could not seal the personal token — reconnect next launch. */
  sessionNotice: string
}

/** One entry of the authoritative office list (`/api/offices`) — carries offices
 *  that have NO characters yet, which the flat `officeAgents()` list omits. */
interface OfficeMetaEntry {
  slug: string
  id: number
  name: string
  /** Most-recent agent activity across the office (ISO) — the office-rail recency
   *  sort key. Null when the office has never had activity. */
  lastActivityAt?: string | null
  createdAt?: string | null
  agentsCount?: number | null
  onlineAgentsCount?: number | null
  /** Saved "include a team leader" preference (null = never chosen). */
  withLeader?: boolean | null
  /** The user's role: 'owner' may change the leader; null = not reported. */
  role?: 'owner' | 'member' | null
  /** false = the server has no team leaders (its office rows lack leaderAgentId). */
  leaderSupported?: boolean
}

interface OfficeState extends OfficeConnection {
  agents: OfficeAgent[] // normalized flat character list (stable ref when unchanged)
  offices: OfficeGroup[] // folded from `agents` + empty offices from `officeMeta`
  officeMeta: OfficeMetaEntry[] // authoritative office list (incl. 0-character offices)
}

let state: OfficeState = {
  ready: false,
  connected: false,
  base: '',
  email: '',
  baseUrlPlaceholder: 'https://…',
  loaded: false,
  loading: false,
  listError: '',
  authError: '',
  sessionEnded: false,
  sessionNotice: '',
  agents: [],
  offices: [],
  officeMeta: []
}

const listeners = new Set<() => void>()
function emit(patch: Partial<OfficeState>): void {
  const wasConnected = state.connected
  state = { ...state, ...patch }
  if (state.connected !== wasConnected) armListPoll()
  listeners.forEach((cb) => cb())
}
function getState(): OfficeState {
  return state
}

/** Fold the flat character list into offices (mirror OfficeView `grouped`). */
function foldOffices(agents: OfficeAgent[]): OfficeGroup[] {
  const m = new Map<string, OfficeGroup>()
  for (const a of agents) {
    let g = m.get(a.officeSlug)
    if (!g) {
      g = { slug: a.officeSlug, name: a.office, agents: [], onlineCount: 0 }
      m.set(a.officeSlug, g)
    }
    g.agents.push(a)
    if (a.online) g.onlineCount++
  }
  // Leader first in every office: the grid, Chat sidebar, Room (avatars + default
  // target), office-card ticks and the default focused character all read
  // `group.agents`, so ordering it once here keeps them in step. Everyone else
  // keeps the server's order.
  for (const g of m.values()) g.agents = leaderFirst(g.agents, isLeaderRow)
  return [...m.values()]
}

/**
 * Optimistically-inserted characters (id → agent), keyed by their real server id.
 * A freshly-created character does not surface in the flat `officeAgents()` list
 * until the office's next WS round-trip (~5s), so the Add-character flow inserts a
 * pending card here immediately; the entry is reconciled (dropped) the moment a
 * real poll returns a character with the same id (see applyAgents). This is the
 * client-side analogue of updateCharacter's optimistic field patch.
 */
const optimisticChars = new Map<string, OfficeAgent>()

/** Append any optimistic character not yet present in `agents` (matched by id). */
function mergeOptimistic(agents: OfficeAgent[]): OfficeAgent[] {
  if (optimisticChars.size === 0) return agents
  const have = new Set(agents.map((a) => a.id))
  const extra: OfficeAgent[] = []
  for (const a of optimisticChars.values()) if (!have.has(a.id)) extra.push(a)
  return extra.length ? [...agents, ...extra] : agents
}

/**
 * Fold the flat character list into offices AND fold in any office from the
 * authoritative list (`officeMeta`) that currently has NO characters — so a
 * just-created empty office is visible + selectable in the rail (the user can't
 * add its first character to an office they can't see). Agent-derived groups win;
 * empty offices are appended in their list order.
 */
function computeOffices(agents: OfficeAgent[], meta: OfficeMetaEntry[]): OfficeGroup[] {
  const groups = foldOffices(agents)
  if (meta.length) {
    const have = new Set(groups.map((g) => g.slug))
    for (const o of meta) {
      if (!have.has(o.slug)) groups.push({ slug: o.slug, name: o.name || o.slug, agents: [], onlineCount: 0 })
    }
    // Attach each office's recency signal (from the /api/offices withMax) onto its
    // folded group so the rail can sort by most-recently-active. Empty offices get
    // it too (they were just pushed above).
    const bySlug = new Map(meta.map((o) => [o.slug, o]))
    for (const g of groups) {
      const o = bySlug.get(g.slug)
      if (o) {
        g.lastActivityAt = o.lastActivityAt ?? null
        g.createdAt = o.createdAt ?? null
        g.withLeader = typeof o.withLeader === 'boolean' ? o.withLeader : null
        g.role = o.role === 'owner' || o.role === 'member' ? o.role : null
        g.leaderSupported = o.leaderSupported !== false
      }
    }
  }
  return groups
}

/** Field-equality for the authoritative office list (avoid re-fold on identical polls). */
function officeMetaEqual(a: OfficeMetaEntry[], b: OfficeMetaEntry[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].slug !== b[i].slug ||
      a[i].name !== b[i].name ||
      a[i].id !== b[i].id ||
      // Recency drives the rail sort — a changed lastActivityAt must re-fold/re-sort.
      (a[i].lastActivityAt ?? null) !== (b[i].lastActivityAt ?? null) ||
      (a[i].withLeader ?? null) !== (b[i].withLeader ?? null) ||
      (a[i].role ?? null) !== (b[i].role ?? null) ||
      a[i].leaderSupported !== b[i].leaderSupported
    )
      return false
  }
  return true
}

function agentsEqual(a: OfficeAgent[], b: OfficeAgent[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!agentEqual(a[i], b[i])) return false
  return true
}

/**
 * Adopt a freshly fetched list. Applies the normalize(id→string) and empty-poll
 * keep-alive guards ONCE here (the ingest boundary). Reuses the prior array when
 * the data is identical so an unchanged poll triggers zero re-renders, then feeds
 * the present office slugs to termRegistry so it can advance its absence counters.
 */
async function applyAgents(raw: RawOfficeAgent[], meta?: OfficeMetaEntry[], leaderAt = -1): Promise<void> {
  const next = normalizeAgents(Array.isArray(raw) ? raw : [])
  // Reconcile optimistic inserts: any pending character now present in the real
  // list is authoritative — drop its optimistic placeholder so the two never
  // duplicate. Ones still absent survive (merged below) until they land.
  if (optimisticChars.size) for (const a of next) optimisticChars.delete(a.id)
  // Empty poll while live terms exist → keep the last-known list (never collapse
  // the office grid and SIGKILL a running Operate PTY on a transient empty 200).
  if (next.length === 0 && termRegistry.hasLiveTerms()) {
    if (state.listError !== EMPTY_KEEP) emit({ listError: EMPTY_KEEP })
    return
  }

  // Partial-poll keep-alive: a NON-empty poll that OMITS an office which still
  // owns a live Operate PTY is almost certainly a partial/paginated response or
  // one office's `/agents` sub-query 500ing under sqlite-lock — NOT a deletion.
  // Confirm the omission against the authoritative `/api/offices` list before we
  // let reconcilePresence advance its absence counters (3 straight → ptyKill):
  // merge the omitted-but-live office's last-known agents back in + raise a soft
  // notice, so the grid and PTY survive. Only a slug truly GONE from `/api/offices`
  // is a confirmed deletion and may reap; if we can't confirm, we keep (never kill
  // a live PTY on a blip). Offices without live terms fold out normally.
  let keptSlugs: Set<string> | null = null
  if (termRegistry.hasLiveTerms()) {
    const nextSlugs = new Set(next.map((a) => a.officeSlug))
    const missingLive = state.offices
      .filter((g) => !nextSlugs.has(g.slug) && termRegistry.listForOffice(g.slug).some((t) => t.kind !== 'session'))
      .map((g) => g.slug)
    if (missingLive.length) {
      let confirmed: Set<string> | null = null
      try {
        confirmed = new Set((await api().officeOffices()).map((o) => o.slug))
      } catch {
        /* couldn't confirm the office list — keep every omitted-but-live office */
      }
      const keep = missingLive.filter((slug) => confirmed === null || confirmed.has(slug))
      if (keep.length) keptSlugs = new Set(keep)
    }
  }

  const merged =
    keptSlugs === null
      ? next
      : [
          ...next,
          ...state.offices.filter((g) => keptSlugs!.has(g.slug)).flatMap((g) => g.agents)
        ]
  const wantError = keptSlugs ? PARTIAL_KEEP : ''

  // Fold optimistic (not-yet-polled) characters into the stored list so their
  // pending cards persist across polls until reconciled above.
  // A leader change made here that this list predates keeps showing (never flips
  // back to the old ★); a list requested after it settled retires the pin.
  const nextSlugs = new Set(next.map((a) => a.officeSlug))
  const pinned = pinLeaderRows(leaderGuard, mergeOptimistic(merged), leaderAt, (slug) => nextSlugs.has(slug))
  const finalAgents = reuseUnchanged(pinned, state.agents)
  // Adopt the authoritative office list when this fetch carried one (a failed
  // /api/offices leaves `meta` undefined → keep the last-known list).
  // An office list requested before a leader change here settled still carries
  // the old "include a team leader" preference — keep the one we already mirrored.
  const metaIn =
    meta && leaderGuard.active()
      ? meta.map((o) => {
          if (!leaderGuard.stale(o.slug, leaderAt)) return o
          const cur = state.officeMeta.find((c) => c.slug === o.slug)
          return cur && cur.withLeader !== o.withLeader ? { ...o, withLeader: cur.withLeader } : o
        })
      : meta
  const nextMeta = metaIn ?? state.officeMeta
  const metaChanged = metaIn !== undefined && !officeMetaEqual(metaIn, state.officeMeta)

  if (agentsEqual(finalAgents, state.agents) && !metaChanged) {
    if (state.listError !== wantError) emit({ listError: wantError })
  } else {
    const offices = computeOffices(finalAgents, nextMeta)
    emit({ agents: finalAgents, offices, officeMeta: nextMeta, listError: wantError })
  }
  // Slugs kept above are present in the (merged) state.offices, so reconcilePresence
  // never advances an absence counter for an office merely missing from a partial poll.
  termRegistry.reconcilePresence(new Set(state.offices.map((g) => g.slug)))
}

/* --------------------------------------------------------------- fetch ----- */

let listInFlight = false

/**
 * Sprite sheets by index (data: URIs). The office:agents IPC carries only each
 * row's `avatarSprite` index — the ~4–14 KB base64 sheet used to ride inline on
 * every row of every poll (~1.3 MB per call). Each of the ≤7 sheets is fetched once
 * and the SAME string is attached to every row using it (cheap equality too).
 */
const spriteCache = new Map<number, string>()
async function attachSprites(raw: Array<RawOfficeAgent & { avatarSprite?: number }>): Promise<RawOfficeAgent[]> {
  const list = Array.isArray(raw) ? raw : []
  const missing = new Set<number>()
  for (const a of list) if (typeof a.avatarSprite === 'number' && !spriteCache.has(a.avatarSprite)) missing.add(a.avatarSprite)
  const fetchSprites = api().officeSprites
  if (missing.size && fetchSprites) {
    try {
      const got = await fetchSprites([...missing])
      for (const [k, v] of Object.entries(got ?? {})) if (typeof v === 'string' && v) spriteCache.set(Number(k), v)
    } catch {
      /* no sprite → the monogram avatar; retried next poll */
    }
  }
  return list.map((a) => {
    if (a.avatarSprite === undefined) return a
    const { avatarSprite, ...rest } = a
    const url = spriteCache.get(avatarSprite)
    return url ? { ...rest, avatarUrl: url } : rest
  })
}

/** Raw fetch → applyAgents. Throws on IPC/auth failure (caller handles auth).
 *  Fetches the authoritative office list alongside the flat character list so
 *  0-character offices (which `officeAgents()` omits) still fold into the rail. A
 *  failed office-list fetch is non-fatal — applyAgents keeps the last-known meta.
 *  Both are served from main's SHARED sweep (a recent one is reused) unless `fresh`
 *  (a user-initiated load). */
async function fetchList(fresh = false): Promise<void> {
  const leaderAt = leaderGuard.mark()
  const [raw, meta] = await Promise.all([
    api().officeAgents(fresh).then(attachSprites),
    api()
      .officeOffices()
      .catch(() => undefined)
  ])
  await applyAgents(raw, meta, leaderAt)
  if (!state.loaded) emit({ loaded: true })
}

/**
 * Auth-expiry recovery, keep-alive aware. Try autoConnect + one retry; if that
 * fails while live terms exist, surface a soft notice and STAY connected; only
 * with no live terms do we drop to the login form.
 */
async function handleAuthError(): Promise<void> {
  let recovered = false
  try {
    recovered = !!(await api().officeAutoConnect())
  } catch {
    /* fall through */
  }
  if (recovered) {
    try {
      await fetchList()
      return
    } catch {
      /* fall through */
    }
  }
  if (termRegistry.hasLiveTerms()) {
    emit({ listError: SOFT_RECONNECT })
    return
  }
  // Main remembers why the saved sign-in was refused. Every call after the first
  // 401 fails with "Not connected", so the error text cannot carry the reason.
  let renewal: unknown = null
  try {
    renewal = (await api().officeStatus())?.renewal
  } catch {
    /* generic line */
  }
  emit({ connected: false, loaded: false, authError: signInWallMessage(renewal, EXPIRED), sessionEnded: true })
}

/** Background poll (guarded, silent). */
async function poll(): Promise<void> {
  if (listInFlight) return
  listInFlight = true
  try {
    await fetchList()
  } catch (e) {
    const msg = (e as Error)?.message || ''
    if (isAuthError(msg)) await handleAuthError()
    // non-auth transient: keep the last good snapshot (parity with OfficeView poll)
  } finally {
    listInFlight = false
  }
}

/** Explicit load (initial + manual refresh) — toggles `loading`, surfaces errors. */
/** `fresh` = the user asked (Refresh / Reconnect): never reuse main's recent sweep. */
async function loadAgents(fresh = false): Promise<void> {
  emit({ loading: true, listError: '' })
  try {
    await fetchList(fresh)
  } catch (e) {
    const msg = (e as Error)?.message || 'Failed to load agents'
    if (isAuthError(msg)) await handleAuthError()
    else emit({ listError: msg })
  } finally {
    emit({ loading: false })
  }
}

/* --------------------------------------------------------------- lifecycle -- */

let refCount = 0
let started = false
let resolved = false
let resolving = false
let visible = true
let pollTimer: ReturnType<typeof setTimeout> | null = null
let stopTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Silent token refresh. When the office session has lapsed (`authError` set), try
 * to re-auth in place WITHOUT dropping the user to a red sign-in wall — this is the
 * quiet half of the "session expired shouldn't bleed red across every screen" fix.
 * On success we clear the expiry and reload; on failure the store stays in its
 * single neutral "reconnecting" state and the user can Reconnect explicitly.
 */
async function trySilentRefresh(): Promise<void> {
  if (!state.authError) return
  try {
    if (await api().officeAutoConnect()) {
      emit({ connected: true, authError: '', sessionEnded: false })
      await loadAgents()
    }
  } catch {
    /* stay in the neutral reconnecting state */
  }
}

const onFocus = (): void => {
  if (state.connected && visible) void poll()
  // A lapsed session may recover on its own (rotated token) — attempt it silently
  // on focus so the user often never sees an expiry at all.
  else if (state.authError) void trySilentRefresh()
}

/** Resolve the saved base + probe for a live session, exactly once. */
async function ensureResolved(): Promise<void> {
  if (resolved || resolving) return
  resolving = true
  try {
    const cfg = await api().getSettings()
    const patch: Partial<OfficeState> = {}
    if (cfg?.officeBaseUrl) patch.baseUrlPlaceholder = cfg.officeBaseUrl
    const st = await api().officeStatus()
    if (st?.base) patch.base = st.base
    if (st?.email) patch.email = st.email
    let notice = typeof st?.notice === 'string' ? st.notice : ''
    let ok = !!st?.connected
    if (!ok) {
      try {
        ok = !!(await api().officeAutoConnect())
      } catch {
        /* not connected */
      }
    }
    if (ok) {
      try {
        const again = await api().officeStatus()
        if (typeof again?.notice === 'string' && again.notice) notice = again.notice
      } catch { /* the first read stands */ }
    } else {
      // A saved sign-in refused at launch with sso_reauth: open on the reason.
      try {
        const again = await api().officeStatus()
        if (again?.renewal === 'sso') {
          patch.authError = signInWallMessage(again.renewal, EXPIRED)
          patch.sessionEnded = true
        }
      } catch { /* the plain sign-in form */ }
    }
    patch.sessionNotice = notice
    patch.connected = ok
    patch.ready = true
    emit(patch)
    resolved = true
    if (ok) void loadAgents()
  } finally {
    resolving = false
  }
}

/**
 * (Re)arm the list poll — ONLY while it would do something: the loop is started,
 * we're connected, the office tab is shown and the window is active (focused +
 * visible + someone present; isWindowActive folds in the powerMonitor idle signal).
 * Otherwise the timer is CLEARED, not left waking every 8 s to skip its work; the
 * window-active listener / setVisible / a connection change re-arm it (with an
 * immediate catch-up where the data may be stale).
 */
function armListPoll(): void {
  if (pollTimer) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
  if (!started || !state.connected || !visible || !isWindowActive()) return
  pollTimer = setTimeout(() => {
    pollTimer = null
    void poll().finally(armListPoll)
  }, POLL_MS)
}

function startLoop(): void {
  if (started) return
  started = true
  void ensureResolved()
  armListPoll()
  if (typeof window !== 'undefined') window.addEventListener('focus', onFocus)
}

function stopLoop(): void {
  if (!started) return
  started = false
  armListPoll() // clears
  if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus)
}

function subscribe(cb: () => void): () => void {
  refCount++
  if (stopTimer) {
    clearTimeout(stopTimer)
    stopTimer = null
  }
  if (refCount === 1) startLoop()
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
    refCount = Math.max(0, refCount - 1)
    if (refCount === 0 && !stopTimer) {
      stopTimer = setTimeout(() => {
        stopTimer = null
        if (refCount === 0) stopLoop()
      }, 0)
    }
  }
}

/* ----------------------------------------------------------------- actions -- */

/** Toggle whether the office tab is foregrounded — pauses the list poll when hidden. */
/** Drop a sign-in error that belonged to the email the user just changed. */
export function clearAuthError(): void {
  if (state.authError) emit({ authError: '' })
}

export function setVisible(v: boolean): void {
  const was = visible
  visible = v
  if (v && !was && state.connected && isWindowActive()) void poll() // refresh on re-show
  if (v !== was) armListPoll()
}

/**
 * Ask the server whether `email` must use single sign-on, before the password
 * field is shown. A missing bridge, a throw, or an unreadable reply is a
 * failure — the form keeps email and password.
 */
export async function discoverSso(base: string, email: string): Promise<SsoDiscovery> {
  try {
    const discover = api().officeSsoDiscover
    if (!discover) return { sso: false, enforced: false, idpName: null, label: null, failed: true }
    return asSsoDiscovery(await discover(base, email))
  } catch {
    return { sso: false, enforced: false, idpName: null, label: null, failed: true }
  }
}

/** Sign in to an office. On success, connect + seed the list.
 *  A 403 `sso_required` comes back as `ssoRequired` so the form can offer the
 *  same Continue-with-SSO button an enforced discover would. */
export async function connect(
  base: string,
  email: string,
  password: string
): Promise<{ ok: true } | { error: string; ssoRequired?: boolean; idpName?: string | null }> {
  emit({ loading: true, listError: '', authError: '' })
  const r = await api().officeLogin(base, email, password)
  if (r?.error) {
    emit({ loading: false, authError: r.error })
    if (r.errorCode === SSO_REQUIRED) return { error: r.error, ssoRequired: true, idpName: r.idpName ?? null }
    return { error: r.error }
  }
  emit({ connected: true, base, email, authError: '', sessionEnded: false, sessionNotice: '' })
  resolved = true
  await loadAgents()
  return { ok: true }
}

/** One-click browser sign-in (OAuth PKCE). On success the office session is a pat_ token.
 *  `via` is Google or GitHub; omitted, the browser opens the office sign-in itself. */
export async function connectOAuth(base: string, via?: 'google' | 'github'): Promise<{ ok: true; notice?: string } | { error: string }> {
  const oauth = api().officeOAuth
  if (!oauth) return { error: 'One-click connect is not available in this build.' }
  emit({ loading: true, listError: '', authError: '' })
  const r = via ? await oauth(base, via) : await oauth(base)
  if (r?.error) {
    emit({ loading: false, authError: r.error })
    return { error: r.error }
  }
  const notice = typeof r?.notice === 'string' ? r.notice : ''
  const st = await api().officeStatus().catch(() => ({ base, email: '' as string | undefined, notice }))
  emit({ connected: true, base: st.base || base, email: st.email || '', authError: '', sessionEnded: false, sessionNotice: st.notice || notice })
  resolved = true
  await loadAgents()
  return notice || st.notice ? { ok: true, notice: st.notice || notice } : { ok: true }
}

/**
 * Full user-initiated sign-out: drop the connection + list. Does NOT force-kill
 * open terminals — per the keep-alive rule, PTYs die only via an explicit
 * termRegistry.close/stopAll (call termRegistry.stopAll() alongside if that is
 * the intent). Kept separate so a logout can never silently SIGKILL a live shell.
 */
export async function disconnect(): Promise<void> {
  // The main process always drops the token + office keys immediately (folder
  // clean-up may be deferred while a workspace move runs); surface any failure
  // instead of silently showing a clean sign-out.
  let err = ''
  try {
    const r = (await api().officeLogout()) as { error?: unknown; notes?: unknown } | boolean | null
    if (r && typeof r === 'object' && typeof r.error === 'string' && r.error) err = r.error
    // Signed out, but something must be cleaned up by hand (e.g. an office key in
    // a tracked .mcp.json AutoDev won't edit) — say so instead of a clean sign-out.
    else if (r && typeof r === 'object' && Array.isArray(r.notes) && r.notes.length) err = `Signed out — finish by hand: ${r.notes.map(String).join(' ')}`
  } catch (e) {
    err = `Signing out failed — ${String((e as Error)?.message ?? e)}`
  }
  optimisticChars.clear()
  leaderGuard.clear()
  spriteCache.clear()
  refAliases.clear()
  // Room rows / cursors / tokens belong to the signed-out session (a different
  // server with the same office slug must not inherit the old cursor).
  for (const r of rooms.values()) if (r.timer) clearTimeout(r.timer)
  rooms.clear()
  emit({ connected: false, agents: [], offices: [], officeMeta: [], loaded: false, listError: '', authError: err, sessionEnded: false, sessionNotice: '' })
}

/**
 * Soft reconnect (the inline error-box action). If live terminals exist, re-auth
 * in place and keep them running (mirror the poll-path recovery); otherwise fall
 * back to a full disconnect.
 */
export async function reconnect(): Promise<void> {
  if (termRegistry.hasLiveTerms()) {
    emit({ listError: '' })
    try {
      await api().officeAutoConnect()
    } catch {
      /* loadAgents surfaces auth state */
    }
    void loadAgents(true)
    return
  }
  await disconnect()
}

/**
 * Re-read the office list quietly (no `loading`, last good list kept on a transient
 * error) — what one tick of the list poll does, on demand. For a caller that has a
 * better signal than a timer: the Modern sidebar calls it when main announces that
 * its own presence sweep found a change, and so adds no poller.
 */
export function syncList(): Promise<void> {
  if (!state.connected || !isWindowActive()) return Promise.resolve()
  return poll()
}

/** Manual refresh (the rail's Refresh button). */
export function refresh(): Promise<void> {
  return loadAgents(true)
}

/**
 * updateCharacter(agentId, patch) — persist an office character's owner-editable
 * settings (provider family / model / name / file-browser) via the office API.
 * On success we OPTIMISTICALLY patch the character in the local store so its card
 * (provider badge + name) reflects the change immediately — the 8s presence poll
 * reconciles it — instead of waiting up to 8s for the next fetch. The identity
 * (id/slug) is preserved: provider-portable identity. Returns the server echo.
 */
export async function updateCharacter(
  agentId: string,
  patch: { provider?: string; model?: string; name?: string; fileBrowserEnabled?: boolean }
): Promise<{ ok: true } | { error: string }> {
  const id = String(agentId ?? '')
  if (!id) return { error: 'No character selected.' }
  let r: { ok?: boolean; provider?: string; model?: string; name?: string; error?: string }
  try {
    r = await api().officeUpdateCharacter(id, patch)
  } catch (e) {
    return { error: String((e as Error)?.message ?? e) }
  }
  if (r?.error || !r?.ok) return { error: r?.error || 'Could not save the character.' }
  // Optimistic local patch — mirror only the fields the user set (server-echoed
  // where available). Rebuild the folded offices so consumers re-render at once.
  const nextProvider = patch.provider !== undefined ? (r.provider ?? patch.provider) : undefined
  const nextModel = patch.model !== undefined ? (r.model ?? patch.model) : undefined
  const nextName = patch.name !== undefined ? (r.name ?? patch.name) : undefined
  let changed = false
  const agents = state.agents.map((a) => {
    if (a.id !== id) return a
    const merged: OfficeAgent = { ...a }
    if (nextProvider !== undefined && merged.provider !== nextProvider) { merged.provider = nextProvider; changed = true }
    if (nextModel !== undefined && merged.model !== nextModel) { merged.model = nextModel; changed = true }
    if (nextName !== undefined && nextName !== '' && merged.name !== nextName) { merged.name = nextName; changed = true }
    return merged
  })
  if (changed) emit({ agents, offices: computeOffices(agents, state.officeMeta) })
  return { ok: true }
}

/**
 * deleteCharacter(officeSlug, agentId) — permanently delete an office character
 * via the office API (DELETE /api/agents/{id}, owner/office-scoped server-side).
 * On success we OPTIMISTICALLY drop the character from the local store (and any
 * pending optimistic placeholder) so its card disappears from the grid at once —
 * the 8s presence poll reconciles — instead of waiting up to 8s for the next
 * fetch. Returns the server verdict; the caller surfaces errors + clears any
 * selection pointing at the removed character.
 */
export async function deleteCharacter(
  officeSlug: string,
  agentId: string
): Promise<{ ok: true } | { error: string }> {
  const id = String(agentId ?? '')
  if (!id) return { error: 'No character selected.' }
  let r: { ok?: boolean; error?: string }
  try {
    r = await api().officeDeleteAgent(officeSlug, id)
  } catch (e) {
    return { error: String((e as Error)?.message ?? e) }
  }
  if (r?.error || !r?.ok) return { error: r?.error || 'Could not delete the character.' }
  // Optimistic removal — drop from the store + any pending placeholder so the
  // card vanishes immediately (reconciled by the next poll, which no longer
  // returns it).
  optimisticChars.delete(id)
  if (state.agents.some((a) => a.id === id)) {
    const agents = state.agents.filter((a) => a.id !== id)
    emit({ agents, offices: computeOffices(agents, state.officeMeta) })
  }
  return { ok: true }
}

/* --------------------------------------------------------------- leader ----- */

/** Leader changes made from this app (see shared/leaderGuard.ts). */
const leaderGuard = new LeaderGuard()

/** Re-show the store with every pinned leader applied (no pin is retired here). */
function repinLeaders(): void {
  const agents = pinLeaderRows(leaderGuard, state.agents, leaderGuard.mark(), () => false)
  if (agents !== state.agents) emit({ agents, offices: computeOffices(agents, state.officeMeta) })
}

export type SetLeaderOutcome =
  | { ok: true; leaderAgentId: string | null; changed: boolean; lostRace: boolean; withLeader?: boolean | null }
  | { error: string; status?: number; unsupported?: boolean }

/** Listeners told after a leader change succeeded (office slug), e.g. so a view drops
 *  its local "include a team leader" choice for that office. */
const leaderListeners = new Set<(officeSlug: string) => void>()
export function onLeaderChanged(cb: (officeSlug: string) => void): () => void {
  leaderListeners.add(cb)
  return () => { leaderListeners.delete(cb) }
}

/**
 * setLeader(officeSlug, agentId | null) — make a character the office's team
 * leader, or clear it. The ★ badge, leader-first order and the Room's default
 * recipient switch AT ONCE (optimistic), roll back if the office refuses, and take
 * the server's answer when it replies (a lost race shows the winner). A list poll
 * that was requested before the change settled can't flip it back. Running loops
 * are left alone — the server tells the old and new leader.
 */
export async function setLeader(officeSlug: string, agentId: string | null): Promise<SetLeaderOutcome> {
  const slug = String(officeSlug ?? '')
  if (!slug) return { error: 'Pick an office first.' }
  const want = agentId ? String(agentId) : null
  const prev = leaderIdOf(state.agents.filter((a) => a.officeSlug === slug))
  const ticket = leaderGuard.begin(slug, want, prev)
  repinLeaders()
  let r: SetLeaderOutcome
  try {
    r = await api().officeSetLeader(slug, want)
  } catch (e) {
    r = { error: String((e as Error)?.message ?? e) }
  }
  leaderGuard.settle(ticket, 'ok' in r ? { ok: true, leaderId: r.leaderAgentId } : { ok: false })
  repinLeaders()
  if ('ok' in r) {
    // The PATCH also saved the office's "include a team leader" preference (on
    // when a leader was picked, off when cleared): mirror it now, so the next
    // ⚡ Spawn doesn't ensure a leader the user just removed.
    const pref = typeof r.withLeader === 'boolean' ? r.withLeader : want !== null
    if (state.officeMeta.some((o) => o.slug === slug && o.withLeader !== pref)) {
      const officeMeta = state.officeMeta.map((o) => (o.slug === slug ? { ...o, withLeader: pref } : o))
      emit({ officeMeta, offices: computeOffices(state.agents, officeMeta) })
    }
    leaderListeners.forEach((cb) => { try { cb(slug) } catch { /* a listener's bug isn't ours */ } })
  }
  // Reconcile with a list requested AFTER the change — also after an error, so a
  // failed change settles on what the server really has.
  void poll()
  return r
}

/**
 * insertOptimisticCharacter(agent) — show a just-created character's card at once,
 * before the office's ~5s WS round-trip surfaces it in `officeAgents()`. The card
 * renders in its (offline) pending state and is reconciled to the real row the
 * moment a poll returns a character with the same id (see applyAgents). The `id`
 * MUST be the real server-minted id so reconciliation matches. Safe to call twice
 * (keyed by id). No-op-safe: a character that never polls back simply lingers as a
 * pending card, never a duplicate.
 */
export function insertOptimisticCharacter(agent: OfficeAgent): void {
  if (!agent?.id) return
  optimisticChars.set(agent.id, agent)
  const agents = mergeOptimistic(state.agents)
  emit({ agents, offices: computeOffices(agents, state.officeMeta) })
}

/* ------------------------------------------------------------- imperative --- */

export function getOffices(): OfficeGroup[] {
  return state.offices
}
export function getOfficeAgents(officeSlug: string): OfficeAgent[] {
  return state.offices.find((g) => g.slug === officeSlug)?.agents ?? []
}
export function getConnection(): OfficeConnection {
  return state
}

/* ------------------------------------------------------------------- hooks -- */

const officeActions = { connect, disconnect, reconnect, refresh, setVisible, updateCharacter, deleteCharacter, setLeader }

/**
 * useOffice() — the office list + connection state + actions. See the file header
 * for the full shape. The returned object is memoised so it is stable between
 * renders that don't change the store.
 */
export function useOffice(): OfficeState & typeof officeActions {
  const s = useSyncExternalStore(subscribe, getState)
  return useMemo(() => ({ ...s, ...officeActions }), [s])
}

/**
 * useOfficeConnection() — a READ-ONLY view of the office connection / session
 * state (connected, ready, authError, base, …) for surfaces OUTSIDE the office tab
 * (e.g. the Agents-detail header) that must reflect the SAME live session truth so
 * one screen can't say "office connected" while another says "session expired".
 *
 * Unlike useOffice() it does NOT ref-count the 8s office-list poll — it only
 * subscribes to store updates and triggers the one-time connection probe. So it
 * never starts background polling from the Agents tab; it simply reads whatever the
 * office store already knows (updated whenever the office tab runs its poll, or by
 * the initial probe / an explicit connect / an auth-expiry).
 */
export function useOfficeConnection(): OfficeConnection {
  return useSyncExternalStore(subscribeConnection, getState)
}

/**
 * The ONE derived office-link status for an agent, shared by every surface (the
 * AgentDetail header pill, the Chat tab + composer, and the Inspector Setup row)
 * so they can never contradict each other — no more "office connected" in the
 * header while Chat says "not connected" and the composer says "offline".
 *
 *   'unlinked'     — the agent has no office character (Chat offers "Connect")
 *   'connected'    — office session healthy AND the character is online
 *   'offline'      — office session healthy, character not online (messages queue)
 *   'reconnecting' — the office session needs the user (expired / dropped). This is
 *                    the SINGLE neutral "Reconnect" state (never a red app-wide error);
 *                    a silent token refresh is attempted first (see trySilentRefresh).
 *
 * Before the connection probe resolves (`ready === false`) we trust the agent's own
 * `online` flag (from the fleet store) rather than flip to reconnecting on launch.
 */
export type OfficeLinkStatus = 'unlinked' | 'connected' | 'offline' | 'reconnecting'
export function deriveOfficeLinkStatus(
  officeLinked: boolean,
  agentOnline: boolean,
  conn: Pick<OfficeConnection, 'ready' | 'connected' | 'authError'>
): OfficeLinkStatus {
  if (!officeLinked) return 'unlinked'
  if (conn.ready && (conn.authError !== '' || !conn.connected)) return 'reconnecting'
  return agentOnline ? 'connected' : 'offline'
}
function subscribeConnection(cb: () => void): () => void {
  listeners.add(cb)
  void ensureResolved()
  return () => {
    listeners.delete(cb)
  }
}

/**
 * useOfficeAgentsPassive() — the flat office character list as the store last saw
 * it, WITHOUT ref-counting the office poll (like useOfficeConnection). For app-wide
 * chrome (the top-bar provider-outage pill) that must not start background polling.
 */
export function useOfficeAgentsPassive(): OfficeAgent[] {
  return useSyncExternalStore(subscribeConnection, getAgentsSnapshot)
}
function getAgentsSnapshot(): OfficeAgent[] {
  return state.agents
}

export interface UseOfficeAgents {
  group: OfficeGroup | undefined
  agents: OfficeAgent[]
  onlineCount: number
  loaded: boolean
}

/**
 * useOfficeAgents(officeSlug) — the characters in ONE office, selected from the
 * shared list. The normalize + empty-poll keep-alive guards are applied upstream
 * in the store, so this is a pure selection.
 */
export function useOfficeAgents(officeSlug: string): UseOfficeAgents {
  const s = useSyncExternalStore(subscribe, getState)
  return useMemo<UseOfficeAgents>(() => {
    const group = s.offices.find((g) => g.slug === officeSlug)
    return {
      group,
      agents: group?.agents ?? EMPTY_AGENTS,
      onlineCount: group?.onlineCount ?? 0,
      loaded: s.loaded
    }
  }, [s, officeSlug])
}
const EMPTY_AGENTS: OfficeAgent[] = []

/* ===========================================================================
 * CONVERSATION (MESSAGES) STORE — one shared poll per (office, character)
 * ======================================================================== */

export interface MessagesSnapshot {
  messages: ChatMessage[]
  loading: boolean
  error: string
  resolvedAgentId: string
}
const EMPTY_MSG_SNAP: MessagesSnapshot = { messages: [], loading: false, error: '', resolvedAgentId: '' }

interface MsgEntry {
  slug: string
  ref: string
  listeners: Set<() => void>
  refCount: number
  activeCount: number // consumers currently watching (active:true) — poll while > 0
  loadedOnce: boolean
  inFlight: boolean
  timer: ReturnType<typeof setInterval> | null
  teardownTimer: ReturnType<typeof setTimeout> | null
  snap: MessagesSnapshot
}
const entries = new Map<string, MsgEntry>()
/** Entries are keyed by the CANONICAL ref (the office agent id once known), so the
 *  same character opened by slug (OfficeView) and by id (ChatTab) is ONE poll. */
const keyOf = (slug: string, ref: string): string => `${slug.toLowerCase()}|${ref.toLowerCase()}`

/** Server-taught ref → agent id aliases (`${slug}|${ref}` lower-cased), for refs the
 *  office roster can't resolve yet (list not loaded / a character from another tab). */
const refAliases = new Map<string, string>()
const aliasListeners = new Set<() => void>()
function learnAlias(slug: string, ref: string, agentId: string): void {
  if (!ref || !agentId || ref.toLowerCase() === agentId.toLowerCase()) return
  const k = `${slug.toLowerCase()}|${ref.toLowerCase()}`
  if (refAliases.get(k) === agentId) return
  refAliases.set(k, agentId)
  aliasListeners.forEach((cb) => cb())
}
/** The canonical conversation ref for (office, ref) — see canonicalAgentRef. */
export function canonicalRef(officeSlug: string, ref: string): string {
  return canonicalAgentRef(state.agents, refAliases, officeSlug, ref)
}
/** Re-run canonicalisation when the roster or an alias changes (no poll is started). */
function subscribeCanon(cb: () => void): () => void {
  listeners.add(cb)
  aliasListeners.add(cb)
  return () => {
    listeners.delete(cb)
    aliasListeners.delete(cb)
  }
}

/** Content-equality for a transcript — refs differ every poll (fresh objects from
 *  the API), so compare the fields that actually change (text grows while an agent
 *  streams; the rest is stable per id). Short-circuits on ref-equal items. */
function messagesEqual(a: ChatMessage[], b: ChatMessage[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x === y) continue
    if (
      x.id !== y.id || x.text !== y.text || x.role !== y.role || x.deliveredAt !== y.deliveredAt ||
      x.kind !== y.kind || x.author !== y.author || x.at !== y.at
    ) {
      return false
    }
  }
  return true
}

function emitEntry(e: MsgEntry, patch: Partial<MessagesSnapshot>): void {
  const cur = e.snap
  // Reuse the prior messages array when the new transcript is content-equal, so an
  // unchanged 4s poll keeps a STABLE ref — useSyncExternalStore then sees no change
  // and skips the full (unvirtualized) transcript re-render. Without this, every
  // poll emitted a fresh [] and re-reconciled thousands of rows for nothing.
  if (patch.messages && messagesEqual(patch.messages, cur.messages)) {
    patch = { ...patch, messages: cur.messages }
  }
  const next: MessagesSnapshot = { ...cur, ...patch }
  if (
    next.messages === cur.messages &&
    next.loading === cur.loading &&
    next.error === cur.error &&
    next.resolvedAgentId === cur.resolvedAgentId
  ) {
    return // nothing changed → no emit, no re-render
  }
  e.snap = next
  e.listeners.forEach((cb) => cb())
}

/** Fetch one conversation. Keeps the last transcript on a transient error; only
 *  shows the error before the first successful load (at-bottom-safe: never clears). */
async function pollEntry(e: MsgEntry, initial: boolean): Promise<void> {
  if (e.inFlight) return
  e.inFlight = true
  if (initial && !e.loadedOnce) emitEntry(e, { loading: true })
  try {
    const r = await api().officeMessages(e.slug, e.ref)
    if ('error' in r) {
      if (isAuthError(r.error)) void handleAuthError()
      if (!e.loadedOnce) emitEntry(e, { error: r.error, loading: false })
      // otherwise keep the last-known transcript silently
    } else {
      e.loadedOnce = true
      if (r.agentId) learnAlias(e.slug, e.ref, r.agentId)
      emitEntry(e, {
        messages: r.messages ?? [],
        resolvedAgentId: r.agentId ?? e.snap.resolvedAgentId,
        error: '',
        loading: false
      })
    }
  } catch {
    if (!e.loadedOnce) emitEntry(e, { loading: false })
  } finally {
    e.inFlight = false
  }
}

/** Run the 4 s poll only while someone ACTIVE watches AND the window is active —
 *  the timer is cleared otherwise (it used to keep waking just to skip). */
function ensurePolling(e: MsgEntry): void {
  const want = e.activeCount > 0 && isWindowActive()
  if (want && !e.timer) {
    e.timer = setInterval(() => void pollEntry(e, false), MSG_POLL_MS)
  } else if (!want && e.timer) {
    clearInterval(e.timer)
    e.timer = null
  }
}

function subscribeMessages(slug: string, ref: string, cb: () => void, active: boolean): () => void {
  const key = keyOf(slug, ref)
  let e = entries.get(key)
  if (!e) {
    // A conversation that just moved from its slug key to its id key (the alias was
    // learned) starts from the transcript it already has — no flash / re-load.
    let seed: MsgEntry | undefined
    for (const other of entries.values()) {
      if (other.loadedOnce && other.snap.resolvedAgentId && other.snap.resolvedAgentId.toLowerCase() === ref.toLowerCase()) {
        seed = other
        break
      }
    }
    e = {
      slug,
      ref,
      listeners: new Set(),
      refCount: 0,
      activeCount: 0,
      loadedOnce: !!seed,
      inFlight: false,
      timer: null,
      teardownTimer: null,
      snap: seed ? seed.snap : EMPTY_MSG_SNAP
    }
    entries.set(key, e)
  }
  // A pending deferred teardown (see below) means a sole subscriber is mid
  // unsub→resub round-trip — e.g. an `active` toggle changing this hook's
  // `subscribe` identity. Cancel it so the entry (and its transcript / optimistic
  // steer echoes) survives instead of being wiped and re-fetched with a flash.
  if (e.teardownTimer) {
    clearTimeout(e.teardownTimer)
    e.teardownTimer = null
  }
  e.listeners.add(cb)
  e.refCount++
  if (active) e.activeCount++
  // First consumer of this conversation gets an initial fetch even if hidden, so a
  // just-opened (but off-screen) view still has a transcript to show on reveal.
  if (e.refCount === 1) void pollEntry(e, true)
  ensurePolling(e)
  return () => {
    if (!e) return
    e.listeners.delete(cb)
    e.refCount = Math.max(0, e.refCount - 1)
    if (active) e.activeCount = Math.max(0, e.activeCount - 1)
    ensurePolling(e)
    // Defer teardown one tick (mirror the office store's stopTimer): a synchronous
    // unsub→resub from an `active` toggle re-enters subscribeMessages and cancels
    // this timer before it fires, so the entry — and the accumulated transcript —
    // is only dropped on a genuine last unmount.
    if (e.refCount === 0 && !e.teardownTimer) {
      e.teardownTimer = setTimeout(() => {
        e!.teardownTimer = null
        if (e!.refCount === 0) {
          if (e!.timer) clearInterval(e!.timer)
          entries.delete(key)
        }
      }, 0)
    }
  }
}

function getMessagesSnapshot(slug: string, ref: string): MessagesSnapshot {
  return entries.get(keyOf(slug, ref))?.snap ?? EMPTY_MSG_SNAP
}

/**
 * useOfficeMessages(officeSlug, ref, { active? }) — the live conversation for one
 * character, shared across every consumer. `active:false` pauses THIS consumer's
 * contribution to the shared poll while keeping the last transcript. An empty
 * `ref` returns an inert empty snapshot with no fetch. See the file header.
 */
export function useOfficeMessages(
  officeSlug: string,
  ref: string,
  opts?: { active?: boolean }
): MessagesSnapshot {
  const active = opts?.active ?? true
  // Key by the CANONICAL ref (agent id) so a slug consumer and an id consumer of the
  // same character share ONE poll; re-keys when the roster / an alias resolves it.
  const getCanon = useCallback(() => (ref ? canonicalRef(officeSlug, ref) : ''), [officeSlug, ref])
  const canon = useSyncExternalStore(subscribeCanon, getCanon)
  const inert = !canon
  const sub = useCallback(
    (cb: () => void) => (inert ? () => {} : subscribeMessages(officeSlug, canon, cb, active)),
    [officeSlug, canon, active, inert]
  )
  const snap = useCallback(
    () => (inert ? EMPTY_MSG_SNAP : getMessagesSnapshot(officeSlug, canon)),
    [officeSlug, canon, inert]
  )
  return useSyncExternalStore(sub, snap)
}

/* ===========================================================================
 * ROOM (UNIFIED STREAM) — every character's conversation merged into one feed
 * ======================================================================== */

/** One row of the unified office-room feed: a message tagged with its SOURCE
 *  character `ref` (so the view can render its real avatar / name / color). */
export interface RoomEntry {
  key: string // stable React key (`ref|msgId`)
  ref: string // the source character ref (office-agent slug) this line came from
  msg: ChatMessage
}

/* One office-wide Room poll (round-3 item 5). The Room used to subscribe to every
 * character's conversation — a messages + 120-row hook-events poll PER character
 * every 4 s — and keep every row ever seen (up to ~20k nodes). Now each office has
 * ONE store polling `officeRoomFeed` (office-wide messages by keyset cursor + the
 * shared office hook head, narration delta by token), merged into a capped,
 * identity-preserving row list (roomMerge). Polls only while an active consumer
 * watches AND the window is active (timer cleared otherwise; catch-up on return). */
interface RoomStore {
  slug: string
  rows: RoomRow[]
  after: string | null
  token: string | null
  loaded: boolean
  activeSubs: number
  inflight: boolean
  timer: ReturnType<typeof setTimeout> | null
  listeners: Set<() => void>
  version: number
}
const rooms = new Map<string, RoomStore>()
const MAX_IDLE_ROOMS = 4

function getRoom(slug: string): RoomStore {
  const k = slug.toLowerCase()
  let r = rooms.get(k)
  if (!r) {
    r = { slug, rows: [], after: null, token: null, loaded: false, activeSubs: 0, inflight: false, timer: null, listeners: new Set(), version: 0 }
    rooms.set(k, r)
  }
  return r
}

/** Forget idle rooms beyond MAX_IDLE_ROOMS — run from an effect cleanup, never during
 *  render (a rendered-but-not-yet-subscribed room must not be evicted). */
function evictIdleRooms(keep: RoomStore): void {
  if (rooms.size <= MAX_IDLE_ROOMS) return
  for (const [key, other] of rooms) {
    if (rooms.size <= MAX_IDLE_ROOMS) break
    if (other !== keep && other.activeSubs === 0 && other.listeners.size === 0) rooms.delete(key)
  }
}

function publishRoom(r: RoomStore, rows: RoomRow[], loaded: boolean): void {
  if (rows === r.rows && loaded === r.loaded) return
  r.rows = rows
  r.loaded = loaded
  r.version++
  r.listeners.forEach((cb) => cb())
}

function scheduleRoom(r: RoomStore): void {
  if (r.timer) clearTimeout(r.timer)
  r.timer = r.activeSubs > 0 && isWindowActive() ? setTimeout(() => void tickRoom(r), MSG_POLL_MS) : null
}

const toRoomRow = (m: ChatMessage & { agentId: string }): RoomRow => {
  const { agentId, ...msg } = m
  return { key: `${agentId}|${msg.id}`, agentId, msg }
}

async function tickRoom(r: RoomStore): Promise<void> {
  r.timer = null
  if (r.activeSubs === 0 || !isWindowActive()) return // re-armed by the active listener
  if (r.inflight) return scheduleRoom(r)
  r.inflight = true
  try {
    const res = await api().officeRoomFeed(r.slug, r.after, r.token)
    if ('error' in res) {
      r.token = null
      if (isAuthError(res.error)) void handleAuthError()
      publishRoom(r, r.rows, true)
    } else {
      r.after = res.after
      r.token = res.token
      const incoming = [...res.messages, ...res.narration].map(toRoomRow)
      const merged = mergeRoom(r.rows, incoming)
      publishRoom(r, reconcileEchoes(merged, incoming, Date.now()), true)
    }
  } catch {
    r.token = null
    publishRoom(r, r.rows, true)
  } finally {
    r.inflight = false
    scheduleRoom(r)
  }
}

function kickRoom(r: RoomStore): void {
  if (r.inflight) return
  if (r.timer) {
    clearTimeout(r.timer)
    r.timer = null
  }
  void tickRoom(r)
}

/** Every room store (steer echoes into the Room). */
function roomsFor(agentId: string): RoomStore[] {
  const out: RoomStore[] = []
  for (const r of rooms.values()) {
    const g = state.offices.find((o) => o.slug.toLowerCase() === r.slug.toLowerCase())
    if (!g || g.agents.some((a) => a.id === agentId)) out.push(r)
  }
  return out
}

/**
 * useOfficeRoom(officeSlug, refs, { active }) — the UNIFIED office-room feed: every
 * character's conversation (messages + narration) in one chronological, per-
 * character-tagged, capped stream, from ONE office-wide poll. `refs` (character
 * slugs) select whose rows show. `active:false` stops THIS consumer's polling while
 * keeping the last rows. An empty `refs` yields an inert empty feed.
 */
export function useOfficeRoom(
  officeSlug: string,
  refs: string[],
  opts?: { active?: boolean }
): { entries: RoomEntry[]; loading: boolean } {
  const active = opts?.active ?? true
  const refsKey = refs.join(',')
  const r = officeSlug && refs.length ? getRoom(officeSlug) : null
  const sub = useCallback(
    (cb: () => void) => {
      if (!r) return () => {}
      r.listeners.add(cb)
      return () => {
        r.listeners.delete(cb)
      }
    },
    [r]
  )
  const version = useSyncExternalStore(sub, () => (r ? r.version : -1))
  useEffect(() => {
    if (!r || !active) return
    r.activeSubs++
    if (r.activeSubs === 1) kickRoom(r) // immediate refresh on (re)activation
    return () => {
      r.activeSubs = Math.max(0, r.activeSubs - 1)
      if (r.activeSubs === 0 && r.timer) {
        clearTimeout(r.timer)
        r.timer = null
      }
      setTimeout(() => evictIdleRooms(r), 0)
    }
  }, [r, active])
  const roster = useSyncExternalStore(subscribeCanon, getState).agents
  return useMemo(() => {
    if (!r) return { entries: EMPTY_ROOM, loading: false }
    const want = new Set(refs)
    const slugById = new Map<string, string>()
    for (const a of roster) {
      if (a.officeSlug.toLowerCase() === officeSlug.toLowerCase() && a.slug && want.has(a.slug)) slugById.set(a.id, a.slug)
    }
    return { entries: roomEntries(r.rows, slugById), loading: !r.loaded }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [r, version, roster, officeSlug, refsKey])
}
const EMPTY_ROOM: RoomEntry[] = []

// Window back to active: re-arm and catch up every conversation + room someone is
// watching (their timers were cleared while inactive).
subscribeWindowActive(() => {
  const on = isWindowActive()
  for (const e of entries.values()) {
    const had = !!e.timer
    ensurePolling(e)
    if (on && !had && e.timer) void pollEntry(e, false)
  }
  for (const r of rooms.values()) {
    if (on && r.activeSubs > 0) kickRoom(r)
    else if (!on && r.timer) {
      clearTimeout(r.timer)
      r.timer = null
    }
  }
  armListPoll()
  if (on && started && state.connected && visible) void poll()
})

/**
 * steer(agentId, text) — deliver a live instant-message (NOT a queued task).
 * Optimistically echoes a `you` message into any open conversation whose resolved
 * agent id (or ref) matches, reconciled by the next poll.
 */
export async function steer(
  agentId: string,
  text: string
): Promise<SteerResult> {
  if (!agentId || !text) return { error: 'Nothing to send' }
  let r: { ok?: boolean; queued?: boolean; reach?: SteerReach; messageId?: string; error?: string }
  try {
    r = await api().officeSteer(agentId, text)
  } catch (e) {
    return { error: String((e as Error)?.message ?? e) }
  }
  if (r?.error) return { error: r.error }
  const queued = r?.queued === true // became a task; the character reads it when it next checks
  const echo: ChatMessage = {
    id: `local-${Date.now()}`,
    role: 'user',
    author: 'you',
    text,
    // A queued one is a task now, not a live steer: the thread says so until the
    // office's own "Queued as a task" line replaces this echo.
    kind: queued ? 'steer-queued' : 'steer',
    at: Date.now()
  }
  for (const e of entries.values()) {
    if (e.snap.resolvedAgentId === agentId || e.ref === agentId) {
      emitEntry(e, { messages: [...e.snap.messages, echo] })
    }
  }
  // …and into the Room (reconciled by roomMerge once the server copy arrives).
  for (const r of roomsFor(agentId)) {
    const withEcho = mergeRoom(r.rows, [{ key: `${agentId}|${echo.id}`, agentId, msg: echo }])
    // The server copy may already be held (a poll landed during the steer call).
    publishRoom(r, reconcileEchoes(withEcho, [], Date.now()), r.loaded)
  }
  return { ok: true, ...(queued ? { queued: true } : {}), ...(r?.reach ? { reach: r.reach } : {}), ...(r?.messageId ? { messageId: r.messageId } : {}) }
}
