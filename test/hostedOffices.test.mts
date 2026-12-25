// Hosted-office reconcile: which roster changes (a leader's spawn_agent /
// remove_agent) the app acts on, and the safety rails around them. Run: `npm test`
import { testDir } from './_bundle.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planHostedOfficeChanges, readLoopIdentity, type HostedRosterEntry, type HostedTrackedLoop, RefusedStarts } from '../src/main/hostedOffices.ts'

const R = '/w/acme'
const entry = (id: string, slug: string, over: Partial<HostedRosterEntry> = {}): HostedRosterEntry =>
  ({ id, slug, name: slug, online: false, dir: `${R}/${slug}`, userStopped: false, ...over })
const loop = (slug: string, over: Partial<HostedTrackedLoop> = {}): HostedTrackedLoop =>
  ({ path: `${R}/${slug}`, ids: [slug], operating: false, running: true, ...over })

test('starts a character added after hosting began', () => {
  const p = planHostedOfficeChanges({
    roster: [entry('1', 'lead', { online: true }), entry('2', 'ada')],
    known: new Set(['1']),
    tracked: [loop('lead')]
  })
  assert.deepEqual(p.start.map((e) => e.id), ['2'])
  assert.deepEqual(p.remove, [])
})

test('never starts a character that was already on the roster at hosting time', () => {
  const p = planHostedOfficeChanges({
    roster: [entry('1', 'lead', { online: true }), entry('2', 'ada')],
    known: new Set(['1', '2']),
    tracked: [loop('lead')]
  })
  assert.deepEqual(p.start, [])
  assert.deepEqual(p.markKnown, [])
})

test('new but online / tracked / user-stopped / unplaceable → known, not started', () => {
  const p = planHostedOfficeChanges({
    roster: [
      entry('1', 'lead', { online: true }),
      entry('2', 'remote', { online: true }),
      entry('3', 'tracked'),
      entry('4', 'stopped', { userStopped: true }),
      entry('5', 'bad', { dir: null })
    ],
    known: new Set(['1']),
    tracked: [loop('lead'), loop('tracked', { running: false })]
  })
  assert.deepEqual(p.start, [])
  assert.deepEqual(p.markKnown.sort(), ['2', '3', '4', '5'])
})

test('an operated character dir counts as tracked', () => {
  const p = planHostedOfficeChanges({
    roster: [entry('1', 'lead', { online: true }), entry('2', 'ada')],
    known: new Set(['1']),
    tracked: [loop('lead'), loop('ada', { operating: true, running: false })]
  })
  assert.deepEqual(p.start, [])
  assert.deepEqual(p.remove, [])
})

test('nothing auto-starts when no loop in the office is live (after Stop all)', () => {
  const p = planHostedOfficeChanges({
    roster: [entry('1', 'lead'), entry('2', 'ada')],
    known: new Set(['1']),
    tracked: [loop('lead', { running: false })]
  })
  assert.deepEqual(p.start, [])
  assert.deepEqual(p.markKnown, ['2'])
})

test('removes a tracked loop whose character left the roster', () => {
  const p = planHostedOfficeChanges({
    roster: [entry('1', 'lead', { online: true })],
    known: new Set(['1', '2']),
    tracked: [loop('lead'), loop('ada')]
  })
  assert.deepEqual(p.remove.map((t) => t.path), [`${R}/ada`])
})

test('keeps a loop matched by identity even if its folder name differs', () => {
  const p = planHostedOfficeChanges({
    roster: [entry('7', 'ada-2')],
    known: new Set(['7']),
    tracked: [loop('ada', { ids: ['ada-2'] }), loop('bob', { ids: ['7'] })]
  })
  assert.deepEqual(p.remove, [])
})

test('never removes operated or unidentifiable workspaces', () => {
  const p = planHostedOfficeChanges({
    roster: [entry('1', 'lead')],
    known: new Set(['1']),
    tracked: [loop('lead'), loop('op', { operating: true }), loop('mystery', { ids: [] })]
  })
  assert.deepEqual(p.remove, [])
})

test('an empty roster removes nothing', () => {
  const p = planHostedOfficeChanges({ roster: [], known: new Set(['1']), tracked: [loop('lead'), loop('ada')] })
  assert.deepEqual(p, { start: [], remove: [], markKnown: [] })
})

test('a malformed roster row (no id) blocks every action', () => {
  const p = planHostedOfficeChanges({
    roster: [entry('', 'ghost'), entry('2', 'ada')],
    known: new Set(),
    tracked: [loop('lead'), loop('old')]
  })
  assert.deepEqual(p, { start: [], remove: [], markKnown: [] })
})

test('readLoopIdentity reads slug, agentId and wsUrl endpoint', () => {
  const dir = testDir('hosted-')
  mkdirSync(join(dir, '.autodev'))
  writeFileSync(join(dir, '.autodev', 'settings.json'), JSON.stringify({
    webhookSlug: 'Ada', agentId: 42, wsUrl: 'wss://x.test/ws?token=t&endpoint=ada-ws', sessionName: 'Ada'
  }))
  const r = readLoopIdentity(dir)
  assert.deepEqual(r.ids.sort(), ['42', 'ada', 'ada-ws'])
  assert.equal(r.name, 'Ada')
  assert.deepEqual(readLoopIdentity(join(dir, 'missing')), { ids: [] })
})

test('a character not started because its conversation is open: told once, started when it is free', async () => {
  const r = new RefusedStarts(30_000)
  let inUse = true; let asked = 0
  const check = async (path: string, provider: string): Promise<boolean> => { asked++; assert.deepEqual([path, provider], ['/r/ada', 'grok-acp']); return inUse }
  assert.equal(await r.waiting('2', check, 0), false, 'never refused: go on')
  assert.equal(r.refuse('2', { path: '/r/ada', provider: 'grok-acp' }, 0), true)
  assert.equal(r.refuse('2', { path: '/r/ada', provider: 'grok-acp' }, 1), false, 'only told once')
  assert.equal(await r.waiting('2', check, 10_000), true)
  assert.equal(asked, 0, 'not on every poll')
  assert.equal(await r.waiting('2', check, 31_000), true)
  inUse = false
  assert.equal(await r.waiting('2', check, 62_000), false)
  assert.equal(asked, 2)
  // It must still count as new then: refusing may neither track it nor mark it known.
  const p = planHostedOfficeChanges({ roster: [entry('1', 'lead'), entry('2', 'ada')], known: new Set(['1']), tracked: [loop('lead')] })
  assert.deepEqual(p.start.map((e) => e.id), ['2'])
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
