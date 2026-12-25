/**
 * Round-3 office network: the shared roster sweep (single-flight + TTL + bounded
 * parallelism + partial failure) and the newest-window hook-events head merge.
 * Run: `npm test`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  LookupCache, HeadLru, mapPool, sweepRosters, mergeNewestWindow, nextWindowSize, WINDOW_MIN, WINDOW_MAX, WINDOW_OVERLAP_ROWS
} from '../src/main/officeEventsCache.ts'

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))

test('mapPool: keeps input order, never exceeds the limit, isolates failures', async () => {
  let inFlight = 0
  let peak = 0
  const items = Array.from({ length: 31 }, (_, i) => i)
  const res = await mapPool(items, 6, async (i) => {
    inFlight++
    peak = Math.max(peak, inFlight)
    await tick(1 + (i % 3))
    inFlight--
    if (i === 7) throw new Error('boom')
    return i * 10
  })
  assert.equal(peak, 6, 'six in flight at most (and the pool is actually used)')
  assert.equal(res.length, 31)
  assert.deepEqual(res[3], { ok: true, value: 30 })
  assert.equal(res[7].ok, false)
  assert.equal(res.filter((r) => r.ok).length, 30)
})

test('mapPool: empty input and a limit above the item count', async () => {
  assert.deepEqual(await mapPool([], 6, async () => 1), [])
  const r = await mapPool([1, 2], 50, async (x) => x)
  assert.deepEqual(r.map((x) => (x.ok ? x.value : null)), [1, 2])
})

test('sweepRosters: a failed roster is NOT in rosters (reconcile-safe) but presence carries the last good one', async () => {
  const offices = [{ slug: 'A', name: 'A' }, { slug: 'b', name: 'B' }, { slug: 'c', name: 'C' }]
  const lastGood = new Map<string, { at: number; agents: string[] }>()
  // First sweep: all good.
  const ok = await sweepRosters(offices, async (o) => ({ agents: [`${o.slug}1`], wellFormed: true }), { pool: 6, lastGood, now: 1000, carryMs: 60_000 })
  assert.deepEqual(ok.agents, ['A1', 'b1', 'c1'])
  assert.deepEqual([...ok.rosters.keys()], ['a', 'b', 'c'], 'keys lower-cased')
  // Second sweep: office b fails, c returns a malformed shape.
  const part = await sweepRosters(offices, async (o) => {
    if (o.slug === 'b') throw new Error('/api/offices/b/agents → 500')
    if (o.slug === 'c') return { agents: [], wellFormed: false }
    return { agents: [`${o.slug}2`], wellFormed: true }
  }, { pool: 6, lastGood, now: 5000, carryMs: 60_000 })
  assert.deepEqual([...part.rosters.keys()], ['a'], 'only the successful, well-formed roster may drive the hosted reconcile')
  assert.deepEqual(part.agents, ['A2', 'b1'], 'b keeps its last good agents for presence; c (malformed, empty) adds none')
  assert.equal(part.errors.length, 1)
  assert.match(part.errors[0], /^B: /)
})

test('sweepRosters: the carried roster expires, a fatal (401) error is rethrown, record() gates lastGood', async () => {
  const offices = [{ slug: 'a', name: 'A' }]
  const lastGood = new Map([['a', { at: 0, agents: ['old'] }]])
  const stale = await sweepRosters(offices, async () => { throw new Error('timeout') }, { pool: 2, lastGood, now: 61_000, carryMs: 60_000 })
  assert.deepEqual(stale.agents, [], 'older than carryMs → not carried')
  await assert.rejects(
    sweepRosters(offices, async () => { throw new Error('Session expired — reconnect.') }, {
      pool: 2, lastGood, now: 1, carryMs: 60_000, isFatal: (e) => String((e as Error).message).includes('expired')
    }),
    /expired/
  )
  const lg = new Map<string, { at: number; agents: string[] }>()
  await sweepRosters(offices, async () => ({ agents: ['x'], wellFormed: true }), { pool: 2, lastGood: lg, now: 1, carryMs: 1, record: () => false })
  assert.equal(lg.size, 0, 'a sweep that finished after a sign-out records nothing')
})

test('shared sweep: concurrent callers join ONE in-flight sweep; a recent one is reused within maxAge; 0 forces', async () => {
  let t = 0
  let sweeps = 0
  let rosterGets = 0
  let peak = 0
  let inFlight = 0
  const cache = new LookupCache<{ agents: string[] }>({ ttlMs: 15_000, now: () => t })
  const offices = Array.from({ length: 31 }, (_, i) => ({ slug: `o${i}`, name: `O${i}` }))
  const sweep = async (): Promise<{ agents: string[] }> => {
    sweeps++
    const r = await sweepRosters(offices, async (o) => {
      rosterGets++
      inFlight++
      peak = Math.max(peak, inFlight)
      await tick(1)
      inFlight--
      return { agents: [o.slug], wellFormed: true }
    }, { pool: 6, lastGood: new Map(), now: t, carryMs: 60_000 })
    return { agents: r.agents }
  }
  // Boot: main presence + renderer list + a focus refresh all at once.
  const [a, b, c] = await Promise.all([cache.get('sweep', sweep, 7000), cache.get('sweep', sweep, 7000), cache.get('sweep', sweep, 7000)])
  assert.equal(sweeps, 1, 'three concurrent callers → one sweep')
  assert.equal(rosterGets, 31)
  assert.equal(peak, 6, 'rosters fetched six at a time')
  assert.equal(a, b)
  assert.equal(b, c)
  assert.equal(a.agents.length, 31)
  t = 6_999
  await cache.get('sweep', sweep, 7000)
  assert.equal(sweeps, 1, 'the renderer poll reuses the presence sweep made <7 s ago')
  t = 7_000
  await cache.get('sweep', sweep, 7000)
  assert.equal(sweeps, 2, 'older than the caller’s maxAge → a new sweep')
  await cache.get('sweep', sweep, 0)
  assert.equal(sweeps, 3, 'a manual refresh (maxAge 0) always sweeps')
})

test('shared sweep: a failed sweep is not cached (the next caller retries)', async () => {
  const cache = new LookupCache<number>({ ttlMs: 15_000 })
  let n = 0
  await assert.rejects(cache.get('sweep', async () => { n++; throw new Error('offline') }, 7000))
  assert.equal(await cache.get('sweep', async () => ++n, 7000), 2)
})

/* ── newest-window hook head ───────────────────────────────────────────────── */

const rows = (...ids: number[]): Array<{ id: number; v?: string }> => ids.map((id) => ({ id }))

test('mergeNewestWindow: an overlapping window adds only the new rows, newest-first, trimmed to depth', () => {
  const head = rows(10, 9, 8, 7, 6)
  const m = mergeNewestWindow(head, rows(13, 12, 11, 10, 9, 8), 6, 6)
  assert.equal(m.gap, false)
  if (m.gap) return
  assert.deepEqual(m.rows.map((r) => r.id), [13, 12, 11, 10, 9, 8])
  assert.equal(m.added, 3)
  assert.equal(m.trimmed, true)
  assert.equal(m.rows[4].id, 9)
})

test('mergeNewestWindow: a FULL window with every row new is a possible gap → full page', () => {
  const m = mergeNewestWindow(rows(10, 9), rows(16, 15, 14, 13), 4, 200)
  assert.equal(m.gap, true)
})

test('mergeNewestWindow: a SHORT window is complete even if all-new (nothing older exists to miss)', () => {
  const m = mergeNewestWindow(rows(10, 9), rows(12, 11), 4, 200)
  assert.equal(m.gap, false)
  if (!m.gap) assert.deepEqual(m.rows.map((r) => r.id), [12, 11, 10, 9])
})

test('mergeNewestWindow: an empty head always asks for a full page; a quiet poll adds nothing', () => {
  assert.equal(mergeNewestWindow([], rows(3, 2, 1), 3, 200).gap, true)
  const m = mergeNewestWindow(rows(3, 2, 1), rows(3, 2, 1), 3, 200, { prev: 3, now: 3 })
  assert.equal(m.gap, false)
  if (!m.gap) { assert.equal(m.added, 0); assert.equal(m.trimmed, false) }
})

test('mergeNewestWindow: a late-committed lower id inside the window is picked up (union by id)', () => {
  // We saw 12 and 10; 11 committed after 12 was read.
  const m = mergeNewestWindow(rows(12, 10, 9), rows(13, 12, 11, 10, 9), 5, 200)
  assert.equal(m.gap, false)
  if (!m.gap) { assert.deepEqual(m.rows.map((r) => r.id), [13, 12, 11, 10, 9]); assert.equal(m.added, 2) }
})

test('mergeNewestWindow: a FULL window that only TOUCHES the newest held id is a gap (a late row just below it could be skipped)', () => {
  // Held 12 (and 10, 9); 11 committed late. A window [14, 13, 12] reaches 12 only —
  // the old "any id <= knownMax" rule accepted it and 11 was never read again.
  assert.equal(mergeNewestWindow(rows(12, 10, 9), rows(14, 13, 12), 3, 200).gap, true)
  // Reaching the head's newest WINDOW_OVERLAP_ROWS held ids is enough — 11 is inside.
  const m = mergeNewestWindow(rows(12, 10, 9), rows(14, 13, 12, 11, 10, 9), 6, 200)
  assert.equal(m.gap, false)
  if (!m.gap) assert.deepEqual(m.rows.map((r) => r.id), [14, 13, 12, 11, 10, 9])
  // A held id missing INSIDE the window's range is also a gap (inconsistent page).
  assert.equal(mergeNewestWindow(rows(12, 10, 9), rows(13, 12, 11, 9, 8), 5, 200).gap, true)
  // A tiny head: all of it must be in the window.
  assert.equal(mergeNewestWindow(rows(5), rows(7, 6, 5), 3, 200).gap, false)
})

test('mergeNewestWindow: the exact total may not grow by more than the rows the window added', () => {
  const head = rows(12, 11, 10, 9)
  // 2 new rows in the window, total +2 → consistent.
  assert.equal(mergeNewestWindow(head, rows(14, 13, 12, 11, 10), 5, 200, { prev: 50, now: 52 }).gap, false)
  // total +3 but only 2 new ids seen → a row exists below the window → full page.
  assert.equal(mergeNewestWindow(head, rows(14, 13, 12, 11, 10), 5, 200, { prev: 50, now: 53 }).gap, true)
  // A short window is complete by itself, but a total jump still means a miss.
  assert.equal(mergeNewestWindow(head, rows(13, 12, 11), 5, 200, { prev: 50, now: 52 }).gap, true)
  // Prune shrinking the total, or no totals at all, never forces a full page.
  assert.equal(mergeNewestWindow(head, rows(13, 12, 11, 10), 5, 200, { prev: 50, now: 40 }).gap, false)
  assert.equal(mergeNewestWindow(head, rows(13, 12, 11, 10), 5, 200).gap, false)
})

test('mergeNewestWindow: string ids from the API compare numerically', () => {
  const m = mergeNewestWindow([{ id: '100' }, { id: '99' }], [{ id: '101' }, { id: '100' }, { id: '99' }], 3, 200)
  assert.equal(m.gap, false)
  if (!m.gap) assert.deepEqual(m.rows.map((r) => r.id), ['101', '100', '99'])
})

test('nextWindowSize: small when quiet, grows with a burst, bounded', () => {
  assert.equal(nextWindowSize(0), WINDOW_MIN)
  assert.equal(nextWindowSize(10), 28)
  assert.equal(nextWindowSize(1000), WINDOW_MAX)
  // A burst of k new rows is always covered by the next window, with room left for
  // the WINDOW_OVERLAP_ROWS held rows a full window must also contain.
  for (let k = 0; k < 20; k++) assert.ok(nextWindowSize(k) >= k + WINDOW_OVERLAP_ROWS)
})

test('LookupCache: an invalidation during a load is neither joined nor cached (it may predate a write)', async () => {
  const c = new LookupCache<string>({ ttlMs: 15_000 })
  let release!: (v: string) => void
  const slow = c.get('sweep', () => new Promise<string>((r) => { release = r }))
  c.invalidate() // e.g. a character was deleted while the sweep was running
  let fresh = 0
  const after = c.get('sweep', async () => { fresh++; return 'post-write' })
  release('pre-write')
  assert.equal(await slow, 'pre-write', 'the original caller still gets its answer')
  assert.equal(await after, 'post-write', 'a caller after the invalidation does NOT join the stale load')
  assert.equal(fresh, 1)
  assert.equal(await c.get('sweep', async () => 'x'), 'post-write', 'only the post-write value was cached')
})

test('Room message cursor: backed off so same-second / late-committed rows are re-read; newest kept', async () => {
  const { backOffCursor, newestCursor } = await import('../src/main/officeEventsCache.ts')
  assert.equal(backOffCursor('1765400000:qZx', 10), '1765399990:0')
  assert.equal(backOffCursor('5:abc', 10), '0:0')
  assert.equal(backOffCursor('garbage', 10), 'garbage')
  assert.equal(newestCursor('1765399990:0', '1765400000:qZx'), '1765400000:qZx', 'an empty backed-off page keeps the old cursor')
  assert.equal(newestCursor('1765400003:a', '1765400000:qZx'), '1765400003:a')
  assert.equal(newestCursor(null, '5:a'), '5:a')
  assert.equal(newestCursor('5:a', null), '5:a')
})

test('HeadLru: a Room full load over 40 characters (insert=false) never evicts the live office-wide heads', () => {
  const c = new HeadLru<string>(16)
  c.set('hooks:1|', 'office-wide')       // Room / Events rail office head
  c.set('hooks:1|a7', 'events-rail-a7')  // a character the Events rail is polling
  for (let i = 0; i < 40; i++) c.set(`hooks:1|a${i}`, `room-${i}`, false)
  assert.equal(c.get('hooks:1|'), 'office-wide')
  assert.equal(c.get('hooks:1|a7'), 'room-7', 'a held head is still refreshed by the one-off read')
  assert.equal(c.size, 2, 'nothing inserted')
  // Normal inserts stay bounded, oldest-refreshed first out.
  for (let i = 0; i < 20; i++) c.set(`k${i}`, String(i))
  assert.equal(c.size, 16)
  assert.equal(c.has('hooks:1|'), false)
  assert.equal(c.get('k19'), '19')
  c.set('k4', 'again') // refresh moves it to the newest end
  c.set('k-new', 'x')
  assert.equal(c.has('k4'), true)
  assert.equal(c.has('k5'), false)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
