/**
 * Shared types + helpers for the Office screen (2c).
 *
 * These mirror the REAL office data shapes returned by `window.api` (see
 * docs/redesign/CURRENT-APP.md §1g) — no invented fields. Kept in one place so
 * OfficeView and the components/office/* cards stay small and share one vocabulary.
 */

import type { OwnSession } from './ownSession'
import type { ProviderWait } from '../../../../shared/providerOutage'

/** A flat office character as returned by `officeAgents()`. */
export interface OfficeAgent {
  office: string
  officeSlug: string
  id: string
  name: string
  slug: string
  status?: string
  online: boolean
  provider?: string
  model?: string
  /** Pixel-art sprite index (0..6) the character is drawn with in the office. */
  avatarIndex?: number
  /** The character's identity color, e.g. '#00d4ff'. */
  color?: string
  /** The character's emoji face. */
  emoji?: string
  /** Inline `data:image/png…` of the character's real pixel-art sprite (fetched
   *  main-side; CSP-safe). Shown when the character is online. */
  avatarUrl?: string
  /** True when this character is the office's team leader. */
  isLeader?: boolean
  /** Runs on its own cloud VM (a leader's remote/ephemeral teammate, a "Remote · …"
   *  character): shown as ☁ cloud, never started from this computer. */
  cloud?: boolean
  /** The character's role in the team (e.g. "Backend engineer"), when the office has one. */
  role?: string
  /** What the office says happens to a message for it: a loop takes it, its session is
   *  woken, the session sees it at its next check, or it is offline. Absent = not said. */
  reach?: 'loop' | 'wake' | 'check' | 'offline'
  /** May office messages start turns in its session, as the office sees it? Absent = the
   *  office has no such thing (yet), and the app shows no switch. */
  wake?: { state: 'off' | 'on' | 'stopped' | 'blocked'; listening: boolean; heldUntil?: string }
  /** The user's own agent session that runs this character (`setUp`), or that is
   *  running in the folder it uses. Main reads it from this computer; for a set-up one
   *  `online` / `status` above already come from it. */
  ownSession?: OwnSession
  /** Set when the office says this character last ran on THIS computer (main compares
   *  the reported salted machine hash with its own). `sameUser` false = another OS
   *  account here, named by `user`. Absent for other computers and old CLIs. */
  machineHere?: { user: string; sameUser: boolean }
  /** Which computer it runs on per the office's host report; absent = cannot tell. */
  hostPlace?: 'here' | 'elsewhere'
  /** The office says it waits for a provider sign-in (its attention / signIn fields). */
  signIn?: { provider?: string; command?: string }
  /** The office says this character is waiting out a provider outage (Grok down…).
   *  Mapped main-side by shared/providerOutage officeAgentProviderWait. */
  providerWait?: ProviderWait
}

/**
 * The raw shape as it actually crosses `window.api.officeAgents()`: the backend
 * emits the character `id` as a NUMBER, so string comparisons / `startsWith` on
 * it silently mis-match. Normalize at the boundary (see `normalizeAgent`) so the
 * rest of the app only ever sees the string-typed `OfficeAgent` above.
 */
export type RawOfficeAgent = Omit<OfficeAgent, 'id'> & { id: string | number }

/** Coerce one raw office agent to the string-id `OfficeAgent` contract. */
export function normalizeAgent(raw: RawOfficeAgent): OfficeAgent {
  return { ...raw, id: String(raw.id) }
}

/** Coerce a raw agent list at the ingest boundary (feed `officeAgents()` here). */
export function normalizeAgents(raw: readonly RawOfficeAgent[]): OfficeAgent[] {
  return raw.map(normalizeAgent)
}

/** One office folded from the flat agent list, with a per-office online summary. */
export interface OfficeGroup {
  slug: string
  name: string
  agents: OfficeAgent[]
  onlineCount: number
  /** Most-recent agent activity across the office (ISO), from `/api/offices` withMax.
   *  The office-rail's default "Recent" sort key. Undefined/null when never active. */
  lastActivityAt?: string | null
  /** Office creation time (ISO) — the recency tiebreak when there's no activity yet. */
  createdAt?: string | null
  /** The office's saved "include a team leader" preference (null = never chosen);
   *  the ⚡ Spawn switch default after an explicit choice, before team size. */
  withLeader?: boolean | null
  /** The user's role in this office: only the 'owner' may change the team leader
   *  ('member' = shared with them). null/undefined = the server didn't say. */
  role?: 'owner' | 'member' | null
  /** false = the office server has no team leaders (older pixel-office): the
   *  leader controls are hidden. undefined/true = supported. */
  leaderSupported?: boolean
}

/** How the office rail is ordered. `recent` (default) = most-recently-active first. */
export type OfficeSort = 'recent' | 'name' | 'online' | 'characters'

/** The sort options the rail dropdown offers, in display order. */
export const OFFICE_SORTS: ReadonlyArray<{ id: OfficeSort; label: string }> = [
  { id: 'recent', label: 'Recent' },
  { id: 'name', label: 'Name' },
  { id: 'online', label: 'Online first' },
  { id: 'characters', label: 'Most characters' }
]

/** Epoch ms of an office's last activity (0 → never active / no signal). */
function recencyMs(g: OfficeGroup): number {
  const t = g.lastActivityAt ? Date.parse(g.lastActivityAt) : NaN
  if (Number.isFinite(t)) return t
  const c = g.createdAt ? Date.parse(g.createdAt) : NaN
  return Number.isFinite(c) ? c : 0
}

/**
 * Order the office rail by the chosen sort. Non-mutating (returns a new array).
 * Every sort falls back to name (A–Z) as the final tiebreak so the order is stable.
 *   • recent     — most-recently-active first (lastActivityAt desc, then createdAt).
 *   • name       — A–Z.
 *   • online     — offices with online characters first (onlineCount desc), then recency.
 *   • characters — most characters first (agent count desc), then recency.
 */
export function sortOffices(groups: readonly OfficeGroup[], sort: OfficeSort): OfficeGroup[] {
  const byName = (a: OfficeGroup, b: OfficeGroup): number =>
    (a.name || a.slug).localeCompare(b.name || b.slug, undefined, { sensitivity: 'base' })
  const out = groups.slice()
  out.sort((a, b) => {
    switch (sort) {
      case 'name':
        return byName(a, b)
      case 'online':
        return b.onlineCount - a.onlineCount || recencyMs(b) - recencyMs(a) || byName(a, b)
      case 'characters':
        return b.agents.length - a.agents.length || recencyMs(b) - recencyMs(a) || byName(a, b)
      case 'recent':
      default:
        return recencyMs(b) - recencyMs(a) || byName(a, b)
    }
  })
  return out
}

/**
 * Owner of a same-host `autodev start` loop, as surfaced by the main process's
 * /proc scan (discoverLocalLoops). `foreign` = the loop runs under a DIFFERENT
 * Linux account than the app, so its office/home dir is outside the app's reach.
 * A foreign loop STILL counts as same-host/local — this only drives which sidebar
 * section the office lands in.
 */
export interface LocalLoopOwner {
  ownerUid?: number
  ownerUser?: string
  foreign: boolean
}

/** Where an office's same-host local loops place it in the rail:
 *   • current — ≥1 local signal under the CURRENT account (tracked or a non-foreign
 *               loop) → the normal "On this machine" bucket.
 *   • foreign — local ONLY via loops owned by ANOTHER account; `user` is the
 *               predominant owning username → its own "other account" section.
 *   • none    — no same-host local signal (fall through to elsewhere/offline). */
export type OfficeLocality =
  | { kind: 'current' }
  | { kind: 'foreign'; user: string }
  | { kind: 'none' }

/** Most-frequent string (mode); ties broken alphabetically for a stable label. */
function predominant(xs: string[]): string {
  const counts = new Map<string, number>()
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1)
  let best = xs[0]
  let bestN = -1
  for (const [x, n] of counts) {
    if (n > bestN || (n === bestN && x.localeCompare(best) < 0)) {
      best = x
      bestN = n
    }
  }
  return best
}

/**
 * Pure bucket-decision for one office: decide whether its same-host local loops
 * belong to the current account, to a foreign account, or whether it has no local
 * loop at all. `isTrackedLocal` reports a workspace this app spawned/operates (always
 * the current account); `loopOwnerFor` returns the /proc-scan owner of an untracked
 * same-host loop bound to a character, or undefined when none is bound.
 *
 * Rule: an office is "other account" ONLY when it has at least one foreign-owned
 * loop AND no current-account signal at all. Any current-account signal (a tracked
 * workspace OR a non-foreign loop, incl. a loop whose owner was unreadable → not
 * foreign) keeps it in the current "On this machine" bucket.
 *
 * Where its characters last ran (`machineHere`, reported by the CLI and kept by the
 * office) counts too, so an OFFLINE office of another account on this computer is
 * still recognised: reported here under this account → a current signal; under
 * another account → a foreign one. Live loops name the account when both apply.
 */
export function classifyOfficeLocality(
  group: Pick<OfficeGroup, 'agents'>,
  isTrackedLocal: (a: OfficeAgent) => boolean,
  loopOwnerFor: (a: OfficeAgent) => LocalLoopOwner | undefined
): OfficeLocality {
  let hasCurrent = false
  const foreignUsers: string[] = []
  for (const a of group.agents) {
    if (isTrackedLocal(a)) {
      hasCurrent = true
      continue
    }
    const owner = loopOwnerFor(a)
    if (!owner) continue
    if (owner.foreign) {
      foreignUsers.push(owner.ownerUser || (owner.ownerUid != null ? `uid:${owner.ownerUid}` : 'other account'))
    } else {
      hasCurrent = true
    }
  }
  const reportedUsers: string[] = []
  for (const a of group.agents) {
    if (!a.machineHere) continue
    if (a.machineHere.sameUser) hasCurrent = true
    else reportedUsers.push(a.machineHere.user)
  }
  if (hasCurrent) return { kind: 'current' }
  if (foreignUsers.length) return { kind: 'foreign', user: predominant(foreignUsers) }
  if (reportedUsers.length) return { kind: 'foreign', user: predominant(reportedUsers) }
  return { kind: 'none' }
}

/** A live conversation message (`officeMessages().messages`). */
export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'a2a' | 'system'
  author?: string
  text: string
  kind?: string
  at?: string | number
  /** Epoch ms the receiver confirmed it (steer rows); absent = sent, not confirmed. */
  deliveredAt?: number
}

/** Per-character segment-tick state for the OfficeCard rail. */
export type TickState = 'live' | 'needs-you' | 'idle'

/** Amber when a character's status text reads like it's waiting on a human.
 *  OfficeAgent has no explicit needs-you flag, so we heuristically parse `status`.
 *  TODO(redesign): expose a real attention flag on OfficeAgent for a truthful tick. */
export function tickFor(a: OfficeAgent): TickState {
  if (!a.online) return 'idle'
  if (a.status && /ask|wait|need|block|approv/i.test(a.status)) return 'needs-you'
  return 'live'
}

/**
 * Map an office character's free-text `status` to a working/idle verdict — the
 * mirror of the main process's `_officeActivity` (agentManager). Anything the
 * office reports as actively-doing (working / reading / active / thinking) reads
 * as working; everything else (waiting, idle, blank, offline) is idle. This is the
 * office-presence FALLBACK the card uses when there's no immediate local signal. */
export function officeStatusWorking(status?: string): boolean {
  const s = String(status ?? '').toLowerCase()
  return s === 'working' || s === 'reading' || s === 'active' || s === 'thinking'
}

/**
 * The card's final "is this character working RIGHT NOW?" verdict, merging the two
 * signals with the immediate LOCAL one winning (requirement: local 'working' beats
 * the laggy office-presence poll):
 *   - offline, or waiting-on-a-human → never "working" (stays calm / NEEDS YOU).
 *   - a locally-tracked agent → trust its Activity ('working' from fresh local
 *     hooks); its explicit non-working verdict SUPPRESSES a stale office 'working'.
 *   - no local signal (remote / mcp-operate char) → fall back to office status.
 * `localActivity` is the matched AgentState.activity, or undefined when this office
 * character maps to no locally-tracked workspace. */
export function characterWorking(a: OfficeAgent, localActivity?: string): boolean {
  if (!a.online || tickFor(a) === 'needs-you') return false
  if (localActivity != null) return localActivity === 'working'
  return officeStatusWorking(a.status)
}

/**
 * The "what it's doing" line of a working character: the office's own narration, else
 * the local current task, else nothing ("Working…"). A bare state word is not a
 * narration: right after a task lands locally the office still says "idle", and that
 * must never be what a working card reads.
 */
export function workingText(status: string | undefined, localTask?: string): string | undefined {
  const s = (status ?? '').trim()
  return (/^(idle|active|working|reading|thinking|waiting|offline|online)?$/i.test(s) ? '' : s) || localTask || undefined
}

/** True when an error means the office session is dead and re-login is required.
 *  A write that lost the race with sign-out is not that: the list must stay, and
 *  the sentence is shown on the action that sent it. */
export function isAuthError(msg: string): boolean {
  if (msg.includes('Signed out while this was sending.')) return false
  return /expired|reconnect|not connected|unauthenticated|\b401\b|\b419\b/i.test(msg)
}

/** Map an office agent's provider to the interactive CLI to launch for Operate.
 *  Mirrors the main-process providerCommand (see PixelOfficeView) so a single
 *  Operate uses the SAME command as a full office spawn. */
export function providerToCommand(provider?: string): string {
  const p = String(provider ?? '').toLowerCase()
  const GROK = 'grok --always-approve'
  const exact: Record<string, string> = {
    'grok-tui': GROK,
    'claude-cli': 'claude',
    'opencode-cli': 'opencode',
    'copilot-cli': 'copilot'
  }
  if (exact[p]) return exact[p]
  if (p.startsWith('grok')) return GROK
  if (p.startsWith('opencode')) return 'opencode'
  if (p.startsWith('copilot')) return 'copilot'
  return 'claude'
}

/** Provider override options offered per character (value → the loop's `-p`). */
export const PROVIDER_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '', label: 'Default' },
  { value: 'claude', label: 'Claude' },
  { value: 'grok', label: 'Grok' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'copilot', label: 'Copilot' }
]

/** Two-letter avatar initials from a character name (defensive: name may be null/undefined). */
export function initials(name?: string): string {
  const n = String(name ?? '').trim()
  const parts = n.split(/[\s_-]+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return n.slice(0, 2).toUpperCase() || '??'
}

/** The colored-author palette for the office room (roles reserved for people, not state). */
const AUTHOR_COLORS = ['var(--role-violet)', 'var(--accent-ink)', 'var(--role-peach)', 'var(--role-violet-2)']

/** Stable per-author color. `you`/user is always the violet-2 "your name" tint. */
export function authorColor(author: string | undefined, role: ChatMessage['role']): string {
  if (role === 'user' || /^you\b/i.test(author ?? '')) return 'var(--role-violet-2)'
  const key = author ?? role
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0
  return AUTHOR_COLORS[h % AUTHOR_COLORS.length]
}

/** One shared formatter (toLocaleTimeString with options builds a new one per call). */
let hhmmFmt: Intl.DateTimeFormat | null = null

/** Format a message timestamp to HH:MM (defensive across ISO / epoch-ms / undefined). */
export function hhmm(at?: string | number): string {
  if (at == null) return ''
  const d = new Date(typeof at === 'number' ? at : at)
  if (isNaN(d.getTime())) return ''
  hhmmFmt ??= new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
  return hhmmFmt.format(d)
}

/**
 * The CANONICAL ref of an office character for keying per-character state (the chat
 * conversation store): its office agent id. Chat used to open the same character
 * twice — OfficeView by its slug (`backend-architect-6cb42`), ChatTab by its id —
 * doubling the messages + hook-events polls. Resolution order: a character of
 * `officeSlug` whose id or slug matches `ref` (case-insensitive), then an alias the
 * server taught us (`aliases`: `${officeSlug}|${ref}` lower-cased → id, from a poll's
 * resolved agentId), else `ref` unchanged (not resolvable yet).
 */
export function canonicalAgentRef(
  agents: ReadonlyArray<Pick<OfficeAgent, 'id' | 'slug' | 'officeSlug'>>,
  aliases: ReadonlyMap<string, string>,
  officeSlug: string,
  ref: string
): string {
  const r = String(ref ?? '').trim().toLowerCase()
  if (!r) return ''
  const o = String(officeSlug ?? '').toLowerCase()
  for (const a of agents) {
    if (o && String(a.officeSlug ?? '').toLowerCase() !== o) continue
    if (String(a.id).toLowerCase() === r || String(a.slug ?? '').toLowerCase() === r) return String(a.id)
  }
  return aliases.get(`${o}|${r}`) ?? String(ref).trim()
}
