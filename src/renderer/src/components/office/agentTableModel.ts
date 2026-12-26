/**
 * Pure helpers behind the office agents table (and the card's status pill), kept
 * import-free so the node tests load them directly.
 *
 *   characterStatus — the app's one status vocabulary (services/model STATE_LABEL)
 *                     for card + table: Offline / Needs you (incl. sign-in) / Working /
 *                     Idle (online, quiet), plus a sort rank (most urgent first).
 *   nextSort        — header click cycle: ascending → descending → back to the
 *                     default order (leader first, then pinned, then the rest).
 *   sortAgentRows   — stable sort by name / provider / status; ties fall back to
 *                     the name, then the incoming (default) order. An explicit sort
 *                     sorts everyone, the leader included.
 */

export type StatusTone = 'good' | 'warn' | 'neutral'

export interface CharacterStatus {
  key: 'needs-you' | 'sign-in' | 'waiting' | 'working' | 'live' | 'offline' | 'error'
  variant: StatusTone
  label: string
  /** Ascending status sort: needs you first, offline last. */
  rank: number
}

/**
 * `waitingFor` — the provider label ("Grok") while the character's loop waits out a
 * provider outage. It reads "Waiting for Grok" — never Failed / Working / Idle — and
 * wins over Offline: when the provider (or the office) is down the local loop is the
 * truth, and it is alive and will continue by itself.
 */
export function characterStatus(s: {
  online: boolean
  needsYou: boolean
  needsAuth: boolean
  working: boolean
  waitingFor?: string
  /**
   * Set only when THIS app's terminal just ended. It wins over Offline, so a
   * card does not read "Offline" after a sign-in failure or a crash. Absent
   * (a remote loop, a clean exit) keeps the old order, including offline
   * winning over a stale needsAuth flag.
   */
  paneEnd?: 'needs-auth' | 'error' | null
}): CharacterStatus {
  if (s.paneEnd === 'needs-auth') return { key: 'needs-you', variant: 'warn', label: 'Needs you', rank: 0 }
  if (s.paneEnd === 'error') return { key: 'error', variant: 'warn', label: 'Error', rank: 0.25 }
  if (s.waitingFor && !s.needsAuth) return { key: 'waiting', variant: 'warn', label: `Waiting for ${s.waitingFor}`, rank: 0.5 }
  if (!s.online) return { key: 'offline', variant: 'neutral', label: 'Offline', rank: 3 }
  if (s.needsAuth) return { key: 'sign-in', variant: 'warn', label: 'Needs you', rank: 0 }
  if (s.needsYou) return { key: 'needs-you', variant: 'warn', label: 'Needs you', rank: 0 }
  if (s.working) return { key: 'working', variant: 'good', label: 'Working', rank: 1 }
  return { key: 'live', variant: 'good', label: 'Idle', rank: 2 }
}

export type AgentSortKey = 'name' | 'provider' | 'status'
export interface AgentSort {
  key: AgentSortKey
  dir: 'asc' | 'desc'
}

/** Header click: a new column starts ascending; the same column goes asc → desc → default (null). */
export function nextSort(cur: AgentSort | null, key: AgentSortKey): AgentSort | null {
  if (!cur || cur.key !== key) return { key, dir: 'asc' }
  return cur.dir === 'asc' ? { key, dir: 'desc' } : null
}

export function ariaSort(cur: AgentSort | null, key: AgentSortKey): 'ascending' | 'descending' | 'none' {
  if (!cur || cur.key !== key) return 'none'
  return cur.dir === 'asc' ? 'ascending' : 'descending'
}

export interface AgentSortGetters<T> {
  name: (row: T) => string
  provider: (row: T) => string
  statusRank: (row: T) => number
}

const text = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })

/**
 * Sort a copy of `rows`. `null` keeps the incoming order. A missing provider
 * sorts last in both directions (an unknown engine is never "first").
 */
export function sortAgentRows<T>(rows: readonly T[], sort: AgentSort | null, get: AgentSortGetters<T>): T[] {
  if (!sort) return rows.slice()
  const sign = sort.dir === 'asc' ? 1 : -1
  return rows
    .map((row, i) => ({ row, i }))
    .sort((x, y) => {
      let c = 0
      if (sort.key === 'status') c = sign * (get.statusRank(x.row) - get.statusRank(y.row))
      else if (sort.key === 'provider') {
        const px = get.provider(x.row).trim()
        const py = get.provider(y.row).trim()
        if (!px !== !py) return px ? -1 : 1
        c = sign * text(px, py)
      } else c = sign * text(get.name(x.row), get.name(y.row))
      if (c === 0 && sort.key !== 'name') c = text(get.name(x.row), get.name(y.row))
      return c || x.i - y.i
    })
    .map((e) => e.row)
}

/**
 * A folder path for a narrow table cell: the home folder becomes `~` (Linux,
 * macOS and Windows forms) and a long path keeps only its last two folders
 * ("…/projects/site"), since the end is what tells folders apart. The full path
 * stays in the tooltip.
 */
export function folderLabel(path: string): string {
  const short = folderFull(path)
  const sep = short.includes('\\') && !short.includes('/') ? '\\' : '/'
  const parts = short.split(/[\\/]+/).filter(Boolean)
  // "~/a/b" or "/a/b" (≤ 3 parts incl. "~") read fine as they are.
  if (parts.length <= 3) return short
  return `…${sep}${parts.slice(-2).join(sep)}`
}

/** The whole path, only with the home folder as `~` — where there is room for it. */
export function folderFull(path: string): string {
  return String(path ?? '').trim()
    .replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, '~')
}

/** The Team workspace layouts, in toggle order. */
export type OfficeViewMode = 'cards' | 'table' | 'chat'
export const VIEW_MODES: readonly OfficeViewMode[] = ['cards', 'table', 'chat']

/** A stored layout choice → a known mode; anything else (old, empty, junk) is cards. */
export function parseViewMode(v: unknown): OfficeViewMode {
  return v === 'table' || v === 'chat' ? v : 'cards'
}

/**
 * Whether a character offers the provider-aware "Sign in" action: its loop paused
 * for re-authentication, the provider is grok (others keep the generic NEEDS YOU
 * line), and a sign-in handler is wired. Card and table use the same rule.
 */
export function showsSignIn(needsAuth: boolean, authProvider: string | undefined, provider: string | undefined, hasHandler: boolean): boolean {
  return needsAuth && hasHandler && /grok/i.test(authProvider || provider || '')
}
