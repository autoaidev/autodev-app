// Pure start-flow rules: copy, repo mode, uploads, idempotency, error bodies.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'

const limits = { maxFileMB: 25, maxFiles: 2, dailyMBLeft: 10, accept: ['image/png', 'application/pdf', 'text/plain'] }

const hours = {
  saas: true,
  remainingMinutes: 120,
  minStartMinutes: 15,
  periodEnd: '2026-01-01T00:00:00Z',
  plan: 'free',
  canStart: true,
  purchasable: true
}

function preflight(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    signedIn: true,
    github: { connected: true, login: 'ada' },
    providers: [{ id: 'claude', label: 'Claude', connected: true }],
    cloud: { remoteEnabled: true, reason: null },
    hours,
    caps: { ownerActive: 0, ownerMax: 5 },
    hosting: { available: true, needsPlan: false, plans: [{ key: 'small', name: 'Small', priceCents: 900, currency: 'eur', purchasable: true }] },
    uploads: { maxFileMB: 25, maxFiles: 10, dailyMBLeft: 100, accept: ['image/png', 'text/plain'] },
    ...over
  }
}

test('start copy, host switch, repo mode, and idempotency', async () => {
  const flow = await importBundled('src/shared/startFlow.ts')
  assert.equal(flow.hoursSentence({ ...hours, saas: false }), '')
  assert.match(flow.hoursSentence(hours), /2 h free this month/)
  assert.match(flow.hoursSentence({ ...hours, remainingMinutes: 38 }), /capped at 38 min/)
  assert.match(flow.hoursSentence({ ...hours, canStart: false, remainingMinutes: 0 }), /2 free hours/)
  assert.match(flow.hoursSentence({ ...hours, plan: 'pro', canStart: false, remainingMinutes: 0 }), /included hours/)
  assert.match(flow.capsSentence({ ownerActive: 5, ownerMax: 5 }), /5 cloud runs/)

  const hidden = preflight({ hosting: { available: true, needsPlan: true, plans: [{ key: 'small', name: 'Small', priceCents: 900, currency: 'eur', purchasable: false }] } })
  assert.equal(flow.showHostSwitch(hidden), false)
  assert.equal(flow.showHostSwitch(preflight()), true)
  assert.equal(flow.showHostSwitch(preflight({ hosting: { available: false, needsPlan: false, purchasable: true, plans: [] } })), false)
  assert.match(flow.hostingNote({ enabled: true, available: true, needsPlan: true, plan: null }), /Pro or Max/)

  const presets = flow.FALLBACK_PRESETS
  const made = flow.presetById('fullstack-app', presets)
  const shop = flow.presetById('storefront', presets)
  const bug = flow.presetById('bug-fix', presets)
  assert.equal(made.repoMode, 'new')
  assert.equal(shop.repoMode, 'new')
  assert.equal(bug.repoMode, 'existing')
  assert.match(flow.repoModeError(made, 'existing'), /new repository/)
  assert.match(flow.repoModeError(bug, 'new'), /already have/)
  assert.equal(flow.repoModeError(flow.presetById('landing-page', presets), 'existing'), '')

  const key = flow.newIdempotencyKey()
  assert.equal(flow.nextIdempotencyKey(key, true), key)
  assert.notEqual(flow.nextIdempotencyKey(key, false), key)
  assert.notEqual(flow.replacementIdempotencyKey(key), key)
  assert.equal(flow.LAUNCH_CHANGED_NOTE, 'Your changes start a new launch')
  const changed = { ok: false as const, status: 409, message: flow.LAUNCH_CHANGED_NOTE, resend: false, code: 'launch_changed' }
  assert.equal(flow.isLaunchChanged(changed), true)
  assert.equal(flow.launchChangedAction(changed, false), 'relaunch')
  assert.equal(flow.launchChangedAction(changed, true), 'keep')
  assert.equal(flow.launchChangedAction({ ...changed, relaunched: true }, false), 'keep')
  const busy = { ok: false as const, status: 409, message: 'Another launch is still running.', resend: false }
  assert.equal(flow.isLaunchChanged(busy), false)
  assert.equal(flow.launchChangedAction(busy, false), 'keep')

  assert.equal(flow.settledUploadCount([
    { pending: true, kind: 'file', uploadId: 'pending-1' },
    { pending: false, kind: 'file', uploadId: 'done-1' },
    { pending: false, kind: 'url' },
    { error: 'nope', pending: false, kind: 'file', uploadId: 'bad-1' }
  ]), 2)

  const chip = { id: 'c1', name: 'shot.png', kind: 'image', size: 10, mime: 'image/png', uploadId: 'up-1' }
  const ready = flow.readyToStart({
    signedIn: true, launching: false, prompt: '', chips: [chip], preset: null,
    repoMode: 'new', repoReady: true, preflight: preflight(), providerId: 'claude', hostOn: false, plan: null
  })
  assert.equal(ready.disabled, false)
  const empty = flow.readyToStart({ ...{
    signedIn: true, launching: false, prompt: '   ', chips: [], preset: null,
    repoMode: 'new', repoReady: true, preflight: preflight(), providerId: 'claude', hostOn: false, plan: null
  } })
  assert.equal(empty.disabled, true)

  const body = flow.buildLaunchBody({
    idempotencyKey: key,
    prompt: '',
    presetId: null,
    plan: { templateId: 'auto', officeName: 'Bakery', roles: [{ title: 'Builder', personality: '', skills: [], count: 1, leader: true }], reason: 'Auto', source: 'auto' },
    repo: { mode: 'new', name: 'bakery', private: true },
    uploadIds: ['up-1'],
    urls: [],
    provider: 'claude'
  })
  assert.equal(body.idempotencyKey, key)
  assert.equal(body.prompt, '')
  assert.equal('host' in body, false)
})

test('start rejects bad files, long pastes, and unverified-email errors', async () => {
  const flow = await importBundled('src/shared/startFlow.ts')
  assert.match(flow.rejectUpload({ name: 'a.pdf', size: 26 * 1024 * 1024, mime: 'application/pdf' }, limits, 0) ?? '', /PDF over 25 MB/)
  assert.match(flow.rejectUpload({ name: 'page.html', size: 20, mime: 'text/html' }, limits, 0) ?? '', /isn't supported/)
  assert.match(flow.rejectUpload({ name: 'notes.txt', size: 11 * 1024 * 1024, mime: 'text/plain' }, limits, 0) ?? '', /Daily/)
  assert.match(flow.rejectUpload({ name: 'notes.txt', size: 10, mime: 'text/plain' }, limits, 2) ?? '', /up to 2/)
  assert.equal(flow.rejectUpload({ name: 'notes.txt', size: 10, mime: 'text/plain' }, limits, 1), null)

  assert.equal(flow.pasteShouldIntercept({ fileCount: 1, text: '', room: 100 }), true)
  assert.equal(flow.pasteShouldIntercept({ fileCount: 0, text: 'short', room: 100 }), false)
  assert.equal(flow.pasteShouldIntercept({ fileCount: 0, text: 'x'.repeat(20), room: 5 }), true)
  assert.equal(flow.planClipboard({ text: 'x'.repeat(20), image: false, fileUris: [] }, 5).kind, 'text-file')
  assert.equal(flow.planClipboard({ text: 'hello', image: false, fileUris: [] }, 100).kind, 'insert')
  assert.equal(flow.planClipboard({ text: 'https://example.com/a', image: false, fileUris: [] }, 100).kind, 'url')

  const verify = 'Verify your email before starting a cloud run. Resend the verification email: /api/email/resend-verification'
  const denied = flow.interpretStartBody(403, { message: verify })
  assert.equal(denied.ok, false)
  assert.equal(denied.resend, true)
  assert.equal(denied.message.includes('/api/email'), false)
  assert.match(denied.message, /Verify your email/)
  const notVerify = flow.interpretStartBody(422, { message: verify })
  assert.equal(notVerify.resend, false)
  const field = flow.interpretStartBody(422, { message: 'The given data was invalid.', errors: { repo: ['This starting point makes a new repository.'] } })
  assert.equal(field.message, 'This starting point makes a new repository.')
  const changedBody = flow.interpretStartBody(409, {
    code: 'launch_changed',
    error: 'launch_changed',
    message: 'Your changes start a new launch'
  })
  assert.equal(changedBody.ok, false)
  assert.equal(changedBody.status, 409)
  assert.equal(changedBody.code, 'launch_changed')
  assert.equal(changedBody.message, 'Your changes start a new launch')
  const codedOnly = flow.interpretStartBody(409, { code: 'launch_changed', error: 'launch_changed' })
  assert.equal(codedOnly.code, 'launch_changed')
  assert.equal(codedOnly.message, 'Your changes start a new launch')
  const stillRunning = flow.interpretStartBody(409, { error: 'Another launch is still running.', message: 'Another launch is still running.' })
  assert.equal(stillRunning.code, undefined)
  assert.match(stillRunning.message, /still running/)
  const messyCode = flow.interpretStartBody(409, { code: 'Not A Code', message: 'No.' })
  assert.equal(messyCode.code, undefined)
  const leaked = flow.interpretStartBody(422, { message: 'bad pat_office_secret_value Bearer abcdefgh' })
  assert.equal(JSON.stringify(leaked).includes('pat_office'), false)
  assert.equal(JSON.stringify(leaked).includes('Bearer abcdefgh'), false)
  const leakedField = flow.interpretStartBody(422, { message: 'no', errors: { repo: ['token pat_office_secret_value'] } })
  assert.equal(JSON.stringify(leakedField).includes('pat_office'), false)
  const leakedOk = flow.interpretStartBody(200, { note: 'pat_office_secret_value' })
  assert.equal(JSON.stringify(leakedOk).includes('pat_office'), false)
  assert.equal(flow.startPathAllowed("/api/start/github/repos?q=a!'()~*&page=1"), true)
  assert.equal(flow.startPathAllowed('/api/start/../secrets'), false)
  const blocked = flow.readyToStart({
    signedIn: true, launching: false, prompt: 'A bakery site', chips: [], preset: null,
    repoMode: 'new', repoReady: true, preflight: null, providerId: null, hostOn: false, plan: null
  })
  assert.equal(blocked.disabled, true)

  const limit = flow.createLimiter(3)
  let active = 0
  let max = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const tasks = Array.from({ length: 6 }, () => limit(async () => {
    active += 1
    max = Math.max(max, active)
    await gate
    active -= 1
  }))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(max, 3)
  assert.equal(active, 3)
  release()
  await Promise.all(tasks)
  assert.equal(active, 0)
})
