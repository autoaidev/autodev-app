/**
 * The office lookup cache (office list / roster, ~30 s) and the main-side events
 * delta behind the shared Events feed. Run: `npm test`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LookupCache, EventsDelta } from '../src/main/officeEventsCache.ts'

test('LookupCache: serves the cached value within the TTL, reloads after it', async () => {
  let t = 0
  let loads = 0
  const c = new LookupCache<number>({ ttlMs: 30_000, now: () => t })
  const load = async (): Promise<number> => ++loads
  assert.equal(await c.get('offices', load), 1)
  t = 29_999
  assert.equal(await c.get('offices', load), 1)
  assert.equal(loads, 1, 'one request for many polls inside 30 s')
  t = 30_000
  assert.equal(await c.get('offices', load), 2)
})

test('LookupCache: maxAgeMs=0 forces a fresh load (a miss re-fetch), and refreshes the entry', async () => {
  let t = 0
  let loads = 0
  const c = new LookupCache<number>({ ttlMs: 30_000, now: () => t })
  const load = async (): Promise<number> => ++loads
  await c.get('k', load)
  t = 10
  assert.equal(await c.get('k', load, 0), 2)
  assert.equal(await c.get('k', load), 2, 'the forced load became the cached value')
})

test('LookupCache: concurrent gets share ONE in-flight load; failures are not cached', async () => {
  let loads = 0
  const c = new LookupCache<number>({ ttlMs: 30_000 })
  const slow = async (): Promise<number> => { loads++; await new Promise((r) => setTimeout(r, 5)); return 7 }
  const [a, b] = await Promise.all([c.get('k', slow), c.get('k', slow)])
  assert.deepEqual([a, b, loads], [7, 7, 1])
  await assert.rejects(c.get('bad', async () => { throw new Error('boom') }))
  assert.equal(await c.get('bad', async () => 1), 1)
})

test('LookupCache: set() primes, age() reports, invalidate() drops; bounded size', async () => {
  let t = 100
  const c = new LookupCache<number>({ ttlMs: 30_000, now: () => t, maxEntries: 2 })
  c.set('a', 1)
  t = 150
  assert.equal(c.age('a'), 50)
  assert.equal(await c.get('a', async () => 99), 1)
  c.invalidate('a')
  assert.equal(c.age('a'), Infinity)
  c.set('x', 1); c.set('y', 2); c.set('z', 3)
  assert.equal(c.age('x'), Infinity, 'oldest evicted past maxEntries')
  c.invalidate()
  assert.equal(c.age('z'), Infinity)
})

type Row = { id: string; at: number; text: string }
const sig = (r: Row): string => `${r.at}|${r.text}`
const page = (...ids: number[]): Row[] => ids.map((n) => ({ id: `e-${n}`, at: n, text: `t${n}` }))

test('EventsDelta: first call is the full page; same token → only new rows', () => {
  const d = new EventsDelta<Row>(sig)
  const r1 = d.diff('office|', null, page(3, 2, 1))
  assert.equal(r1.delta, false)
  assert.equal(r1.rows.length, 3)
  const r2 = d.diff('office|', r1.token, page(5, 4, 3, 2, 1))
  assert.equal(r2.delta, true)
  assert.deepEqual(r2.rows.map((r) => r.id), ['e-5', 'e-4'])
  const r3 = d.diff('office|', r2.token, page(5, 4, 3, 2, 1))
  assert.deepEqual(r3.rows, [], 'nothing new → empty delta (no IPC payload)')
  assert.notEqual(r3.token, r2.token)
})

test('EventsDelta: a CHANGED row (e.g. its agent name resolved) is resent', () => {
  const d = new EventsDelta<Row>(sig)
  const r1 = d.diff('f', null, page(2, 1))
  const changed = page(2, 1)
  changed[1] = { ...changed[1], text: 'renamed' }
  const r2 = d.diff('f', r1.token, changed)
  assert.deepEqual(r2.rows.map((r) => r.id), ['e-1'])
})

test('EventsDelta: a stale / foreign token gets the FULL page (correctness never depends on the delta)', () => {
  const d = new EventsDelta<Row>(sig)
  const a = d.diff('f', null, page(1))
  const b = d.diff('f', a.token, page(2, 1)) // consumer A advanced the feed
  // Consumer B still holds A's FIRST token, or a token from another feed / a reload.
  for (const tok of [a.token, 'bogus', null, undefined]) {
    const r = d.diff('f', tok, page(3, 2, 1))
    assert.equal(r.delta, false)
    assert.equal(r.rows.length, 3)
  }
  assert.ok(b.delta)
})

test('EventsDelta: feeds are independent, bounded, and reset() forgets them', () => {
  const d = new EventsDelta<Row>(sig, 2)
  const x = d.diff('x', null, page(1))
  d.diff('y', null, page(1))
  assert.equal(d.diff('x', x.token, page(1)).delta, true)
  const x2 = d.diff('x', null, page(1))
  d.diff('y', null, page(1)); d.diff('z', null, page(1)); d.diff('w', null, page(1))
  assert.equal(d.diff('x', x2.token, page(1)).delta, false, 'x was evicted (LRU, max 2 feeds)')
  const y = d.diff('y', null, page(1))
  d.reset()
  assert.equal(d.diff('y', y.token, page(1)).delta, false)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
