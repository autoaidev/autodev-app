/**
 * roomMerge — the BOUNDED, identity-preserving merge behind the office Room feed
 * (round-3 speed audit, item 5). Same rules as eventsMerge:
 *   1. IDENTITY — a poll that adds/changes nothing returns the SAME array, and an
 *      unchanged row keeps its object, so React (and memoised rows) bail out.
 *   2. CAP — at most `cap` rows, newest kept (the Room used to grow without bound:
 *      up to ~20k DOM nodes on a busy office).
 *   3. ECHOES — a steer's optimistic `local-*` echo is dropped once the server's own
 *      copy of that message arrives (or after ECHO_TTL_MS), instead of lingering as a
 *      duplicate (the per-character poll used to replace the whole transcript).
 * Pure (no React/DOM) — unit-tested in test/roomMerge.test.mts.
 */
import type { ChatMessage } from './officeTypes'

/** One Room row: a chat message tagged with its source character's office id. */
export interface RoomRow {
  /** `${agentId}|${msg.id}` — unique across the office. */
  key: string
  agentId: string
  msg: ChatMessage
}

/** Rows kept in the Room (newest). */
export const ROOM_MAX_ROWS = 1000
/** An optimistic echo the server never confirmed disappears after this long. */
export const ECHO_TTL_MS = 30_000
/** A server user-row confirms an echo only if their times are this close (so sending
 *  the same text twice doesn't let an OLD copy swallow the new echo). */
export const ECHO_MATCH_MS = 60_000

export function atMs(at?: string | number): number {
  if (at == null) return 0
  const n = typeof at === 'number' ? at : Date.parse(at)
  return Number.isFinite(n) ? n : 0
}

const sameMsg = (a: ChatMessage, b: ChatMessage): boolean =>
  a.id === b.id && a.text === b.text && a.role === b.role && a.kind === b.kind && a.author === b.author && atMs(a.at) === atMs(b.at) && a.deliveredAt === b.deliveredAt

const byTime = (a: RoomRow, b: RoomRow): number => atMs(a.msg.at) - atMs(b.msg.at) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)

/**
 * Upsert `incoming` into `prev` (oldest → newest), keep the newest `cap`. Returns
 * `prev` itself when nothing changed.
 */
export function mergeRoom(prev: RoomRow[], incoming: readonly RoomRow[], cap = ROOM_MAX_ROWS): RoomRow[] {
  if (!incoming.length && prev.length <= cap) return prev
  const byKey = new Map<string, RoomRow>()
  for (const r of prev) byKey.set(r.key, r)
  let changed = false
  for (const r of incoming) {
    const cur = byKey.get(r.key)
    if (cur && sameMsg(cur.msg, r.msg)) continue
    byKey.set(r.key, r)
    changed = true
  }
  if (!changed && prev.length <= cap) return prev
  const all = changed ? [...byKey.values()].sort(byTime) : prev
  return all.length > cap ? all.slice(all.length - cap) : all
}

/** Is `r` a steer's optimistic local echo? */
export const isEcho = (r: RoomRow): boolean => r.msg.id.startsWith('local-')

/**
 * Drop optimistic echoes the server has confirmed — a user-role row for the same
 * character with the same text, within ECHO_MATCH_MS of the echo, either in
 * `incoming` or already held in `rows` (a poll can land the server copy before the
 * steer call returns and the echo is inserted) — or that are older than `ttlMs`.
 * Returns `rows` itself when nothing was dropped.
 */
export function reconcileEchoes(rows: RoomRow[], incoming: readonly RoomRow[], now: number, ttlMs = ECHO_TTL_MS): RoomRow[] {
  if (!rows.some(isEcho)) return rows
  const server = new Map<string, number[]>()
  for (const r of [...incoming, ...rows]) {
    if (isEcho(r) || r.msg.role !== 'user') continue
    const k = `${r.agentId}|${r.msg.text.trim()}`
    const list = server.get(k)
    if (list) list.push(atMs(r.msg.at))
    else server.set(k, [atMs(r.msg.at)])
  }
  const confirmed = (r: RoomRow): boolean =>
    (server.get(`${r.agentId}|${r.msg.text.trim()}`) ?? []).some((t) => Math.abs(t - atMs(r.msg.at)) <= ECHO_MATCH_MS)
  const kept = rows.filter((r) => !isEcho(r) || (!confirmed(r) && now - atMs(r.msg.at) < ttlMs))
  return kept.length === rows.length ? rows : kept
}

/**
 * The rows a Room renders: only the room's characters (`slugById`: office agent id →
 * its slug, the ref OfficeRoom keys avatars by), with consecutive identical bubbles
 * from the same character collapsed (grok/opencode resend cumulative narration
 * snapshots — the per-character chat collapses them the same way). Entries are
 * cached per row so an unchanged row keeps its entry object across recomputes.
 */
export interface RoomEntryLike { key: string; ref: string; msg: ChatMessage }
const entryCache = new WeakMap<RoomRow, RoomEntryLike>()
export function roomEntries(rows: readonly RoomRow[], slugById: ReadonlyMap<string, string>): RoomEntryLike[] {
  const out: RoomEntryLike[] = []
  const lastByAgent = new Map<string, ChatMessage>()
  for (const r of rows) {
    const slug = slugById.get(r.agentId)
    if (!slug) continue
    const prev = lastByAgent.get(r.agentId)
    lastByAgent.set(r.agentId, r.msg)
    if (prev && prev.role === r.msg.role && prev.text === r.msg.text) continue
    let e = entryCache.get(r)
    if (!e || e.ref !== slug) {
      e = { key: `${slug}|${r.msg.id}`, ref: slug, msg: r.msg }
      entryCache.set(r, e)
    }
    out.push(e)
  }
  return out
}
