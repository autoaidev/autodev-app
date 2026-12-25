/**
 * Review fix: the Room's first load must show the NEWEST office messages. The office
 * replay route (pixel-office HookEventController::replayMessages →
 * MessageRangeQuery::ascendingPage) pages ASCENDING by (created_at secs, id), strictly
 * after the cursor, and with NO cursor from the start of history; `from=<ISO>` is a
 * created_at ≥ lower bound (HookEventRangeQuery::parseFrom → MessageRangeQuery::baseQuery).
 * The fake server below implements exactly that, plus MessageController::index
 * (newest 50 by agent, only for offices the caller OWNS — empty for a shared member).
 * Run: `npm test`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchRoomMessages, messageCursor } from '../src/main/officeEventsCache.ts'

type Msg = { id: string; agentId: string | null; text: string; type: string; createdAt: string; secs: number }
const iso = (secs: number): string => new Date(secs * 1000).toISOString().replace('.000Z', '+00:00')
const cmp = (a: Msg, b: Msg): number => a.secs - b.secs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

function fakeServer(opts: { replayRoute?: boolean; owner?: boolean } = {}) {
  const msgs: Msg[] = []
  let seq = 0
  const calls: string[] = []
  const add = (agentId: string | null, secs: number): Msg => {
    // random-ish ids (MessageRangeQuery: "a Message id is a random 16-char string")
    const id = ((seq++ * 7919) % 100000).toString(36).padStart(6, 'q') + 'x' + seq
    const m = { id, agentId, text: `t${seq}`, type: 'assistant', createdAt: iso(secs), secs }
    msgs.push(m)
    return m
  }
  const api = (m: Msg) => ({ id: m.id, agentId: m.agentId, text: m.text, type: m.type, metadata: null, createdAt: m.createdAt })
  /** MessageRangeQuery::ascendingPage — decodeCursor("<secs>:<id>"), strictly after, asc. */
  const replay = async (cursor: string | null, from: string | null = null, limit = 500) => {
    calls.push('replay ' + (cursor ?? 'null') + (from ? ' from=' + from : ''))
    if (opts.replayRoute === false) throw new Error('/api/offices/1/replay/messages?limit=500 → 404')
    let c: [number, string] | null = null
    if (cursor && cursor.includes(':')) { const [s, id] = [cursor.slice(0, cursor.indexOf(':')), cursor.slice(cursor.indexOf(':') + 1)]; if (id !== '' && /^\d+$/.test(s)) c = [Number(s), id] }
    const fromMs = from ? Date.parse(from) : NaN
    const sorted = [...msgs].sort(cmp).filter((m) => !Number.isFinite(fromMs) || m.secs * 1000 >= fromMs)
    const after = c ? sorted.filter((m) => m.secs > c![0] || (m.secs === c![0] && m.id > c![1])) : sorted
    const rows = after.slice(0, limit)
    const last = rows[rows.length - 1]
    return { success: true, data: rows.map(api), nextAfter: last ? `${last.secs}:${last.id}` : null, hasMore: after.length > rows.length }
  }
  /** MessageController::index — newest 50 for that agent. */
  const newest = async (agentId: string) => {
    calls.push('newest ' + agentId)
    if (opts.owner === false) return { success: true, data: [] } // whereIn(office_id, userOfficeIds)
    return { success: true, data: msgs.filter((m) => m.agentId === agentId).sort((a, b) => cmp(b, a)).slice(0, 50).map(api) }
  }
  return { msgs, add, replay, newest, calls }
}

function client(s: ReturnType<typeof fakeServer>, agentIds: string[], clockMs = 1_800_000_000_000) {
  let legacyUntil = 0
  let now = 0
  const poll = (after: string | null) => fetchRoomMessages({
    after, agentIds, pool: 4, overlapS: 10, maxPages: 4,
    now: () => clockMs,
    getNewest: (id) => s.newest(id),
    getReplayPage: (c, f) => s.replay(c, f),
    legacy: { blocked: () => now < legacyUntil, block: () => { legacyUntil = now + 300 } },
    isFatal: (e) => String((e as Error)?.message).includes('expired'),
    isMissingRoute: (e) => / → 404$/.test(String((e as Error)?.message ?? ''))
  })
  return { poll, advance: (s: number) => { now += s } }
}

test('messageCursor: the server encoding "<createdAt secs>:<id>"', () => {
  assert.equal(messageCursor({ id: 'abc', createdAt: '2026-12-12T01:00:05+00:00' }), `${Date.UTC(2026, 11, 12, 1, 0, 5) / 1000}:abc`)
  assert.equal(messageCursor({ id: 'abc' }), null)
  assert.equal(messageCursor(null), null)
})

test('fetchRoomMessages: a 3000-message office seeds from the NEWEST rows, then polls forward without gaps', async () => {
  const s = fakeServer()
  const T0 = 1_800_000_000
  for (let i = 0; i < 3000; i++) s.add(['a1', 'a2', 'a3'][i % 3], T0 + Math.floor(i / 2)) // 2 msgs/sec, same-second ties
  const c = client(s, ['a1', 'a2', 'a3'])
  const first = await c.poll(null)
  assert.ok(!s.calls.some((x) => x === 'replay null'), 'never pages the replay route from null (= oldest rows)')
  const newestIds = new Set([...s.msgs].sort(cmp).slice(-150).map((m) => m.id))
  assert.equal(first.raw.length, 150, '50 newest per character')
  assert.ok(first.raw.every((m) => newestIds.has(m.id)), 'first load = the office\'s newest rows')
  const newest = [...s.msgs].sort(cmp).at(-1)!
  assert.equal(first.after, `${newest.secs}:${newest.id}`)
  // New rows arrive — including one committed late with an OLDER second / smaller id.
  const late = s.add('a2', newest.secs - 3)
  const n1 = s.add('a1', newest.secs + 1)
  const n2 = s.add(null, newest.secs + 2) // office-level row (dropped by the caller, still paged)
  const second = await c.poll(first.after)
  const got = new Set(second.raw.map((m) => m.id))
  assert.ok(got.has(late.id) && got.has(n1.id) && got.has(n2.id), 'forward poll (backed off) has every new row')
  assert.ok(second.raw.length < 40, 'forward poll reads only the overlap window, not history')
  assert.equal(second.after, `${n2.secs}:${n2.id}`)
  const third = await c.poll(second.after)
  const bad = third.raw.filter((m) => Date.parse(m.createdAt) / 1000 < n2.secs - 10)
  assert.deepEqual(bad, [], 'still only the overlap')
})

test('fetchRoomMessages: an empty office reads the replay route from now − 1 h (never from the start), then seeds once rows exist', async () => {
  const s = fakeServer()
  const c = client(s, ['a1'])
  const r0 = await c.poll(null)
  assert.deepEqual(r0, { raw: [], after: null })
  assert.ok(!s.calls.includes('replay null'), 'never pages from the start of history')
  assert.ok(s.calls.includes('replay null from=' + new Date(1_800_000_000_000 - 3600_000).toISOString()))
  const m = s.add('a1', 1_800_000_100)
  const r1 = await c.poll(null)
  assert.deepEqual(r1.raw.map((x) => x.id), [m.id])
  assert.equal(r1.after, `${m.secs}:${m.id}`)
})

test('fetchRoomMessages: a failed character keeps the cursor null so the next poll re-seeds; a dead session throws', async () => {
  const s = fakeServer()
  s.add('a1', 1_800_000_000); s.add('a2', 1_800_000_001)
  let fail: Error | null = new Error('/api/messages?agentId=a2 → 500')
  const r = await fetchRoomMessages({
    after: null, agentIds: ['a1', 'a2'], pool: 2, overlapS: 10, maxPages: 4,
    getNewest: async (id) => { if (id === 'a2' && fail) throw fail; return s.newest(id) },
    getReplayPage: (cur) => s.replay(cur),
    legacy: { blocked: () => false, block: () => {} },
    isFatal: (e) => String((e as Error)?.message).includes('expired'),
    isMissingRoute: () => false
  })
  assert.equal(r.raw.length, 1)
  assert.equal(r.after, null)
  fail = new Error('Session expired — reconnect.')
  await assert.rejects(fetchRoomMessages({
    after: null, agentIds: ['a1', 'a2'], pool: 2, overlapS: 10, maxPages: 4,
    getNewest: async (id) => { if (id === 'a2' && fail) throw fail; return s.newest(id) },
    getReplayPage: (cur) => s.replay(cur),
    legacy: { blocked: () => false, block: () => {} },
    isFatal: (e) => String((e as Error)?.message).includes('expired'),
    isMissingRoute: () => false
  }), /expired/)
})

test('fetchRoomMessages: legacy server (no replay route) → per-character newest with cursor null, retried after the block', async () => {
  const s = fakeServer({ replayRoute: false })
  for (let i = 0; i < 120; i++) s.add('a1', 1_800_000_000 + i)
  const c = client(s, ['a1'])
  const r0 = await c.poll(null) // seed (works on every server)
  assert.equal(r0.raw.length, 50)
  assert.ok(r0.raw.some((m) => m.text === 't120'), 'newest row present')
  const r1 = await c.poll(r0.after) // forward → 404 → legacy
  assert.equal(r1.after, null)
  assert.equal(r1.raw.length, 50)
  const n = s.calls.filter((x) => x.startsWith('replay')).length
  const r2 = await c.poll(null) // blocked: per-character only, no replay call
  assert.equal(s.calls.filter((x) => x.startsWith('replay')).length, n)
  assert.equal(r2.after, null)
  c.advance(301)
  const r3 = await c.poll(null) // block expired: seeds again → cursor
  assert.ok(r3.after)
})

test('fetchRoomMessages: a transient replay failure (5xx) fails the poll, keeps the replay route', async () => {
  let blocked = false
  await assert.rejects(fetchRoomMessages({
    after: '1800000000:x', agentIds: ['a1'], pool: 1, overlapS: 10, maxPages: 4,
    getNewest: async () => ({ data: [] }),
    getReplayPage: async () => { throw new Error('/api/offices/1/replay/messages → 502') },
    legacy: { blocked: () => blocked, block: () => { blocked = true } },
    isFatal: () => false,
    isMissingRoute: (e) => / → 404$/.test(String((e as Error)?.message ?? ''))
  }), /502/)
  assert.equal(blocked, false)
})

test('fetchRoomMessages: a SLOW seed backs its cursor off by the seed duration — a row created for an early-fetched character is not skipped', async () => {
  const s = fakeServer()
  const T = 1_800_000_000
  let clock = T * 1000
  s.add('a1', T - 5); s.add('a2', T - 4); s.add('a3', T - 3)
  let lateA1: Msg | null = null
  const opts = {
    agentIds: ['a1', 'a2', 'a3'], pool: 1, overlapS: 10, maxPages: 4,
    now: () => clock,
    getNewest: async (id: string) => {
      clock += 12_000 // each character's fetch takes 12 s; the office keeps talking
      s.add(id, Math.floor(clock / 1000)) // seeded (created before this read)
      const res = await s.newest(id)
      if (id === 'a1') lateA1 = s.add('a1', Math.floor(clock / 1000) + 1) // right AFTER a1's read
      return res
    },
    getReplayPage: (c: string | null, f: string | null) => s.replay(c, f),
    legacy: { blocked: () => false, block: () => {} },
    isFatal: () => false,
    isMissingRoute: () => false
  }
  const first = await fetchRoomMessages({ ...opts, after: null })
  const newestSeeded = Math.max(...first.raw.map((m) => Date.parse(m.createdAt) / 1000))
  assert.equal(newestSeeded, T + 36)
  assert.ok(lateA1 && lateA1.secs < newestSeeded - 10, 'scenario: the late row is older than newest − overlap')
  assert.ok(!first.raw.some((m) => m.id === lateA1!.id), 'not in the seed')
  assert.equal(first.after, `${T}:0`, 'cursor backed off by ceil(seed duration) = 36 s')
  const second = await fetchRoomMessages({ ...opts, after: first.after, getNewest: async () => { throw new Error('no seed on a cursor') } })
  assert.ok(second.raw.some((m) => m.id === lateA1!.id), 'the next poll reads the late row')
  const newestRow = [...s.msgs].sort(cmp).at(-1)!
  assert.equal(second.after, `${newestRow.secs}:${newestRow.id}`, 'then continues from the newest row')
})

test('fetchRoomMessages: a SHARED-office member (empty seed) first sees the RECENT messages, not the oldest', async () => {
  const s = fakeServer({ owner: false })
  const T0 = 1_800_000_000
  for (let i = 0; i < 3000; i++) s.add(['a1', 'a2'][i % 2], T0 + i * 5) // ~4 h of history
  const newest = [...s.msgs].sort(cmp).at(-1)!
  const nowMs = (newest.secs + 30) * 1000
  const c = client(s, ['a1', 'a2'], nowMs)
  const first = await c.poll(null)
  assert.ok(!s.calls.includes('replay null'), 'never pages from the start of history')
  const winStart = nowMs / 1000 - 3600
  const expected = [...s.msgs].sort(cmp).filter((m) => m.secs >= winStart)
  assert.deepEqual(first.raw.map((m) => m.id), expected.map((m) => m.id), 'exactly the last hour, ascending')
  assert.ok(first.raw.some((m) => m.id === newest.id), 'includes the newest row')
  assert.equal(first.after, `${newest.secs}:${newest.id}`)
  const n = s.add('a2', newest.secs + 40)
  const second = await c.poll(first.after)
  assert.ok(second.raw.some((m) => m.id === n.id))
  assert.ok(second.raw.length < 10, 'then only the forward overlap')
})

test('fetchRoomMessages: no character ids (roster lookup failed) → recent window, not the oldest rows', async () => {
  const s = fakeServer()
  const T0 = 1_800_000_000
  for (let i = 0; i < 2500; i++) s.add('a1', T0 + i * 10)
  const newest = [...s.msgs].sort(cmp).at(-1)!
  const c = client(s, [], (newest.secs + 1) * 1000)
  const r = await c.poll(null)
  assert.ok(!s.calls.some((x) => x.startsWith('newest')))
  assert.ok(!s.calls.includes('replay null'))
  assert.ok(r.raw.length > 0 && r.raw.every((m) => Date.parse(m.createdAt) / 1000 >= newest.secs + 1 - 3600))
  assert.equal(r.after, `${newest.secs}:${newest.id}`)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
