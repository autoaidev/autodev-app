// remoteRunArgs — "Run remotely on a cloud VM" (AUT-54) argv/env/task-file builders.
//
// Locks: (1) no secret (pat_ token / password) ever reaches argv — it is the stdin
// payload only; (2) the task goes through a 0600 temp file, never argv; (3) every
// value flag is ONE `--flag=value` token so a leading '-' can't become an option;
// (4) ELECTRON_RUN_AS_NODE is stripped from the CLI env (kept only when the CLI runs
// on Electron's own node); (5) the run adds --yes only on the run path, the plan
// adds --dry-run; (6) consent kinds/missing + the forwarding description.
// Run: npm test
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildPlanArgs, buildRunArgs, buildLoginArgs, buildStatusArgs, remoteCliEnv, writeTaskFile, removeTaskFile,
  parseFinalJson, normalizeRequest, remoteProviderFamily, consentKinds, missingConsent, describeForwarding, isNotLoggedIn, cleanLine, planBlocker
} from '../src/main/remoteRunArgs.ts'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-run-args-'))
after(() => fs.rmSync(base, { recursive: true, force: true }))

const CLI = '/opt/autodev/bin/autodev.js'
const PROJ = path.join(base, 'proj')

test('login: token and password go to stdin only, never argv', () => {
  const tok = 'pat_abcdefghijklmnop123'
  const t = buildLoginArgs(CLI, { url: 'https://app.pixeloffice.org/', token: tok })
  assert.deepEqual(t.args, [CLI, 'login', '--url=https://app.pixeloffice.org', '--token-stdin', '--json'])
  assert.equal(t.stdin, `${tok}\n`)
  assert.ok(!t.args.join(' ').includes(tok))

  const pw = 'hunter2-s3cret!'
  const p = buildLoginArgs(CLI, { url: 'https://po.example.com', email: 'me@example.com', password: pw })
  assert.deepEqual(p.args, [CLI, 'login', '--url=https://po.example.com', '--email=me@example.com', '--password-stdin', '--json'])
  assert.equal(p.stdin, `${pw}\n`)
  assert.ok(!p.args.join(' ').includes(pw))
  assert.ok(!p.args.some((a) => /--password(=|$)|--token(=|$)/.test(a)), 'no --password/--token value flags')
})

test('login: rejects bad URL, URL-embedded creds, non-pat token, missing fields', () => {
  assert.throws(() => buildLoginArgs(CLI, { url: 'not a url', token: 'pat_abcdefghijk' }))
  assert.throws(() => buildLoginArgs(CLI, { url: 'ftp://x.example', token: 'pat_abcdefghijk' }))
  assert.throws(() => buildLoginArgs(CLI, { url: 'https://u:p@x.example', token: 'pat_abcdefghijk' }))
  assert.throws(() => buildLoginArgs(CLI, { url: 'https://x.example', token: 'ghp_nope' }))
  assert.throws(() => buildLoginArgs(CLI, { url: 'https://x.example', email: 'me@example.com' }))
  assert.throws(() => buildLoginArgs(CLI, { url: 'https://x.example', email: '--evil@x', password: 'p' }))
})

test('status args', () => {
  assert.deepEqual(buildStatusArgs(CLI), [CLI, 'login', '--status', '--json'])
})

test('plan vs run: task via --task-file, --dry-run vs --yes, values as single --flag=value tokens', () => {
  const req = {
    path: PROJ, task: 'SECRET TASK TEXT do the thing', title: 'Fix login', office: 'my-office',
    repo: 'https://github.com/acme/app', base: 'main', provider: 'grok-acp', model: 'grok-4', keepVm: true, maxMinutes: '45'
  }
  const tf = '/tmp/x/task.md'
  const plan = buildPlanArgs(CLI, req, tf)
  const run = buildRunArgs(CLI, req, tf)
  const core = [CLI, 'remote', 'run', PROJ, `--task-file=${tf}`, '--title=Fix login', '--office=my-office',
    '--repo=https://github.com/acme/app', '--base=main', '--provider=grok', '--model=grok-4', '--keep-vm', '--max-minutes=45']
  assert.deepEqual(plan, [...core, '--dry-run', '--json'])
  assert.deepEqual(run, [...core, '--yes', '--json', '--cancel-stdin'])
  for (const a of [...plan, ...run]) assert.ok(!a.includes('SECRET TASK TEXT'), 'task text never in argv')
  assert.ok(!plan.includes('--yes'), 'the plan never consents')
})

test('minimal request: only path + task file; defaults left to the CLI', () => {
  assert.deepEqual(buildRunArgs(CLI, { path: PROJ, task: 't' }, '/t'), [CLI, 'remote', 'run', PROJ, '--task-file=/t', '--yes', '--json', '--cancel-stdin'])
})

test('normalizeRequest rejects option-looking / invalid values', () => {
  assert.throws(() => normalizeRequest({ path: 'relative/dir' }))
  assert.throws(() => normalizeRequest({ path: PROJ, office: '--yes' }))
  assert.throws(() => normalizeRequest({ path: PROJ, base: '-x' }))
  assert.throws(() => normalizeRequest({ path: PROJ, base: 'a..b' }))
  assert.throws(() => normalizeRequest({ path: PROJ, repo: '--upload-pack=x' }))
  assert.throws(() => normalizeRequest({ path: PROJ, model: '-m' }))
  assert.throws(() => normalizeRequest({ path: PROJ, provider: 'gemini' }))
  assert.throws(() => normalizeRequest({ path: PROJ, maxMinutes: '0' }))
  assert.throws(() => normalizeRequest({ path: PROJ, maxMinutes: '1.5' }))
  assert.equal(normalizeRequest({ path: PROJ, title: 'a\nb   c' }).title, 'a b c')
})

test('remoteProviderFamily maps app runner ids to CLI families', () => {
  assert.equal(remoteProviderFamily('claude-tui'), 'claude')
  assert.equal(remoteProviderFamily('grok-acp'), 'grok')
  assert.equal(remoteProviderFamily('opencode-sdk'), 'opencode')
  assert.equal(remoteProviderFamily('copilot-cli'), 'copilot')
  assert.equal(remoteProviderFamily(''), null)
  assert.equal(remoteProviderFamily('gemini'), null)
})

test('env: ELECTRON_RUN_AS_NODE removed for system node, kept =1 only for Electron-node', () => {
  const inherited = { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', HOME: '/home/u' }
  const sys = remoteCliEnv(inherited, { electronNode: false, path: '/x:/usr/bin' })
  assert.ok(!('ELECTRON_RUN_AS_NODE' in sys))
  assert.equal(sys.PATH, '/x:/usr/bin')
  assert.equal(sys.GH_PROMPT_DISABLED, '1')
  assert.equal(sys.GIT_TERMINAL_PROMPT, '0')
  assert.equal(sys.NO_COLOR, '1')
  assert.equal(inherited.ELECTRON_RUN_AS_NODE, '1', 'input env not mutated')
  const el = remoteCliEnv({ PATH: '/usr/bin' }, { electronNode: true })
  assert.equal(el.ELECTRON_RUN_AS_NODE, '1')
})

test('task file: private dir 0700 + file 0600 with the exact text; removal cleans the dir', () => {
  const f = writeTaskFile('do the thing\nline 2', base)
  assert.equal(fs.readFileSync(f, 'utf8'), 'do the thing\nline 2')
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(f).mode & 0o777, 0o600)
    assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700)
  }
  removeTaskFile(f)
  assert.ok(!fs.existsSync(path.dirname(f)))
  removeTaskFile(f) // idempotent
  removeTaskFile(null)
})

test('parseFinalJson takes the last JSON object line', () => {
  assert.deepEqual(parseFinalJson('noise\n{"a":1}\n{"runId":7,"pullRequest":{"url":"https://github.com/a/b/pull/1"}}\n'), {
    runId: 7, pullRequest: { url: 'https://github.com/a/b/pull/1' }
  })
  assert.equal(parseFinalJson('no json here'), null)
  assert.equal(parseFinalJson('[1,2]'), null)
})

test('consent kinds / missing + forwarding description', () => {
  const plan = {
    office: 'o', repo: 'https://github.com/a/b', base: 'main', provider: 'claude',
    localState: { mode: 'bundle', summary: 'HEAD + 2 uncommitted files' },
    forward: { github: { login: 'octo' }, provider: { label: 'Claude', file: '~/.claude/.credentials.json' }, gitAuthor: { name: 'Oct O', email: 'o@x.io' }, defaults: { defaultProvider: 'claude' } }
  }
  assert.deepEqual(consentKinds(plan), ['github', 'claude'])
  assert.deepEqual(missingConsent(plan, { github: true }), ['claude'])
  assert.deepEqual(missingConsent(plan, { github: true, claude: true }), [])
  assert.deepEqual(consentKinds({ provider: 'claude', forward: { github: null, provider: null } }), [])
  // a kind the CLI already recorded (consentNeeded omits it) is not asked again
  assert.deepEqual(missingConsent({ ...plan, consentNeeded: ['claude'] }, {}), ['claude'])
  assert.deepEqual(missingConsent({ ...plan, consentNeeded: [] }, {}), [])
  const lines = describeForwarding(plan).join('\n')
  assert.match(lines, /@octo/)
  assert.match(lines, /\.credentials\.json/)
  assert.match(lines, /Oct O <o@x\.io>/)
  assert.match(lines, /defaultProvider: claude/)
  assert.match(lines, /2 uncommitted/)
})

test('isNotLoggedIn + cleanLine', () => {
  assert.ok(isNotLoggedIn('not logged in to Pixel Office — run `autodev login --url …` first'))
  assert.ok(!isNotLoggedIn('origin is not a github.com repository'))
  assert.equal(cleanLine('\x1b[32m✓ ok\x1b[0m\r'), '✓ ok')
})

test('planBlocker: dry-run notes for not-logged-in / no office', () => {
  assert.equal(planBlocker({ office: 'o', notes: [] }), null)
  assert.ok(planBlocker({ office: 'o', notes: ['not logged in to Pixel Office — run `autodev login` first'] })?.needsLogin)
  assert.ok(planBlocker({ office: null, notes: ['no office chosen — pass --office <slug>'] })?.needsOffice)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
