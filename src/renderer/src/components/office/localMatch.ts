/**
 * Which LOCAL agent (a workspace this app tracks) runs which OFFICE character.
 *
 * Pure, unit-tested (test/localMatch.test.mts). This decides which conversation
 * the Office Chat view opens and therefore WHO a typed message goes to, so it is
 * strict on purpose: a wrong "no match" only shows a Connect button; a wrong match
 * sends the user's message to another agent.
 *
 * The old lookup was `byKey.get(slug) ?? byKey.get(id)` over one flat map. A
 * character's slug is only unique inside its office ("frontend-dev" exists in
 * many), so a character with no local folder could pick up the local agent of a
 * same-named character in ANOTHER office — its chat, and its recipient.
 */
export interface LocalRef {
  officeSlug?: string
  officeAgentSlug?: string
  officeAgentId?: string
}

export interface CharacterRef {
  id: string | number
  slug?: string
  officeSlug?: string
}

const norm = (v: unknown): string => (v == null ? '' : String(v).trim().toLowerCase())

/**
 * Does local agent `l` run office character `a`? `'id'` and `'slug'` say what
 * matched; `null` means no.
 *  • Both name an office and they differ → never.
 *  • The local agent is bound to a character id → only that id matches (the same
 *    slug under another id is another character).
 *  • Otherwise the slug decides.
 */
export function matchCharacter(l: LocalRef, a: CharacterRef): 'id' | 'slug' | null {
  const lo = norm(l.officeSlug)
  const ao = norm(a.officeSlug)
  if (lo && ao && lo !== ao) return null
  const lid = norm(l.officeAgentId)
  const aid = norm(a.id)
  if (lid && aid) return lid === aid ? 'id' : null
  const ls = norm(l.officeAgentSlug)
  return ls && ls === norm(a.slug) ? 'slug' : null
}

/** slug/id key → every local entry that carries it (several offices can share a slug). */
export type LocalIndex<E extends LocalRef> = Map<string, E[]>

export function indexLocal<E extends LocalRef>(entries: Iterable<E>): LocalIndex<E> {
  const m: LocalIndex<E> = new Map()
  const add = (k: string, e: E): void => {
    if (!k) return
    const arr = m.get(k)
    if (arr) { if (!arr.includes(e)) arr.push(e) } else m.set(k, [e])
  }
  for (const e of entries) {
    add(norm(e.officeAgentSlug), e)
    add(norm(e.officeAgentId), e)
  }
  return m
}

/** The local entry for character `a`, or undefined. An id match wins over a slug match. */
export function findLocal<E extends LocalRef>(index: LocalIndex<E>, a: CharacterRef): E | undefined {
  let bySlug: E | undefined
  for (const k of [norm(a.id), norm(a.slug)]) {
    if (!k) continue
    for (const e of index.get(k) ?? []) {
      const how = matchCharacter(e, a)
      if (how === 'id') return e
      if (how === 'slug' && !bySlug) bySlug = e
    }
  }
  return bySlug
}
