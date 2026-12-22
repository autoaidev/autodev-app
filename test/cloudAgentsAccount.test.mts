// Account contract for remote & ephemeral agents, and how it gates "Where it runs"
// and "Run remotely". Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeCloudAgentsAccount, formatCreditLine, remoteRunGate, signedOutAccount, SIGN_IN_REMOTE,
  type CloudAgentsAccount
} from '../src/shared/cloudAgentsAccount.ts'
import { placementWithAccount, cloudOptsForSubmit, buildCloudPayload, type CloudTeammateOptions } from '../src/shared/cloudTeammate.ts'

const account = (over: Partial<CloudAgentsAccount> = {}): CloudAgentsAccount => ({
  remote: { available: true, enabled: true, reason: null },
  ephemeral: { available: true, enabled: true, reason: null },
  credit: null,
  saas_mode: false,
  ...over
})

function office(over: Partial<CloudTeammateOptions> = {}): CloudTeammateOptions {
  return {
    canCreate: true, isOwner: true, saasMode: false,
    kinds: ['remote', 'ephemeral'], providers: ['grok'], clouds: ['do_microvm'], defaultCloud: 'do_microvm',
    limits: { maxConcurrent: 2, ephemeralMaxMinutes: 60, remoteMaxHours: 8 }, active: 0,
    entitlement: { allowed: true, reason: null, message: null, upgradeUrl: null },
    ...over
  }
}

const flags = (v: ReturnType<typeof placementWithAccount>) => v.options.map((o) => `${o.value}:${o.enabled ? 'on' : 'off'}`)

test('normalizeCloudAgentsAccount: contract, envelope, junk', () => {
  assert.equal(normalizeCloudAgentsAccount(null), null)
  assert.equal(normalizeCloudAgentsAccount({ remote: { available: true } }), null)
  const raw = {
    remote: { available: false, enabled: false, reason: 'Turned off in settings' },
    ephemeral: { available: true, enabled: true, reason: 'ignored while available' },
    credit: { currency: 'usd', monthly_cents: 500, used_cents: 150, remaining_cents: 350.9, period_end: '2026-01-01T00:00:00Z' },
    saas_mode: true
  }
  const wrapped = normalizeCloudAgentsAccount({ success: true, data: raw })
  assert.equal(wrapped?.remote.reason, 'Turned off in settings')
  assert.equal(wrapped?.remote.available, false)
  assert.equal(wrapped?.ephemeral.reason, null)
  assert.equal(wrapped?.credit?.remaining_cents, 350)
  assert.equal(wrapped?.saas_mode, true)
  // Bad credit does not drop the switches.
  const noCredit = normalizeCloudAgentsAccount({ ...raw, credit: { currency: 'eur', monthly_cents: 500 } })
  assert.equal(noCredit?.credit, null)
  assert.equal(noCredit?.remote.enabled, false)
})

test('formatCreditLine: dollars and reset day', () => {
  const now = new Date('2026-06-15T12:00:00Z')
  const line = formatCreditLine({
    currency: 'usd', monthly_cents: 500, used_cents: 150, remaining_cents: 350, period_end: '2026-01-01T00:00:00.000Z'
  }, now)
  assert.equal(line, '$3.50 of $5 left, resets on Jan 1')
  assert.equal(formatCreditLine({
    currency: 'usd', monthly_cents: 500, used_cents: 500, remaining_cents: 0, period_end: '2027-01-01T00:00:00Z'
  }, now), '$0 of $5 left, resets on Jan 1, 2027')
  assert.equal(formatCreditLine({
    currency: 'usd', monthly_cents: 500, used_cents: 0, remaining_cents: 500, period_end: 'not-a-date'
  }, now), '$5 of $5 left')
  assert.equal(formatCreditLine(null), null)
})

test('placementWithAccount: do not hide unavailable kinds', () => {
  const off = account({
    remote: { available: false, enabled: false, reason: 'Turned off in settings' },
    ephemeral: { available: false, enabled: true, reason: 'Monthly credit used up — resets Jan 1' },
    saas_mode: true
  })
  const v = placementWithAccount(office(), off)
  assert.equal(v.show, true)
  assert.deepEqual(flags(v), ['local:on', 'remote:off', 'ephemeral:off'])
  assert.match(v.note ?? '', /Turned off in settings/)
  assert.match(v.note ?? '', /Monthly credit used up/)
  // Signed out still shows both, disabled, with the sign-in reasons.
  const signedOut = placementWithAccount(null, 'signed-out')
  assert.equal(signedOut.show, true)
  assert.deepEqual(flags(signedOut), ['local:on', 'remote:off', 'ephemeral:off'])
  assert.match(signedOut.note ?? '', /Sign in to Pixel Office to use remote agents/)
  // Unknown account keeps the old hide-when-setting-off matrix.
  const hidden = placementWithAccount(office({ entitlement: { allowed: false, reason: 'setting_off', message: null, upgradeUrl: null } }), null)
  assert.equal(hidden.show, false)
})

test('placementWithAccount: account preference beats an older setting_off payload', () => {
  const v = placementWithAccount(office({
    kinds: [],
    entitlement: { allowed: false, reason: 'setting_off', message: 'off', upgradeUrl: null }
  }), account())
  assert.equal(v.show, true)
  assert.deepEqual(flags(v), ['local:on', 'remote:on', 'ephemeral:on'])
})

test('placementWithAccount: office hard blocks and membership still disable', () => {
  const premium = placementWithAccount(office({
    saasMode: true, kinds: [],
    entitlement: { allowed: false, reason: 'premium_required', message: null, upgradeUrl: 'https://x.test/billing' }
  }), account())
  assert.deepEqual(flags(premium), ['local:on', 'remote:off', 'ephemeral:off'])
  assert.equal(premium.note, 'Available on Premium')
  assert.equal(premium.upgradeUrl, 'https://x.test/billing')

  const member = placementWithAccount(office({ canCreate: false }), account())
  assert.match(member.note ?? '', /can’t add cloud agents/)

  const oneKind = placementWithAccount(office({ kinds: ['ephemeral'] }), account())
  assert.deepEqual(flags(oneKind), ['local:on', 'remote:off', 'ephemeral:on'])

  const loading = placementWithAccount(null, account(), false)
  assert.deepEqual(flags(loading), ['local:on', 'remote:off', 'ephemeral:off'])
  assert.equal(loading.note, null)

  const unsupported = placementWithAccount(null, account(), true)
  assert.match(unsupported.note ?? '', /doesn’t support cloud agents/)
})

test('cloudOptsForSubmit lets an account-allowed kind through setting_off', () => {
  const o = office({ kinds: [], entitlement: { allowed: false, reason: 'setting_off', message: null, upgradeUrl: null } })
  const patched = cloudOptsForSubmit(o, 'ephemeral', account())
  const body = buildCloudPayload({ placement: 'ephemeral', name: 'Rex', brief: 'Write hello.txt', provider: 'grok' }, patched)
  assert.ok('body' in body)
  const blocked = cloudOptsForSubmit(o, 'ephemeral', account({
    ephemeral: { available: false, enabled: false, reason: 'Turned off in settings' }
  }))
  assert.match((buildCloudPayload({ placement: 'ephemeral', name: 'Rex', brief: 'x', provider: 'grok' }, blocked) as { error: string }).error, /aren’t available/)
})

test('remoteRunGate fails open until the account answers, then closed', () => {
  assert.equal(remoteRunGate({ state: 'loading' }).blocked, false)
  assert.equal(remoteRunGate({ state: 'unsupported' }).blocked, false)
  assert.equal(remoteRunGate({ state: 'error', message: 'nope' }).blocked, false)
  assert.equal(remoteRunGate({ state: 'signed-out' }).reason, SIGN_IN_REMOTE)
  assert.equal(remoteRunGate({ state: 'ok', account: account() }).blocked, false)
  const off = remoteRunGate({ state: 'ok', account: account({ remote: { available: false, enabled: false, reason: 'Turned off in settings' } }) })
  assert.equal(off.blocked, true)
  assert.equal(off.reason, 'Turned off in settings')
  assert.equal(signedOutAccount().ephemeral.reason, 'Sign in to Pixel Office to use ephemeral agents')
})
