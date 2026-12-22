/**
 * Office presence lookup for local workspaces (pure — node-tested).
 *
 * The office poll returns every character across ALL offices. A workspace knows
 * its character by the database id (`settings.agentId`, unique) and/or the
 * endpoint slug in its wsUrl — but slugs are only unique PER OFFICE (generated
 * leads are very often `lead`), so a bare-slug lookup could hand one office's
 * presence (online state, avatar, isLeader…) to another office's agent.
 *
 * Index keys:
 *   `id:<id>`              — always (unique)
 *   `<officeSlug>/<slug>`  — always (unique)
 *   `<slug>`               — ONLY when exactly one office has that slug
 * Lookup order: id → office-scoped slug → unambiguous bare slug.
 */
export interface PresenceEntry {
  online: boolean
  status?: string
  officeSlug?: string
  agentId?: string
  avatarUrl?: string
  color?: string
  isLeader?: boolean
  /** The character's CURRENT name in its office (a rename does not touch the slug). */
  name?: string
}

export interface PresenceInput {
  slug?: string
  id?: string | number
  online: boolean
  status?: string
  officeSlug?: string
  avatarUrl?: string
  color?: string
  isLeader?: boolean
  /** The character's CURRENT name in its office (a rename does not touch the slug). */
  name?: string
}

const k = (s: unknown): string => String(s ?? '').trim().toLowerCase()

export function buildPresenceIndex(entries: readonly PresenceInput[]): Map<string, PresenceEntry> {
  const idx = new Map<string, PresenceEntry>()
  const bare = new Map<string, PresenceEntry | null>() // null = ambiguous across offices
  for (const e of entries) {
    const v: PresenceEntry = {
      online: !!e.online, status: e.status, officeSlug: e.officeSlug,
      agentId: e.id === undefined || e.id === null || e.id === '' ? undefined : String(e.id),
      avatarUrl: e.avatarUrl, color: e.color, isLeader: e.isLeader === true,
      name: typeof e.name === 'string' && e.name.trim() ? e.name.trim() : undefined
    }
    if (v.agentId) idx.set(`id:${k(v.agentId)}`, v)
    const slug = k(e.slug)
    if (!slug) continue
    if (e.officeSlug) idx.set(`${k(e.officeSlug)}/${slug}`, v)
    bare.set(slug, bare.has(slug) ? null : v)
  }
  for (const [slug, v] of bare) if (v) idx.set(slug, v)
  return idx
}

export function lookupPresence(
  idx: ReadonlyMap<string, PresenceEntry>,
  ref: { agentId?: string | number | null; slug?: string | null; officeSlug?: string | null }
): PresenceEntry | undefined {
  return matchPresence(idx, ref)?.entry
}

/**
 * lookupPresence, plus HOW it matched. `'bare'` is the weakest: the folder gave no
 * id and its office hint missed, and the slug merely happens to be used by one
 * character across the offices right now. That is good enough for "is something
 * with this slug online", but not for identity — callers must not take the
 * character's NAME (or office) from a bare match: the folder may belong to a deleted
 * office, and the one remaining character of that slug is somebody else.
 */
export function matchPresence(
  idx: ReadonlyMap<string, PresenceEntry>,
  ref: { agentId?: string | number | null; slug?: string | null; officeSlug?: string | null }
): { entry: PresenceEntry; by: 'id' | 'office' | 'bare' } | undefined {
  if (idx.size === 0) return undefined
  if (ref.agentId !== undefined && ref.agentId !== null && ref.agentId !== '') {
    const byId = idx.get(`id:${k(ref.agentId)}`)
    if (byId) return { entry: byId, by: 'id' }
  }
  const slug = k(ref.slug)
  if (!slug) return undefined
  if (ref.officeSlug) {
    const scoped = idx.get(`${k(ref.officeSlug)}/${slug}`)
    if (scoped) return { entry: scoped, by: 'office' }
  }
  const bare = idx.get(slug)
  return bare ? { entry: bare, by: 'bare' } : undefined
}
