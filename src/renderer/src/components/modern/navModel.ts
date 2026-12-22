/**
 * Pure model of the Modern sidebar's office navigator (unit-tested in
 * test/officeNav.test.mts): which offices are sections, which are open, what a
 * search keeps, and which local agents belong to no office.
 */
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

/** "3 of 5 live" / "5 live" / "none live" / "empty" — the count beside an office name. */
export function liveLabel(live: number, total: number): string {
  if (total === 0) return 'empty'
  if (live === 0) return 'none live'
  if (live >= total) return `${total} live`
  return `${live} of ${total} live`
}
