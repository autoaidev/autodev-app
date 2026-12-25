// "Include a team leader": the default-by-size rule, the roster trim that never
// drops the leader, and normalization of the office's ensure/generate replies
// (including the graceful 403 / 404 notes). Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultWithLeader, trimKeepingLeader, leaderResultLine, leaderFirst, isLeaderRow } from '../src/renderer/src/lib/leader.ts'
import { normalizeEnsureLeader, ensureLeaderError, normalizeGenerateLeader } from '../src/main/officeLeader.ts'

test('defaultWithLeader: ON for 2+, OFF for a single agent', () => {
  assert.equal(defaultWithLeader({ teamSize: 1 }), false)
  assert.equal(defaultWithLeader({ teamSize: 2 }), true)
  assert.equal(defaultWithLeader({ teamSize: 6 }), true)
  assert.equal(defaultWithLeader({ teamSize: 0 }), false)
})

test('defaultWithLeader: explicit choice beats office preference beats size', () => {
  assert.equal(defaultWithLeader({ explicit: false, officePref: true, teamSize: 5 }), false)
  assert.equal(defaultWithLeader({ explicit: true, teamSize: 1 }), true)
  assert.equal(defaultWithLeader({ explicit: null, officePref: false, teamSize: 5 }), false)
  assert.equal(defaultWithLeader({ explicit: null, officePref: true, teamSize: 1 }), true)
  assert.equal(defaultWithLeader({ explicit: null, officePref: null, teamSize: 3 }), true)
})

test('trimKeepingLeader: trims from the end but keeps the leader row', () => {
  const rows = [{ n: 'a' }, { n: 'b' }, { n: 'c' }, { n: 'Lead', lead: true }]
  const isLead = (r: { lead?: boolean }): boolean => !!r.lead
  assert.deepEqual(trimKeepingLeader(rows, 2, isLead).map((r) => r.n), ['a', 'Lead'])
  assert.deepEqual(trimKeepingLeader(rows, 1, isLead).map((r) => r.n), ['Lead'])
  assert.deepEqual(trimKeepingLeader(rows, 4, isLead).map((r) => r.n), ['a', 'b', 'c', 'Lead'])
  // No leader → plain trim from the end.
  assert.deepEqual(trimKeepingLeader([{ n: 'a' }, { n: 'b' }, { n: 'c' }], 2, isLead).map((r) => r.n), ['a', 'b'])
  // Never mutates the input.
  assert.equal(rows.length, 4)
})

test('leaderResultLine: one plain line per outcome', () => {
  assert.equal(leaderResultLine('picked', 'Ada'), '★ Ada leads the team.')
  assert.equal(leaderResultLine('created', 'Lead'), 'A dedicated lead was added — ★ Lead leads the team.')
  assert.equal(leaderResultLine('kept', 'Ada'), '★ Ada leads — kept.')
  assert.equal(leaderResultLine('kept'), 'This office already has a leader — kept.')
  assert.match(leaderResultLine('empty'), /no agents/)
})

test('normalizeEnsureLeader: envelope with a created Lead', () => {
  const r = normalizeEnsureLeader({
    success: true,
    data: { leaderAgentId: 'u-1', outcome: 'created', agent: { id: 'u-1', name: 'Lead', slug: 'lead', emoji: '🧭', role: 'Team lead', isLeader: true }, office: { slug: 'x' } }
  })
  assert.ok('ok' in r)
  if ('ok' in r) {
    assert.equal(r.outcome, 'created')
    assert.equal(r.leaderAgentId, 'u-1')
    assert.deepEqual(r.agent, { id: 'u-1', name: 'Lead', slug: 'lead', emoji: '🧭', color: undefined, role: 'Team lead', personality: undefined })
  }
})

test('normalizeEnsureLeader: empty office, numeric ids, bad shapes', () => {
  const empty = normalizeEnsureLeader({ success: true, data: { leaderAgentId: null, outcome: 'empty', agent: null } })
  assert.ok('ok' in empty && empty.outcome === 'empty' && empty.leaderAgentId === null && empty.agent === null)
  const kept = normalizeEnsureLeader({ data: { outcome: 'kept', agent: { id: 42, name: 'Ada' } } })
  assert.ok('ok' in kept && kept.leaderAgentId === '42' && kept.agent?.id === '42')
  assert.ok('error' in normalizeEnsureLeader({ success: true, data: { outcome: 'bogus' } }))
  assert.ok('error' in normalizeEnsureLeader(null))
  assert.ok('error' in normalizeEnsureLeader({ success: false, message: 'nope' }))
})

test('ensureLeaderError: 403 / 404 / other become short notes', () => {
  const forbidden = ensureLeaderError('/api/offices/x/leader/ensure → 403')
  assert.equal(forbidden.status, 403)
  assert.match(forbidden.error, /owner/)
  const old = ensureLeaderError('/api/offices/x/leader/ensure → 404')
  assert.equal(old.unsupported, true)
  assert.match(old.error, /doesn’t support team leaders/)
  assert.match(ensureLeaderError('Session expired — reconnect.').error, /Session expired/)
  const net = ensureLeaderError('fetch failed')
  assert.equal(net.status, undefined)
  assert.match(net.error, /Couldn’t set a team leader/)
})

test('normalizeGenerateLeader: present / absent / invalid', () => {
  assert.deepEqual(normalizeGenerateLeader({ agents: [], leader: { agentId: 7, outcome: 'picked' } }), { agentId: '7', outcome: 'picked' })
  assert.deepEqual(normalizeGenerateLeader({ leader: { agentId: null, outcome: 'empty' } }), { agentId: null, outcome: 'empty' })
  assert.equal(normalizeGenerateLeader({ agents: [] }), undefined)
  assert.equal(normalizeGenerateLeader({ leader: { outcome: 'nope' } }), undefined)
  assert.equal(normalizeGenerateLeader(undefined), undefined)
})

test('Spawn office default: explicit choice > office.withLeader (non-null) > roster size', () => {
  // Untouched switch, office never chose → roster size decides.
  assert.equal(defaultWithLeader({ explicit: undefined, officePref: null, teamSize: 4 }), true)
  assert.equal(defaultWithLeader({ explicit: undefined, officePref: undefined, teamSize: 1 }), false)
  // Office saved a preference → it beats the roster size, both ways.
  assert.equal(defaultWithLeader({ explicit: undefined, officePref: false, teamSize: 4 }), false)
  assert.equal(defaultWithLeader({ explicit: undefined, officePref: true, teamSize: 1 }), true)
  // The user flipped the switch → that wins over the office preference.
  assert.equal(defaultWithLeader({ explicit: true, officePref: false, teamSize: 4 }), true)
  assert.equal(defaultWithLeader({ explicit: false, officePref: true, teamSize: 4 }), false)
})

test('leaderFirst: the leader moves to the top, everyone else keeps their order', () => {
  const rows = [{ n: 'a' }, { n: 'b' }, { n: 'Lead', isLeader: true }, { n: 'c' }]
  assert.deepEqual(leaderFirst(rows, isLeaderRow).map((r) => r.n), ['Lead', 'a', 'b', 'c'])
  // Already first → unchanged order.
  assert.deepEqual(leaderFirst([rows[2], rows[0]], isLeaderRow).map((r) => r.n), ['Lead', 'a'])
})

test('leaderFirst: no leader keeps the order; never mutates; always a new array', () => {
  const rows = [{ n: 'b' }, { n: 'a' }, { n: 'c', isLeader: false }]
  const out = leaderFirst(rows, isLeaderRow)
  assert.deepEqual(out.map((r) => r.n), ['b', 'a', 'c'])
  assert.notEqual(out, rows)
  const withLead = [{ n: 'x' }, { n: 'L', isLeader: true }]
  leaderFirst(withLead, isLeaderRow)
  assert.deepEqual(withLead.map((r) => r.n), ['x', 'L'])
  assert.deepEqual(leaderFirst([], isLeaderRow), [])
})

test('leaderFirst: several leaders (one per office) stay in their relative order', () => {
  const rows = [{ n: 'a' }, { n: 'L1', isLeader: true }, { n: 'b' }, { n: 'L2', isLeader: true }]
  assert.deepEqual(leaderFirst(rows, isLeaderRow).map((r) => r.n), ['L1', 'L2', 'a', 'b'])
})

test('leaderFirst: custom predicate (e.g. a leader id set) and only strict true counts', () => {
  const ids = new Set(['7'])
  const tabs = [{ agentId: '3' }, { agentId: '7' }]
  assert.deepEqual(leaderFirst(tabs, (t) => ids.has(t.agentId)).map((t) => t.agentId), ['7', '3'])
  assert.equal(isLeaderRow({}), false)
  assert.equal(isLeaderRow({ isLeader: true }), true)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
