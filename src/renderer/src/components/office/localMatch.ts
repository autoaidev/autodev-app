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

/** What the caller knows about the whole roster (every office of the account). */
export interface MatchOptions {
  /**
   * Is this character slug used by exactly ONE character across all offices? Needed
   * only for a local folder whose office is unknown: its slug may decide only then.
   * Absent (or the roster not loaded yet) = not unique = no slug-only match.
   */
  slugUnique?: (slug: string) => boolean
}

/**
 * Does local agent `l` run office character `a`? `'id'` and `'slug'` say what
 * matched; `null` means no.
 *  • Both name an office and they differ → never.
 *  • The local agent is bound to a character id → only that id matches (the same
 *    slug under another id is another character).
 *  • Otherwise the slug decides — when the local folder's office is KNOWN (and is
 *    this one). A folder whose office is unknown (before the first presence poll,
 *    a deleted office or character, another account's office) matches by slug only
 *    if no other office has a character with that slug; else it matches nobody.
 */
export function matchCharacter(l: LocalRef, a: CharacterRef, opts: MatchOptions = {}): 'id' | 'slug' | null {
  const lo = norm(l.officeSlug)
  const ao = norm(a.officeSlug)
  if (lo && ao && lo !== ao) return null
  const lid = norm(l.officeAgentId)
  const aid = norm(a.id)
  if (lid && aid) return lid === aid ? 'id' : null
  const ls = norm(l.officeAgentSlug)
  if (!ls || ls !== norm(a.slug)) return null
  if (lo && ao) return 'slug'
  return opts.slugUnique?.(ls) ? 'slug' : null
}

/** slug → how many characters across all offices carry it (for MatchOptions.slugUnique). */
export function slugCounts(roster: Iterable<CharacterRef>): Map<string, number> {
  const m = new Map<string, number>()
  for (const c of roster) {
    const s = norm(c.slug)
    if (s) m.set(s, (m.get(s) ?? 0) + 1)
  }
  return m
}

/** MatchOptions for a roster: a slug is unique when exactly one character has it. */
export function rosterOptions(roster: Iterable<CharacterRef>): MatchOptions {
  const counts = slugCounts(roster)
  return { slugUnique: (slug) => counts.get(norm(slug)) === 1 }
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
export function findLocal<E extends LocalRef>(index: LocalIndex<E>, a: CharacterRef, opts: MatchOptions = {}): E | undefined {
  let bySlug: E | undefined
  for (const k of [norm(a.id), norm(a.slug)]) {
    if (!k) continue
    for (const e of index.get(k) ?? []) {
      const how = matchCharacter(e, a, opts)
      if (how === 'id') return e
      if (how === 'slug' && !bySlug) bySlug = e
    }
  }
  return bySlug
}

/**
 * The office character a local folder is, looked up in the roster: the reverse of
 * findLocal, with the same rules. `undefined` when none matches; `'ambiguous'` when
 * more than one does (never guess between them).
 */
export function findCharacter<C extends CharacterRef>(l: LocalRef, roster: readonly C[], opts: MatchOptions = rosterOptions(roster)): C | 'ambiguous' | undefined {
  let byId: C | undefined
  const bySlug: C[] = []
  for (const c of roster) {
    const how = matchCharacter(l, c, opts)
    if (how === 'id') byId ??= c
    else if (how === 'slug') bySlug.push(c)
  }
  if (byId) return byId
  if (bySlug.length > 1) return 'ambiguous'
  return bySlug[0]
}

/** What "open this agent" asks for: a folder, or an office character. */
export interface OpenRef {
  path?: string
  officeSlug?: string
  agentSlug?: string
  agentId?: string
}

/**
 * Which local agent an "open agent" request means. A path is exact. An office
 * character resolves through matchCharacter — never through a bare slug when the
 * request names an office, so asking for Marketing's "frontend-dev" cannot open
 * Acme's folder. A request with only a slug (no office, no id) keeps the old
 * folder-name fallback, but only when exactly one agent fits.
 */
export function resolveOpen<A extends LocalRef & { path: string }>(list: readonly A[], ref: OpenRef, opts: MatchOptions = {}): A | undefined {
  if (ref.path) return list.find((a) => a.path === ref.path)
  const slug = norm(ref.agentSlug)
  if (!slug && !ref.agentId) return undefined
  if (ref.officeSlug || ref.agentId) {
    const ch: CharacterRef = { id: ref.agentId ?? '', slug: ref.agentSlug, officeSlug: ref.officeSlug }
    return findLocal(indexLocal(list), ch, opts)
  }
  const hits = list.filter((a) => norm(a.officeAgentSlug) === slug || a.path.toLowerCase().endsWith('/' + slug))
  return hits.length === 1 ? hits[0] : undefined
}

/**
 * Where a chat pane reads its conversation and who a typed message goes to.
 *
 *  • `expect` given (the Office view names the character it shows): the conversation
 *    is that character's (office + id) and the recipient is that id — or nothing, when
 *    the folder is known to be another character's.
 *  • no `expect` (the Agents view shows a folder): a folder bound to a character id
 *    uses it. A folder known only by slug is looked up in the roster and must match
 *    exactly one character; otherwise the pane shows no conversation and sends nothing.
 */
export type ChatRoute =
  | { ok: true; officeSlug: string; ref: string; target: string }
  | { ok: false; reason: 'unlinked' | 'wrong-character' | 'ambiguous' | 'unknown' }

export function chatRoute<C extends CharacterRef>(
  agent: LocalRef,
  expect: { officeSlug?: string; agentId: string } | undefined,
  roster: readonly C[] | undefined
): ChatRoute {
  const lid = norm(agent.officeAgentId)
  if (expect) {
    if (lid && lid !== norm(expect.agentId)) return { ok: false, reason: 'wrong-character' }
    const lo = norm(agent.officeSlug)
    if (lo && expect.officeSlug && lo !== norm(expect.officeSlug)) return { ok: false, reason: 'wrong-character' }
    return { ok: true, officeSlug: expect.officeSlug ?? agent.officeSlug ?? '', ref: String(expect.agentId), target: String(expect.agentId) }
  }
  if (!lid && !norm(agent.officeAgentSlug)) return { ok: false, reason: 'unlinked' }
  // An id is unique across offices: it names the character by itself.
  if (lid) return { ok: true, officeSlug: agent.officeSlug ?? '', ref: String(agent.officeAgentId), target: String(agent.officeAgentId) }
  // Slug only. The roster decides; without it (not loaded) nothing is assumed.
  if (!roster) return { ok: false, reason: 'unknown' }
  const c = findCharacter(agent, roster)
  if (c === 'ambiguous') return { ok: false, reason: 'ambiguous' }
  if (!c) return { ok: false, reason: 'unknown' }
  return { ok: true, officeSlug: c.officeSlug ?? '', ref: String(c.id), target: String(c.id) }
}
