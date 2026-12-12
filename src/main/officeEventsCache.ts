/**
 * officeEventsCache — two small, pure helpers behind the office Events rail
 * (speed audit 2026-12-11, item 3). Unit-tested in test/officeEventsCache.test.mts.
 *
 *  • LookupCache — a TTL cache with in-flight de-duplication for the office LIST
 *    and per-office ROSTER lookups. Every events / messages poll used to resolve
 *    the office slug → id (GET /api/offices) and the agent names (GET
 *    /api/offices/<slug>/agents) from scratch: ~29 of the ~43 requests per 15 s an
 *    open office made. Ids and names barely change, so ~30 s of staleness is fine;
 *    callers re-fetch on a miss (a just-created office / character).
 *
 *  • EventsDelta — sends only NEW or CHANGED event rows across IPC. The rail used
 *    to receive the full 200-row page (~100 KB) every 4 s even when nothing
 *    happened (~1.5 MB per 15 s). The server's `after=` cursor only exists for
 *    ascending, payload-less pages, so the diff is done here in main: per feed we
 *    remember the signature of every row last sent plus an opaque token. A caller
 *    presenting the CURRENT token gets the delta; any other token (first call,
 *    renderer reload, a second consumer, a dropped response) gets the full page.
 *    Correctness therefore never depends on the delta — it is purely a saving.
 */

export class LookupCache<V> {
  private _entries = new Map<string, { at: number; value: V }>()
  private _inflight = new Map<string, { p: Promise<V>; gen: number }>()
  /** Bumped by invalidate(): a load that STARTED before an invalidation is neither
   *  joined by later callers nor cached when it lands (it may predate a write). */
  private _gen = 0
  private readonly _ttl: number
  private readonly _now: () => number
  private readonly _max: number

  constructor(opts: { ttlMs: number; now?: () => number; maxEntries?: number }) {
    this._ttl = opts.ttlMs
    this._now = opts.now ?? Date.now
    this._max = opts.maxEntries ?? 64
  }

  /**
   * The cached value when younger than `maxAgeMs` (default: the TTL), else load
   * it (one shared load per key while in flight). A failed load is not cached.
   */
  async get(key: string, load: () => Promise<V>, maxAgeMs = this._ttl): Promise<V> {
    const hit = this._entries.get(key)
    if (hit && this._now() - hit.at < Math.min(maxAgeMs, this._ttl)) return hit.value
    const pending = this._inflight.get(key)
    if (pending && pending.gen === this._gen) return pending.p
    const gen = this._gen
    const p = load().then((value) => { if (gen === this._gen) this.set(key, value); return value })
      .finally(() => { if (this._inflight.get(key)?.p === p) this._inflight.delete(key) })
    this._inflight.set(key, { p, gen })
    return p
  }

  /** Store a value fetched elsewhere (e.g. by a poll that needed it fresh anyway). */
  set(key: string, value: V): void {
    this._entries.delete(key)
    this._entries.set(key, { at: this._now(), value })
    while (this._entries.size > this._max) {
      const oldest = this._entries.keys().next().value as string
      this._entries.delete(oldest)
    }
  }

  /** Age in ms of a cached entry, or Infinity when absent. */
  age(key: string): number {
    const hit = this._entries.get(key)
    return hit ? this._now() - hit.at : Infinity
  }

  invalidate(key?: string): void {
    this._gen++
    if (key === undefined) this._entries.clear()
    else this._entries.delete(key)
  }
}

export interface DeltaResult<R> {
  /** The rows to send: everything (full) or only new/changed rows (delta). */
  rows: R[]
  /** Present on the next call to receive a delta against this response. */
  token: string
  /** true = `rows` is a delta against the caller's previous response. */
  delta: boolean
}

let tokenSeq = 0
const tokenSalt = Math.random().toString(36).slice(2, 8)

export class EventsDelta<R extends { id: string }> {
  private _feeds = new Map<string, { token: string; sigs: Map<string, string> }>()
  private readonly _sig: (r: R) => string
  private readonly _max: number

  constructor(sig: (r: R) => string, maxFeeds = 16) {
    this._sig = sig
    this._max = maxFeeds
  }

  diff(feed: string, token: string | null | undefined, rows: R[]): DeltaResult<R> {
    const prev = this._feeds.get(feed)
    const sigs = new Map<string, string>()
    for (const r of rows) sigs.set(r.id, this._sig(r))
    const delta = !!prev && !!token && token === prev.token
    const out = delta ? rows.filter((r) => prev!.sigs.get(r.id) !== sigs.get(r.id)) : rows
    const next = `${tokenSalt}-${++tokenSeq}`
    this._feeds.delete(feed)
    this._feeds.set(feed, { token: next, sigs })
    while (this._feeds.size > this._max) {
      const oldest = this._feeds.keys().next().value as string
      this._feeds.delete(oldest)
    }
    return { rows: out, token: next, delta }
  }

  /** Would `diff(feed, token, …)` answer with a delta (token is this feed's current one)? */
  has(feed: string, token: string | null | undefined): boolean {
    return !!token && this._feeds.get(feed)?.token === token
  }

  /** Forget every feed (sign-out / server change): next calls get full pages. */
  reset(): void { this._feeds.clear() }
}

/* ───────────────────────── round-3 office network helpers ───────────────────────── */

/**
 * mapPool — `fn` over `items` with at most `limit` calls in flight, results in
 * INPUT order (a settled entry per item, so one failure never hides the others).
 * The office roster sweep used to be N strictly sequential GETs (31 offices ≈ 1.9 s);
 * a pool of ~6 keeps the server load bounded while cutting the wall time ~5×.
 */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<Array<{ ok: true; value: R } | { ok: false; error: unknown }>> {
  const out: Array<{ ok: true; value: R } | { ok: false; error: unknown }> = new Array(items.length)
  let next = 0
  const lanes = Math.max(1, Math.min(Math.trunc(limit) || 1, items.length))
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++
      try { out[i] = { ok: true, value: await fn(items[i], i) } } catch (error) { out[i] = { ok: false, error } }
    }
  }
  await Promise.all(Array.from({ length: lanes }, worker))
  return out
}

/** A raw `/api/hooks/events` row as far as the head merge cares: a numeric id. */
export interface IdRow { id: number | string }
const rowId = (r: IdRow): number => Number(r.id)

/** Held rows (newest first) a FULL window must contain to count as overlapping. */
export const WINDOW_OVERLAP_ROWS = 3

/**
 * mergeNewestWindow — fold a SMALL newest-first window (`/api/hooks/events?order=desc
 * &limit=W`) into the newest-first head we already hold, refusing whenever a gap
 * would be possible.
 *
 *   • a SHORT window (fewer than W rows) is complete: the server has nothing older
 *     to give, so nothing can be missing;
 *   • a FULL window overlaps only when it contains the head's newest
 *     WINDOW_OVERLAP_ROWS held ids — so it reaches a few rows BELOW the newest id we
 *     hold, and a row committed late with an id just under it (inserted before a
 *     higher id became visible) is inside the window, not skipped forever. Merely
 *     touching the newest held id is not enough;
 *   • when the response carries an exact `total` (count of the same filter) and we
 *     know the previous one, the total may not grow by more than the rows this
 *     window added — more means rows exist we never saw (below the window) → gap;
 *   • otherwise `gap: true`, the caller re-fetches a full page.
 *
 * Hook events are append-only on the server (never updated after insert), so a row
 * id we already hold never needs re-reading; rows in the window still replace ours.
 * Result is newest-first by id, trimmed to `depth`; `trimmed` = rows fell off.
 */
export function mergeNewestWindow<R extends IdRow>(
  head: readonly R[],
  window: readonly R[],
  windowLimit: number,
  depth: number,
  totals?: { prev?: number; now?: number }
): { gap: true } | { gap: false; rows: R[]; added: number; trimmed: boolean } {
  if (!head.length) return { gap: true }
  const short = window.length < windowLimit
  if (!short) {
    const inWindow = new Set(window.map(rowId))
    const top = head.map(rowId).sort((a, b) => b - a).slice(0, WINDOW_OVERLAP_ROWS)
    if (!top.every((id) => inWindow.has(id))) return { gap: true }
  }
  const byId = new Map<number, R>()
  for (const r of head) byId.set(rowId(r), r)
  let added = 0
  for (const r of window) {
    if (!byId.has(rowId(r))) added++
    byId.set(rowId(r), r)
  }
  const tp = totals?.prev, tn = totals?.now
  if (typeof tp === 'number' && typeof tn === 'number' && Number.isFinite(tp) && Number.isFinite(tn) && tn - tp > added) return { gap: true }
  const all = [...byId.values()].sort((a, b) => rowId(b) - rowId(a))
  const trimmed = all.length > depth
  return { gap: false, rows: trimmed ? all.slice(0, depth) : all, added, trimmed }
}

/** Newest-window size for the NEXT poll: small when the feed is quiet, roomier after
 *  a burst (≈2× the rows the last poll brought + slack), so a busy feed still
 *  overlaps instead of falling back to a full page. */
export const WINDOW_MIN = 12
export const WINDOW_MAX = 50
export function nextWindowSize(lastAdded: number): number {
  return Math.max(WINDOW_MIN, Math.min(WINDOW_MAX, Math.trunc(lastAdded) * 2 + 8))
}

/**
 * sweepRosters — fetch every office's roster through a bounded pool and fold the
 * results (the pure half of PixelOfficeClient.listAgentsDetailed):
 *   • `rosters` holds ONLY offices whose fetch succeeded with a recognised shape —
 *     the hosted-office reconcile acts on nothing else;
 *   • `agents` = those rosters in office order, plus — for an office whose fetch
 *     FAILED — its last good roster when younger than `carryMs`, so one transient
 *     error doesn't flip that office's presence offline;
 *   • an error `isFatal` says is a dead session (401) is rethrown;
 *   • successful rosters are recorded into `lastGood` (when `record`).
 */
export async function sweepRosters<O extends { slug: string; name?: string }, A>(
  offices: readonly O[],
  fetchRoster: (o: O) => Promise<{ agents: A[]; wellFormed: boolean }>,
  opts: {
    pool: number
    lastGood: Map<string, { at: number; agents: A[] }>
    now: number
    carryMs: number
    /** Record successes into lastGood? Asked AFTER the fetches (e.g. still the same sign-in). */
    record?: () => boolean
    isFatal?: (e: unknown) => boolean
  }
): Promise<{ agents: A[]; rosters: Map<string, A[]>; errors: string[] }> {
  const results = await mapPool(offices, opts.pool, fetchRoster)
  const agents: A[] = []
  const rosters = new Map<string, A[]>()
  const errors: string[] = []
  const record = opts.record ? opts.record() : true
  for (let i = 0; i < offices.length; i++) {
    const o = offices[i]
    const key = String(o.slug).toLowerCase()
    const r = results[i]
    if (r.ok) {
      agents.push(...r.value.agents)
      if (r.value.wellFormed) {
        rosters.set(key, r.value.agents)
        if (record) opts.lastGood.set(key, { at: opts.now, agents: r.value.agents })
      }
      continue
    }
    if (opts.isFatal?.(r.error)) throw r.error
    errors.push(`${o.name ?? o.slug}: ${String((r.error as Error)?.message ?? r.error)}`)
    const last = opts.lastGood.get(key)
    if (last && opts.now - last.at < opts.carryMs) agents.push(...last.agents)
  }
  return { agents, rosters, errors }
}

/** `<secs>:<id>` message cursor moved `overlapS` seconds back (`:0` = from the
 *  start of that second — ids are alphanumeric, all > '0' but '0' itself). An
 *  unparsable cursor is returned unchanged. */
export function backOffCursor(cursor: string, overlapS: number): string {
  const m = /^(\d+):/.exec(cursor)
  if (!m) return cursor
  return `${Math.max(0, Number(m[1]) - overlapS)}:0`
}
/** The later of two `<secs>:<id>` cursors (null-safe). */
export function newestCursor(a: string | null, b: string | null): string | null {
  if (!a) return b
  if (!b) return a
  const [sa, ia] = [Number(a.split(':')[0]), a.slice(a.indexOf(':') + 1)]
  const [sb, ib] = [Number(b.split(':')[0]), b.slice(b.indexOf(':') + 1)]
  return sa > sb || (sa === sb && ia >= ib) ? a : b
}

/** A message row's replay cursor `<createdAt unix secs>:<id>` — the server's own
 *  encoding (MessageRangeQuery::encodeCursor; createdAt is second-precision ISO). */
export function messageCursor(m: { id?: unknown; createdAt?: unknown } | null | undefined): string | null {
  const id = m?.id == null ? '' : String(m.id)
  const ms = typeof m?.createdAt === 'string' ? Date.parse(m.createdAt) : NaN
  if (!id || !Number.isFinite(ms)) return null
  return `${Math.floor(ms / 1000)}:${id}`
}

/**
 * fetchRoomMessages — the Room's message rows for one poll (the pure half of
 * PixelOfficeClient.roomFeed). The office replay route pages ASCENDING from its
 * cursor, and with NO cursor from the START of the office's history
 * (MessageRangeQuery::ascendingPage, no lower bound) — so a first load must never
 * page from null: on a busy office that is the oldest ≤2000 rows, then a crawl.
 *   • after = null (Room opened, renderer reload, evicted room, legacy retry): SEED
 *     from each character's NEWEST rows (`/api/messages?agentId=…`, newest 50,
 *     works on every server) and return the newest seeded row's cursor, backed off
 *     by the seed's own duration (whole seconds, rounded up): the characters are
 *     fetched one batch after another, so a row created for an EARLY-fetched
 *     character after its fetch can be up to that long older than the newest seeded
 *     row. Every such row has secs ≥ newest − ceil(duration) (the newest row was
 *     created before the seed ended), so the next poll — which also backs off
 *     `overlapS` for late commits — reads it. Durations are client-measured, the
 *     anchor is the server's own timestamp: clock skew cannot open a gap.
 *     A seed with a failed character keeps the cursor null so the next poll seeds
 *     again. When the seed found NOTHING (empty office; a shared-office member —
 *     `/api/messages` only covers offices the user owns; no character ids because
 *     the roster lookup failed) the replay route is read from `from` = now −
 *     `recentWindowS` (client clock; the server takes created_at ≥ from), never
 *     from null — that is the start of history. A window with no rows keeps the
 *     cursor null (re-seed next poll).
 *   • after = cursor: up to `maxPages` ascending pages after `backOffCursor(after)`.
 *   • the replay route missing (older server, `isMissingRoute`): `legacy.block()`,
 *     and while blocked every poll is a seed with cursor null (the old behaviour).
 * Rows come back raw (server shape); errors `isFatal` says are a dead session throw.
 */
export async function fetchRoomMessages(o: {
  after: string | null
  agentIds: readonly string[]
  pool: number
  overlapS: number
  maxPages: number
  /** Seconds before "now" an EMPTY seed reads the replay route from (default 3600). */
  recentWindowS?: number
  /** Client clock in ms (tests): seed duration + the empty-seed window. */
  now?: () => number
  getNewest: (agentId: string) => Promise<any>
  /** One ascending replay page strictly after `cursor`; `fromIso` = created_at lower bound. */
  getReplayPage: (cursor: string | null, fromIso: string | null) => Promise<any>
  legacy: { blocked: () => boolean; block: () => void }
  isFatal: (e: unknown) => boolean
  isMissingRoute: (e: unknown) => boolean
}): Promise<{ raw: any[]; after: string | null }> {
  const seed = async (): Promise<{ raw: any[]; after: string | null; failed: boolean }> => {
    const res = await mapPool(o.agentIds, o.pool, (id) => o.getNewest(id))
    const raw: any[] = []
    let after: string | null = null
    let failed = false
    for (const r of res) {
      if (!r.ok) { if (o.isFatal(r.error)) throw r.error; failed = true; continue }
      for (const m of (Array.isArray(r.value?.data) ? r.value.data : [])) { raw.push(m); after = newestCursor(after, messageCursor(m)) }
    }
    return { raw, after, failed }
  }
  const now = o.now ?? Date.now
  if (o.legacy.blocked()) return { raw: (await seed()).raw, after: null }
  let seeded: any[] = []
  let fromIso: string | null = null
  if (!o.after) {
    const t0 = now()
    const s = await seed()
    const tookS = Math.ceil(Math.max(0, now() - t0) / 1000)
    if (s.failed) return { raw: s.raw, after: null }
    if (s.after) return { raw: s.raw, after: tookS > 0 ? backOffCursor(s.after, tookS) : s.after }
    seeded = s.raw
    fromIso = new Date(now() - Math.max(0, o.recentWindowS ?? 3600) * 1000).toISOString()
  }
  const kept = o.after || null
  let cursor = kept ? backOffCursor(kept, o.overlapS) : null
  const raw: any[] = [...seeded]
  try {
    for (let page = 0; page < o.maxPages; page++) {
      const p = await o.getReplayPage(cursor, fromIso)
      for (const m of (Array.isArray(p?.data) ? p.data : [])) raw.push(m)
      if (typeof p?.nextAfter === 'string' && p.nextAfter) cursor = p.nextAfter
      if (!p?.hasMore) break
    }
  } catch (e) {
    if (o.isFatal(e) || !o.isMissingRoute(e)) throw e
    o.legacy.block()
    return { raw: (await seed()).raw, after: null }
  }
  // Hand back the newest row's cursor (never the backed-off one).
  return { raw, after: newestCursor(cursor, kept) }
}

/**
 * HeadLru — the bounded cache of hook-event heads (oldest-refreshed evicted first).
 * `set(k, v, false)` only REFRESHES an entry already held and never inserts: a
 * one-off read (the Room's per-character 120-row heads on a full load — one per
 * character, so an office with more characters than `cap` would otherwise evict
 * every office-wide / Events-rail head) can reuse and update the cache without
 * displacing what the live polls depend on.
 */
export class HeadLru<V> {
  private readonly _m = new Map<string, V>()
  private readonly _cap: number
  constructor(cap: number) { this._cap = Math.max(1, Math.trunc(cap)) }
  get(k: string): V | undefined { return this._m.get(k) }
  has(k: string): boolean { return this._m.has(k) }
  set(k: string, v: V, insert = true): void {
    if (!insert && !this._m.has(k)) return
    this._m.delete(k)
    this._m.set(k, v)
    while (this._m.size > this._cap) this._m.delete(this._m.keys().next().value as string)
  }
  clear(): void { this._m.clear() }
  get size(): number { return this._m.size }
  keys(): string[] { return [...this._m.keys()] }
}
