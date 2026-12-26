// Why a terminal session ended: exit code, last lines, secrets removed,
// and a grok sign-in only when the process actually stopped on that.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeSessionEnd, redactSecrets } from '../src/shared/sessionEnd.ts'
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

test('a Claude login hint and a finished grok login are not a grok sign-in', () => {
  const claude = describeSessionEnd(1, 'Not logged in · Please run /login')
  assert.equal(claude.needsGrokSignIn, false)
  assert.match(claude.summary, /Not logged in/)
  // The device-code transcript still contains the logged-out line, then exits 0.
  const loggedIn = describeSessionEnd(0, 'Not signed in. To authenticate without a browser, run: grok login --device-code\nSigned in.')
  assert.equal(loggedIn.needsGrokSignIn, false)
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
