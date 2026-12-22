// What a composer says after a send: only what the app can know, one wording for
// the Chat tab and the office stream, and never a raw route or status code.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { sendNoteFor, deliveredNote, isConfirmed, plainSendError, savedAsTaskText, sendNoteTtlMs } from '../src/renderer/src/components/agent/sendOutcome.ts'
import { steerAnswerOf } from '../src/shared/steerAnswer.ts'
import { classifyHookActivity, ORPHAN_PAUSE_MAX_AGE_MS } from '../src/main/hookActivity.ts'
import { importBundled } from './_bundle.mts'

const { runsElsewhere } = await importBundled<typeof import('../src/renderer/src/services/model.ts')>('src/renderer/src/services/model.ts')

const read = (p: string): string => readFileSync(new URL('../' + p, import.meta.url), 'utf8')

test('a live loop took it: "Sent", never "Delivered" before the CLI confirms', () => {
  const n = sendNoteFor({ ok: true, messageId: 'ab12' }, 'QA Tester')
  assert.deepEqual(n, { tone: 'sent', text: '↗ Sent to QA Tester', messageId: 'ab12' })
  assert.equal(isConfirmed(n, [{ id: 'm-ab12' }]), false, 'in the feed, not confirmed yet')
  assert.equal(isConfirmed(n, [{ id: 'm-zz', deliveredAt: 5 }]), false, 'another message')
  assert.equal(isConfirmed(n, [{ id: 'm-ab12', deliveredAt: 5 }]), true)
  assert.equal(deliveredNote('QA Tester').text, '✓ Delivered to QA Tester')
  assert.equal(isConfirmed(sendNoteFor({ ok: true }, 'X'), [{ id: 'm-undefined', deliveredAt: 1 }]), false, 'no id, no upgrade')
})

test('queued means saved as a task, worded from reach — never "busy"', () => {
  const offline = sendNoteFor({ ok: true, queued: true, reach: 'offline' }, 'Docs Writer')
  assert.equal(offline.tone, 'saved')
  assert.equal(offline.text, 'Saved as a task — Docs Writer isn’t running right now; it picks this up when it starts.')
  assert.equal(sendNoteFor({ ok: true, queued: true }, 'Docs Writer').text, offline.text, 'no reach from an older office: the offline wording')
  assert.match(savedAsTaskText('A', 'check'), /next checks the office/)
  assert.match(savedAsTaskText('A', 'wake'), /woken/)
  assert.match(savedAsTaskText('A', 'loop'), /picks it up from its queue/)
  for (const r of ['loop', 'wake', 'check', 'offline'] as const) assert.doesNotMatch(savedAsTaskText('A', r), /busy/i)
})

test('a failure is a plain sentence: no route, no status code, punctuation between sentences', () => {
  const cases: [string, RegExp][] = [
    ['POST /api/agents/21/steer → 403', /^You can’t message this agent \(read-only access\)\.$/],
    ['POST /api/agents/21/steer → 404', /no longer in the office\.$/],
    ['POST /api/agents/21/steer → 401', /sign-in has ended/],
    ['Not connected to a pixel-office.', /sign-in has ended/],
    ['POST /api/agents/21/steer → 422', /did not accept/],
    ['POST /api/agents/21/steer → 500', /had a problem/],
    ['fetch failed — check the office URL and your connection', /^Couldn’t reach Pixel Office\./],
    ['TypeError: something odd', /^Something went wrong/]
  ]
  for (const [raw, want] of cases) {
    const text = plainSendError(raw)
    assert.match(text, want, raw)
    assert.doesNotMatch(text, /\/api\/|→|\b[45]\d\d\b|https?:/, `no raw detail in: ${text}`)
    const note = sendNoteFor({ error: raw }, 'Lead')
    assert.equal(note.text, `Not sent. ${text} Your message is still in the box.`)
    assert.equal(sendNoteTtlMs(note.tone), null, 'an error stays until the next edit')
  }
})

test('both composers take their words from sendOutcome (no second wording)', () => {
  for (const f of ['src/renderer/src/components/agent/ChatTab.tsx', 'src/renderer/src/components/office/AgentStream.tsx']) {
    const src = read(f)
    assert.match(src, /sendNoteFor\(/, f)
    assert.doesNotMatch(src, /Delivered to|Queued —|is busy|Not sent —/, `${f} words nothing itself`)
  }
})

test('main passes reach and messageId through, and drops what it does not know', () => {
  assert.deepEqual(steerAnswerOf({ delivered: true, queued: false, taskId: null, reach: 'loop', messageId: 'a1' }), { ok: true, reach: 'loop', messageId: 'a1' })
  assert.deepEqual(steerAnswerOf({ delivered: false, queued: true, taskId: 't9', reach: 'offline', messageId: null }), { ok: true, queued: true, reach: 'offline' })
  assert.deepEqual(steerAnswerOf({ queued: true, reach: 'teleport' }), { ok: true, queued: true })
  assert.deepEqual(steerAnswerOf(undefined), { ok: true })
})

test('a sign-in pause with no loop here is believed only while it is recent', () => {
  const NOW = 1_000_000_000_000
  const at = (ago: number): string => new Date(NOW - ago).toISOString()
  const tail = (ago: number): string => JSON.stringify({ hook_event_name: 'reauth_required', timestamp: at(ago) })
  const twoHours = 2 * 3600_000
  // A loop runs here (no cutoff passed): the pause is its state however old.
  assert.equal(classifyHookActivity(tail(twoHours), NOW, NOW - twoHours), 'needs-auth')
  // No loop here: two hours old is history, a minute old still counts.
  assert.equal(classifyHookActivity(tail(twoHours), NOW, NOW - twoHours, undefined, ORPHAN_PAUSE_MAX_AGE_MS), 'idle')
  assert.equal(classifyHookActivity(tail(60_000), NOW, NOW - 60_000, undefined, ORPHAN_PAUSE_MAX_AGE_MS), 'needs-auth')
  assert.match(read('src/main/agentManager.ts'), /since === undefined \? ORPHAN_PAUSE_MAX_AGE_MS : undefined/)
})

test('online in the office with no loop on this computer = it runs elsewhere; retry starts nothing', () => {
  assert.equal(runsElsewhere({ online: true, localLoop: false }), true)
  assert.equal(runsElsewhere({ online: true, localLoop: true }), false, 'it runs here')
  assert.equal(runsElsewhere({ online: false, localLoop: false }), false, 'stopped: starting it here is fine')
  assert.equal(runsElsewhere({ online: true, localLoop: false, officeOperate: true }), false, 'operated in a terminal here')
  assert.equal(runsElsewhere({ online: true }), false, 'unknown is not "elsewhere"')
  assert.equal(runsElsewhere(null), false)
  const store = read('src/renderer/src/services/agentStore.ts')
  const retry = store.slice(store.indexOf('async retryAfterSignIn'), store.indexOf('async remove('))
  assert.ok(retry.indexOf('runsElsewhere(a)') > 0 && retry.indexOf('runsElsewhere(a)') < retry.indexOf('actions.restart(path)'), 'checked before any restart')
  assert.match(retry, /agentState\(path\)/, 'it looks again first')
  // Every retry surface goes through it.
  for (const f of ['src/renderer/src/components/agent/AgentDetail.tsx', 'src/renderer/src/views/OfficeView.tsx', 'src/renderer/src/views/FleetView.tsx']) {
    assert.match(read(f), /retryAfterSignIn\(/, f)
  }
})
