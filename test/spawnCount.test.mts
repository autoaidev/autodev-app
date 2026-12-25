// "Spawn N more" / "Connect N more": characters this app already started or is
// starting are not "more", and a click that finds them online is not an error.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'

const { spawnPending, startedHere, connectLabel, spawnOutcome, runHereAnywayBlock, runHereAnywayConfirm } =
  await importBundled<typeof import('../src/renderer/src/components/office/spawnCount.ts')>('src/renderer/src/components/office/spawnCount.ts')

const ag = (id: string, over: Record<string, unknown> = {}) => ({ id, online: false, ...over })

test('started-here: tracked loop up, same-host loop, auto-starting', () => {
  assert.equal(startedHere({}), false)
  assert.equal(startedHere({ localActivity: 'idle' }), true)
  assert.equal(startedHere({ localActivity: 'working' }), true)
  assert.equal(startedHere({ localActivity: 'stopped' }), false)
  assert.equal(startedHere({ localActivity: 'crashed' }), false)
  assert.equal(startedHere({ sameHostLoop: true }), true)
  assert.equal(startedHere({ autoStarting: true }), true)
})

test('the auto-started character is not counted as "1 more"', () => {
  // The reported case: Backend Developer was auto-started (not online yet); the rest run.
  const agents = [ag('lead', { online: true }), ag('be')]
  const autoStarting = new Set(['be'])
  const pending = spawnPending(agents, (a) => startedHere({ autoStarting: autoStarting.has(a.id) }))
  assert.deepEqual(pending, [])
})

test('counts only offline characters not run here or by the own session', () => {
  const agents = [
    ag('a', { online: true }),
    ag('b'),
    ag('c', { ownSession: { folder: '/x', running: true, setUp: true } }),
    ag('d'), // tracked loop, idle
    ag('e')  // tracked but stopped → still startable
  ]
  const local: Record<string, string> = { d: 'idle', e: 'stopped' }
  const pending = spawnPending(agents, (a) => startedHere({ localActivity: local[a.id] }))
  assert.deepEqual(pending.map((a) => a.id), ['b', 'e'])
  assert.equal(connectLabel(pending.length, agents.length, 1), 'Connect 2 more')
  assert.equal(connectLabel(3, 3, 0), 'Connect all')
})

test('click: everything selected came online meanwhile → already running, not an error', () => {
  const r = { error: "Can't spawn — 1 character(s) already online: Backend Developer.", online: ['Backend Developer'], onlineIds: ['be'] }
  assert.deepEqual(spawnOutcome(r, ['be']), { kind: 'already-running' })
})

test('click: some came online meanwhile → retry with just the rest', () => {
  const r = { error: 'x', online: ['A'], onlineIds: ['a'] }
  assert.deepEqual(spawnOutcome(r, ['a', 'b']), { kind: 'retry', ids: ['b'] })
})

test('click: a real refusal stays an error; success is started', () => {
  assert.deepEqual(spawnOutcome({ error: 'Session expired — reconnect.' }, ['a']), { kind: 'error', message: 'Session expired — reconnect.' })
  // online characters outside the selection (no ids) → the refusal is shown as before
  assert.deepEqual(spawnOutcome({ error: 'E', online: ['Z'] }, ['a']), { kind: 'error', message: 'E (online: Z)' })
  assert.deepEqual(spawnOutcome({ error: 'E', online: ['Z'], onlineIds: ['z'] }, ['a']).kind, 'error')
  assert.deepEqual(spawnOutcome({ ok: true, agents: [] }, ['a']), { kind: 'started' })
})

test('run it here anyway: offered only while the whole office is offline', () => {
  assert.equal(runHereAnywayBlock([ag('a'), ag('b')], 'bob'), null)
  const block = runHereAnywayBlock([ag('a'), ag('b', { online: true, name: 'Lead' })], 'bob')
  assert.ok(block && /running right now \(Lead\)/.test(block) && /bob/.test(block), String(block))
})

test('run it here anyway: the confirmation says it normally runs under the other account', () => {
  const c = runHereAnywayConfirm('Acme', 'bob', 'alice')
  assert.match(c.title, /Run Acme here as alice\?/)
  assert.match(c.detail, /normally runs under the bob account/)
  assert.match(c.detail, /second copy/)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
