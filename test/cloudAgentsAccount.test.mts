// Account contract for remote & ephemeral agents, and how it gates "Where it runs"
// and "Run remotely". Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeCloudAgentsAccount, formatCreditLine, remoteRunGate, remoteCliSignInVisible,
  signedOutAccount, unsupportedAccount, SIGN_IN_REMOTE, CloudAgentsCache,
  TURNED_OFF_IN_SETTINGS as ACCOUNT_TURNED_OFF,
  type CloudAgentsAccount, type CloudAgentsFetch
} from '../src/shared/cloudAgentsAccount.ts'
import { placementWithAccount, cloudOptsForSubmit, buildCloudPayload, noteParts, TURNED_OFF_IN_SETTINGS, type CloudTeammateOptions } from '../src/shared/cloudTeammate.ts'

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
    credit: {
      unit: 'minutes', included_minutes: 120, used_minutes: 40, remaining_minutes: 80.9,
      plan: 'free', period_end: '2026-01-01T00:00:00Z'
    },
    saas_mode: true
  }
  const wrapped = normalizeCloudAgentsAccount({ success: true, data: raw })
  assert.equal(wrapped?.remote.reason, 'Turned off in settings')
  assert.equal(wrapped?.remote.available, false)
  assert.equal(wrapped?.ephemeral.reason, null)
  assert.equal(wrapped?.credit?.remaining_minutes, 80)
  assert.equal(wrapped?.credit?.plan, 'free')
  assert.equal(wrapped?.saas_mode, true)
  // A retired cents credit does not drop the switches and never becomes a dollar line.
  const cents = { currency: 'usd', monthly_cents: 500, used_cents: 150, remaining_cents: 350, period_end: '2026-01-01T00:00:00Z' }
  const noCredit = normalizeCloudAgentsAccount({ ...raw, credit: cents })
  assert.equal(noCredit?.credit, null)
  assert.equal(noCredit?.remote.enabled, false)
  assert.equal(formatCreditLine(noCredit?.credit), null)
  assert.equal(JSON.stringify(noCredit).includes('$'), false)
  // Malformed minutes credit is absent, switches stay.
  const bad = normalizeCloudAgentsAccount({ ...raw, credit: { unit: 'minutes', included_minutes: 120 } })
  assert.equal(bad?.credit, null)
  assert.equal(bad?.remote.available, false)
})

test('reason_code off is the account switch, English text is only the fallback', () => {
  assert.equal(ACCOUNT_TURNED_OFF, TURNED_OFF_IN_SETTINGS)
  const coded = normalizeCloudAgentsAccount({
    remote: { available: false, enabled: false, reason: 'Agentes remotos desactivados', reason_code: 'off' },
    ephemeral: { available: false, enabled: false, reason: 'Turned off in settings' },
    saas_mode: true
  })
  assert.equal(coded?.remote.reasonCode, 'off')
  assert.equal(coded?.remote.reason, TURNED_OFF_IN_SETTINGS)
  assert.equal(coded?.ephemeral.reasonCode, null)
  assert.equal(coded?.ephemeral.reason, TURNED_OFF_IN_SETTINGS)
  const view = placementWithAccount(office(), coded)
  assert.equal(noteParts(view.note).filter((p) => p.settingsLink).length, 2)

  // A different code keeps the server's sentence, so it is not treated as the switch.
  const hours = normalizeCloudAgentsAccount({
    remote: { available: false, enabled: false, reason: 'Monthly hours are used up', reason_code: 'hours' },
    ephemeral: { available: true, enabled: true, reason: null, reason_code: 'off' },
    saas_mode: false
  })
  assert.equal(hours?.remote.reason, 'Monthly hours are used up')
  assert.equal(hours?.remote.reasonCode, null)
  assert.equal(hours?.ephemeral.reason, null)
  assert.equal(hours?.ephemeral.reasonCode, null)
  assert.equal(noteParts(placementWithAccount(office(), hours).note).some((p) => p.settingsLink), false)

  // Available wins over a stray off code: the kind can still be used.
  const stray = normalizeCloudAgentsAccount({
    remote: { available: true, enabled: true, reason: 'Turned off in settings', reason_code: 'off' },
    ephemeral: { available: true, enabled: false, reason: null },
    saas_mode: false
  })
  assert.equal(stray?.remote.available, true)
  assert.equal(stray?.remote.reason, null)
  assert.equal(stray?.remote.reasonCode, null)

  // Pixel Office sends turned_off, not off. Same switch, same settings sentence.
  const turned = normalizeCloudAgentsAccount({
    remote: { available: false, enabled: false, reason: 'Cloud agents are off', reason_code: 'turned_off' },
    ephemeral: { available: false, enabled: false, reason: 'Monthly hours are used up', reason_code: 'hours_exhausted' },
    saas_mode: true
  })
  assert.equal(turned?.remote.reasonCode, 'turned_off')
  assert.equal(turned?.remote.reason, TURNED_OFF_IN_SETTINGS)
  assert.equal(turned?.ephemeral.reasonCode, null, 'hours_exhausted is not the account switch')
  assert.equal(turned?.ephemeral.reason, 'Monthly hours are used up')
  assert.equal(noteParts(placementWithAccount(office(), turned).note).filter((p) => p.settingsLink).length, 1)

  const signed = normalizeCloudAgentsAccount({
    remote: { available: false, enabled: false, reason: 'Sign in to use remote agents', reason_code: 'not_signed_in' },
    ephemeral: { available: true, enabled: true, reason: null },
    saas_mode: false
  })
  assert.equal(signed?.remote.reasonCode, null)
  assert.equal(signed?.remote.reason, 'Sign in to use remote agents')
})

test('formatCreditLine: hours and minutes, plan name only when it is not free', () => {
  const now = new Date('2026-06-15T12:00:00Z')
  const minutes = {
    unit: 'minutes' as const, included_minutes: 120, used_minutes: 40, remaining_minutes: 80,
    plan: 'free' as const, period_end: '2026-01-01T00:00:00.000Z'
  }
  assert.equal(formatCreditLine(minutes, now), '1 h 20 min of 2 h left · resets Jan 1')
  assert.equal(formatCreditLine({ ...minutes, plan: 'starter' }, now), '1 h 20 min of 2 h left · Starter · resets Jan 1')
  assert.equal(formatCreditLine({ ...minutes, plan: 'pro', period_end: '2027-01-01T00:00:00Z' }, now), '1 h 20 min of 2 h left · Pro · resets Jan 1, 2027')
  assert.equal(formatCreditLine({ ...minutes, remaining_minutes: 40, included_minutes: 120 }, now), '40 min of 2 h left · resets Jan 1')
  assert.equal(formatCreditLine({ ...minutes, remaining_minutes: 120, included_minutes: 120, period_end: 'not-a-date' }, now), '2 h of 2 h left')
  assert.equal(formatCreditLine(null), null)
  // The old cents shape is unknown: hide the line, never show $.
  const hidden = formatCreditLine({ currency: 'usd', monthly_cents: 500, remaining_cents: 350, period_end: '2026-01-01T00:00:00Z' } as never, now)
  assert.equal(hidden, null)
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
  assert.match(v.note ?? '', /Remote: Turned off in settings/)
  assert.match(v.note ?? '', /Ephemeral: Monthly credit used up/)
  assert.equal(noteParts(v.note).some((p) => p.settingsLink && p.text === 'Turned off in settings'), true)
  assert.equal(noteParts(v.note).filter((p) => p.settingsLink).length, 1)
  // Signed out still shows both, disabled, with the sign-in reasons.
  const signedOut = placementWithAccount(null, 'signed-out')
  assert.equal(signedOut.show, true)
  assert.deepEqual(flags(signedOut), ['local:on', 'remote:off', 'ephemeral:off'])
  assert.match(signedOut.note ?? '', /Sign in to Pixel Office to use remote agents/)
  // Unknown account keeps the old hide-when-setting-off matrix.
  const hidden = placementWithAccount(office({ entitlement: { allowed: false, reason: 'setting_off', message: null, upgradeUrl: null } }), null)
  assert.equal(hidden.show, false)
})

test('placementWithAccount: office setting_off is stricter than an available account', () => {
  const v = placementWithAccount(office({
    kinds: [],
    entitlement: { allowed: false, reason: 'setting_off', message: 'off', upgradeUrl: null }
  }), account())
  assert.equal(v.show, true)
  assert.deepEqual(flags(v), ['local:on', 'remote:off', 'ephemeral:off'])
  assert.match(v.note ?? '', /Remote: off/)
  assert.match(v.note ?? '', /Ephemeral: off/)
  // No office message → the standard sentence, which links to Settings.
  const plain = placementWithAccount(office({
    kinds: [],
    entitlement: { allowed: false, reason: 'setting_off', message: null, upgradeUrl: null }
  }), account())
  assert.match(plain.note ?? '', /Remote: Turned off in settings/)
})

test('placementWithAccount: office hard blocks and membership still disable', () => {
  const premium = placementWithAccount(office({
    saasMode: true, kinds: [],
    entitlement: { allowed: false, reason: 'premium_required', message: null, upgradeUrl: 'https://x.test/billing' }
  }), account())
  assert.deepEqual(flags(premium), ['local:on', 'remote:off', 'ephemeral:off'])
  assert.equal(premium.note, 'Remote: Available on Premium · Ephemeral: Available on Premium')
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

  // 404 on the account route: both kinds available, no credit. Office setting_off still wins.
  const older = unsupportedAccount()
  assert.equal(older.credit, null)
  assert.equal(older.remote.available, true)
  assert.equal(older.ephemeral.available, true)
  const offered = placementWithAccount(office(), older)
  assert.deepEqual(flags(offered), ['local:on', 'remote:on', 'ephemeral:on'])
  const officeOff = placementWithAccount(office({
    entitlement: { allowed: false, reason: 'setting_off', message: null, upgradeUrl: null }
  }), older)
  assert.deepEqual(flags(officeOff), ['local:on', 'remote:off', 'ephemeral:off'])
})

test('cloudOptsForSubmit does not enable a kind the office has turned off', () => {
  const o = office({ kinds: [], entitlement: { allowed: false, reason: 'setting_off', message: null, upgradeUrl: null } })
  const patched = cloudOptsForSubmit(o, 'ephemeral', account())
  const refused = buildCloudPayload({ placement: 'ephemeral', name: 'Rex', brief: 'Write hello.txt', provider: 'grok' }, patched)
  assert.match((refused as { error: string }).error, /aren’t available/)
  const blocked = cloudOptsForSubmit(o, 'ephemeral', account({
    ephemeral: { available: false, enabled: false, reason: 'Turned off in settings' }
  }))
  assert.match((buildCloudPayload({ placement: 'ephemeral', name: 'Rex', brief: 'x', provider: 'grok' }, blocked) as { error: string }).error, /aren’t available/)
  // Both sides allow it: an empty kinds list is filled in and the body is sent.
  const open = cloudOptsForSubmit(office({ kinds: [] }), 'ephemeral', account())
  const body = buildCloudPayload({ placement: 'ephemeral', name: 'Rex', brief: 'Write hello.txt', provider: 'grok' }, open)
  assert.ok('body' in body)
})

test('remoteRunGate blocks only an explicit available:false', () => {
  assert.equal(remoteRunGate({ state: 'loading' }).blocked, false)
  assert.equal(remoteRunGate({ state: 'unsupported' }).blocked, false)
  assert.equal(remoteRunGate({ state: 'error', message: 'nope' }).blocked, false)
  // The app is not connected. Run remotely uses the CLI login, so this does not block.
  assert.equal(remoteRunGate({ state: 'signed-out' }).blocked, false)
  assert.equal(remoteRunGate({ state: 'signed-out' }).reason, null)
  assert.equal(remoteRunGate(null).blocked, false)
  assert.equal(remoteRunGate({ state: 'ok', account: account() }).blocked, false)
  const off = remoteRunGate({ state: 'ok', account: account({ remote: { available: false, enabled: false, reason: 'Turned off in settings' } }) })
  assert.equal(off.blocked, true)
  assert.equal(off.reason, 'Turned off in settings')
  assert.equal(signedOutAccount().ephemeral.reason, 'Sign in to Pixel Office to use ephemeral agents')
  assert.equal(SIGN_IN_REMOTE.includes('Sign in'), true)
})

test('CLI logged in and the app signed out: Run remotely is not blocked; the CLI form stays when the CLI needs it', () => {
  const appSignedOut = { state: 'signed-out' as const }
  // CLI already logged in: do not block, and do not show the CLI sign-in form.
  assert.equal(remoteRunGate(appSignedOut).blocked, false)
  assert.equal(remoteCliSignInVisible(appSignedOut, false), false)
  // CLI still needs a sign-in: the form stays visible even though the app is signed out.
  assert.equal(remoteCliSignInVisible(appSignedOut, true), true)
  assert.equal(remoteCliSignInVisible(appSignedOut, true, true), false)
  // An explicit server refusal hides the form and blocks the run.
  const refused = { state: 'ok' as const, account: account({ remote: { available: false, enabled: false, reason: 'Turned off in settings' } }) }
  assert.equal(remoteRunGate(refused).blocked, true)
  assert.equal(remoteCliSignInVisible(refused, true), false)
  assert.equal(remoteCliSignInVisible({ state: 'unsupported' }, true), true)
})

test('CloudAgentsCache: one GET for concurrent callers, refresh keeps the previous view', async () => {
  const cache = new CloudAgentsCache()
  let calls = 0
  let release!: (v: CloudAgentsFetch) => void
  const gate = new Promise<CloudAgentsFetch>((r) => { release = r })
  const fetch = (): Promise<CloudAgentsFetch> => { calls++; return gate }
  const a = cache.load('office|a', fetch)
  const b = cache.load('office|a', fetch)
  const c = cache.load('office|a', fetch)
  assert.equal(calls, 1)
  assert.equal(cache.view.state, 'loading')
  const answer: CloudAgentsFetch = { state: 'ok', account: account() }
  release(answer)
  await Promise.all([a, b, c])
  assert.equal(cache.view.state, 'ok')
  assert.equal(calls, 1)

  let release2!: (v: CloudAgentsFetch) => void
  const gate2 = new Promise<CloudAgentsFetch>((r) => { release2 = r })
  const fetch2 = (): Promise<CloudAgentsFetch> => { calls++; return gate2 }
  const again = cache.load('office|a', fetch2)
  const again2 = cache.load('office|a', fetch2, { fresh: true })
  // A non-fresh load is a no-op once an answer is cached, so it does not join
  // the refresh. The two fresh callers share one GET.
  assert.equal(calls, 2)
  assert.equal(cache.view.state, 'ok', 'stale view stays while the refresh is in flight')
  release2({ state: 'ok', account: account({ saas_mode: true }) })
  await again
  await again2
  assert.equal(cache.view.state, 'ok')
  assert.equal((cache.view as { account: CloudAgentsAccount }).account.saas_mode, true)

  // A failed refresh keeps the previous answer.
  const boom = cache.load('office|a', async () => { calls++; throw new Error('offline') }, { fresh: true })
  await boom
  assert.equal(cache.view.state, 'ok')
  assert.equal(cache.key, 'office|a')
})

test('CloudAgentsCache: an error result keeps the last ok view', async () => {
  const cache = new CloudAgentsCache()
  await cache.load('office|a', async () => ({ state: 'ok', account: account({ saas_mode: true }) }))
  await cache.load('office|a', async () => ({ state: 'error', message: 'network down' }), { fresh: true })
  assert.equal(cache.view.state, 'ok')
  assert.equal((cache.view as { account: CloudAgentsAccount }).account.saas_mode, true)
  assert.equal(cache.key, 'office|a')

  // No previous ok answer: the error is the view.
  const first = new CloudAgentsCache()
  await first.load('office|b', async () => ({ state: 'error', message: 'network down' }))
  assert.equal(first.view.state, 'error')
  assert.equal((first.view as { message: string }).message, 'network down')

  // A real answer still replaces ok. A later error keeps that replacement's ok, not a signed-out.
  await first.load('office|b', async () => ({ state: 'ok', account: account() }), { fresh: true })
  await first.load('office|b', async () => ({ state: 'signed-out' }), { fresh: true })
  assert.equal(first.view.state, 'signed-out')
  await first.load('office|b', async () => ({ state: 'ok', account: account({ saas_mode: true }) }), { fresh: true })
  await first.load('office|b', async () => ({ state: 'unsupported' }), { fresh: true })
  assert.equal(first.view.state, 'unsupported')
})

test('CloudAgentsCache: signing out during a GET does not drop the next sign-in', async () => {
  const cache = new CloudAgentsCache()
  let calls = 0
  let releaseFirst!: (v: CloudAgentsFetch) => void
  const firstGate = new Promise<CloudAgentsFetch>((r) => { releaseFirst = r })
  const first = cache.load('office|a', () => { calls++; return firstGate })
  assert.equal(cache.view.state, 'loading')

  await cache.load('', async () => { throw new Error('signed-out must not fetch') })
  assert.equal(cache.view.state, 'signed-out')
  assert.equal(cache.key, '')

  let releaseSecond!: (v: CloudAgentsFetch) => void
  const secondGate = new Promise<CloudAgentsFetch>((r) => { releaseSecond = r })
  const second = cache.load('office|a', () => { calls++; return secondGate })
  assert.equal(cache.view.state, 'loading')
  assert.equal(calls, 2, 'the sign-in starts its own GET')

  // The abandoned GET resolving must not satisfy, or overwrite, the new one.
  releaseFirst({ state: 'ok', account: account({ saas_mode: false }) })
  await first
  assert.equal(cache.view.state, 'loading')

  releaseSecond({ state: 'ok', account: account({ saas_mode: true }) })
  await second
  assert.equal(cache.view.state, 'ok')
  assert.equal((cache.view as { account: CloudAgentsAccount }).account.saas_mode, true)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
