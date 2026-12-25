// Cloud teammates (spawn_agent placement remote|ephemeral, "Remote · …" characters,
// deployer-VM characters) are never started by this app. Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isCloudOfficeRow, isCloudRefusal } from '../src/shared/cloudAgent.ts'
import { planHostedOfficeChanges, type HostedRosterEntry } from '../src/main/hostedOffices.ts'
import { importBundled } from './_bundle.mts'

const { spawnPending } = await importBundled<typeof import('../src/renderer/src/components/office/spawnCount.ts')>('src/renderer/src/components/office/spawnCount.ts')
const { bulkStartable } = await importBundled<typeof import('../src/renderer/src/components/office/ownSession.ts')>('src/renderer/src/components/office/ownSession.ts')

test('isCloudOfficeRow markers', () => {
  assert.equal(isCloudOfficeRow({ name: 'A', placement: { kind: 'ephemeral', expiresAt: null } }), true)
  assert.equal(isCloudOfficeRow({ name: 'A', placement: { kind: 'remote' } }), true)
  assert.equal(isCloudOfficeRow({ name: 'A', placement: 'remote' }), true)
  assert.equal(isCloudOfficeRow({ name: 'A', kind: 'ephemeral' }), true)
  assert.equal(isCloudOfficeRow({ name: 'A', placement: { kind: 'remote_task' }, runsOnVm: true }), true)
  assert.equal(isCloudOfficeRow({ name: 'A', runsOnVm: true }), true)
  assert.equal(isCloudOfficeRow({ name: 'A', runsOnVm: false, placement: null }), false)
  assert.equal(isCloudOfficeRow({ name: 'Remote · old', runsOnVm: false, deployerAgentId: 5 }), false)
  assert.equal(isCloudOfficeRow({ name: 'A', remoteRunId: 3 }), true)
  assert.equal(isCloudOfficeRow({ name: 'A', deployerAgentId: 9 }), true)
  assert.equal(isCloudOfficeRow({ name: 'Remote · fix login' }), true)
  assert.equal(isCloudOfficeRow({ name: 'A', placement: null, deployerAgentId: null }), false)
  assert.equal(isCloudOfficeRow({ name: 'A', placement: { kind: 'local' } }), false)
  assert.equal(isCloudOfficeRow(null), false)
})

test('isCloudRefusal: a 409 from the credentials endpoint', () => {
  assert.equal(isCloudRefusal(new Error('/api/offices/x/agents/1/credentials → 409')), true)
  assert.equal(isCloudRefusal("Couldn't fetch this character's MCP credentials — /api/offices/x/agents/1/credentials → 409"), true)
  assert.equal(isCloudRefusal(new Error('/api/offices/x/agents/1/credentials → 500')), false)
  assert.equal(isCloudRefusal(new Error('/api/offices/x/agents/4090/credentials → 404')), false)
})

test('hosted reconcile never auto-starts a cloud teammate', () => {
  const e = (id: string, over: Partial<HostedRosterEntry> = {}): HostedRosterEntry =>
    ({ id, slug: id, name: id, online: false, dir: `/w/${id}`, userStopped: false, ...over })
  const p = planHostedOfficeChanges({
    roster: [e('1', { online: true }), e('2', { cloud: true }), e('3')],
    known: new Set(['1']),
    tracked: [{ path: '/w/1', ids: ['1'], operating: false, running: true }]
  })
  assert.deepEqual(p.start.map((x) => x.id), ['3'])
  assert.ok(p.markKnown.includes('2'))
})

test('Spawn / Connect all skip cloud characters', () => {
  assert.equal(bulkStartable({ online: false, cloud: true }), false)
  assert.equal(bulkStartable({ online: false }), true)
  const agents = [{ id: 'a', online: false }, { id: 'b', online: false, cloud: true }]
  assert.deepEqual(spawnPending(agents, () => false).map((a) => a.id), ['a'])
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
