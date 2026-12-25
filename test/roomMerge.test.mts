/**
 * Round-3 items 3 + 5: the Room's capped, identity-preserving merge (+ steer echo
 * reconciliation and per-character mapping) and the Chat ref canonicalisation that
 * stops one character being polled twice (slug AND id). Run: `npm test`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mergeRoom, reconcileEchoes, roomEntries, ROOM_MAX_ROWS, ECHO_TTL_MS, type RoomRow
} from '../src/renderer/src/components/office/roomMerge.ts'
import { canonicalAgentRef } from '../src/renderer/src/components/office/officeTypes.ts'

const row = (agentId: string, id: string, at: number, text = `t${id}`, role: 'user' | 'assistant' = 'assistant'): RoomRow =>
  ({ key: `${agentId}|${id}`, agentId, msg: { id, role, author: agentId, text, at } })

test('mergeRoom: an unchanged poll returns the SAME array; rows keep identity', () => {
  const a = [row('A', 'm-1', 1), row('B', 'm-2', 2)]
  const same = mergeRoom(a, [row('A', 'm-1', 1), row('B', 'm-2', 2)])
  assert.equal(same, a)
  assert.equal(mergeRoom(a, []), a)
  const next = mergeRoom(a, [row('A', 'm-3', 3)])
  assert.notEqual(next, a)
  assert.equal(next[0], a[0], 'untouched rows keep their objects (memoised rows bail)')
  assert.deepEqual(next.map((r) => r.key), ['A|m-1', 'B|m-2', 'A|m-3'])
})

test('mergeRoom: chronological across characters; a changed row is replaced', () => {
  const a = mergeRoom([], [row('B', 'h-9', 30), row('A', 'm-1', 10), row('A', 'h-2', 20)])
  assert.deepEqual(a.map((r) => r.key), ['A|m-1', 'A|h-2', 'B|h-9'])
  const b = mergeRoom(a, [row('A', 'h-2', 20, 'edited')])
  assert.equal(b[1].msg.text, 'edited')
  assert.equal(b[0], a[0])
})

test('mergeRoom: capped to the newest rows (the Room used to grow to ~20k nodes)', () => {
  let rows: RoomRow[] = []
  for (let i = 0; i < 50; i++) {
    const batch = Array.from({ length: 100 }, (_, j) => row(j % 2 ? 'A' : 'B', `h-${i * 100 + j}`, i * 100 + j))
    rows = mergeRoom(rows, batch)
  }
  assert.equal(rows.length, ROOM_MAX_ROWS)
  assert.equal(rows[rows.length - 1].msg.id, 'h-4999', 'newest kept')
  assert.equal(rows[0].msg.id, `h-${5000 - ROOM_MAX_ROWS}`)
  assert.equal(mergeRoom(rows, [row('A', 'h-0', 0)]).length, ROOM_MAX_ROWS, 'an old straggler cannot push the head out')
})

test('reconcileEchoes: the server copy replaces the optimistic echo; unconfirmed echoes expire', () => {
  const echo = row('A', 'local-1', 1000, 'hi there', 'user')
  const rows = mergeRoom([row('A', 'm-1', 500)], [echo])
  assert.equal(reconcileEchoes(rows, [], 2000), rows, 'nothing confirmed, not expired → same array')
  const server = row('A', 'm-7', 1001, 'hi there', 'user')
  const merged = mergeRoom(rows, [server])
  const out = reconcileEchoes(merged, [server], 2000)
  assert.deepEqual(out.map((r) => r.key), ['A|m-1', 'A|m-7'])
  assert.deepEqual(reconcileEchoes(rows, [], 1000 + ECHO_TTL_MS).map((r) => r.key), ['A|m-1'])
  // Another character's identical text does not confirm it.
  assert.equal(reconcileEchoes(rows, [row('B', 'm-8', 1001, 'hi there', 'user')], 2000).length, 2)
})

test('roomEntries: only the room’s characters, ref = slug, consecutive repeats collapsed, entries reused', () => {
  const rows = [
    row('A', 'h-1', 1, 'same'), row('B', 'h-2', 2, 'b'), row('A', 'h-3', 3, 'same'), row('A', 'h-4', 4, 'new'), row('Z', 'h-5', 5)
  ]
  const slugById = new Map([['A', 'alice'], ['B', 'bob']])
  const e1 = roomEntries(rows, slugById)
  assert.deepEqual(e1.map((e) => e.key), ['alice|h-1', 'bob|h-2', 'alice|h-4'], "A's resent snapshot collapses; Z isn't in the room")
  const e2 = roomEntries(rows, slugById)
  assert.equal(e2[0], e1[0], 'same row → same entry object')
  const e3 = roomEntries(rows, new Map([['A', 'alice2'], ['B', 'bob']]))
  assert.equal(e3[0].ref, 'alice2', 'a renamed slug re-keys the entry')
})

test('canonicalAgentRef: slug and id of one character resolve to ONE key (its id)', () => {
  const agents = [
    { id: '0b1c-uuid', slug: 'backend-architect-6cb42', officeSlug: 'aioffice-email' },
    { id: 'other-id', slug: 'lead', officeSlug: 'aioffice-email' },
    { id: 'foreign-lead', slug: 'lead', officeSlug: 'another-office' }
  ]
  const none = new Map<string, string>()
  assert.equal(canonicalAgentRef(agents, none, 'aioffice-email', 'backend-architect-6cb42'), '0b1c-uuid')
  assert.equal(canonicalAgentRef(agents, none, 'aioffice-email', '0b1c-uuid'), '0b1c-uuid')
  assert.equal(canonicalAgentRef(agents, none, 'AIOFFICE-EMAIL', '0B1C-UUID'), '0b1c-uuid', 'case-insensitive')
  assert.equal(canonicalAgentRef(agents, none, 'another-office', 'lead'), 'foreign-lead', 'a shared slug resolves within ITS office')
  assert.equal(canonicalAgentRef(agents, none, 'aioffice-email', ''), '')
})

test('canonicalAgentRef: falls back to a server-taught alias, else the ref itself', () => {
  const aliases = new Map([['office-x|newbie', 'uuid-9']])
  assert.equal(canonicalAgentRef([], aliases, 'office-x', 'Newbie'), 'uuid-9', 'roster not loaded yet → alias')
  assert.equal(canonicalAgentRef([], aliases, 'office-x', 'stranger'), 'stranger')
})

test('reconcileEchoes: a server copy ALREADY held confirms a late echo; an old identical text does not', () => {
  const server = row('A', 'm-7', 100_000, 'ok', 'user')
  const echo = row('A', 'local-1', 100_500, 'ok', 'user')
  const rows = mergeRoom([server], [echo])
  assert.deepEqual(reconcileEchoes(rows, [], 101_000).map((r) => r.key), ['A|m-7'], 'poll landed the copy before steer returned')
  // The same text sent again 10 minutes later: the old server row must not eat the new echo.
  const echo2 = row('A', 'local-2', 700_000, 'ok', 'user')
  const rows2 = mergeRoom([server], [echo2])
  assert.equal(reconcileEchoes(rows2, [], 700_100), rows2)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
