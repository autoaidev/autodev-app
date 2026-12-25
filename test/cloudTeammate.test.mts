// "Where it runs" (Local / Remote / Ephemeral) in Add character: the visibility
// matrix and the request body. Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeCloudOptions, placementView, buildCloudPayload, maxMinutesFor, cloudCostNote, type CloudTeammateOptions } from '../src/shared/cloudTeammate.ts'

function opts(over: Partial<CloudTeammateOptions> & { entitlement?: Partial<CloudTeammateOptions['entitlement']> } = {}): CloudTeammateOptions {
  const { entitlement, ...rest } = over
  return {
    canCreate: true, isOwner: true, saasMode: false,
    kinds: ['remote', 'ephemeral'], providers: ['claude', 'grok'], clouds: ['do_microvm', 'hetzner'], defaultCloud: 'do_microvm',
    limits: { maxConcurrent: 2, ephemeralMaxMinutes: 60, remoteMaxHours: 8 }, active: 0,
    ...rest,
    entitlement: { allowed: true, reason: null, message: null, upgradeUrl: null, ...(entitlement ?? {}) }
  }
}
const values = (v: ReturnType<typeof placementView>) => v.options.map((o) => `${o.value}:${o.enabled ? 'on' : 'off'}`)

test('hidden: no options / 404 / setting off / read-only member / no kinds', () => {
  for (const o of [null, undefined, opts({ canCreate: false }), opts({ entitlement: { allowed: false, reason: 'setting_off' } }), opts({ kinds: [] }), opts({ entitlement: { allowed: false, reason: null } })]) {
    const v = placementView(o)
    assert.equal(v.show, false)
    assert.deepEqual(values(v), ['local:on'])
  }
})

test('allowed: Local + only the allowed kinds, enabled', () => {
  assert.deepEqual(values(placementView(opts())), ['local:on', 'remote:on', 'ephemeral:on'])
  const v = placementView(opts({ kinds: ['ephemeral'] }))
  assert.equal(v.show, true)
  assert.deepEqual(values(v), ['local:on', 'ephemeral:on'])
  assert.equal(v.note, null)
})

test('premium required: cloud kinds shown disabled with "Available on Premium" + upgrade link', () => {
  const v = placementView(opts({ saasMode: true, kinds: [], entitlement: { allowed: false, reason: 'premium_required', upgradeUrl: 'https://x.test/billing' } }))
  assert.equal(v.show, true)
  assert.deepEqual(values(v), ['local:on', 'remote:off', 'ephemeral:off'])
  assert.equal(v.note, 'Available on Premium')
  assert.equal(v.upgradeUrl, 'https://x.test/billing')
})

test('hours exhausted: disabled with the server message, no upgrade link', () => {
  const v = placementView(opts({ saasMode: true, kinds: ['ephemeral'], entitlement: { allowed: false, reason: 'hours_exhausted', message: 'You’ve used 100 of your 100 hours.', upgradeUrl: 'https://x.test' } }))
  assert.deepEqual(values(v), ['local:on', 'ephemeral:off'])
  assert.equal(v.note, 'You’ve used 100 of your 100 hours.')
  assert.equal(v.upgradeUrl, null)
})

test('normalizeCloudOptions: envelope, junk and clamping', () => {
  assert.equal(normalizeCloudOptions(null), null)
  assert.equal(normalizeCloudOptions({ success: true, data: { kinds: ['remote'] } }), null) // no entitlement = not this API
  const o = normalizeCloudOptions({ success: true, data: {
    canCreate: true, isOwner: false, saasMode: true, kinds: ['remote', 'mars'], providers: ['grok', 3], clouds: ['do_microvm'],
    entitlement: { allowed: true, reason: 'weird', message: '', upgradeUrl: 'javascript:alert(1)' }, limits: { maxConcurrent: 0 }, active: -1
  } })!
  assert.deepEqual(o.kinds, ['remote'])
  assert.deepEqual(o.providers, ['grok'])
  assert.equal(o.entitlement.reason, null)
  assert.equal(o.entitlement.upgradeUrl, null)
  assert.equal(o.defaultCloud, 'do_microvm')
  assert.deepEqual(o.limits, { maxConcurrent: 1, ephemeralMaxMinutes: 60, remoteMaxHours: 8 })
  assert.equal(o.active, 0)
})

test('buildCloudPayload: validation and body', () => {
  const o = opts()
  const base = { placement: 'ephemeral' as const, name: '  Res  ', brief: 'Write hello.txt', provider: 'grok' }
  assert.deepEqual(buildCloudPayload({ ...base, maxMinutes: 15 }, o), { body: { placement: 'ephemeral', name: 'Res', brief: 'Write hello.txt', provider: 'grok', cloud: 'do_microvm', max_minutes: 15 } })
  assert.match((buildCloudPayload({ ...base, brief: ' ' }, o) as { error: string }).error, /needs a first task/)
  assert.match((buildCloudPayload({ ...base, provider: 'copilot' }, o) as { error: string }).error, /provider/)
  assert.match((buildCloudPayload({ ...base, maxMinutes: 61 }, o) as { error: string }).error, /between 10 and 60/)
  assert.match((buildCloudPayload({ ...base, maxMinutes: 5 }, o) as { error: string }).error, /between 10/)
  assert.match((buildCloudPayload({ ...base, repo: 'not a repo' }, o) as { error: string }).error, /GitHub repository/)
  assert.match((buildCloudPayload({ ...base, cloud: 'aws' }, o) as { error: string }).error, /clouds/)
  assert.match((buildCloudPayload(base, opts({ kinds: ['remote'] })) as { error: string }).error, /aren’t available/)
  assert.match((buildCloudPayload(base, opts({ entitlement: { allowed: false, reason: 'premium_required' } })) as { error: string }).error, /aren’t available/)
  // Remote: brief optional, cap = hours × 60, repo + branch passed through.
  const r = buildCloudPayload({ placement: 'remote', name: '', brief: '', provider: 'claude', maxMinutes: 480, repo: 'https://github.com/a/b', baseBranch: 'dev', model: 'claude-x' }, o)
  assert.deepEqual(r, { body: { placement: 'remote', provider: 'claude', cloud: 'do_microvm', model: 'claude-x', max_minutes: 480, repo: 'https://github.com/a/b', base_branch: 'dev' } })
  assert.equal(maxMinutesFor(o, 'remote'), 480)
  assert.match(cloudCostNote('ephemeral', 'do_microvm'), /deleted when the work is done/)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
