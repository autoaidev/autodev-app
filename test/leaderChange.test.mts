// Make any character the team leader / change it any time: the PATCH request and
// reply mapping (main), the optimistic pin + rollback + stale-poll guard shared by
// main and the renderer store, and the owner gate + confirmation copy.
// Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setLeaderRequest, normalizeSetLeader, setLeaderError } from '../src/main/officeLeader.ts'
import { LeaderGuard, leaderIdOf, pinLeaderRows } from '../src/shared/leaderGuard.ts'
import { canChangeLeader, leaderChangeLine, LEADER_OWNER_ONLY } from '../src/renderer/src/lib/leader.ts'

// ── request / reply mapping ─────────────────────────────────────────────────────

test('setLeaderRequest: PATCH the office with a string id; null or blank clears', () => {
  assert.deepEqual(setLeaderRequest('my office', 'a1'), { path: '/api/offices/my%20office', body: { leaderAgentId: 'a1' } })
  assert.deepEqual(setLeaderRequest('o', 42), { path: '/api/offices/o', body: { leaderAgentId: '42' } })
  assert.deepEqual(setLeaderRequest('o', null), { path: '/api/offices/o', body: { leaderAgentId: null } })
  assert.deepEqual(setLeaderRequest('o', '  '), { path: '/api/offices/o', body: { leaderAgentId: null } })
  assert.deepEqual(setLeaderRequest('o', undefined).body, { leaderAgentId: null })
})

test('normalizeSetLeader: success carries the stored leader', () => {
  const r = normalizeSetLeader({ success: true, data: { office: { slug: 'o', leaderAgentId: 'a1' }, leaderChanged: true, leaderApplied: true } }, 'a1')
  assert.deepEqual(r, { ok: true, leaderAgentId: 'a1', changed: true, lostRace: false })
})

test('normalizeSetLeader: clearing returns null; a no-op re-send is applied but not changed', () => {
  assert.deepEqual(
    normalizeSetLeader({ success: true, data: { office: { leaderAgentId: null }, leaderChanged: true, leaderApplied: true } }, null),
    { ok: true, leaderAgentId: null, changed: true, lostRace: false }
  )
  assert.deepEqual(
    normalizeSetLeader({ success: true, data: { office: { leaderAgentId: 'a1' }, leaderChanged: false, leaderApplied: true } }, 'a1'),
    { ok: true, leaderAgentId: 'a1', changed: false, lostRace: false }
  )
})

test('normalizeSetLeader: a lost race keeps the server leader and says so', () => {
  const r = normalizeSetLeader({ success: true, data: { office: { leaderAgentId: 'b2' }, leaderChanged: false, leaderApplied: false } }, 'a1')
  assert.deepEqual(r, { ok: true, leaderAgentId: 'b2', changed: false, lostRace: true })
  // Without leaderApplied, a different stored leader is also a lost race.
  assert.equal((normalizeSetLeader({ data: { office: { leaderAgentId: 'b2' } } }, 'a1') as { lostRace: boolean }).lostRace, true)
  // Numeric ids from the wire compare as strings.
  assert.equal((normalizeSetLeader({ data: { office: { leaderAgentId: 7 } } }, '7') as { lostRace: boolean }).lostRace, false)
})

test('normalizeSetLeader: an older server without the leader fields is taken as applied', () => {
  assert.deepEqual(normalizeSetLeader({ success: true, data: { office: { slug: 'o' } } }, 'a1'), { ok: true, leaderAgentId: 'a1', changed: true, lostRace: false })
  assert.deepEqual(normalizeSetLeader({ success: false, error: 'nope' }, 'a1'), { error: 'nope' })
})

test('setLeaderError: 403 / 422 / 404 / expired / other in plain words', () => {
  assert.deepEqual(setLeaderError('/api/offices/o → 403'), { error: 'Only the office owner can change the team leader.', status: 403 })
  assert.deepEqual(setLeaderError('/api/offices/o → 422'), { error: 'That character isn’t in this office any more. Refresh and pick another.', status: 422 })
  assert.equal(setLeaderError('/api/offices/o → 404').unsupported, true)
  assert.deepEqual(setLeaderError('Session expired — reconnect.'), { error: 'Session expired — reconnect.' })
  assert.match(setLeaderError('fetch failed').error, /^Couldn’t change the team leader — fetch failed$/)
  assert.equal(setLeaderError('/api/offices/o → 500').status, 500)
})

// ── the guard: optimistic, rollback, stale-poll ─────────────────────────────────

type Row = { id: string; officeSlug: string; isLeader?: boolean; name?: string }
const roster = (lead: string | null, slug = 'o'): Row[] =>
  ['a', 'b', 'c'].map((id) => ({ id, officeSlug: slug, isLeader: id === lead }))
const leadOf = (rows: Row[], slug = 'o'): string | null => leaderIdOf(rows.filter((r) => r.officeSlug === slug))

test('guard: no pin → rows come back untouched (same array)', () => {
  const g = new LeaderGuard()
  const rows = roster('a')
  assert.equal(pinLeaderRows(g, rows, g.mark()), rows)
})

test('guard: the change shows at once (optimistic) and a poll requested BEFORE it cannot flip it back', () => {
  const g = new LeaderGuard()
  const stalePollAt = g.mark() // a poll is already on its way…
  const t = g.begin('o', 'b', 'a') // …when the user makes b the leader
  // Optimistic re-show of the current store (non-fresh).
  assert.equal(leadOf(pinLeaderRows(g, roster('a'), g.mark(), () => false)), 'b')
  // The old poll lands while the PATCH is in flight: still b.
  assert.equal(leadOf(pinLeaderRows(g, roster('a'), stalePollAt)), 'b')
  g.settle(t, { ok: true, leaderId: 'b' })
  // …and also after the reply, since that poll predates it.
  assert.equal(leadOf(pinLeaderRows(g, roster('a'), stalePollAt)), 'b')
  assert.equal(g.has('o'), true)
  // A poll requested after the reply is server truth and retires the pin.
  const freshAt = g.mark()
  assert.equal(leadOf(pinLeaderRows(g, roster('b'), freshAt)), 'b')
  assert.equal(g.has('o'), false)
})

test('guard: a poll requested during the PATCH is stale even if it lands after the reply', () => {
  const g = new LeaderGuard()
  const t = g.begin('o', 'c', 'a')
  const midAt = g.mark()
  g.settle(t, { ok: true, leaderId: 'c' })
  assert.equal(leadOf(pinLeaderRows(g, roster('a'), midAt)), 'c')
  assert.equal(g.has('o'), true)
})

test('guard: an error rolls back to the previous leader', () => {
  const g = new LeaderGuard()
  const t = g.begin('o', 'b', 'a')
  assert.equal(g.pinned('o'), 'b')
  assert.equal(g.settle(t, { ok: false }), true)
  assert.equal(leadOf(pinLeaderRows(g, roster('a'), g.mark() - 1)), 'a')
  // Clearing (null) rolls back too.
  const g2 = new LeaderGuard()
  g2.settle(g2.begin('o', null, 'a'), { ok: false })
  assert.equal(g2.pinned('o'), 'a')
})

test('guard: an error with no known previous leader defers to the next snapshot', () => {
  const g = new LeaderGuard()
  const at = g.mark()
  g.settle(g.begin('o', 'b'), { ok: false })
  // Even a stale snapshot shows the server's value (the write didn't happen).
  assert.equal(leadOf(pinLeaderRows(g, roster('a'), at)), 'a')
})

test('guard: the server answer wins over the request (lost race)', () => {
  const g = new LeaderGuard()
  const t = g.begin('o', 'b', 'a')
  g.settle(t, { ok: true, leaderId: 'c' })
  assert.equal(leadOf(pinLeaderRows(g, roster('a'), 0, () => false)), 'c')
})

test('guard: two quick changes — the older reply is dropped, the newer one shows', () => {
  const g = new LeaderGuard()
  const t1 = g.begin('o', 'b', 'a')
  const t2 = g.begin('o', 'c', 'b')
  assert.equal(g.settle(t2, { ok: true, leaderId: 'c' }), true)
  assert.equal(g.settle(t1, { ok: true, leaderId: 'b' }), false)
  assert.equal(g.pinned('o'), 'c')
  // Nothing retires the pin while a write is still in flight.
  const g2 = new LeaderGuard()
  const u1 = g2.begin('o', 'b', 'a')
  g2.begin('o', 'c', 'b')
  g2.settle(u1, { ok: true, leaderId: 'b' })
  assert.equal(leadOf(pinLeaderRows(g2, roster('a'), g2.mark() + 5)), 'c')
  assert.equal(g2.has('o'), true)
})

test('guard: a carried-over (not fetched) office only shows the pin, never retires it', () => {
  const g = new LeaderGuard()
  g.settle(g.begin('o', 'b', 'a'), { ok: true, leaderId: 'b' })
  const at = g.mark()
  assert.equal(leadOf(pinLeaderRows(g, roster('a'), at, () => false)), 'b')
  assert.equal(g.has('o'), true)
})

test('guard: per office, case-insensitive; other offices keep their own flags', () => {
  const g = new LeaderGuard()
  g.begin('Alpha', null, 'a')
  const rows = [...roster('a', 'alpha'), ...roster('b', 'beta')]
  const out = pinLeaderRows(g, rows, g.mark())
  assert.equal(leadOf(out, 'alpha'), null)
  assert.equal(leadOf(out, 'beta'), 'b')
  // Unchanged rows keep their object (memoised cards don't re-render).
  assert.equal(out[3], rows[3])
  assert.notEqual(out[0], rows[0])
  g.clear()
  assert.equal(g.active(), false)
})

// ── owner gate + confirmation copy ──────────────────────────────────────────────

test('canChangeLeader: owner or unknown yes; a shared (member) office no', () => {
  assert.equal(canChangeLeader('owner'), true)
  assert.equal(canChangeLeader(null), true)
  assert.equal(canChangeLeader(undefined), true)
  assert.equal(canChangeLeader('member'), false)
  assert.match(LEADER_OWNER_ONLY, /owner/)
})

test('leaderChangeLine: says who leads now', () => {
  const names: Record<string, string> = { a: 'Ada', b: 'Bob' }
  const nameOf = (id: string): string | undefined => names[id]
  assert.equal(leaderChangeLine({ requested: 'a', result: { leaderAgentId: 'a', lostRace: false }, nameOf }), 'Ada is now the team leader.')
  assert.equal(leaderChangeLine({ requested: null, result: { leaderAgentId: null, lostRace: false }, nameOf, prevName: 'Bob' }), 'Bob is no longer the team leader.')
  assert.equal(leaderChangeLine({ requested: null, result: { leaderAgentId: null, lostRace: false }, nameOf }), 'This office has no team leader now.')
  assert.equal(leaderChangeLine({ requested: 'a', result: { leaderAgentId: 'b', lostRace: true }, nameOf }), 'Someone else just changed the leader — Bob now leads.')
  assert.equal(leaderChangeLine({ requested: 'a', result: { leaderAgentId: null, lostRace: true }, nameOf }), 'Someone else just changed the leader — no one leads now.')
  assert.equal(leaderChangeLine({ requested: 'zz', result: { leaderAgentId: 'zz', lostRace: false }, nameOf }), 'That character is now the team leader.')
})
