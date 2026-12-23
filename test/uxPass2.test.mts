// The second whole-app UX pass: the small rules behind what the screens now say.
// Each test names the thing a user saw before. Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nextToast, toastDuration } from '../src/renderer/src/services/toastModel.ts'
import { collectRestartRefusals, refusalSummary, restartRefusalSummary } from '../src/renderer/src/services/restartNotices.ts'
import { officeLinkWording } from '../src/renderer/src/services/officeLinkWording.ts'
import { runnerBadge, vendorBadge } from '../src/renderer/src/lib/providerStatus.ts'
import { attentionSummary, describeExit, rowMeta, type AgentState } from '../src/renderer/src/services/model.ts'
import { countLabel, type SessionMeta } from '../src/renderer/src/components/sessions/types.ts'
import { importBundled } from './_bundle.mts'

// ── toast ───────────────────────────────────────────────────────────────────
test('toast: an error stays long enough to read, a short note does not linger, and there is a ceiling', () => {
  assert.equal(toastDuration('Copied', false), 4000)
  assert.equal(toastDuration('Copied', true), 8000, 'even a short error is not gone in 4s')
  const long = '2 agents not started. Lead runs on another computer, so it is not started here. Your workspace folder is being changed — try again when it finishes.'
  assert.ok(toastDuration(long, true) > 10000, 'a long reason gets reading time')
  assert.equal(toastDuration('x'.repeat(5000), true), 20000)
})

test('toast: the same message again keeps the same toast; a different one replaces it', () => {
  const a = nextToast(null, { msg: 'Starting 4 agents…' })!
  assert.deepEqual({ id: a.id, msg: a.msg, err: a.err }, { id: 1, msg: 'Starting 4 agents…', err: false })
  const again = nextToast(a, { msg: 'Starting 4 agents…' })!
  assert.equal(again.id, a.id, 'no second toast, no second entry animation')
  assert.notEqual(again, a, 'a new object, so its time is renewed')
  const asError = nextToast(again, { msg: 'Starting 4 agents…', err: true })!
  assert.equal(asError.id, 2, 'the same words as an error are a different message')
  const other = nextToast(asError, { msg: 'Stopped Lead' })!
  assert.equal(other.id, 3)
  assert.equal(nextToast(other, { msg: '   ' }), other, 'an empty message never blanks the toast on screen')
})

// ── bulk start / restart refusals ───────────────────────────────────────────
test('a bulk Start says how many were refused and why (it used to say "Starting 4 agents…")', async () => {
  const refused = await collectRestartRefusals(['/a', '/b', '/c'], async (key) => {
    if (key === '/a') return 'Lead runs on another computer, so it is not started here. Stop it there first.'
    if (key === '/b') throw new Error('Your workspace folder is being changed — try again when it finishes.')
    return undefined
  })
  assert.equal(
    refusalSummary('started', refused),
    '2 agents not started. Lead runs on another computer, so it is not started here. Stop it there first. Your workspace folder is being changed — try again when it finishes.'
  )
  assert.equal(refusalSummary('started', []), null)
  assert.equal(refusalSummary('started', ['', '  ']), null)
})

test('a refusal summary says one reason once and spells out at most three', () => {
  const move = 'Your workspace folder is being changed — try again when it finishes.'
  assert.equal(restartRefusalSummary(new Array(20).fill(move)), `20 agents not restarted. ${move}`)
  const many = ['a is busy', 'b is busy', 'c is busy', 'd is busy', 'e is busy']
  assert.equal(refusalSummary('started', many), '5 agents not started. a is busy. b is busy. c is busy. And 2 more reasons.')
  assert.equal(refusalSummary('started', ['a', 'b', 'c', 'd']), '4 agents not started. a. b. c. And 1 more reason.')
})

// ── office link wording ─────────────────────────────────────────────────────
test('signed out is not "reconnecting": nothing was connected, so the words say sign in', () => {
  const out = officeLinkWording({ connected: false, authError: '' })
  assert.equal(out.kind, 'signed-out')
  assert.equal(out.action, 'Sign in')
  assert.equal(out.pill, 'not signed in')
  const ended = officeLinkWording({ connected: false, authError: 'Session expired — reconnect.' })
  assert.equal(ended.kind, 'ended')
  assert.equal(ended.action, 'Sign in again')
  // a session that still reads connected but reports an auth error has ended too
  assert.equal(officeLinkWording({ connected: true, authError: 'expired' }).kind, 'ended')
  for (const w of [out, ended]) {
    const all = [w.note, w.action, w.actionHint, w.pill, w.chatTitle, w.chatBody].join(' ')
    assert.doesNotMatch(all, /reconnect/i, 'one verb for it everywhere: sign in')
    assert.match(w.note, /still runs on this computer/, 'the agent is not affected, and the note says so')
  }
})

// ── provider status (Settings → Providers) ──────────────────────────────────
test('a runner is only "Ready" when it is installed and signed in', () => {
  assert.deepEqual(runnerBadge({ id: 'claude-cli', installed: true, auth: 'signed-in' }), { tone: 'ok', label: 'Ready' })
  assert.deepEqual(runnerBadge({ id: 'claude-cli', installed: true, auth: 'signed-out' }), { tone: 'warn', label: 'Needs sign-in' })
  assert.deepEqual(runnerBadge({ id: 'grok-cli', installed: false, auth: 'signed-out' }), { tone: 'muted', label: 'Not installed' })
  assert.deepEqual(runnerBadge({ id: 'copilot-cli', installed: true, auth: 'unknown' }), { tone: 'muted', label: 'Installed' })
  assert.deepEqual(runnerBadge(undefined), { tone: 'muted', label: 'Not checked' })
})

test('a vendor reads from its runners: signed out wins, a missing tool stays quiet', () => {
  const r = (id: string, installed: boolean, auth: string) => ({ id, installed, auth })
  assert.equal(vendorBadge([r('grok-acp', true, 'signed-out'), r('grok-cli', true, 'signed-in')]).label, 'Needs sign-in')
  assert.deepEqual(vendorBadge([r('claude-tui', true, 'signed-in'), r('claude-cli', true, 'signed-in')]), { tone: 'ok', label: 'Signed in' })
  assert.deepEqual(vendorBadge([r('opencode-cli', false, 'unknown'), r('opencode-sdk', false, 'unknown')]), { tone: 'muted', label: 'Not installed' })
  assert.deepEqual(vendorBadge([r('copilot-cli', true, 'unknown')]), { tone: 'muted', label: 'Installed' })
  // an SDK runner that is not installed does not hide a signed-in CLI
  assert.equal(vendorBadge([r('copilot-cli', true, 'signed-in'), r('copilot-sdk', false, 'unknown')]).label, 'Signed in')
  assert.deepEqual(vendorBadge([]), { tone: 'muted', label: 'Not checked' })
})

// ── a failed agent ──────────────────────────────────────────────────────────
const agent = (over: Partial<AgentState>): AgentState => ({
  path: '/ws/shop', name: 'Shop Backend', running: false, activity: 'crashed',
  tasks: { total: 2, done: 2, remaining: 0, inProgress: 0 }, ...over
} as AgentState)

test('a failed agent says it failed and what to press — no invented "retries exhausted (2/2)"', () => {
  assert.equal(describeExit(1), 'failed (exit code 1)')
  const s = attentionSummary(agent({ exitCode: 1 })) ?? ''
  assert.match(s, /failed \(exit code 1\)\. It is not running now — Retry starts it again\.$/)
  assert.doesNotMatch(s, /retries exhausted|2\/2/)
  assert.match(attentionSummary(agent({ exitCode: 1, running: true })) ?? '', /Retry restarts it\.$/)
  assert.match(attentionSummary(agent({ exitCode: 130 })) ?? '', /was interrupted\. It is not running now/)
  assert.doesNotMatch(rowMeta(agent({ exitCode: 1 })).text, /retry 2\/2/)
})

// ── sessions ────────────────────────────────────────────────────────────────
test('a session with nothing in it reads "empty", not "0kb"', () => {
  const s = (over: Partial<SessionMeta>): SessionMeta => ({ id: 'x', provider: 'grok', file: '', project: '', cwd: '/w', title: 't', mtime: 0, sizeKb: 0, msgs: 0, live: false, ...over })
  assert.equal(countLabel(s({})), 'empty')
  assert.equal(countLabel(s({ sizeKb: 12 })), '12 KB')
  assert.equal(countLabel(s({ msgs: 1 })), '1 msg')
  assert.equal(countLabel(s({ msgs: 48 })), '48 msgs')
})

// ── the screen-crash card ───────────────────────────────────────────────────
test('the crash card speaks plainly, and changes its advice when a retry crashed again', async () => {
  const { errorFallbackCopy } = await importBundled<typeof import('../src/renderer/src/ui/ErrorBoundary.tsx')>('src/renderer/src/ui/ErrorBoundary.tsx')
  const first = errorFallbackCopy('Agents', 1)
  assert.equal(first.title, 'The Agents screen ran into a problem')
  assert.match(first.body, /agents that are running keep running/)
  const again = errorFallbackCopy('Agents', 2)
  assert.equal(again.title, 'The Agents screen still can’t be shown')
  assert.match(again.body, /Open another screen, or quit and reopen AutoDev/)
  assert.equal(errorFallbackCopy(undefined, 1).title, 'This screen ran into a problem')
  for (const c of [first, again]) assert.doesNotMatch(c.title + c.body, /React|minified|invariant/i)
})

// ── fleet ───────────────────────────────────────────────────────────────────
test('fleet: the model cell leads with the model, and a sign-in pause names its fix', async () => {
  const h = await importBundled<typeof import('../src/renderer/src/components/fleet/fleet-helpers.ts')>('src/renderer/src/components/fleet/fleet-helpers.ts')
  assert.equal(h.fleetModelLabel('Provider default (Opus 4.8)'), 'Opus 4.8 · default')
  assert.equal(h.fleetModelLabel('Grok 4 · 256k'), 'Grok 4 · 256k')
  assert.equal(h.fleetModelLabel('Provider default'), 'Provider default')
  const base = { activity: 'needs-auth', error: 'Provider login expired — re-authenticate to resume.', provider: 'claude-cli' } as const
  assert.equal(h.needsYouReason(base), 'needs sign-in to Claude')
  assert.equal(h.needsYouReason({ ...base, authProvider: 'grok' }), 'needs sign-in to Grok')
  assert.equal(h.needsYouReason({ activity: 'rate-limited', error: 'Rate-limited by the provider — auto-resumes when the window clears.', provider: 'claude-cli' }), 'Rate-limited by the provider — auto-resumes when the window clears.')
})

// ── status pills, light theme ───────────────────────────────────────────────
test('light theme: every status pill ink passes WCAG AA on its own tint', async () => {
  const { readFileSync } = await import('node:fs')
  const css = readFileSync(new URL('../src/renderer/src/ui/theme.css', import.meta.url), 'utf8')
  // The light block is the last definition of each token in the sheet.
  const token = (name: string): string => {
    const all = [...css.matchAll(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`, 'g'))]
    assert.ok(all.length > 0, `--${name} is a hex colour`)
    return all[all.length - 1][1]
  }
  const lum = (hex: string): number => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const ratio = (a: string, b: string): number => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)
  for (const tone of ['good', 'warn', 'crit', 'info', 'violet']) {
    const r = ratio(token(`st-${tone}-ink`), token(`st-${tone}-tint`))
    assert.ok(r >= 4.5, `--st-${tone}-ink on --st-${tone}-tint is ${r.toFixed(2)}:1, under 4.5:1`)
  }
})
