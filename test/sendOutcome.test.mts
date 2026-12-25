// What a composer says after a send: only what the app can know, one wording for
// the Chat tab and the office stream, and never a raw route or status code.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { sendNoteFor, deliveredNote, isConfirmed, plainSendError, savedAsTaskText, sendNoteTtlMs } from '../src/renderer/src/components/agent/sendOutcome.ts'
import { isAuthError } from '../src/renderer/src/components/office/officeTypes.ts'
import { steerAnswerOf } from '../src/shared/steerAnswer.ts'
import { classifyHookActivity, unseenLoopActivity, ORPHAN_PAUSE_MAX_AGE_MS } from '../src/main/hookActivity.ts'
import { hostPlaceOf, officeSignInOf } from '../src/main/machineIdentity.ts'
import { importBundled } from './_bundle.mts'

const { runsElsewhere, startRefusal, unseenRetrySettled, retryStartKind, UNSEEN_LOOP_LOCK_NOTE, EXIT_ROOT_BUSY, reauthNoFolderText } = await importBundled<typeof import('../src/renderer/src/services/model.ts')>('src/renderer/src/services/model.ts')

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
  assert.match(read('src/main/agentManager.ts'), /since === undefined && !runsHere \? ORPHAN_PAUSE_MAX_AGE_MS : undefined/)
})

test('"another computer" only when the office says so; an unseen local loop keeps the command and the retry', () => {
  // The office's host report names another machine, online, no loop found here.
  assert.equal(runsElsewhere({ online: true, localLoop: false, runsOn: 'elsewhere' }), true)
  // macOS / Windows: a terminal `autodev start` on THIS computer is never found by the
  // app (localLoop false). The office places it here, or says nothing: not elsewhere.
  assert.equal(runsElsewhere({ online: true, localLoop: false, runsOn: 'here' }), false)
  assert.equal(runsElsewhere({ online: true, localLoop: false }), false, 'cannot tell is not "elsewhere"')
  assert.equal(runsElsewhere({ online: true, localLoop: true, runsOn: 'elsewhere' }), false, 'a loop found here wins over a stale host report')
  assert.equal(runsElsewhere({ online: false, localLoop: false, runsOn: 'elsewhere' }), false, 'stopped: starting it here is fine')
  assert.equal(runsElsewhere({ online: true, localLoop: false, runsOn: 'elsewhere', officeOperate: true }), false, 'operated in a terminal here')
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

test('the office host report: here, elsewhere, or cannot tell', () => {
  const self = { machineFp: 'aa11', osUser: 'me' }
  assert.equal(hostPlaceOf({ machineFp: 'AA11', osUser: 'someone' }, self), 'here', 'this computer, any OS account')
  assert.equal(hostPlaceOf({ machineFp: 'bb22', osUser: 'me' }, self), 'elsewhere')
  assert.equal(hostPlaceOf(null, self), undefined, 'an old CLI reported nothing')
  assert.equal(hostPlaceOf({ osUser: 'me' }, self), undefined)
  assert.equal(hostPlaceOf({ machineFp: 'bb22' }, { osUser: 'me' }), undefined, 'this computer has no fingerprint')
})

test('the office sign-in signal: attention needs-auth / signIn', () => {
  assert.deepEqual(officeSignInOf({ attention: 'needs-auth', signIn: { provider: 'claude', label: 'Claude', command: 'claude /login' } }), { provider: 'claude', command: 'claude /login' })
  assert.deepEqual(officeSignInOf({ attention: 'needs-auth', signIn: null }), {})
  assert.deepEqual(officeSignInOf({ attention: 'needs-auth', signIn: { provider: 'provider' } }), {}, 'the placeholder family is no provider')
  assert.equal(officeSignInOf({ attention: null, signIn: null }), undefined)
  assert.equal(officeSignInOf({ attention: 'provider-down' }), undefined)
  assert.equal(officeSignInOf(undefined), undefined)
})

test('a paused loop the app cannot see never drops out: the office signal outlives the 15-minute cutoff', () => {
  const NOW = 1_000_000_000_000
  const tail = (ago: number): string => JSON.stringify({ hook_event_name: 'reauth_required', timestamp: new Date(NOW - ago).toISOString() })
  const twoHours = 2 * 3600_000
  // What main reads for a folder with no loop found here (macOS / Windows terminal loop).
  const local = classifyHookActivity(tail(twoHours), NOW, NOW - twoHours, undefined, ORPHAN_PAUSE_MAX_AGE_MS)
  assert.equal(local, 'idle', 'the local file alone ages out')
  assert.equal(unseenLoopActivity(local, true), 'needs-auth', 'the office still says it waits for a sign-in')
  assert.equal(unseenLoopActivity(local, false), null, 'no office signal and an old pause: the office status stands')
  // Within 15 minutes the local file is enough, office silent (an older Pixel Office).
  const recent = classifyHookActivity(tail(60_000), NOW, NOW - 60_000, undefined, ORPHAN_PAUSE_MAX_AGE_MS)
  assert.equal(unseenLoopActivity(recent, false), 'needs-auth')
  assert.equal(unseenLoopActivity(null, true), 'needs-auth', 'no folder file at all')
  assert.equal(unseenLoopActivity('working', false), 'working')
  // Wired: the roster's signal reaches readState, and it is asked before the local file.
  const mgr = read('src/main/agentManager.ts')
  assert.match(mgr, /const runsHere = presence\?\.hostPlace === 'here'/)
  assert.match(mgr, /unseenLoopActivity\(this\._localHookActivity\(path, runsHere\), !!presence\?\.signIn\)/)
  assert.match(mgr, /runsOn: presence\?\.hostPlace/)
  assert.match(read('src/main/index.ts'), /hostPlace: a\.hostPlace, signIn: a\.signIn/)
  assert.match(read('src/main/pixelOffice.ts'), /hostPlace: hostPlaceOf\(a\.host, machineSelf\(\)\),\s+signIn: officeSignInOf\(a\)/)
})

test('an unseen loop paused on this computer: the banner has the command and the retry', () => {
  const office = read('src/renderer/src/views/OfficeView.tsx')
  // "elsewhere" in the office needs the host report, never just "no loop found".
  assert.match(office, /a\.hostPlace === 'elsewhere'/)
  assert.doesNotMatch(office, /if \(a\.online\) return 'elsewhere'/, 'online without a folder is not proof of another computer')
  const banner = read('src/renderer/src/components/agent/ReauthHint.tsx')
  assert.match(banner, /away \? \(\s*<ElsewhereText/, 'the command is hidden only when it runs elsewhere')
  assert.match(banner, /noFolder=\{!onRetry\}/, 'no folder here: the hint says so, and there is no retry button')
  assert.match(banner, /reauthNoFolderText/)
  assert.doesNotMatch(reauthNoFolderText('Claude'), /retry/i)
  assert.match(reauthNoFolderText('Claude'), /no folder/i)
  assert.match(reauthNoFolderText('Claude'), /somewhere else/)
})

test('signed out mid-send is shown, and does not refresh the office list', () => {
  const sentence = 'Signed out while this was sending.'
  assert.equal(isAuthError(sentence), false)
  assert.equal(isAuthError('Session expired — reconnect.'), true)
  assert.equal(plainSendError(sentence), sentence)
  assert.match(plainSendError('POST /api/agents/21/steer → 401'), /sign-in has ended/)
  const office = read('src/renderer/src/views/OfficeView.tsx')
  assert.match(office, /isAuthError\(/)
  assert.match(office, /else setActionErr/)
  assert.match(read('src/main/pixelOffice.ts'), /SIGNED_OUT_MID_SEND/)
})

test('a second loop the workspace lock refused is not "Restarted"', () => {
  assert.equal(unseenRetrySettled({ localLoop: true, exitCode: null }), 'pending')
  assert.equal(unseenRetrySettled({ localLoop: false, exitCode: EXIT_ROOT_BUSY }), 'locked')
  assert.equal(unseenRetrySettled({ localLoop: false, exitCode: 0 }), 'pending')
  assert.equal(unseenRetrySettled(null), 'pending')
  // agent:start never returns the lock sentence. A move says "workspace" and is
  // a different refusal; only the harness.lock text is the lock.
  const MOVE_BUSY = 'Your workspace folder is being changed — try again when it finishes.'
  const OWN_SESSION = 'This character is run by your own session in this folder, so AutoDev doesn’t start a loop here.'
  const LOOP_WOULD_JOIN = 'Not started: your own session has, or may have, the conversation open that this agent would continue.'
  assert.equal(retryStartKind('QA runs on another computer, so it is not started here.'), 'elsewhere')
  assert.equal(retryStartKind('Already running in this workspace — another autodev loop or harness owns it (.autodev/harness.lock). Stop that one first, then Start.'), 'locked')
  assert.equal(retryStartKind(MOVE_BUSY), 'other')
  assert.equal(retryStartKind(OWN_SESSION), 'other')
  assert.equal(retryStartKind(LOOP_WOULD_JOIN), 'other')
  assert.match(UNSEEN_LOOP_LOCK_NOTE, /lock|refused/i)
  assert.doesNotMatch(UNSEEN_LOOP_LOCK_NOTE, /Restarted/)
  assert.match(read('src/renderer/src/views/OfficeView.tsx'), /r === 'locked'/)
  assert.match(read('src/renderer/src/components/agent/ReauthHint.tsx'), /outcome === 'locked'/)
  assert.match(read('src/renderer/src/components/agent/AgentDetail.tsx'), /r === 'locked'/)
  // A refusal that is not the lock is thrown. Each retry button catches it and
  // shows the sentence, instead of an unhandled rejection and a silent button.
  assert.match(read('src/renderer/src/components/agent/AgentDetail.tsx'), /catch \(e\) \{ setRetryNote\(String\(\(e as Error\)\?\.message \?\? e\)\) \}/)
  assert.match(read('src/renderer/src/views/OfficeView.tsx'), /catch \(e\) \{ actions\.toast\(String\(\(e as Error\)\?\.message \?\? e\), true\) \}/)
  assert.match(read('src/renderer/src/views/FleetView.tsx'), /\.catch\(\(e\) => toast\(String\(\(e as Error\)\?\.message \?\? e\), true\)\)/)
  assert.match(read('src/renderer/src/components/agent/ReauthHint.tsx'), /catch \(e\) \{ setError\(String\(\(e as Error\)\?\.message \?\? e\)\) \}/)
  assert.equal(startRefusal({ error: 'nope' }), 'nope')
  assert.equal(startRefusal({ ok: true }), undefined)
  assert.equal(startRefusal(null), undefined)
  const fleet = read('src/renderer/src/components/fleet/FleetTable.tsx')
  assert.match(fleet, /hideStart=\{away\}/)
  assert.match(fleet, /hideRestart=\{away\}/)
  assert.match(fleet, /runsElsewhere\(agent\)/)
  const agents = read('src/renderer/src/views/AgentsView.tsx')
  assert.match(agents, /disabled: runsElsewhere\(a\)/)
  assert.match(read('src/renderer/src/components/agent/AgentLifecycleControls.tsx'), /role="alert"/)
  assert.ok((read('src/renderer/src/components/agent/AgentLifecycleControls.tsx').match(/!hideRestart/g) || []).length >= 2)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
