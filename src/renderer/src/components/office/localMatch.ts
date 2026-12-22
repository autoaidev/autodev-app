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
  /** IDENTITY, from office presence (main matched the folder by id, or by slug inside
   *  the folder's own office): the character's office and id. */
  officeSlug?: string
  officeAgentSlug?: string
  officeAgentId?: string
  /** EVIDENCE, from the folder itself (no office asked): the office it lives under
   *  in the app's workspace layout, or a stored binding's office and character id. */
  folderOffice?: string
  folderAgentId?: string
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
 *
 *  1. Identity known (presence): the id decides; a different office never matches.
 *  2. Otherwise the folder's own evidence decides:
 *       • a stored binding's character id → only that id;
 *       • the office the folder lives under → the same slug IN THAT OFFICE.
 *     If that office is gone, renamed or another one, the folder is nobody's.
 *  3. A folder with neither identity nor evidence matches nobody.
 *
 * There is deliberately no "the slug is unique across the offices" rule. Uniqueness
 * right now proves nothing: delete the office a folder belonged to and the same slug
 * in another office BECOMES unique — the folder would turn into that character, and
 * a message typed in its chat would reach it.
 */
export function matchCharacter(l: LocalRef, a: CharacterRef): 'id' | 'slug' | null {
  const ao = norm(a.officeSlug)
  const aid = norm(a.id)
  const lo = norm(l.officeSlug)
  if (lo && ao && lo !== ao) return null
  const lid = norm(l.officeAgentId)
  if (lid && aid) return lid === aid ? 'id' : null
  const fid = norm(l.folderAgentId)
  if (fid && aid) return fid === aid ? 'id' : null
  const ls = norm(l.officeAgentSlug)
  if (!ls || ls !== norm(a.slug)) return null
  // Same slug: it counts only inside the office the folder is known to be in.
  const home = lo || norm(l.folderOffice)
  return home && ao && home === ao ? 'slug' : null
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
    add(norm(e.folderAgentId), e)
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

/**
 * The office character a local folder is, looked up in the roster: the reverse of
 * findLocal, with the same rules. `undefined` when none matches; `'ambiguous'` when
 * more than one does (never guess between them).
 */
export function findCharacter<C extends CharacterRef>(l: LocalRef, roster: readonly C[]): C | 'ambiguous' | undefined {
  let byId: C | undefined
  const bySlug: C[] = []
  for (const c of roster) {
    const how = matchCharacter(l, c)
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
 * character (office + slug, or an id) resolves through matchCharacter, so asking for
 * Marketing's "frontend-dev" cannot open Acme's folder. A request that names neither
 * a path, an office nor an id opens nothing — a bare slug is never enough.
 */
export function resolveOpen<A extends LocalRef & { path: string }>(list: readonly A[], ref: OpenRef): A | undefined {
  if (ref.path) return list.find((a) => a.path === ref.path)
  if (!ref.agentId && !(ref.officeSlug && norm(ref.agentSlug))) return undefined
  return findLocal(indexLocal(list), { id: ref.agentId ?? '', slug: ref.agentSlug, officeSlug: ref.officeSlug })
}

/**
 * Where a chat pane reads its conversation and who a typed message goes to.
 *
 *  • `expect` given (the Office view names the character it shows): the conversation
 *    is that character's (office + id) and the recipient is that id — or nothing, when
 *    the folder is known to be another character's.
 *  • no `expect` (the Agents view shows a folder): a folder bound to a character id
 *    uses it. Any other folder is looked up in the roster on its own evidence (its
 *    office, or a stored binding) and must match exactly one character; a folder
 *    whose office is gone is 'orphaned'. No match → no conversation, nothing sent.
 */
export type ChatRoute =
  | { ok: true; officeSlug: string; ref: string; target: string }
  | { ok: false; reason: 'unlinked' | 'wrong-character' | 'ambiguous' | 'unknown' | 'orphaned' }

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
    // No identity yet: the folder's own evidence must not contradict the character.
    const fid = norm(agent.folderAgentId)
    if (!lid && fid && fid !== norm(expect.agentId)) return { ok: false, reason: 'wrong-character' }
    const fo = norm(agent.folderOffice)
    if (!lid && !lo && !fid && fo && expect.officeSlug && fo !== norm(expect.officeSlug)) return { ok: false, reason: 'wrong-character' }
    return { ok: true, officeSlug: expect.officeSlug ?? agent.officeSlug ?? '', ref: String(expect.agentId), target: String(expect.agentId) }
  }
  if (!lid && !norm(agent.officeAgentSlug) && !norm(agent.folderAgentId)) return { ok: false, reason: 'unlinked' }
  // An id is unique across offices: it names the character by itself.
  if (lid) return { ok: true, officeSlug: agent.officeSlug ?? '', ref: String(agent.officeAgentId), target: String(agent.officeAgentId) }
  // No identity. The roster decides, on the folder's own evidence; without the
  // roster (not loaded) nothing is assumed.
  if (!roster) return { ok: false, reason: 'unknown' }
  const c = findCharacter(agent, roster)
  if (c === 'ambiguous') return { ok: false, reason: 'ambiguous' }
  if (!c) {
    // The folder lives under an office that no character of the roster is in any
    // more (deleted, or renamed): say that, rather than "character not found".
    const fo = norm(agent.folderOffice)
    const officeGone = !!fo && !roster.some((r) => norm(r.officeSlug) === fo)
    return { ok: false, reason: officeGone ? 'orphaned' : 'unknown' }
  }
  return { ok: true, officeSlug: c.officeSlug ?? '', ref: String(c.id), target: String(c.id) }
}
