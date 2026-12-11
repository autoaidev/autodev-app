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

/**
 * mergeNewestWindow — fold a SMALL newest-first window (`/api/hooks/events?order=desc
 * &limit=W`) into the newest-first head we already hold, refusing whenever a gap
 * would be possible.
 *
 *   • the window OVERLAPS the head when it reaches down to (or past) the newest id
 *     we hold, or when it came back SHORT (fewer than W rows = the server has nothing
 *     older to give, so nothing can be missing);
 *   • otherwise EVERY row in it is new and rows between it and our head may exist
 *     that we never saw → `gap: true`, the caller re-fetches a full page.
 *
 * Hook events are append-only on the server (never updated after insert), so a row
 * id we already hold never needs re-reading; rows in the window still replace ours.
 * Result is newest-first by id, trimmed to `depth`; `trimmed` = rows fell off.
 */
export function mergeNewestWindow<R extends IdRow>(
  head: readonly R[],
  window: readonly R[],
  windowLimit: number,
  depth: number
): { gap: true } | { gap: false; rows: R[]; added: number; trimmed: boolean } {
  if (!head.length) return { gap: true }
  const knownMax = head.reduce((m, r) => Math.max(m, rowId(r)), -Infinity)
  const short = window.length < windowLimit
  const overlaps = short || window.some((r) => rowId(r) <= knownMax)
  if (!overlaps) return { gap: true }
  const byId = new Map<number, R>()
  for (const r of head) byId.set(rowId(r), r)
  let added = 0
  for (const r of window) {
    if (!byId.has(rowId(r))) added++
    byId.set(rowId(r), r)
  }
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
