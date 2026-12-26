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
  /** Provider label while it waits out an outage ("Grok"). */
  waitingFor?: string
  /** What it is working on. */
  text?: string
  role?: string
  /** This app's terminal just ended. Wins over a plain Offline row. */
  paneEnd?: 'needs-auth' | 'error' | null
  /** The human sentence for that end (sidebar preview). */
  endMessage?: string
}): { status: string; tone: NavTone; preview: string; pin: boolean } {
  const st = characterStatus({ online: c.online, needsYou: false, needsAuth: c.needsAuth, working: c.working, waitingFor: c.waitingFor, paneEnd: c.paneEnd })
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
  return { status: st.label, tone, preview, pin }
}
