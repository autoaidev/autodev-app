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
    operateEntry: { command: '/home/u/.autodev/bin/autodev', args: ['mcp-operate', dir] },
    confirmPrivate: CF.ensureAutodevExcluded,
    tryStart: async () => null,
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

test('changed by someone else while the new connection was checked → left alone', async () => {
  const dir = folder()
  const other = COMMENTED.replace(KEY, 'agt_SOMEONE')
  const r = await SW.switchToOperate(deps(dir, { tryStart: async () => { fs.writeFileSync(path.join(dir, '.mcp.json'), other); return null } }))
  assert.ok('error' in r)
})

test('tracked .mcp.json → not edited; the exact change is shown, without a key', async () => {
  const dir = folder({ repo: true, trackMcp: true })
  const r = await SW.switchToOperate(deps(dir))
  assert.equal(r.manual.server, NAME)
  assert.deepEqual(JSON.parse(r.manual.entry), { command: '/home/u/.autodev/bin/autodev', args: ['mcp-operate', dir] })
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
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    const p = new URL(req.url ?? '/', 'http://x').pathname
    const send = (code: number, o: unknown): void => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)) }
    if (p.endsWith('/credentials')) return send(200, { data: { apiKey: KEY, slug: 'claude-ceo-f38e3' } })
    if (p === '/api/office-mcp') {
      const m = JSON.parse(body)
      asked.push(`${m.method} ${req.headers.authorization === `Bearer ${KEY}` ? 'as the character' : 'unauthorized'}`)
      return send(200, { jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } } })
    }
    send(404, {})
  })
})
before(async () => { await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); BASE = `http://127.0.0.1:${(server.address() as any).port}` })
after(() => server.close())

test('end to end: the launcher really starts and signs in before the entry is replaced', async () => {
  const text = COMMENTED.split('https://office.test').join(BASE)
  const dir = folder({ text, repo: true })
  CF.setCharacterFolder('team', { id: '7', slug: 'claude-ceo-f38e3', name: 'Claude CEO' }, dir, { mode: 'session' })
  CF.recordCharacterConnection('team', '7', { mcpServer: NAME, mcpAdded: false })
  process.env.AUTODEV_CLI_JS = path.resolve(import.meta.dirname, '..', 'node_modules', 'autodev-cli', 'bin', 'autodev.js')
  const { PixelOfficeClient } = await importBundled('src/main/pixelOffice.ts')
  const c = new PixelOfficeClient()
  c.base = BASE; c._authed = true
  assert.deepEqual(await c.officeConnection('team', '7'), { kind: 'http', server: NAME })
  const r = await c.switchOfficeConnection('team', '7', 'operate')
  assert.deepEqual(r, { ok: true, state: { kind: 'operate', server: NAME } })
  assert.ok(asked.includes('initialize as the character'), asked.join())
  const e = EDIT.serversOf(EDIT.parseMcpText(mcp(dir)).root)[NAME] as any
  assert.deepEqual(e, { command: path.join(process.env.HOME!, '.autodev', 'bin', 'autodev'), args: ['mcp-operate', dir] })
  const saved = CF.characterFolderFor('team', '7', '')!
  assert.equal(saved.mcpAdded, false, 'still the user’s entry')
  assert.ok(saved.savedEntry)
  assert.ok(!fs.readFileSync(CF.characterFoldersPath(), 'utf8').includes(KEY))
  assert.deepEqual(await c.switchOfficeConnection('team', '7', 'http'), { ok: true, state: { kind: 'http', server: NAME } })
  assert.equal(mcp(dir), text)
  // a launcher that can't start leaves the working entry alone
  process.env.AUTODEV_CLI_JS = path.join(base, 'broken.js')
  fs.writeFileSync(process.env.AUTODEV_CLI_JS, 'console.error("boom"); process.exit(3)')
  const bad = await c.switchOfficeConnection('team', '7', 'operate')
  assert.match(bad.error, /didn’t start \(boom\)/)
  assert.equal(mcp(dir), text)
  assert.ok(!JSON.stringify(settings(dir) ?? {}).includes(KEY))
})

test('the control: which type is in use, the other one to pick, and no promise to wake', async () => {
  ;(globalThis as any).window ??= { api: {}, addEventListener() {}, removeEventListener() {} }
  const ui = await importBundled('test/_office.entry.tsx')
  const h = ui.connection({ kind: 'http', server: NAME })
  assert.match(h, /Now: <strong>Plain http/)
  assert.match(h, /Switch to a live connection/)
  assert.match(h, /doesn’t wake an idle session/)
  const o = ui.connection({ kind: 'operate', server: NAME })
  assert.match(o, /Now: <strong>Live connection/)
  assert.match(o, /Switch back to plain http/)
  assert.doesNotMatch(ui.connection({ kind: 'operate', server: NAME, ownKey: true }), /<button/)
  assert.match(ui.manual({ file: '/x/.mcp.json', server: NAME, entry: '{"a":1}', why: 'git tracks your .mcp.json' }), /Git tracks your \.mcp\.json, so AutoDev doesn’t edit it/)
  const { reloadStep } = await importBundled('src/renderer/src/components/office/connectionCopy.ts')
  const own = { folder: '/c', setUp: true }
  assert.equal(reloadStep({ ...own, running: false }), '')
  assert.match(reloadStep({ ...own, running: true, place: 'VS Code' }), /Reload Window/)
  assert.doesNotMatch(reloadStep({ ...own, running: true }), /VS Code|terminal/)
  assert.match(reloadStep({ ...own, running: false, here: true }), /Restart it on its card/)
})
