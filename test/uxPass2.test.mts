// The second whole-app UX pass: the small rules behind what the screens now say.
// Each test names the thing a user saw before. Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nextToast, toastDuration, ToastController, type ToastState } from '../src/renderer/src/services/toastModel.ts'
import { collectRestartRefusals, refusalSummary, restartRefusalSummary } from '../src/renderer/src/services/restartNotices.ts'
import { officeLinkWording } from '../src/renderer/src/services/officeLinkWording.ts'
import { runnerBadge, vendorBadge, signInFamilies } from '../src/renderer/src/lib/providerStatus.ts'
import { attentionSummary, describeExit, rowMeta, runsElsewhere, stateLabelForAgent, type AgentState } from '../src/renderer/src/services/model.ts'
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

/** A clock the test moves by hand. */
function fakeTimers(): { api: { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void }; advance: (ms: number) => void; pending: () => number; starts: number[] } {
  let now = 0; let seq = 0
  const live = new Map<number, { at: number; fn: () => void }>()
  const starts: number[] = []
  return {
    starts,
    api: { set: (fn, ms) => { live.set(++seq, { at: now + ms, fn }); starts.push(now); return seq }, clear: (h) => { live.delete(h as number) } },
    pending: () => live.size,
    advance: (ms) => { now += ms; for (const [k, t] of [...live]) if (t.at <= now) { live.delete(k); t.fn() } }
  }
}

test('toast: a hover or focus hold does not carry over to the message that replaces it', () => {
  const t = fakeTimers(); const shown: (ToastState | null)[] = []
  const c = new ToastController((x) => shown.push(x), t.api)
  // Hover a long error, then a short "Copied" replaces it: the old element is gone, no mouseleave comes.
  c.show({ msg: 'Lead runs on another computer, so it is not started here. Stop it there first.', err: true })
  c.hold('hover', true)
  t.advance(60_000)
  assert.ok(c.current, 'held while hovered')
  c.show({ msg: 'Copied' })
  assert.equal(c.held, false, 'the new message starts with no holds')
  t.advance(3_999); assert.equal(c.current?.msg, 'Copied')
  t.advance(1); assert.equal(c.current, null, 'and leaves on its own time')
  assert.equal(shown.at(-1), null)
  // The same with keyboard focus on Dismiss.
  c.show({ msg: 'First' }); c.hold('focus', true); c.show({ msg: 'Second' })
  t.advance(4_000); assert.equal(c.current, null)
})

test('toast: only show / hold / dismiss touch the clock — a re-render cannot restart it', () => {
  const t = fakeTimers(); let renders = 0
  const c = new ToastController(() => { renders++ }, t.api)
  c.show({ msg: 'Stopping 4 agents…' })
  assert.deepEqual(t.starts, [0], 'one timer for one message')
  t.advance(3_000)
  // (a render of the shell reads c.current; it has nothing to call that re-arms the timer)
  void c.current; void c.held
  assert.equal(t.starts.length, 1)
  t.advance(1_000); assert.equal(c.current, null, 'gone 4s after it was shown, not 4s after the last render')
  // the same message again renews the time without a second "new toast"
  c.show({ msg: 'A' }); const before = renders
  t.advance(3_000); c.show({ msg: 'A' })
  assert.equal(renders, before, 'no change is announced for a renewal')
  t.advance(3_000); assert.equal(c.current?.msg, 'A')
  t.advance(1_000); assert.equal(c.current, null)
  // hover pauses; leaving gives the full time again; Dismiss clears at once
  c.show({ msg: 'B' }); c.hold('hover', true); t.advance(30_000); assert.ok(c.current); assert.equal(t.pending(), 0)
  c.hold('hover', false); t.advance(3_999); assert.ok(c.current); t.advance(1); assert.equal(c.current, null)
  c.show({ msg: 'C' }); c.dismiss(); assert.equal(c.current, null); assert.equal(t.pending(), 0)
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
  const out = officeLinkWording({ sessionEnded: false })
  assert.equal(out.kind, 'signed-out')
  assert.equal(out.action, 'Sign in')
  assert.equal(out.pill, 'not signed in')
  const ended = officeLinkWording({ sessionEnded: true })
  assert.equal(ended.kind, 'ended')
  assert.equal(ended.action, 'Sign in again')
  for (const w of [out, ended]) {
    const all = [w.note, w.action, w.actionHint, w.pill, w.chatTitle, w.chatBody].join(' ')
    assert.doesNotMatch(all, /reconnect/i, 'one verb for it everywhere: sign in')
    assert.match(w.note, /still runs on this computer/, 'the agent is not affected, and the note says so')
  }
})

test('a wrong password is not "your sign-in ended"; a lost session is, until the next sign-in', async () => {
  // The real office store, with a scripted window.api.
  let login: unknown = { error: 'Wrong email or password' }
  let agentsFail = false
  const g = globalThis as unknown as { window: unknown; api: unknown }
  g.window = globalThis
  g.api = new Proxy({}, {
    get: (_t, k: string) => (): Promise<unknown> => {
      if (k === 'officeLogin') return Promise.resolve(login)
      if (k === 'officeAutoConnect') return Promise.resolve(false)
      if (k === 'officeAgents' && agentsFail) return Promise.reject(new Error('Session expired — reconnect.'))
      if (k === 'officeAgents' || k === 'officeList' || k === 'officeOffices') return Promise.resolve([])
      return Promise.resolve(null)
    }
  })
  const office = await importBundled<typeof import('../src/renderer/src/services/officeService.ts')>('src/renderer/src/services/officeService.ts')
  const words = (): string => officeLinkWording(office.getConnection()).kind

  // Fresh install, one wrong password: an error is set, but nothing ended.
  assert.ok('error' in (await office.connect('http://office.test', 'a@b.c', 'wrong')))
  assert.notEqual(office.getConnection().authError, '', 'the failed attempt does set authError — which is why it cannot decide the wording')
  assert.equal(office.getConnection().sessionEnded, false)
  assert.equal(words(), 'signed-out')

  // Signed in, then the session stops working: now it has ended.
  login = {}
  assert.ok('ok' in (await office.connect('http://office.test', 'a@b.c', 'right')))
  assert.equal(words(), 'signed-out', 'signed in: the flag is clear (the wording is not shown while connected)')
  agentsFail = true
  await office.refresh()
  assert.equal(office.getConnection().connected, false)
  assert.equal(office.getConnection().sessionEnded, true)
  assert.equal(words(), 'ended')

  // A wrong password while it is ended does not un-end it…
  login = { error: 'Wrong email or password' }
  await office.connect('http://office.test', 'a@b.c', 'wrong')
  assert.equal(words(), 'ended')
  // …a sign-in or an explicit sign-out does.
  agentsFail = false
  login = {}
  await office.connect('http://office.test', 'a@b.c', 'right')
  assert.equal(office.getConnection().sessionEnded, false)
  agentsFail = true
  await office.refresh()
  assert.equal(words(), 'ended')
  await office.disconnect()
  assert.equal(words(), 'signed-out')
})

// ── provider status (Settings → Providers) ──────────────────────────────────
test('a runner never claims "Ready": the CLI only sees that a login exists', () => {
  assert.deepEqual(runnerBadge({ id: 'claude-cli', installed: true, auth: 'signed-in' }), { tone: 'ok', label: 'Login found' })
  assert.deepEqual(runnerBadge({ id: 'claude-cli', installed: true, auth: 'signed-out' }), { tone: 'warn', label: 'Needs sign-in' })
  assert.deepEqual(runnerBadge({ id: 'grok-cli', installed: false, auth: 'signed-out' }), { tone: 'muted', label: 'Not installed' })
  assert.deepEqual(runnerBadge({ id: 'copilot-cli', installed: true, auth: 'unknown' }), { tone: 'muted', label: 'Installed' })
  assert.deepEqual(runnerBadge(undefined), { tone: 'muted', label: 'Not checked' })
})

test('a vendor reads from its runners: signed out wins, a missing tool stays quiet', () => {
  const r = (id: string, installed: boolean, auth: string) => ({ id, installed, auth })
  assert.equal(vendorBadge([r('grok-acp', true, 'signed-out'), r('grok-cli', true, 'signed-in')]).label, 'Needs sign-in')
  assert.deepEqual(vendorBadge([r('claude-tui', true, 'signed-in'), r('claude-cli', true, 'signed-in')]), { tone: 'ok', label: 'Login found' })
  assert.deepEqual(vendorBadge([r('opencode-cli', false, 'unknown'), r('opencode-sdk', false, 'unknown')]), { tone: 'muted', label: 'Not installed' })
  assert.deepEqual(vendorBadge([r('copilot-cli', true, 'unknown')]), { tone: 'muted', label: 'Installed' })
  // an SDK runner that is not installed does not hide a CLI with a login
  assert.equal(vendorBadge([r('copilot-cli', true, 'signed-in'), r('copilot-sdk', false, 'unknown')]).label, 'Login found')
  assert.deepEqual(vendorBadge([]), { tone: 'muted', label: 'Not checked' })
})

test('an agent paused for sign-in outranks the file check (an expired login keeps its file)', () => {
  const vendorOf = (p: string): string => p.split('-')[0]
  const fams = signInFamilies([
    { activity: 'needs-auth', provider: 'claude-cli' },
    { activity: 'needs-auth', provider: 'opencode', authProvider: 'grok' },
    { activity: 'working', provider: 'copilot-cli' },
    { activity: 'needs-auth' }
  ], vendorOf, () => false)
  assert.deepEqual([...fams].sort(), ['claude', 'grok'])
  const found = [{ id: 'claude-tui', installed: true, auth: 'signed-in' }, { id: 'claude-cli', installed: true, auth: 'signed-in' }]
  assert.deepEqual(vendorBadge(found, fams.has('claude')), { tone: 'warn', label: 'Needs sign-in' })
  assert.deepEqual(runnerBadge(found[1], true), { tone: 'warn', label: 'Needs sign-in' })
  assert.deepEqual(runnerBadge({ id: 'claude-sdk', installed: false, auth: 'unknown' }, true), { tone: 'muted', label: 'Not installed' }, 'a runner that is not there is still not there')
  assert.deepEqual(vendorBadge(found, fams.has('copilot')), { tone: 'ok', label: 'Login found' })
  // …but not an agent that runs on ANOTHER computer: its sign-in is fixed there
  const away = { activity: 'needs-auth', provider: 'claude-cli', online: true, localLoop: false, runsOn: 'elsewhere' as const }
  const here = { activity: 'needs-auth', provider: 'grok-cli', online: true, localLoop: true, runsOn: 'here' as const }
  const unseen = { activity: 'needs-auth', provider: 'opencode', online: true, localLoop: false } // no host report: can't tell, so it counts
  assert.equal(runsElsewhere(away), true)
  assert.deepEqual([...signInFamilies([away, here, unseen], vendorOf, runsElsewhere)].sort(), ['grok', 'opencode'])
  assert.deepEqual(vendorBadge(found, signInFamilies([away], vendorOf, runsElsewhere).has('claude')), { tone: 'ok', label: 'Login found' })
  // even when the CLI could not be asked at all
  assert.deepEqual(vendorBadge([], true), { tone: 'warn', label: 'Needs sign-in' })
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
  // the pill agrees with the banner and the rail: Failed, unless the user stopped it
  assert.equal(stateLabelForAgent(agent({ exitCode: 1 })), 'Failed')
  assert.equal(stateLabelForAgent(agent({ exitCode: 1, running: true })), 'Failed')
  assert.equal(stateLabelForAgent(agent({ exitCode: 130 })), 'Stopped')
  assert.equal(stateLabelForAgent(agent({ exitCode: 143 })), 'Stopped')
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

test('the crash card forgets earlier crashes when the user navigates', async () => {
  const g = globalThis as unknown as { window: unknown }
  g.window = globalThis
  const { ErrorBoundary } = await importBundled<typeof import('../src/renderer/src/ui/ErrorBoundary.tsx')>('src/renderer/src/ui/ErrorBoundary.tsx')
  // The real class, with setState applied synchronously (no renderer in the test).
  const b = new ErrorBoundary({ children: null, resetKey: 'agents', label: 'Agents' }) as unknown as {
    state: { error: Error | null; attempts: number }; props: Record<string, unknown>
    setState: (u: unknown) => void; componentDidCatch: (e: Error, i: { componentStack: string }) => void
    componentDidUpdate: (prev: Record<string, unknown>) => void; reset: () => void; componentWillUnmount: () => void
  }
  b.setState = (u) => { b.state = { ...b.state, ...(typeof u === 'function' ? (u as (s: unknown) => object)(b.state) : (u as object)) } }
  const quiet = console.error; console.error = () => {}
  try {
    const crash = (): void => { b.state = { ...b.state, error: new Error('boom') }; b.componentDidCatch(new Error('boom'), { componentStack: '' }) }
    crash(); assert.equal(b.state.attempts, 1)
    b.reset(); crash(); assert.equal(b.state.attempts, 2, 'a retry that crashed again counts')
    // navigate away: the error and the count are both gone
    b.props = { ...b.props, resetKey: 'office' }
    b.componentDidUpdate({ resetKey: 'agents' })
    assert.deepEqual(b.state, { error: null, attempts: 0 })
    // …so a later, unrelated crash is a first one again
    crash(); assert.equal(b.state.attempts, 1)
  } finally { console.error = quiet; b.componentWillUnmount() }
})

// ── fleet ───────────────────────────────────────────────────────────────────
test('fleet: the model cell leads with the model, and a sign-in pause names its fix', async () => {
  const h = await importBundled<typeof import('../src/renderer/src/components/fleet/fleet-helpers.ts')>('src/renderer/src/components/fleet/fleet-helpers.ts')
  assert.equal(h.fleetModelLabel('Provider default (Opus 4.8)'), 'Opus 4.8 · default')
  assert.equal(h.fleetModelLabel('Grok 4 · 256k'), 'Grok 4 · 256k')
  assert.equal(h.fleetModelLabel('Provider default'), 'Provider default')
  const base = { activity: 'needs-auth', error: 'Provider login expired — re-authenticate to resume.', provider: 'claude-cli' } as const
  assert.equal(h.needsYouReason(base), 'sign in to Claude')
  assert.equal(h.needsYouReason({ ...base, authProvider: 'grok' }), 'sign in to Grok')
  assert.deepEqual(h.fleetModelParts('Provider default (Opus 4.8)'), { name: 'Opus 4.8', isDefault: true })
  assert.deepEqual(h.fleetModelParts('Grok 4 · 256k'), { name: 'Grok 4 · 256k', isDefault: false })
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

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
