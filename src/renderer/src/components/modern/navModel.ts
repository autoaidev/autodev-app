/**
 * Pure model of the Modern sidebar's office navigator (unit-tested in
 * test/officeNav.test.mts): which offices are sections, which are open, what a
 * search keeps, and which local agents belong to no office.
 */
import { characterStatus } from '../office/agentTableModel'

export interface NavCharacter {
  id: string
  name: string
  slug?: string
  role?: string
}

export interface NavOffice<C extends NavCharacter> {
  slug: string
  name: string
  agents: C[]
  onlineCount: number
}

export interface NavSection<C extends NavCharacter> {
  slug: string
  name: string
  live: number
  total: number
  open: boolean
  /** The characters to list (all of them, or the search matches). */
  rows: C[]
}

/**
 * Open by default: the office you are in, and any office with someone live in it.
 * Everything else starts folded — an account can hold dozens of offices and
 * hundreds of characters, and a sidebar that lists them all is no navigator.
 */
export function defaultOpen(o: { slug: string; onlineCount: number }, selectedSlug: string): boolean {
  return o.slug === selectedSlug || o.onlineCount > 0
}

const has = (v: string | undefined, q: string): boolean => !!v && v.toLowerCase().includes(q)

/**
 * The sections to draw, in the given office order.
 *  • No search: every office; `open` is the user's saved choice, else defaultOpen.
 *  • Search: an office whose NAME matches keeps all its characters; otherwise only
 *    the matching characters (name / role / slug) stay, and an office with none is
 *    dropped. Whatever is left is shown open.
 */
export function buildSections<C extends NavCharacter>(
  offices: readonly NavOffice<C>[],
  opts: { selectedSlug: string; saved: Readonly<Record<string, boolean>>; query: string }
): NavSection<C>[] {
  const q = opts.query.trim().toLowerCase()
  const out: NavSection<C>[] = []
  for (const o of offices) {
    const base = { slug: o.slug, name: o.name, live: o.onlineCount, total: o.agents.length }
    if (!q) {
      out.push({ ...base, open: opts.saved[o.slug] ?? defaultOpen(o, opts.selectedSlug), rows: o.agents })
      continue
    }
    const rows = has(o.name, q) ? o.agents : o.agents.filter((a) => has(a.name, q) || has(a.role, q) || has(a.slug, q))
    if (rows.length > 0 || has(o.name, q)) out.push({ ...base, open: true, rows })
  }
  return out
}

/**
 * Local agents that are no office character: every tracked workspace whose path was
 * not claimed by a character of a listed office. ("Claimed" comes from the Office
 * view's own office-aware match, so an agent is never listed twice.)
 */
export function looseAgents<A extends { path: string }>(agents: readonly A[], claimedPaths: ReadonlySet<string>): A[] {
  return agents.filter((a) => !claimedPaths.has(a.path))
}

/**
 * "3/5 live" / "5 live" / "none live" / "empty" — the count beside an office name.
 * Short on purpose: in the 232px sidebar of a 900px window "3 of 5 live" pushed the
 * office NAME out ("Test …"), and the name is what the user is looking for.
 */
export function liveLabel(live: number, total: number): string {
  if (total === 0) return 'empty'
  if (live === 0) return 'none live'
  if (live >= total) return `${total} live`
  return `${live}/${total} live`
}

export type NavTone = 'working' | 'attention' | 'waiting' | 'idle' | 'offline'

/**
 * What one character's sidebar row says, from the same verdict the cards and the
 * table use (characterStatus).
 *
 * `pin` puts the row in the "Needs you" block. Only what the USER can unblock is
 * pinned: a sign-in or a question. A provider outage is amber on the cards too, but
 * it recovers by itself — during one, every character on that provider in every
 * office would otherwise be pinned — so it gets the quiet 'waiting' tone and no pin.
 */
export function rowViewOf(c: {
  online: boolean
  needsAuth: boolean
  working: boolean
  /** The office says it waits on a person (a question, an approval): the same flag
   *  the cards and the table turn into "Needs you". */
  needsYou?: boolean
  /** Provider label while it waits out an outage ("Grok"). */
  waitingFor?: string
  /** What it is working on. */
  text?: string
  role?: string
  /** This app's terminal just ended. Wins over a plain Offline row. */
  paneEnd?: 'needs-auth' | 'error' | null
  /** The human sentence for that end (sidebar preview). */
  endMessage?: string
}): { status: string; tone: NavTone; preview: string; pin: boolean; dot: DotKind } {
  const st = characterStatus({ online: c.online, needsYou: c.needsYou === true, needsAuth: c.needsAuth, working: c.working, waitingFor: c.waitingFor, paneEnd: c.paneEnd })
  const pin = st.key === 'sign-in' || st.key === 'needs-you' || st.key === 'error'
  const tone: NavTone = pin ? 'attention' : st.key === 'waiting' ? 'waiting' : st.key === 'working' ? 'working' : st.key === 'offline' ? 'offline' : 'idle'
  const preview = st.key === 'error'
    ? (c.endMessage?.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 3).join(' · ') || 'Something went wrong')
    : pin && (c.needsAuth || c.paneEnd === 'needs-auth')
      ? 'Needs sign-in'
      : st.key === 'waiting'
        ? 'Continues by itself when the provider is back'
        : c.working && c.text
          ? c.text
          : c.role || ''
  const dot: DotKind = st.key === 'error' ? 'error' : pin ? 'attention' : tone
  return { status: st.label, tone, preview, pin, dot }
}

/**
 * The status dot beside a name in the sidebar. One colour per state the user can
 * tell apart at a glance: running (green), idle (grey ring), needs you / sign-in
 * (amber), error (red), waiting out a provider outage (amber ring), offline (none).
 */
export type DotKind = 'working' | 'idle' | 'attention' | 'error' | 'waiting' | 'offline'

/**
 * The class of the dot in a character's chat header: the same state as its sidebar
 * dot (`is-idle` is a grey ring, never the green of Working). `live` is the older
 * working-or-idle flag, used only when the caller gives no dot.
 */
export function chatHeadDotClass(dot?: DotKind, live?: boolean): string {
  return 'md-chead__dot' + (dot ? ` is-${dot}` : live ? ' is-live' : '')
}

/** Words for a dot, for screen readers and the collapsed rail's tooltips. */
export function dotLabel(d: DotKind): string {
  switch (d) {
    case 'working': return 'Working'
    case 'idle': return 'Idle'
    case 'attention': return 'Needs you'
    case 'error': return 'Error'
    case 'waiting': return 'Waiting for the provider'
    default: return 'Offline'
  }
}

/** The strongest dot of an office's characters (for its row in the collapsed rail). */
export function officeDot(dots: readonly DotKind[]): DotKind {
  const order: DotKind[] = ['error', 'attention', 'working', 'waiting', 'idle', 'offline']
  for (const d of order) if (dots.includes(d)) return d
  return 'offline'
}

/**
 * The PINNED block on top of the navigator: every character the user starred, in
 * office order then the office's own character order. The star is the same one the
 * office cards and the character header use (services/pinnedAgents, per office).
 * A search hides the block: the matches are listed under their offices already.
 */
export function buildPinned<C extends NavCharacter>(
  offices: readonly NavOffice<C>[],
  isPinned: (officeSlug: string, id: string) => boolean,
  query = ''
): { office: NavOffice<C>; agent: C }[] {
  if (query.trim()) return []
  const out: { office: NavOffice<C>; agent: C }[] = []
  for (const o of offices) for (const a of o.agents) if (isPinned(o.slug, a.id)) out.push({ office: o, agent: a })
  return out
}

/** Which sections are folded, persisted per section key (an office slug, or one of
 *  the fixed blocks below). Unknown / corrupt storage reads as "no choice made". */
export const OPEN_KEY = 'autodev.modern.navOpen'
export const SEC_PINNED = '\u0000pinned'
export const SEC_NEEDS = '\u0000needs'
export const SEC_OFFICES = '\u0000offices'
export const SEC_LOOSE = '\u0000loose'

type Store = Pick<Storage, 'getItem' | 'setItem'> | null | undefined

export function readOpenState(store: Store): Record<string, boolean> {
  try {
    const v = JSON.parse(store?.getItem(OPEN_KEY) || '{}') as unknown
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
    const out: Record<string, boolean> = {}
    for (const [k, b] of Object.entries(v as Record<string, unknown>)) if (typeof b === 'boolean') out[k] = b
    return out
  } catch {
    return {}
  }
}

/** Save one section's fold choice; returns the new map (also when storage fails). */
export function writeOpenState(store: Store, prev: Readonly<Record<string, boolean>>, key: string, open: boolean): Record<string, boolean> {
  const next = { ...prev, [key]: open }
  try { store?.setItem(OPEN_KEY, JSON.stringify(next)) } catch { /* kept for this session only */ }
  return next
}

/**
 * Arrow-key movement through the sidebar's rows (a roving focus): Up / Down step,
 * Home / End jump, and the ends stop (no wrap — a wrap from the last office to the
 * New agent row reads as a jump). -1 = not a navigation key.
 */
export function nextFocus(index: number, key: string, count: number): number {
  if (count <= 0) return -1
  switch (key) {
    case 'ArrowDown': return index < 0 ? 0 : Math.min(count - 1, index + 1)
    case 'ArrowUp': return index < 0 ? count - 1 : Math.max(0, index - 1)
    case 'Home': return 0
    case 'End': return count - 1
    default: return -1
  }
}
