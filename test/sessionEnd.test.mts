// Why a terminal session ended: exit code, last lines, secrets removed,
// and a grok sign-in only when the process actually stopped on that.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeSessionEnd, presentSessionEnd, redactSecrets, paneEndKind } from '../src/shared/sessionEnd.ts'
import { ROOT_BUSY_MESSAGE } from '../src/shared/loopExit.ts'
import { installTempCleanup } from './tmp.mts'

const SIGNED_OUT = 'Not signed in. To authenticate without a browser, run: grok login --device-code'

test('an empty death still names the exit code', () => {
  const end = describeSessionEnd(1, '')
  assert.equal(end.exitCode, 1)
  assert.equal(end.needsGrokSignIn, false)
  assert.equal(end.summary, 'exit 1 — no output')
  assert.match(end.detail, /^session ended — exit 1/)
})

test('a missing exit code is not reported as zero', () => {
  const end = describeSessionEnd(null, '')
  assert.equal(end.summary, 'exit ? — no output')
  assert.match(end.detail, /exit \?/)
})

test('exit 75 says the folder is already running', () => {
  const end = describeSessionEnd(75, '✖ Another autodev loop (pid 42) already owns this workspace (.autodev/harness.lock)')
  assert.equal(end.needsGrokSignIn, false)
  assert.equal(end.summary, 'already running in this folder (exit 75)')
  assert.match(end.detail, /harness\.lock/)
})

test('a non-zero exit that says grok is signed out asks for sign-in', () => {
  for (const line of [
    SIGNED_OUT,
    'reauthentication required — grok is not logged in (auth.json missing / manual login). Please run: grok login',
    'Failed(ManualLogin)',
    'silent refresh failed',
    'set XAI_API_KEY to continue'
  ]) {
    const end = describeSessionEnd(1, line)
    assert.equal(end.needsGrokSignIn, true, line)
    assert.equal(end.summary, 'grok needs sign-in')
    assert.match(end.detail, /grok needs sign-in \(exit 1\)/)
  }
})

test('a clean exit that mentions grok login is not a sign-in failure', () => {
  const end = describeSessionEnd(0, 'Done. The user can run grok login later if they want.')
  assert.equal(end.needsGrokSignIn, false)
  assert.match(end.summary, /^exit 0 —/)
})

test('a Claude login hint is Claude sign-in, not grok, and a finished grok login is not a sign-in', () => {
  const claude = describeSessionEnd(1, 'Not logged in · Please run /login')
  assert.equal(claude.needsGrokSignIn, false)
  assert.equal(claude.reason, 'needs-auth')
  assert.equal(claude.provider, 'claude')
  assert.equal(claude.summary, 'Claude needs sign-in')
  assert.match(claude.message, /Claude/)
  assert.match(claude.message, /`claude`/)
  assert.doesNotMatch(claude.message, /grok/i)
  assert.deepEqual(claude.actions, ['sign-in'])
  // The device-code transcript still contains the logged-out line, then exits 0.
  const loggedIn = describeSessionEnd(0, 'Not signed in. To authenticate without a browser, run: grok login --device-code\nSigned in.')
  assert.equal(loggedIn.needsGrokSignIn, false)
  assert.equal(loggedIn.reason, 'exit')
})

test('exit 0 after the CLI reauth banner still asks for sign-in', () => {
  // autodev-cli 1.10.24 logs the pause and then the process ends (code 0).
  const line = '🔑 Authentication required (grok-acp) — pausing loop until re-auth. [Grok: reauthentication required — grok is not logged in (auth.json missing / manual login). Please run: grok login]'
  const end = describeSessionEnd(0, `Not signed in. To authenticate without a browser, run: grok login --device-code\n${line}`)
  assert.equal(end.needsGrokSignIn, true)
  assert.equal(end.summary, 'grok needs sign-in')
  assert.match(end.detail, /exit 0/)
})

test('the banner keeps the last lines, strips ANSI, and drops secrets', () => {
  const secret = 'supersecretvalue'
  const lines = [
    'drop-me-older',
    'drop-me-too',
    'drop-me-three',
    '\x1b[31mBearer ' + secret + '\x1b[0m',
    '{"api_key":"' + secret + '"}',
    '--token ' + secret,
    'https://user:' + secret + '@example.test/mcp',
    'https://example.test/mcp?token=' + secret,
    'ghp_' + 'abcdefghij',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij',
    'plain path C:\\Users\\Ada Lovelace\\offices\\lead-9dc36'
  ]
  const end = describeSessionEnd(2, lines.join('\n'))
  assert.equal(end.needsGrokSignIn, false)
  assert.match(end.summary, /exit 2 — plain path/)
  assert.doesNotMatch(end.detail, /drop-me/, 'only the last 8 lines')
  assert.match(end.detail, /plain path/)
  assert.doesNotMatch(end.detail, new RegExp(secret))
  assert.doesNotMatch(end.detail, /ghp_abcdefghij/)
  assert.doesNotMatch(end.detail, /eyJhbGci/)
  assert.match(end.detail, /Bearer \[redacted\]/)
  assert.match(end.detail, /\[redacted\]/)
  assert.doesNotMatch(end.detail, /\x1b/)
})

test('a very long line is cut', () => {
  const end = describeSessionEnd(1, 'x'.repeat(500))
  assert.ok(end.summary.length < 300)
  assert.match(end.summary, /…$/)
})

test('a token that starts near the cut is removed, not sliced open', () => {
  const token = 'ghp_' + 'abcdefghij'
  const line = 'x'.repeat(230) + ' ' + token + ' tail'
  const end = describeSessionEnd(1, line)
  assert.doesNotMatch(end.detail, /ghp_/)
  // The length cap may cut the closing bracket of `[redacted]`. The token must still be gone.
  assert.match(end.detail, /\[redacted/)
})

test('redactSecrets leaves ordinary prose alone', () => {
  assert.equal(redactSecrets('session ended — exit 1'), 'session ended — exit 1')
})

test('hyphen keys and assignments are removed from the banner', () => {
  const xai = 'xai-' + 'abcdefghijkl'
  const sk = 'sk-' + 'abcdefghijkl'
  const end = describeSessionEnd(1, `XAI_API_KEY=${xai}\napi_key: ${sk}\ntoken: ${xai}`)
  assert.doesNotMatch(end.detail, /xai-/)
  assert.doesNotMatch(end.detail, /sk-/)
  assert.match(end.detail, /XAI_API_KEY=\[redacted\]/)
  assert.match(end.detail, /api_key: \[redacted\]/)
})

installTempCleanup()

test('redactSecrets also removes the shapes the CLI redactor covers', () => {
  const lines = [
    'gho_' + 'a'.repeat(36),
    'ghs_' + 'b'.repeat(36),
    'msk_' + 'c'.repeat(24),
    'AIza' + 'd'.repeat(33),
    'xoxb-1234567890-' + 'e'.repeat(24),
    'AKIA' + 'ABCDEFGHIJKLMNOP',
    'Cookie: laravel_session=' + 'f'.repeat(40),
    'https://auth.x.ai/callback?code=' + 'g'.repeat(30) + '&state=ok'
  ]
  for (const l of lines) {
    const out = redactSecrets(l)
    assert.match(out, /\[redacted/, l)
    assert.equal(/(.)\1{15,}/.test(out), false, `secret survived: ${out}`)
  }
  assert.equal(redactSecrets('-----BEGIN RSA PRIVATE KEY-----'), '[redacted private key]')
  assert.match(redactSecrets('https://auth.x.ai/callback?code=abcdefghijkl&state=ok'), /state=ok/)
})

test('a private key that spans lines is removed whole, not line by line', () => {
  const body = 'MIIEowIBAAKCAQEA0123456789abcdef'
  const pem = [
    'before',
    '-----BEGIN RSA PRIVATE KEY-----',
    body,
    '-----END RSA PRIVATE KEY-----',
    'after'
  ].join('\n')
  const out = redactSecrets(pem)
  assert.doesNotMatch(out, new RegExp(body))
  assert.match(out, /\[redacted private key\]/)
  assert.match(out, /before/)
  assert.match(out, /after/)
  const end = describeSessionEnd(1, pem)
  assert.doesNotMatch(end.detail, new RegExp(body))
  assert.match(end.detail, /\[redacted private key\]/)
  assert.match(end.detail, /after/)
})

test('every end reason has a human message and an action', () => {
  const cases: Array<{ code: number | null; tail: string; reason: string; provider?: string | null; summary?: string; actions: string[]; grok: boolean; message?: RegExp }> = [
    { code: 1, tail: 'Not signed in. To authenticate without a browser, run: grok login --device-code', reason: 'needs-auth', provider: 'grok', summary: 'grok needs sign-in', actions: ['sign-in'], grok: true, message: /grok login/ },
    { code: 1, tail: 'Not logged in · Please run /login', reason: 'needs-auth', provider: 'claude', summary: 'Claude needs sign-in', actions: ['sign-in'], grok: false, message: /`claude`/ },
    { code: 0, tail: 'Authentication required (opencode) — pausing loop until re-auth', reason: 'needs-auth', provider: 'opencode', summary: 'OpenCode needs sign-in', actions: ['sign-in'], grok: false, message: /opencode auth login/ },
    { code: 0, tail: 'Authentication required (copilot) — pausing loop until re-auth', reason: 'needs-auth', provider: 'copilot', summary: 'GitHub Copilot needs sign-in', actions: ['sign-in'], grok: false, message: /`copilot`/ },
    { code: 1, tail: 'Authentication required (custom-runner) — pausing loop until re-auth', reason: 'needs-auth', provider: 'other', summary: 'Needs sign-in', actions: ['sign-in'], grok: false, message: /This agent needs sign-in/ },
    { code: 1, tail: 'Couldn\'t start "node" — AutoDev needs Node.js 22.12 or newer to run its CLI, and this Node binary was not found.', reason: 'node', provider: null, summary: 'Install Node 22.12+', actions: ['install-node', 'restart'], grok: false, message: /Node\.js 22\.12/ },
    { code: 75, tail: 'Another autodev loop already owns this workspace (.autodev/harness.lock)', reason: 'lock', provider: null, summary: 'already running in this folder (exit 75)', actions: ['restart'], grok: false },
    { code: 2, tail: 'boom', reason: 'crash', provider: null, summary: 'exit 2 — boom', actions: ['open-logs', 'restart'], grok: false, message: /Exit 2/ },
    { code: 0, tail: 'all done', reason: 'exit', provider: null, summary: 'exit 0 — all done', actions: [], grok: false },
    { code: 75, tail: 'AutoDev needs Node.js 22.12 or newer\nAlready running', reason: 'lock', provider: null, summary: 'already running in this folder (exit 75)', actions: ['restart'], grok: false },
    { code: 0, tail: 'Please run /login if you need to later.', reason: 'exit', provider: null, actions: [], grok: false },
    { code: 0, tail: 'opencode auth login is documented here', reason: 'exit', provider: null, actions: [], grok: false },
    { code: 0, tail: 'AutoDev needs Node.js 22.12 or newer to run its CLI.', reason: 'exit', provider: null, actions: [], grok: false },
    { code: 1, tail: 'opencode: please run /login', reason: 'needs-auth', provider: 'opencode', summary: 'OpenCode needs sign-in', actions: ['sign-in'], grok: false, message: /opencode auth login/ },
    { code: 1, tail: 'copilot: please run /login', reason: 'needs-auth', provider: 'copilot', summary: 'GitHub Copilot needs sign-in', actions: ['sign-in'], grok: false, message: /`copilot`/ },
    { code: 1, tail: 'silent refresh failed while using claude', reason: 'needs-auth', provider: 'claude', summary: 'Claude needs sign-in', actions: ['sign-in'], grok: false, message: /`claude`/ },
    { code: 1, tail: 'You are not signed in', reason: 'needs-auth', provider: 'other', summary: 'Needs sign-in', actions: ['sign-in'], grok: false, message: /This agent needs sign-in/ }
  ]
  for (const c of cases) {
    const end = describeSessionEnd(c.code, c.tail)
    assert.equal(end.reason, c.reason, c.tail)
    assert.equal(end.provider, c.provider ?? null, c.tail)
    if (c.summary) assert.equal(end.summary, c.summary, c.tail)
    assert.deepEqual(end.actions, c.actions, c.tail)
    assert.equal(end.needsGrokSignIn, c.grok, c.tail)
    if (c.message) assert.match(end.message, c.message, c.tail)
    if (c.provider && c.provider !== 'grok') assert.doesNotMatch(end.message, /grok/i, c.tail)
    if (c.reason === 'node') assert.match(end.message, /nodejs\.org\/en\/download/)
    if (c.reason === 'lock') assert.equal(end.message, ROOT_BUSY_MESSAGE)
    if (c.reason === 'crash') assert.match(end.message, /boom/)
    const kind = paneEndKind(end.reason)
    if (c.reason === 'needs-auth') assert.equal(kind, 'needs-auth')
    else if (c.reason === 'exit') assert.equal(kind, null)
    else assert.equal(kind, 'error')
  }
})

test('a failed launch does not offer the generic Restart that would drop Restart previous', () => {
  const crashed = describeSessionEnd(1, 'pty failed')
  assert.ok(crashed.actions.includes('restart'))
  const shown = presentSessionEnd({ ...crashed, launchFailed: true })
  assert.equal(shown.launchFailed, true)
  assert.ok(!shown.actions.includes('restart'))
  assert.deepEqual(presentSessionEnd(crashed).actions, crashed.actions)
})

test('a reauth banner the loop already resumed from is not the reason it ended', () => {
  const tail = '🔑 Authentication required (grok-acp) — pausing loop until re-auth. Not signed in\n'
    + '✓ Grok: signed in on this computer — resuming loop automatically\n▶️ Task started\n'
  assert.equal(describeSessionEnd(1, tail + 'Error: boom\n').reason, 'crash')
  assert.equal(describeSessionEnd(0, tail + 'stopped\n').reason, 'exit')
  assert.equal(describeSessionEnd(0, tail + '🔑 Authentication required (grok-acp) — pausing loop until re-auth.\n').reason, 'needs-auth')
})
