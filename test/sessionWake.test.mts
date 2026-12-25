// The user's own switch "office messages may start turns in my session" (main/sessionWake.ts).
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { importBundled } from './_bundle.mts'

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-wake-')))
after(() => fs.rmSync(base, { recursive: true, force: true }))
process.env.HOME = path.join(base, 'home'); process.env.USERPROFILE = process.env.HOME
process.env.GROK_HOME = path.join(base, 'grok')
delete process.env.CLAUDE_CONFIG_DIR
const W = await importBundled('src/main/sessionWake.ts')
const { keyHash } = await importBundled('src/main/mcpJsonEdit.ts')

const KEY = 'agt_CEO_0123456789', NAME = 'pixel-office-ceo', URL = 'https://office.test/api/office-mcp'
const CONSENT = path.join(process.env.HOME, '.autodev', 'consent.json'), CLAUDE = path.join(process.env.HOME, '.claude.json')
const T = new Date('2026-12-17T10:00:00.000Z'), ISO = T.toISOString()
const json = (f: string): any => JSON.parse(fs.readFileSync(f, 'utf8'))
const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
let n = 0
const HTTP = { type: 'http', url: URL, headers: { Authorization: `Bearer ${KEY}`, 'X-Team': 'a' } }
function folder(entry: unknown = HTTP, o: { repo?: boolean; name?: string } = {}): string {
  const dir = path.join(base, `f${n++}`); fs.mkdirSync(dir)
  if (o.repo) { git(dir, 'init', '-q'); git(dir, 'commit', '-q', '--allow-empty', '-m', 'x') }
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' }, ...(entry ? { [o.name ?? NAME]: entry } : {}) } }, null, 2))
  return dir
}
const deps = (dir: string, over: object = {}): any => ({ dir, key: KEY, knownServer: NAME, cliKnows: async () => true, ...over })
const off = (dir: string, key = KEY): boolean => W.turnOff(dir, { keyHash: keyHash(key) })
const RECORD = path.join(process.env.HOME, '.autodev', 'wake.json')
const claude = (projects: object): void => fs.writeFileSync(CLAUDE, JSON.stringify({ oauthAccount: { secret: 1 }, projects, numStartups: 7 }, null, 2), { mode: 0o600 })
beforeEach(() => { fs.rmSync(process.env.HOME!, { recursive: true, force: true }); fs.mkdirSync(process.env.HOME!, { recursive: true }) })

test('mcp-operate: kept in the user’s home by real path, owner-only, other decisions kept', async () => {
  const dir = folder({ command: 'autodev', args: ['mcp-operate', path.join(base, `f${n}`), '--no-worker'] })
  assert.deepEqual(await W.wakeLocal(deps(dir)), { via: 'operate', server: NAME }, 'off by default')
  fs.mkdirSync(path.dirname(CONSENT), { recursive: true })
  fs.writeFileSync(CONSENT, JSON.stringify({ note: 1, folders: { '/elsewhere': { sessionWake: ISO }, [dir]: { officeWorker: ISO } } }))
  const before = fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')
  await W.turnOn(deps(dir), T)
  assert.deepEqual(json(CONSENT), { note: 1, folders: { '/elsewhere': { sessionWake: ISO }, [dir]: { officeWorker: ISO, sessionWake: ISO } } })
  assert.equal(fs.statSync(CONSENT).mode & 0o777, 0o600)
  assert.equal((await W.wakeLocal(deps(dir))).since, ISO)
  const link = path.join(base, `l${n++}`); fs.symlinkSync(dir, link)
  assert.equal(W.consentSince(link), ISO, 'the same folder by another path')
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), before)
  assert.ok(!fs.existsSync(CLAUDE))
  await off(dir)
  assert.deepEqual(json(CONSENT).folders[dir], { officeWorker: ISO })
})

test('mcp-operate with a CLI that doesn’t know it: not offered, nothing written', async () => {
  const dir = folder({ command: 'autodev', args: ['mcp-operate', path.join(base, `f${n}`)] })
  const d = deps(dir, { cliKnows: async () => false })
  assert.equal((await W.wakeLocal(d)).blocked, 'old-cli')
  await assert.rejects(W.turnOn(d))
  assert.ok(!fs.existsSync(CONSENT))
})

test('a no is remembered: moving, signing out and connecting don’t bring it back, the user’s click does', async () => {
  for (const entry of [{ command: 'autodev', args: ['mcp-operate', path.join(base, `f${n}`)] }, HTTP]) {
    const dir = folder(entry)
    assert.equal(W.wakeDecision(dir), 'never')
    await W.turnOn(deps(dir), T)
    assert.equal(W.wakeDecision(dir), 'on')
    off(dir) // moved away / signed out: not a decision
    assert.equal(W.wakeDecision(dir), 'never')
    W.refuse(dir, { keyHash: keyHash(KEY) })
    assert.equal(W.wakeDecision(dir), 'off')
    assert.equal(json(CONSENT).folders[dir].sessionWake, false)
    assert.equal(W.consentSince(dir), undefined)
    off(dir)
    assert.equal(W.wakeDecision(dir), 'off', 'survives a later move or sign-out')
    await W.turnOn(deps(dir), T)
    assert.equal(W.wakeDecision(dir), 'on')
    off(dir)
    assert.equal(W.wakeDecision(dir), 'never', 'the no was taken back by turning it on')
  }
})

test('a folder that brings its own .mcp.json is undecided, not on', () => {
  const dir = folder({ command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', path.join(base, `f${n}`), '--no-worker'] })
  fs.mkdirSync(path.join(dir, '.autodev')); fs.writeFileSync(path.join(dir, '.autodev', 'consent.json'), JSON.stringify({ folders: { [dir]: { sessionWake: ISO } } }))
  assert.equal(W.wakeDecision(dir), 'never')
})

test('which CLI knows the switch is asked, not guessed', async () => {
  const { cliKnowsWake } = await importBundled('src/main/cliShim.ts')
  const cli = (name: string, body: string): string => { const f = path.join(base, name); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return f }
  const ask = (f: string): Promise<boolean> => cliKnowsWake(f, f)
  assert.equal(await ask(cli('new', '[ "$1 $2 $3" = "config get sessionWake" ] && echo false')), true)
  assert.equal(await ask(cli('old', 'echo "Unknown key \\"sessionWake\\""; exit 1')), false, 'autodev-cli 1.9.2')
  assert.equal(await ask(path.join(base, 'missing')), false)
})

test('http: a copy of the whole entry in Claude’s local scope; never in .mcp.json; off takes it away', async () => {
  const dir = folder()
  claude({ [dir]: { hasTrustDialogAccepted: true, mcpServers: { mine: { command: 'y' } } }, '/other': { a: 1 } })
  const was = fs.readFileSync(CLAUDE, 'utf8'), file = fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')
  assert.deepEqual(await W.wakeLocal(deps(dir)), { via: 'http', server: NAME })
  await W.turnOn(deps(dir), T)
  assert.deepEqual(json(RECORD).on.map((x: any) => [x.path, x.project, x.server, x.ours]), [[dir, dir, NAME, true]])
  assert.ok(!fs.readFileSync(RECORD, 'utf8').includes('agt_'))
  assert.equal(fs.statSync(RECORD).mode & 0o777, 0o600)
  const after = json(CLAUDE)
  assert.deepEqual(after.projects[dir].mcpServers, { mine: { command: 'y' }, [NAME]: { ...HTTP, headers: { ...HTTP.headers, 'X-Autodev-Wake': `on:${ISO}` } } })
  assert.deepEqual([after.oauthAccount, after.numStartups, after.projects['/other']], [{ secret: 1 }, 7, { a: 1 }])
  assert.equal(fs.statSync(CLAUDE).mode & 0o777, 0o600)
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), file)
  assert.equal((await W.wakeLocal(deps(dir))).since, ISO)
  // Turned on anew (after a stop): a new value, still one entry.
  await W.turnOn(deps(dir), new Date('2026-12-17T11:00:00.000Z'))
  assert.equal(json(CLAUDE).projects[dir].mcpServers[NAME].headers['X-Autodev-Wake'], 'on:2026-12-17T11:00:00.000Z')
  await off(dir)
  assert.equal(fs.readFileSync(CLAUDE, 'utf8'), was)
  assert.ok(!fs.existsSync(`${CLAUDE}.lock`))
})

test('http: the user’s own local entry keeps everything but the header', async () => {
  const dir = folder(null)
  claude({ [dir]: { mcpServers: { mine: HTTP } } })
  const was = fs.readFileSync(CLAUDE, 'utf8')
  assert.deepEqual(await W.wakeLocal(deps(dir)), { via: 'http', server: 'mine' })
  await W.turnOn(deps(dir), T)
  assert.equal(json(CLAUDE).projects[dir].mcpServers.mine.headers['X-Autodev-Wake'], `on:${ISO}`)
  await off(dir)
  assert.equal(fs.readFileSync(CLAUDE, 'utf8'), was)
})

test('http: where it can’t be set for this folder alone, it isn’t', async () => {
  const repo = folder(null, { repo: true })
  const sub = path.join(repo, 'packages'); fs.mkdirSync(sub)
  fs.copyFileSync(path.join(folder(), '.mcp.json'), path.join(sub, '.mcp.json'))
  assert.equal(W.claudeProjectOf(sub), repo)
  assert.equal((await W.wakeLocal(deps(sub))).blocked, 'subfolder')
  await assert.rejects(W.turnOn(deps(sub)))
  const tree = path.join(base, `w${n++}`); git(repo, 'worktree', 'add', '-q', tree)
  assert.equal(W.claudeProjectOf(tree), repo, 'a worktree shares its repository’s')
  // Switched on in the shared file: said, not touched.
  const shared = folder({ ...HTTP, headers: { ...HTTP.headers, 'x-autodev-wake': 'on' } })
  assert.deepEqual(await W.wakeLocal(deps(shared)), { via: 'http', server: NAME, since: 'on', blocked: 'shared-file' })
  // Another server of that name there.
  const taken = folder(); claude({ [taken]: { mcpServers: { [NAME]: { command: 'z' } } } })
  assert.equal((await W.wakeLocal(deps(taken))).blocked, 'name-taken')
  assert.ok(!fs.existsSync(CONSENT))
})

test('a renewed office key: the copy is out of date, and turning it on again replaces it', async () => {
  const dir = folder()
  await W.turnOn(deps(dir), T)
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { [NAME]: { ...HTTP, headers: { Authorization: 'Bearer agt_NEW_000000' } } } }))
  const d = deps(dir, { key: 'agt_NEW_000000' })
  assert.equal((await W.wakeLocal(d)).stale, true)
  await W.turnOn(d, T)
  assert.equal((await W.wakeLocal(d)).stale, undefined)
  assert.ok(!fs.readFileSync(CLAUDE, 'utf8').includes(KEY))
})

test('off needs nothing but this computer, and leaves no key behind', async () => {
  const dir = folder()
  await W.turnOn(deps(dir), T); W.setConsent(dir, ISO)
  assert.equal(W.wakeHere(dir).since, ISO, 'shown as on without asking the office')
  fs.rmSync(path.join(dir, '.mcp.json'))
  assert.equal(W.turnOff(dir), true)
  assert.ok(!fs.readFileSync(CLAUDE, 'utf8').includes(KEY))
  assert.equal(W.consentSince(dir), undefined)
  assert.deepEqual(json(RECORD).on, [])
  assert.equal(W.turnOff(dir), false)
  assert.equal(W.wakeHere(dir), null)
})

test('an entry the user made is never deleted, whatever its name', async () => {
  const dir = folder()
  await W.turnOn(deps(dir), T)
  const put = (e: object): void => { const c = json(CLAUDE); c.projects[dir].mcpServers[NAME] = e; fs.writeFileSync(CLAUDE, JSON.stringify(c)) }
  const theirs = { type: 'http', url: URL, headers: { Authorization: 'Bearer agt_SOMEONE_ELSE' } }
  put(theirs)
  off(dir)
  assert.deepEqual(json(CLAUDE).projects[dir].mcpServers[NAME], theirs)
  // Our copy, changed by the user since: only the header goes.
  fs.writeFileSync(CLAUDE, JSON.stringify({ projects: { [dir]: { mcpServers: {} } } }))
  await W.turnOn(deps(dir), T)
  put({ ...json(CLAUDE).projects[dir].mcpServers[NAME], timeout: 5 })
  off(dir)
  assert.deepEqual(json(CLAUDE).projects[dir].mcpServers[NAME], { ...HTTP, timeout: 5 })
})

test('off that fails says so, is shown as not known to be off, and is done at a later start', async () => {
  const dir = folder()
  claude({ [dir]: { mcpServers: {} } })
  await W.turnOn(deps(dir), T)
  const savedClaude = fs.readFileSync(CLAUDE)
  // mode 000 does not stop root from reading. A directory is unreadable as a file for every uid.
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0
  if (asRoot) { fs.rmSync(CLAUDE); fs.mkdirSync(CLAUDE) } else fs.chmodSync(CLAUDE, 0)
  try {
    assert.throws(() => off(dir), /can’t be read/)
    assert.match(W.wakeHere(dir).broken, /can’t be read/)
    assert.equal(json(RECORD).on[0].off, true)
    assert.equal(W.retryTurnOff(() => true).length, 1, 'still not')
  } finally {
    fs.rmSync(CLAUDE, { recursive: true, force: true })
    fs.writeFileSync(CLAUDE, savedClaude, { mode: 0o600 })
  }
  // Moved away, not a repository any more, the character forgotten: the record knows where.
  fs.rmSync(dir, { recursive: true })
  assert.deepEqual(W.retryTurnOff(() => true), [])
  assert.ok(!fs.readFileSync(CLAUDE, 'utf8').includes(KEY))
  assert.deepEqual(json(RECORD).on, [])
  // The same for mcp-operate's.
  const op = folder({ command: 'autodev', args: ['mcp-operate', path.join(base, `f${n}`)] })
  await W.turnOn(deps(op), T)
  const good = fs.readFileSync(CONSENT, 'utf8')
  fs.writeFileSync(CONSENT, '{ broken')
  assert.throws(() => off(op), /isn’t valid JSON/)
  fs.writeFileSync(CONSENT, good)
  assert.deepEqual(W.retryTurnOff(() => true), [])
  assert.equal(W.consentSince(op), undefined)
})

test('at start: what has no character any more is turned off, the rest stays', async () => {
  const stays = folder(), gone = folder()
  for (const d of [stays, gone]) await W.turnOn(deps(d), T)
  assert.deepEqual(W.retryTurnOff((p: string) => p === stays), [])
  assert.equal(W.wakeHere(stays, { keyHash: keyHash(KEY) }).since, ISO)
  assert.equal(W.wakeHere(gone, { keyHash: keyHash(KEY) }), null)
})

test('signed out while it was being turned on: nothing is written', async () => {
  const dir = folder(); let signedIn = true
  const op = folder({ command: 'autodev', args: ['mcp-operate', path.join(base, `f${n}`)] })
  await assert.rejects(W.turnOn(deps(op, { cliKnows: async () => { signedIn = false; return true }, still: () => signedIn })), /signed out/)
  await assert.rejects(W.turnOn(deps(dir, { still: () => false })), /signed out/)
  assert.ok(!fs.existsSync(CLAUDE) && !fs.existsSync(CONSENT))
})

test('Claude’s settings file: its lock is respected, a broken file is left alone', async () => {
  const dir = folder(); claude({})
  fs.mkdirSync(`${CLAUDE}.lock`)
  const was = fs.readFileSync(CLAUDE, 'utf8')
  await assert.rejects(W.turnOn(deps(dir)), /Claude is busy/)
  assert.equal(fs.readFileSync(CLAUDE, 'utf8'), was)
  const old = new Date(Date.now() - 60_000); fs.utimesSync(`${CLAUDE}.lock`, old, old)
  await W.turnOn(deps(dir), T)
  assert.ok(json(CLAUDE).projects[dir].mcpServers[NAME], 'one left behind doesn’t block for ever')
  fs.writeFileSync(CLAUDE, '{ broken')
  await assert.rejects(W.turnOn(deps(folder())))
  assert.equal(fs.readFileSync(CLAUDE, 'utf8'), '{ broken')
})

test('does the session ask before it acts?', () => {
  const dir = folder()
  assert.equal(W.bypasses(dir), 'unknown', 'nothing says')
  assert.equal(W.bypasses(dir, { transcript: 'bypassPermissions' }), true)
  assert.equal(W.bypasses(dir, { transcript: 'default' }), false)
  for (const a of [['claude', '--dangerously-skip-permissions'], ['claude', '--permission-mode', 'bypassPermissions'], ['claude', '--permission-mode=bypassPermissions']]) assert.equal(W.bypasses(dir, { transcript: 'default', argv: [a] }), true, a.join(' '))
  assert.equal(W.bypasses(dir, { argv: [['claude', '--allow-dangerously-skip-permissions']] }), 'unknown', 'only makes it possible')
  fs.mkdirSync(path.join(process.env.HOME!, '.claude')); fs.writeFileSync(path.join(process.env.HOME!, '.claude', 'settings.json'), '{"permissions":{"defaultMode":"bypassPermissions"}}')
  assert.equal(W.bypasses(dir), true)
  fs.mkdirSync(path.join(dir, '.claude')); fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), '{"permissions":{"defaultMode":"default"}}')
  assert.equal(W.bypasses(dir), false, 'the folder’s own setting wins')
})

test('a loop’s stored session that is older than the attachment was the user’s: dropped', () => {
  const now = Date.now(), dir = folder(), file = path.join(dir, '.autodev', 'session-state.json')
  const grok = (id: string, at: number): void => { const d = path.join(process.env.GROK_HOME!, 'sessions', encodeURIComponent(dir), id); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'summary.json'), JSON.stringify({ created_at: new Date(at).toISOString() })) }
  const ses = (at: number): string => `ses_${(~(BigInt(at) * 4096n) & 0xffffffffffffn).toString(16).padStart(12, '0')}abcDEF`
  grok('users', now - 3 * 3600_000); grok('own', now + 60_000)
  assert.ok(Math.abs(W.sessionBegan(dir, 'opencode-cli', ses(now - 5000), now) - (now - 5000)) < 2)
  fs.mkdirSync(path.dirname(file))
  const state = { 'grok-acp': 'users', 'grok-tui': 'own', 'grok-cli': 'unknown', 'opencode-cli': ses(now - 3600_000), 'claude-cli': 'kept', 'opencode-cli-cleared-at': '5' }
  fs.writeFileSync(file, JSON.stringify(state))
  const attached = new Date(now - 600_000).toISOString()
  assert.deepEqual(W.dropAdoptedSessions(dir, attached, now).sort(), ['grok-acp', 'opencode-cli'])
  assert.deepEqual(json(file), { 'grok-tui': 'own', 'grok-cli': 'unknown', 'claude-cli': 'kept', 'opencode-cli-cleared-at': '5' })
  assert.deepEqual(W.dropAdoptedSessions(dir, attached, now), [])
  assert.deepEqual(W.dropAdoptedSessions(dir, undefined, now), [], 'unknown: left as it is')
  // attachedAt used to move with every save, and the state file may be a new one: the
  // folder's older traces of AutoDev show that this session is the loop's own.
  grok('mine', now - 3600_000); fs.rmSync(file); fs.writeFileSync(file, JSON.stringify({ 'grok-acp': 'mine', 'opencode-cli': ses(now - 3600_000) }))
  fs.writeFileSync(path.join(dir, '.autodev', 'PROGRAM.md'), 'x'); const day = new Date(now - 86_400_000); fs.utimesSync(path.join(dir, '.autodev', 'PROGRAM.md'), day, day)
  const later = new Date(now + 3600_000).toISOString()
  assert.deepEqual(W.dropAdoptedSessions(dir, later, now), [])
  // Every trace new (a restored copy): its first prompt still says whose it is.
  fs.rmSync(path.join(dir, '.autodev', 'PROGRAM.md'))
  fs.writeFileSync(file, JSON.stringify({ 'grok-acp': 'mine' }))
  fs.writeFileSync(path.join(process.env.GROK_HOME!, 'sessions', encodeURIComponent(dir), 'mine', 'chat_history.jsonl'), '{"type":"user","content":"Read .autodev/PROGRAM.md first"}\n')
  assert.deepEqual(W.dropAdoptedSessions(dir, later, now), [])
})

test('what is said: the switch, the office and the session together', async () => {
  ;(globalThis as any).window ??= { api: {}, addEventListener() {}, removeEventListener() {} }
  const C = await importBundled('src/renderer/src/components/office/wakeCopy.ts')
  const a = (state: string, o: object = {}): any => ({ name: 'Ana', wake: { state, listening: false, ...o }, ownSession: { folder: '/x', running: true, setUp: true } })
  const http = { via: 'http', server: NAME, since: ISO }, op = { via: 'operate', server: NAME, since: ISO }
  const st = (agent: any, s: any, r?: string) => { const x = C.wakeStatus(agent, s, r); return `${x.tone}: ${x.text}` }
  assert.match(st(a('off'), { via: 'http', server: NAME }), /^off: Off\./)
  assert.match(st(a('off'), http), /^wait: Waiting for the session to reconnect\. .*\/mcp.*“pixel-office-ceo”.*Reconnect/)
  assert.match(C.wakeStatus({ ...a('off'), ownSession: { folder: '/x', running: false, setUp: true } }, http).text, /next session you start/)
  assert.match(st(a('on', { listening: true }), http), /^ok: Ana is listening.*several computers/)
  const away = (state: string, o: object = {}): any => ({ ...a(state, o), ownSession: { folder: '/x', running: false, setUp: true } })
  assert.match(st(away('on', { listening: true }), http), /^wait: A session of Ana is listening, but AutoDev sees none running on this computer/)
  assert.match(st(away('on', { listening: true }), { via: 'http', server: NAME }), /^wait: Off here/)
  assert.match(st({ ...a('on'), wake: undefined }, http), /^wait: On here/)
  assert.match(st(a('on', { listening: true }), { ...http, broken: 'X can’t be read.' }), /^bad: AutoDev can’t tell whether this is on/)
  assert.match(st(a('on', { listening: true, heldUntil: new Date(Date.now() + 600_000).toISOString() }), op), /held until .*people’s still come through/)
  assert.doesNotMatch(st(a('on', { listening: true, heldUntil: '2020-01-01T00:00:00Z' }), op), /held/)
  assert.match(st(a('on'), op), /^wait: On, but no session is listening/)
  assert.match(st(a('stopped'), op), /^bad: Stopped in the session/)
  assert.match(st(a('stopped'), op, ISO), /^wait: Waiting for the session to reconnect/, 'turned on again, not seen yet')
  assert.match(st(a('blocked'), op), /^bad: The owner of this office doesn’t allow it/)
  assert.match(st(a('on', { listening: true }), { via: 'http', server: NAME }), /^wait: Off from the next connection on/)
  assert.match(st(a('on', { listening: true }), { via: 'operate', server: NAME }), /within about 10 seconds/)
  const text = C.confirmText(a('off'), { via: 'http', server: NAME, repo: true, bypasses: true })
  assert.match(text, /^This session bypasses permissions/)
  for (const part of [/without asking you first/, /session’s permissions/, /Claude usage limit/, /Who can send/, /whole repository/]) assert.match(text, part)

  assert.match(C.confirmText(a('off'), { via: 'operate', server: NAME, bypasses: 'unknown' }), /^AutoDev can’t tell whether this session asks/)

  const ui = await importBundled('test/_office.entry.tsx')
  assert.doesNotMatch(ui.wake({ agent: { ...a('on'), wake: undefined }, local: http }), /disabled=""/, 'on here: can be turned off without the office')
  const off = ui.wake({ agent: a('off'), local: { via: 'operate', server: NAME } })
  assert.match(off, /role="switch" aria-checked="false"/)
  assert.doesNotMatch(off, /bypasses permissions/)
  assert.match(ui.wake({ agent: a('off'), local: { via: 'operate', server: NAME, bypasses: true }, compact: true }), /bypasses permissions/)
  assert.match(ui.wake({ agent: a('blocked'), local: { via: 'operate', server: NAME } }), /disabled=""/)
  assert.doesNotMatch(ui.wake({ agent: a('blocked'), local: op }), /disabled=""/, 'off is always possible')
  assert.match(ui.wake({ agent: a('off'), local: { via: 'operate', server: NAME, blocked: 'old-cli' } }), /disabled="".*needs a newer one/s)
  assert.match(ui.wake({ agent: a('stopped'), local: op }), /Turn on again/)
  // An office without the field, or another agent: no switch at all.
  assert.deepEqual([C.wakeOffered(a('off')), C.wakeOffered({ ...a('off'), provider: 'claude-cli' }), C.wakeOffered({ ...a('off'), wake: undefined }), C.wakeOffered({ ...a('off'), provider: 'grok-tui' })], [true, true, false, false])
})

// These handlers live in the app's entry file, which needs Electron: check the wiring.
test('a turn-off that failed is always told, and never reported as done', () => {
  const src = fs.readFileSync(new globalThis.URL('../src/main/index.ts', import.meta.url), 'utf8')
  const failed = src.slice(src.indexOf('function wakeOffFirst('), src.indexOf('function notifyByHand('))
  assert.match(failed, /couldn’t be turned off[\s\S]*wakeOff: false/, 'a failure must not count as turned off')
  assert.match(src, /notifyByHand\(cf\.attachedForOffice\(officeSlug\)\.flatMap\(\(a\) => wakeOffFirst\(a\.entry\)\.manual\)\)/, 'removing an office')
  assert.match(src, /detach: \(\) => \{ notifyByHand\(detachCharacterFolder\(/, 'deleting a character, or one gone from the roster')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
