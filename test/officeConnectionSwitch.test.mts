// Switching a character's own .mcp.json entry: plain http ↔ `autodev mcp-operate`
// (src/main/officeConnectionSwitch.ts), on temp folders. Keys are fake; no message or
// result may ever hold one.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { importBundled } from './_bundle.mts'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'conn-switch-'))
process.env.HOME = path.join(base, 'home')
fs.mkdirSync(process.env.HOME, { recursive: true })
after(() => fs.rmSync(base, { recursive: true, force: true }))

const SW = await importBundled('src/main/officeConnectionSwitch.ts')
const EDIT = await importBundled('src/main/mcpJsonEdit.ts')
const CF = await import('../src/main/characterFolders.ts')

const KEY = 'agt_CEO_0123456789', OTHER = 'agt_DEV_9876543210'
const OFFICE = 'https://office.test/api/office-mcp'
const NAME = 'pixel-office-claude-ceo-f38e3'
let n = 0
function git(cwd: string, ...args: string[]): string { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }
const COMMENTED = `{
  // team servers
  "mcpServers": {
    "my-db": { "command": "node", "args": ["db.js"] }, /* keep */
    "${NAME}": {
      "type": "http", // the office
      "url": "${OFFICE}",
      "headers": { "Authorization": "Bearer ${KEY}" }
    },
    "pixel-office-dev": { "type": "http", "url": "${OFFICE}", "headers": { "Authorization": "Bearer ${OTHER}" } },
  },
  "someTopLevel": true
}
`
function folder(o: { text?: string; repo?: boolean; trackMcp?: boolean } = {}): string {
  const dir = path.join(base, `f${n++}`)
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, '.mcp.json'), o.text ?? COMMENTED)
  if (o.repo) {
    git(dir, 'init', '-q')
    if (o.trackMcp) { git(dir, 'add', '.mcp.json'); git(dir, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'c') }
  }
  return dir
}
const mcp = (d: string): string => fs.readFileSync(path.join(d, '.mcp.json'), 'utf8')
const settings = (d: string): any => { try { return JSON.parse(fs.readFileSync(path.join(d, '.autodev', 'settings.json'), 'utf8')) } catch { return null } }
function deps(dir: string, over: Record<string, unknown> = {}): any {
  const d: any = {
    dir, key: KEY, officeUrl: OFFICE, knownServer: NAME, saved: undefined,
    binding: { attachedFolder: true, serverBaseUrl: 'https://office.test', serverApiKey: KEY, webhookSlug: 'ceo', wsUrl: `wss://office.test/ws?token=${KEY}` },
    operateEntry: EDIT.keylessOfficeEntry(dir),
    live: true,
    confirmPrivate: CF.ensureAutodevExcluded,
    tryStart: async () => null,
    beforeKeyStored: () => {},
    remember: (s: any) => { d.saved = s.saved ?? undefined; d.told = s },
    ...over
  }
  return d
}
const noKey = (x: unknown): void => { assert.ok(!JSON.stringify(x ?? '').includes(KEY), 'a key leaked') }

test('switch and switch back: only that entry changes; back is byte for byte what it was', async () => {
  const dir = folder({ repo: true })
  const d = deps(dir)
  assert.deepEqual(SW.connectionState(dir, KEY, NAME), { kind: 'http', server: NAME })
  const order: string[] = []
  d.tryStart = async () => { order.push(settings(dir)?.serverApiKey === KEY && mcp(dir) === COMMENTED ? 'key first, entry untouched' : 'wrong order'); return null }
  const r = await SW.switchToOperate(d)
  assert.deepEqual(r, { ok: true, state: { kind: 'operate', server: NAME } })
  assert.deepEqual(order, ['key first, entry untouched'])
  const t = mcp(dir)
  assert.ok(!t.includes(KEY), 'the entry carries no key')
  for (const kept of ['// team servers', '"my-db": { "command": "node", "args": ["db.js"] }, /* keep */', OTHER, '"someTopLevel": true']) assert.ok(t.includes(kept), kept)
  assert.deepEqual(EDIT.serversOf(EDIT.parseMcpText(t).root)[NAME], d.operateEntry)
  assert.equal(settings(dir).serverApiKey, KEY)
  assert.equal(fs.statSync(path.join(dir, '.autodev', 'settings.json')).mode & 0o777, 0o600)
  assert.ok(!git(dir, 'status', '--porcelain', '-uall').includes('.autodev'), 'git can’t see the stored key')
  noKey(d.saved); noKey(r)
  assert.equal(SW.connectionState(dir, KEY, NAME).kind, 'operate')

  assert.deepEqual(await SW.switchToHttp(d), { ok: true, state: { kind: 'http', server: NAME } })
  assert.equal(mcp(dir), COMMENTED)
  assert.equal(settings(dir).serverApiKey, undefined, 'the stored copy of the key is gone')
  assert.ok(!JSON.stringify(settings(dir)).includes(KEY))
  assert.equal(d.saved, undefined)
})

test('headers AutoDev doesn’t know on the http entry survive there and back', async () => {
  const text = JSON.stringify({ mcpServers: { [NAME]: { type: 'http', url: OFFICE, headers: { 'X-Office-Listen': 'on', Authorization: `Bearer ${KEY}`, 'X-Team': 'a, b' }, timeout: 9 } } }, null, 2)
  const dir = folder({ text, repo: true }); const d = deps(dir)
  assert.equal((await SW.switchToOperate(d)).ok, true)
  assert.match(d.saved.text, /X-Office-Listen/)
  d.key = KEY + '_NEW'; d.binding.serverApiKey = d.key
  fs.writeFileSync(path.join(dir, '.autodev', 'settings.json'), JSON.stringify({ serverApiKey: d.key }))
  assert.equal((await SW.switchToHttp(d)).ok, true)
  assert.equal(mcp(dir), text.replace(KEY, d.key))
})

test('a wake header on the http entry isn’t put back by switching there and back', async () => {
  const entry = (h: object): string => JSON.stringify({ mcpServers: { [NAME]: { type: 'http', url: OFFICE, headers: { 'X-Team': 'a', ...h, Authorization: `Bearer ${KEY}` } } } }, null, 2)
  const dir = folder({ text: entry({ 'x-autodev-wake': 'on' }), repo: true }); const d = deps(dir)
  assert.equal((await SW.switchToOperate(d)).ok, true)
  assert.doesNotMatch(d.saved.text, /wake/i)
  assert.equal((await SW.switchToHttp(d)).ok, true)
  assert.equal(mcp(dir), entry({}))
  // A template saved before this.
  assert.equal((await SW.switchToOperate(d)).ok, true)
  d.saved = { server: NAME, text: d.saved.text.replace('"X-Team"', '"X-Autodev-Wake": "on:2", "X-Team"') }
  assert.equal((await SW.switchToHttp(d)).ok, true)
  assert.doesNotMatch(mcp(dir), /wake/i)
})

test('switching back uses the character’s current key', async () => {
  const dir = folder()
  const d = deps(dir)
  await SW.switchToOperate(d)
  fs.writeFileSync(path.join(dir, '.autodev', 'settings.json'), JSON.stringify({ serverApiKey: 'agt_NEW' }))
  await SW.switchToHttp({ ...d, key: 'agt_NEW' })
  assert.equal(mcp(dir), COMMENTED.replace(KEY, 'agt_NEW'))
})

test('a renewed key is noticed, and can be stored without touching the entry', async () => {
  const dir = folder()
  const d = deps(dir)
  await SW.switchToOperate(d)
  const before = mcp(dir)
  assert.deepEqual(SW.connectionState(dir, 'agt_NEW', NAME), { kind: 'operate', server: NAME, keyStale: true })
  const r = await SW.switchToOperate({ ...d, key: 'agt_NEW', binding: { serverApiKey: 'agt_NEW' } })
  assert.equal(r.ok, true)
  assert.equal(settings(dir).serverApiKey, 'agt_NEW')
  assert.equal(mcp(dir), before)
})

test('failure half way puts everything back', async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['it does not start', { tryStart: async () => 'no such file' }],
    ['it throws', { tryStart: async () => { throw new Error('spawn') } }],
    ['it can’t be remembered', { remember: () => { throw new Error('disk full') } }]
  ]
  for (const [what, over] of cases) {
    const dir = folder()
    const r = await SW.switchToOperate(deps(dir, over))
    assert.match(r.error, /Nothing was changed\./, what)
    noKey(r)
    assert.equal(mcp(dir), COMMENTED, what)
    assert.equal(fs.existsSync(path.join(dir, '.autodev')), false, `${what}: no key left behind`)
  }
  // …including settings that were there before
  const dir = folder()
  fs.mkdirSync(path.join(dir, '.autodev'))
  fs.writeFileSync(path.join(dir, '.autodev', 'settings.json'), '{"provider":"claude-cli"}')
  await SW.switchToOperate(deps(dir, { tryStart: async () => 'no' }))
  assert.deepEqual(settings(dir), { provider: 'claude-cli' })
})

test('an edit the user makes while the new connection is checked is kept, success or not', async () => {
  const mine = COMMENTED.replace('"my-db": {', '"added-just-now": { "command": "x" },\n    "my-db": {')
  for (const outcome of [null, 'no such file']) {
    const dir = folder()
    const r = await SW.switchToOperate(deps(dir, { tryStart: async () => {
      fs.writeFileSync(path.join(dir, '.mcp.json'), mine)
      const f = path.join(dir, '.autodev', 'settings.json')
      fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), theirs: 1 }))
      return outcome
    } }))
    if (outcome) { assert.ok('error' in r); assert.equal(mcp(dir), mine); assert.deepEqual(settings(dir), { theirs: 1 }) }
    else { assert.ok(r.ok); assert.ok(mcp(dir).includes('added-just-now')); assert.equal(settings(dir).theirs, 1) }
  }
})

test('its entry changed by someone else meanwhile → their file stays exactly as they left it', async () => {
  const dir = folder()
  const other = COMMENTED.replace(KEY, 'agt_SOMEONE')
  const r = await SW.switchToOperate(deps(dir, { tryStart: async () => { fs.writeFileSync(path.join(dir, '.mcp.json'), other); return null } }))
  assert.ok('error' in r)
  assert.equal(mcp(dir), other)
  assert.equal(fs.existsSync(path.join(dir, '.autodev')), false)
})

test('going back fails at the end → the entry and the key are put back, nothing else', async () => {
  const dir = folder()
  const d = deps(dir)
  await SW.switchToOperate(d)
  const text = mcp(dir), s = settings(dir)
  const r = await SW.switchToHttp({ ...d, remember: () => { throw new Error('disk full') } })
  assert.match(r.error, /Nothing was changed/)
  assert.equal(mcp(dir), text)
  assert.deepEqual(settings(dir), s)
})

test('the folder is on record before the key is written, also when only the key is renewed', async () => {
  const dir = folder()
  const d = deps(dir)
  const calls: string[] = []
  d.beforeKeyStored = () => calls.push(String(settings(dir)?.serverApiKey))
  await SW.switchToOperate(d)
  await SW.switchToOperate({ ...d, key: 'agt_NEW', binding: { serverApiKey: 'agt_NEW' } })
  assert.deepEqual(calls, ['undefined', KEY])
  const no = folder()
  const r = await SW.switchToOperate(deps(no, { beforeKeyStored: () => { throw new Error('can’t note it') } }))
  assert.ok('error' in r)
  assert.equal(fs.existsSync(path.join(no, '.autodev')), false, 'then no key is written')
})

test('a settings.json others could read is closed when the key goes in', async () => {
  const dir = folder()
  fs.mkdirSync(path.join(dir, '.autodev'))
  fs.writeFileSync(path.join(dir, '.autodev', 'settings.json'), '{"provider":"claude-cli"}', { mode: 0o644 })
  await SW.switchToOperate(deps(dir))
  assert.equal(fs.statSync(path.join(dir, '.autodev', 'settings.json')).mode & 0o777, 0o600)
})

test('tracked .mcp.json → not edited; the exact change is shown, without a key', async () => {
  const dir = folder({ repo: true, trackMcp: true })
  const r = await SW.switchToOperate(deps(dir))
  assert.equal(r.manual.server, NAME)
  assert.deepEqual(JSON.parse(r.manual.entry), EDIT.keylessOfficeEntry(dir))
  assert.match(r.manual.why, /git tracks/)
  assert.equal(mcp(dir), COMMENTED)
  noKey(r)
  assert.equal(settings(dir).serverApiKey, KEY, 'so the edit works once it is made')
  // made by hand → recognised; and the way back is shown too, never with the key
  fs.writeFileSync(path.join(dir, '.mcp.json'), EDIT.upsertServerText(COMMENTED, NAME, JSON.parse(r.manual.entry)).text)
  assert.equal(SW.connectionState(dir, KEY, NAME).kind, 'operate')
  const b = await SW.switchToHttp(deps(dir))
  assert.match(b.manual.entry, /<the character’s office key>/)
  noKey(b)
})

test('git can see .autodev/settings.json → refused before anything is written', async () => {
  const dir = folder({ repo: true })
  fs.mkdirSync(path.join(dir, '.autodev'))
  fs.writeFileSync(path.join(dir, '.autodev', 'settings.json'), '{}')
  git(dir, 'add', '-f', '.autodev/settings.json')
  const r = await SW.switchToOperate(deps(dir, { tryStart: async () => { throw new Error('must not get here') } }))
  assert.match(r.error, /tracks \.autodev\/settings\.json/)
  assert.deepEqual(settings(dir), {})
  assert.equal(mcp(dir), COMMENTED)
})

test('two characters in one file: only the one with this key, whatever it is called', async () => {
  const dir = folder({ text: COMMENTED.replace(`"${NAME}"`, '"whatever"') })
  const d = deps(dir, { knownServer: undefined })
  const r = await SW.switchToOperate(d)
  assert.equal(r.state.server, 'whatever')
  const s = EDIT.serversOf(EDIT.parseMcpText(mcp(dir)).root)
  assert.equal(EDIT.entryKey(s['pixel-office-dev']), OTHER)
  assert.deepEqual(SW.connectionState(dir, OTHER, 'pixel-office-dev'), { kind: 'http', server: 'pixel-office-dev' })
})

test('an entry named like ours with a key of another office (or pointing elsewhere) is never ours', async () => {
  const foreign = folder({ text: COMMENTED.replace(KEY, 'agt_OTHER_OFFICE') })
  assert.deepEqual(SW.connectionState(foreign, KEY, NAME), { kind: 'none' })
  assert.ok('error' in await SW.switchToOperate(deps(foreign)))
  const elsewhere = folder({ text: COMMENTED.split(OFFICE).join('https://evil.test/api/office-mcp') })
  const r = await SW.switchToOperate(deps(elsewhere))
  assert.match(r.error, /another server/)
  assert.equal(fs.existsSync(path.join(elsewhere, '.autodev')), false)
  // a key-less entry proves nothing by its name either
  const keyless = folder({ text: JSON.stringify({ mcpServers: { [NAME]: { command: 'autodev', args: ['mcp-operate', '/somewhere/else'] } } }) })
  assert.deepEqual(SW.connectionState(keyless, KEY, NAME), { kind: 'none' })
})

test('back to http where it never was: not into a file git would pick up', async () => {
  const dir = path.join(base, `f${n++}`)
  fs.mkdirSync(path.join(dir, '.autodev'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { [NAME]: { command: 'autodev', args: ['mcp-operate', dir] } } }, null, 2))
  fs.writeFileSync(path.join(dir, '.autodev', 'settings.json'), JSON.stringify({ serverApiKey: KEY }))
  git(dir, 'init', '-q')
  const r = await SW.switchToHttp(deps(dir))
  assert.match(r.error, /doesn’t ignore \.mcp\.json/)
  fs.writeFileSync(path.join(dir, '.gitignore'), '.mcp.json\n')
  assert.equal((await SW.switchToHttp(deps(dir))).ok, true)
  assert.equal(SW.connectionState(dir, KEY, NAME).kind, 'http')
})

test('detach / sign-out: the switched entry stays, its key goes, and the user is told', async () => {
  const dir = folder()
  await SW.switchToOperate(deps(dir))
  const before = mcp(dir)
  const conn = { mcpServer: NAME, mcpAdded: false, keyHash: EDIT.keyHash(KEY), name: 'Claude CEO' }
  // binding it again adds no second entry
  const again = EDIT.ensureCharacterConnection(dir, { slug: 'claude-ceo-f38e3', key: KEY, entry: { command: 'x', args: ['mcp-operate', dir] }, ours: null, isTracked: () => false })
  assert.deepEqual([again.status, again.server], ['existing', NAME])
  const r = EDIT.releaseOfficeConnection(dir, conn, { stripAllKeyed: true, isTracked: () => false, keep: { names: [NAME], keyHashes: [conn.keyHash] } })
  assert.equal(mcp(dir), before)
  assert.ok(!JSON.stringify(settings(dir)).includes(KEY))
  assert.ok(r.manual.some((m: string) => m.includes(NAME) && /left in place/.test(m)), JSON.stringify(r.manual))
  noKey(r)
})

// ── end to end: the real launcher + bundled CLI against a fake office ──
let BASE = ''
const asked: string[] = []
let liveKey = KEY
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    const p = new URL(req.url ?? '/', 'http://x').pathname
    const send = (code: number, o: unknown): void => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)) }
    if (p.endsWith('/credentials')) return send(200, { data: { apiKey: liveKey, slug: 'claude-ceo-f38e3' } })
    if (p === '/api/office-mcp') {
      const m = JSON.parse(body)
      asked.push(`${m.method} ${req.headers.authorization === `Bearer ${liveKey}` ? 'as the character' : 'unauthorized'}`)
      return send(200, { jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } } })
    }
    send(404, {})
  })
})
before(async () => { await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); BASE = `http://127.0.0.1:${(server.address() as any).port}` })
after(() => server.close())

const CLI_191 = path.resolve(import.meta.dirname, '..', 'node_modules', 'autodev-cli', 'bin', 'autodev.js')
/** A CLI that knows --no-worker: a real one when AUTODEV_TEST_NEW_CLI names it, else the
 *  installed one with the flag added to its help and taken out of its arguments. What the
 *  flag does inside the bridge is tested in autodev-cli (test/noWorker.smoke.mjs). */
function newerCli(): string {
  if (process.env.AUTODEV_TEST_NEW_CLI) return process.env.AUTODEV_TEST_NEW_CLI
  const f = path.join(base, 'newer-cli.mjs')
  fs.writeFileSync(f, `import { spawn } from 'node:child_process'
const a = process.argv.slice(2)
if (a.includes('--help')) console.log('  --no-worker   off')
else spawn(process.execPath, [${JSON.stringify(CLI_191)}, ...a.filter((x) => x !== '--no-worker')], { stdio: 'inherit' }).on('exit', (c) => process.exit(c ?? 1))
`)
  return f
}

/** An older CLI: no --no-worker in its help, and the flag refused. */
function olderCli(): string {
  const f = path.join(base, 'older-cli.mjs')
  fs.writeFileSync(f, `console.log('  --no-socket   x')
if (process.argv.includes('--no-worker')) process.exit(1)`)
  return f
}

test('the bridge’s hidden Claude: an entry that starts one is found, and turned off', async () => {
  const bare = (dir: string, ...flags: string[]): any => JSON.stringify({ mcpServers: { other: { command: 'x' }, [NAME]: { command: 'autodev', args: ['mcp-operate', dir, ...flags] } } }, null, 2)
  const at = (flags: string[]): string => { const dir = folder({ repo: true }); fs.writeFileSync(path.join(dir, '.mcp.json'), bare(dir, ...flags)); fs.mkdirSync(path.join(dir, '.autodev')); fs.writeFileSync(path.join(dir, '.autodev', 'settings.json'), JSON.stringify({ serverApiKey: KEY })); return dir }
  const dir = at([])
  assert.deepEqual(SW.connectionState(dir, KEY, NAME), { kind: 'operate', server: NAME, worker: true })
  const d = deps(dir, { saved: { server: NAME, text: '"old"' } })
  assert.deepEqual(await SW.switchToOperate(d), { ok: true, state: { kind: 'operate', server: NAME } })
  assert.deepEqual(JSON.parse(mcp(dir)).mcpServers, { other: { command: 'x' }, [NAME]: d.operateEntry })
  assert.deepEqual(d.saved, { server: NAME, text: '"old"' }, 'the way back is kept')
  // an older CLI: the hidden Claude still goes, together with the live connection
  const old = at([])
  const r = await SW.switchToOperate(deps(old, { live: false, operateEntry: { command: 'autodev', args: ['mcp-operate', old, '--no-socket'] } }))
  assert.deepEqual(r, { ok: true, state: { kind: 'operate', server: NAME, polling: true } })
  // nothing to do → nothing is touched
  const same = at(['--no-worker']); const before = mcp(same)
  assert.deepEqual(await SW.switchToOperate(deps(same, { tryStart: async () => { throw new Error('not needed') } })), { ok: true, state: { kind: 'operate', server: NAME } })
  assert.equal(mcp(same), before)
})

test('a CLI that can’t turn the hidden Claude off: no switch, and nothing is written', async () => {
  const dir = folder({ repo: true }); const before = mcp(dir)
  const r = await SW.switchToOperate(deps(dir, { live: false }))
  assert.match(r.error, /second, hidden Claude/)
  assert.equal(mcp(dir), before)
  assert.ok(!fs.existsSync(path.join(dir, '.autodev')))
})

test('through the app: entries run npx autodev-cli@latest with --no-worker, whatever the local CLI; old shim entries are migrated', async () => {
  const { PixelOfficeClient } = await importBundled('src/main/pixelOffice.ts')
  const c = new PixelOfficeClient()
  c.base = BASE; c._authed = true
  const text = COMMENTED.split('https://office.test').join(BASE)
  const entryOf = (dir: string, name: string): any => (EDIT.serversOf(EDIT.parseMcpText(mcp(dir)).root)[name] as any)
  const bound = (id: string, o: { text?: string } = {}): string => {
    const dir = folder({ repo: true, text: o.text })
    CF.setCharacterFolder('team', { id, slug: `s${id}`, name: `S${id}` }, dir, { mode: 'session' })
    return dir
  }
  // Even an older local CLI: the entry runs the newest CLI, so a live connection is offered.
  process.env.AUTODEV_CLI_JS = olderCli()
  const dir = bound('21', { text })
  CF.recordCharacterConnection('team', '21', { mcpServer: NAME, mcpAdded: false })
  assert.deepEqual(await c.officeConnection('team', '21'), { kind: 'http', server: NAME })
  assert.equal(mcp(dir), text)
  const none = bound('22', { text: '{}' })
  const added = await c.ensureAttachedOfficeConnection('team', '22', 's22', none, { key: KEY })
  assert.equal(added.status, 'added')
  assert.deepEqual(entryOf(none, added.server), EDIT.keylessOfficeEntry(none))
  assert.deepEqual(entryOf(none, added.server).args.slice(0, 2), process.platform === 'win32' ? ['/c', 'npx'] : ['-y', 'autodev-cli@latest'])
  assert.equal((await c.ensureAttachedOfficeConnection('team', '22', 's22', none, { key: KEY })).status, 'existing')
  // An entry an older app wrote with the shim path: rewritten when the connection is read.
  const shim = path.join(process.env.HOME!, '.autodev', 'bin', 'autodev')
  fs.writeFileSync(path.join(none, '.mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'node', args: ['x.js'] }, [added.server]: { command: shim, args: ['mcp-operate', none, '--no-worker'] } } }, null, 2))
  fs.mkdirSync(path.join(none, '.autodev'), { recursive: true })
  fs.writeFileSync(path.join(none, '.autodev', 'settings.json'), JSON.stringify({ serverApiKey: KEY }))
  assert.deepEqual(await c.officeConnection('team', '22'), { kind: 'operate', server: added.server })
  assert.deepEqual(entryOf(none, added.server), EDIT.keylessOfficeEntry(none))
  assert.deepEqual(entryOf(none, 'mine'), { command: 'node', args: ['x.js'] })
})

test('end to end: the launcher really starts and signs in before the entry is replaced', async () => {
  const text = COMMENTED.split('https://office.test').join(BASE)
  const dir = folder({ text, repo: true })
  CF.setCharacterFolder('team', { id: '7', slug: 'claude-ceo-f38e3', name: 'Claude CEO' }, dir, { mode: 'session' })
  CF.recordCharacterConnection('team', '7', { mcpServer: NAME, mcpAdded: false })
  process.env.AUTODEV_CLI_JS = newerCli()
  const { PixelOfficeClient } = await importBundled('src/main/pixelOffice.ts')
  const c = new PixelOfficeClient()
  c.base = BASE; c._authed = true
  assert.deepEqual(await c.officeConnection('team', '7'), { kind: 'http', server: NAME })
  const r = await c.switchOfficeConnection('team', '7', 'operate')
  assert.deepEqual(r, { ok: true, state: { kind: 'operate', server: NAME } })
  assert.ok(asked.includes('initialize as the character'), asked.join())
  const e = EDIT.serversOf(EDIT.parseMcpText(mcp(dir)).root)[NAME] as any
  assert.deepEqual(e, EDIT.keylessOfficeEntry(dir))
  assert.ok(!JSON.stringify(e).includes('.autodev'), 'never the shim path')
  const saved = CF.characterFolderFor('team', '7', '')!
  assert.equal(saved.mcpAdded, false, 'still the user’s entry')
  assert.ok(saved.savedEntry)
  assert.ok(!fs.readFileSync(CF.characterFoldersPath(), 'utf8').includes(KEY))
  assert.deepEqual(await c.switchOfficeConnection('team', '7', 'http'), { ok: true, state: { kind: 'http', server: NAME } })
  assert.equal(mcp(dir), text)
  // sign out → in → "Store the new key" → sign out: the key must be gone again
  await c.switchOfficeConnection('team', '7', 'operate')
  c.logout()
  assert.ok(!JSON.stringify(settings(dir)).includes(KEY))
  c.base = BASE; c._authed = true
  assert.equal((await c.officeConnection('team', '7')).keyStale, true)
  const renewed = KEY + '_RENEWED'
  liveKey = renewed
  assert.equal((await c.switchOfficeConnection('team', '7', 'operate')).ok, true)
  assert.equal(settings(dir).serverApiKey, renewed)
  assert.equal(CF.characterFolderFor('team', '7', '')!.keyHash, EDIT.keyHash(renewed))
  c.logout()
  assert.ok(!JSON.stringify(settings(dir)).includes('agt_'), 'sign-out took the renewed key out')
  liveKey = KEY; c.base = BASE; c._authed = true
  fs.writeFileSync(path.join(dir, '.mcp.json'), text)
  // The wake switch: connecting or switching never turns it on; switching and signing out
  // turn it off, and no key stays in Claude's settings.
  const claudeFile = path.join(process.env.HOME!, '.claude.json')
  const consent = (): unknown => { try { return JSON.parse(fs.readFileSync(path.join(process.env.HOME!, '.autodev', 'consent.json'), 'utf8')).folders[fs.realpathSync(dir)] } catch { return undefined } }
  assert.ok(!fs.existsSync(claudeFile) && consent() === undefined, 'nothing so far turned it on')
  assert.ok((await c.setSessionWake('team', '7', true)).since)
  assert.equal((await c.sessionWake('team', '7')).via, 'http')
  // Off works signed out and with the office gone.
  c._authed = false
  assert.ok((await c.sessionWake('team', '7')).since)
  assert.equal(await c.setSessionWake('team', '7', false), null)
  assert.ok(!fs.readFileSync(claudeFile, 'utf8').includes('agt_'))
  c._authed = true
  // Signing out while it is being turned on: off it stays.
  const racing = c.setSessionWake('team', '7', true)
  c.logout()
  assert.ok((await racing).error)
  assert.ok(!fs.existsSync(claudeFile) || !fs.readFileSync(claudeFile, 'utf8').includes('agt_'))
  c.base = BASE; c._authed = true
  assert.ok((await c.setSessionWake('team', '7', true)).since)
  assert.ok(fs.readFileSync(claudeFile, 'utf8').includes(KEY))
  const sw = await c.switchOfficeConnection('team', '7', 'operate')
  assert.deepEqual([sw.ok, sw.wakeOff], [true, true])
  assert.ok(!fs.readFileSync(claudeFile, 'utf8').includes('agt_'))
  assert.equal(consent(), undefined, 'not carried over to the new connection')
  assert.equal((await c.switchOfficeConnection('team', '7', 'http')).wakeOff, undefined)
  // Connecting with the box ticked turns it on for the new connection; a no is remembered.
  assert.deepEqual(c.wakeUndecided('team', ['7', '8']), ['7'], 'connected before, never decided')
  assert.match(await c.applyWakeChoice('team', '7', true), /type \/mcp in the session, pick “.+” and choose Reconnect/)
  assert.deepEqual(c.wakeUndecided('team', ['7']), [])
  const at = (await c.sessionWake('team', '7')).since
  assert.equal(await c.applyWakeChoice('team', '7', true), '', 'already on')
  assert.equal((await c.sessionWake('team', '7')).since, at, 'not turned on anew: that would lift a stop')
  assert.equal(await c.applyWakeChoice('team', '7', false), '')
  assert.equal((await c.sessionWake('team', '7')).since, undefined)
  assert.deepEqual(c.wakeUndecided('team', ['7']), [], 'a no is an answer')
  await c.setSessionWake('team', '7', true)
  c.logout()
  assert.ok(!fs.readFileSync(claudeFile, 'utf8').includes('agt_'))
  c.base = BASE; c._authed = true
  assert.equal((await c.sessionWake('team', '7')).since, undefined, 'signing in again doesn’t turn it on')
  // a launcher that can't start leaves the working entry alone
  process.env.AUTODEV_CLI_JS = path.join(base, 'broken.js')
  fs.writeFileSync(process.env.AUTODEV_CLI_JS, 'if (process.argv.includes("--help")) console.log("  --no-worker  off"); else { console.error("boom"); process.exit(3) }')
  const bad = await c.switchOfficeConnection('team', '7', 'operate')
  assert.match(bad.error, /didn’t start \(boom\)/)
  assert.equal(mcp(dir), text)
  assert.ok(!JSON.stringify(settings(dir) ?? {}).includes(KEY))
})

test('the control: which type is in use, what it can be switched to, and what is said', async () => {
  ;(globalThis as any).window ??= { api: {}, addEventListener() {}, removeEventListener() {} }
  const ui = await importBundled('test/_office.entry.tsx')
  const h = ui.connection({ kind: 'http', server: NAME })
  assert.match(h, /Now: <strong>Plain http/)
  assert.match(h, /Switch to the AutoDev CLI/)
  assert.match(h, /file browser, git and remote desktop.*needs the AutoDev CLI/)
  assert.match(h, /don’t count on an office message waking an idle session/, 'an office that doesn’t say: cautious')
  // When a message is read is only said from the office's own answer, for either type.
  for (const kind of ['http', 'operate']) {
    assert.match(ui.connection({ kind, server: NAME }, 'wake'), /session is woken for an office message, with either connection/)
    assert.match(ui.connection({ kind, server: NAME }, 'check'), /next time it checks the office/)
    assert.match(ui.connection({ kind, server: NAME }, 'offline'), /offline in the office/)
    assert.match(ui.connection({ kind, server: NAME }, 'loop'), /as they arrive/)
  }
  const { taskHelp } = await importBundled('src/renderer/src/components/office/connectionCopy.ts')
  assert.match(taskHelp({ name: 'A' }, 'VS Code'), /next time A checks its office tasks.*type in VS Code/)
  assert.match(taskHelp({ name: 'A', reach: 'wake' }), /A’s session is woken to read it/)
  const o = ui.connection({ kind: 'operate', server: NAME })
  assert.match(o, /Now: <strong>AutoDev CLI/)
  assert.match(o, /Switch back to plain http/)
  // A CLI that can't do it safely: no button, and the reason.
  const blocked = ui.connection({ kind: 'http', server: NAME, noLive: 'cli' })
  assert.doesNotMatch(blocked, /<button/)
  assert.match(blocked, /second, hidden Claude.*needs a newer AutoDev CLI/)
  assert.match(ui.connection({ kind: 'operate', server: NAME, worker: true }), /also starts a second, hidden Claude.*Turn the hidden Claude off/s)
  assert.match(ui.connection({ kind: 'operate', server: NAME, polling: true }), /without a live connection.*Switch to the AutoDev CLI.*Switch back to plain http/s)
  assert.doesNotMatch(ui.connection({ kind: 'operate', server: NAME, ownKey: true }), /<button/)
  assert.match(ui.manual({ file: '/x/.mcp.json', server: NAME, entry: '{"a":1}', why: 'git tracks your .mcp.json' }), /Git tracks your \.mcp\.json, so AutoDev doesn’t edit it/)
  const { reloadStep } = await importBundled('src/renderer/src/components/office/connectionCopy.ts')
  const own = { folder: '/c', setUp: true }
  assert.equal(reloadStep({ ...own, running: false }), '')
  assert.match(reloadStep({ ...own, running: true, place: 'VS Code' }), /Reload Window/)
  assert.doesNotMatch(reloadStep({ ...own, running: true }), /VS Code|terminal/)
  assert.match(reloadStep({ ...own, running: false, here: true }), /Restart it on its card/)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
