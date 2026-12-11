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
  private _inflight = new Map<string, Promise<V>>()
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
    if (pending) return pending
    const p = load().then((value) => { this.set(key, value); return value })
      .finally(() => { this._inflight.delete(key) })
    this._inflight.set(key, p)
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

  /** Forget every feed (sign-out / server change): next calls get full pages. */
  reset(): void { this._feeds.clear() }
}
