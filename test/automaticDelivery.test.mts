// Connecting a user's folder or Claude session writes the key-less operator entry
// (npx -y autodev-cli@latest mcp-operate <dir> --no-worker) and, only with consent,
// the wake switch in ~/.autodev/consent.json. A plain http office entry AutoDev
// added can be replaced on purpose. A tracked .mcp.json and anyone else's entry
// are left byte for byte. Keys below are fake and must not appear in a message.
import { test, before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { importBundled } from './_bundle.mts'

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'auto-deliver-')))
process.env.HOME = path.join(base, 'home')
process.env.USERPROFILE = process.env.HOME
delete process.env.CLAUDE_CONFIG_DIR
fs.mkdirSync(process.env.HOME, { recursive: true })
const fakeCli = path.join(base, 'fake-cli.mjs')
fs.writeFileSync(fakeCli, `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  try {
    const m = JSON.parse(line)
    if (m && m.id != null) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n')
  } catch { /* not json */ }
})
`)
process.env.AUTODEV_CLI_JS = fakeCli

const EDIT = await importBundled('src/main/mcpJsonEdit.ts')
const SW = await importBundled('src/main/officeConnectionSwitch.ts')
const CF = await import('../src/main/characterFolders.ts')
const WAKE = await importBundled('src/main/sessionWake.ts')
const { DELIVERY_COPY } = await import('../src/shared/deliveryCopy.ts')

after(() => { fs.rmSync(base, { recursive: true, force: true }) })

const KEY = 'agt_TEST_CONNECT_KEY'
const OTHER = 'agt_TEST_OTHER_KEY'
const SLUG = 'sess-fixed'
const OFFICE = 'dev-office'
const NAME = `pixel-office-${SLUG}`
let n = 0
let seq = 0
const creds = new Map<string, { id: string; apiKey: string; slug: string; name: string }>()
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    const send = (code: number, o: unknown): void => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)) }
    const p = new URL(req.url ?? '/', 'http://x').pathname
    if (req.method === 'POST' && p === '/api/agents') {
      const id = String(++seq)
      const reqBody = (() => { try { return JSON.parse(body) as { name?: string } } catch { return {} } })()
      const slug = String(reqBody.name || `s${id}`).toLowerCase().replace(/[^a-z0-9._-]+/g, '').replace(/^\.+/, '').slice(0, 64) || `s${id}`
      const row = { id, apiKey: KEY, slug, name: String(reqBody.name || 'session') }
      creds.set(id, row)
      return send(200, { data: { id, slug, apiKey: KEY, name: row.name } })
    }
    if (req.method === 'GET' && /^\/api\/offices\/[^/]+\/agents$/.test(p)) {
      return send(200, { data: [...creds.values()].map((a) => ({ id: a.id, slug: a.slug, name: a.name })) })
    }
    const cred = p.match(/^\/api\/offices\/[^/]+\/agents\/([^/]+)\/credentials$/)
    if (req.method === 'GET' && cred) {
      const a = creds.get(decodeURIComponent(cred[1]))
      return a ? send(200, { data: { apiKey: a.apiKey, slug: a.slug } }) : send(404, {})
    }
    send(404, {})
  })
})
let BASE = ''
let Client: new () => any
before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  BASE = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  Client = (await importBundled('src/main/pixelOffice.ts')).PixelOfficeClient
})
after(() => { server.close() })

function client(): any {
  const c = new Client()
  c.base = BASE
  c._authed = true
  return c
}
function dir(): string {
  const d = path.join(base, `d${n++}`)
  fs.mkdirSync(d)
  return d
}
function write(p: string, text: string): void { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text) }
function mcp(d: string): string { return fs.readFileSync(path.join(d, '.mcp.json'), 'utf8') }
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}
function wakeOf(d: string): unknown {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(process.env.HOME!, '.autodev', 'consent.json'), 'utf8'))
    return j.folders?.[fs.realpathSync(d)]?.sessionWake
  } catch { return undefined }
}
function httpEntry(key: string, url = `${BASE}/api/office-mcp`): Record<string, unknown> {
  return { type: 'http', url, headers: { Authorization: `Bearer ${key}` } }
}
const noKey = (x: unknown): void => { assert.ok(!JSON.stringify(x ?? '').includes('agt_'), 'a key leaked into a result') }

describe('automatic delivery', { concurrency: false }, () => {

test('the two ways a session hears the office, in plain words', () => {
  assert.equal(DELIVERY_COPY.auto, 'Messages start a turn automatically')
  assert.equal(DELIVERY_COPY.checks, 'Only when the session checks')
  assert.equal(DELIVERY_COPY.button, 'Switch to automatic delivery')
  assert.match(DELIVERY_COPY.reconnect('pixel-office-a'), /\/mcp/)
  assert.match(DELIVERY_COPY.reconnect('pixel-office-a'), /Reconnect/)
  assert.match(DELIVERY_COPY.reconnectGeneric, /\/mcp/)
  assert.match(DELIVERY_COPY.keptOff, /turned this off before/)
})

test('ourHttpOfficeServer is only an http office entry AutoDev added', () => {
  const d = dir()
  const file = (servers: Record<string, unknown>): void => write(path.join(d, '.mcp.json'), JSON.stringify({ mcpServers: servers }))
  const hash = EDIT.keyHash(KEY)
  file({ [NAME]: httpEntry(KEY), ceo: httpEntry(KEY), 'pixel-office-dev': httpEntry(OTHER) })
  assert.equal(EDIT.ourHttpOfficeServer(d, { slug: SLUG }), null, 'a name alone is not ours: the office Connect panel hands out that name')
  assert.equal(EDIT.ourHttpOfficeServer(d, { slug: SLUG, mcpServer: NAME, mcpAdded: false, keyHash: hash }), null, 'recorded as reused (the user’s)')
  assert.equal(EDIT.ourHttpOfficeServer(d, { slug: SLUG, mcpServer: NAME, mcpAdded: true, keyHash: hash }), NAME)
  file({ [`${NAME}-2`]: httpEntry(KEY), ceo: httpEntry(KEY) })
  assert.equal(EDIT.ourHttpOfficeServer(d, { slug: SLUG, mcpServer: `${NAME}-2`, mcpAdded: true }), `${NAME}-2`)
  assert.equal(EDIT.isOurOfficeServerName(`${NAME}-2`, SLUG), true)
  assert.equal(EDIT.isOurOfficeServerName(`${NAME}-extra`, SLUG), false)
  file({ mine: httpEntry(KEY) })
  assert.equal(EDIT.ourHttpOfficeServer(d, { slug: SLUG, mcpServer: 'mine', mcpAdded: false, keyHash: hash }), null, 'someone else’s name, even with this key')
  assert.equal(EDIT.ourHttpOfficeServer(d, { slug: SLUG, mcpServer: 'mine', mcpAdded: true, keyHash: hash }), 'mine', 'the folder map says we added it')
  file({ [NAME]: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: `Bearer ${KEY}` } } })
  assert.equal(EDIT.ourHttpOfficeServer(d, { slug: SLUG, mcpServer: NAME, mcpAdded: true }), null)
  file({ [NAME]: httpEntry(OTHER) })
  assert.equal(EDIT.ourHttpOfficeServer(d, { slug: SLUG, mcpServer: NAME, mcpAdded: true, keyHash: hash }), null, 'same name, different key')
  write(path.join(d, '.mcp.json'), '{nope')
  assert.equal(EDIT.ourHttpOfficeServer(d, { slug: SLUG, mcpServer: NAME, mcpAdded: true }), null)
})

test('applyConnectConsent: omitted leaves a stored no; false stores one; true is the user’s re-tick', () => {
  const d = dir()
  assert.equal(WAKE.applyConnectConsent(d, undefined), 'left')
  assert.equal(wakeOf(d), undefined)
  WAKE.setConsent(d, false)
  assert.equal(WAKE.applyConnectConsent(d, undefined), 'left')
  assert.equal(wakeOf(d), false)
  assert.equal(WAKE.applyConnectConsent(d, false), 'off')
  assert.equal(wakeOf(d), false)
  assert.equal(WAKE.applyConnectConsent(d, true), 'on')
  const first = wakeOf(d)
  assert.match(String(first), /^\d{4}-/)
  assert.equal(WAKE.applyConnectConsent(d, true), 'on')
  assert.equal(wakeOf(d), first, 'already on is not rewritten')
  // A pending turn-off from a failed earlier off must not undo this yes.
  const wakeFile = path.join(process.env.HOME!, '.autodev', 'wake.json')
  const key = fs.realpathSync(d)
  fs.mkdirSync(path.dirname(wakeFile), { recursive: true })
  fs.writeFileSync(wakeFile, JSON.stringify({ on: [{ path: key, off: true }] }, null, 2) + '\n')
  assert.equal(WAKE.applyConnectConsent(d, true), 'on')
  assert.equal(wakeOf(d), first, 'already on is not rewritten')
  const pending = (JSON.parse(fs.readFileSync(wakeFile, 'utf8')).on as Array<{ path: string; off?: boolean }>).find((r) => r.path === key)
  assert.equal(pending?.off, undefined, 'turning wake on clears the pending turn-off retry')
})

test('switchNamedHttpToOperate replaces only the named entry; a tracked file is not edited', async () => {
  const d = dir()
  const text = JSON.stringify({ mcpServers: {
    [NAME]: httpEntry(KEY, 'https://office.test/api/office-mcp'),
    ceo: httpEntry(KEY, 'https://office.test/api/office-mcp'),
    'pixel-office-dev': httpEntry(OTHER, 'https://office.test/api/office-mcp')
  } }, null, 2)
  write(path.join(d, '.mcp.json'), text)
  const before = JSON.parse(text).mcpServers
  let saved: { text?: string } | null = null
  const operate = EDIT.keylessOfficeEntry(d)
  const r = await SW.switchNamedHttpToOperate({
    dir: d, key: KEY, officeUrl: 'https://office.test/api/office-mcp', saved: undefined, knownServer: NAME,
    binding: { serverApiKey: KEY, serverBaseUrl: 'https://office.test', webhookSlug: SLUG },
    operateEntry: operate, live: true,
    confirmPrivate: () => ({ ok: true as const }),
    tryStart: async () => null,
    beforeKeyStored: () => {},
    remember: (s: { saved: { text: string } | null }) => { saved = s.saved }
  }, NAME)
  assert.equal(r.ok, true)
  assert.equal(r.state.kind, 'operate')
  assert.equal(r.state.server, NAME)
  const after = JSON.parse(mcp(d)).mcpServers
  assert.deepEqual(after[NAME], operate)
  assert.deepEqual(after.ceo, before.ceo, 'a same-key entry with someone else’s name stays')
  assert.deepEqual(after['pixel-office-dev'], before['pixel-office-dev'])
  assert.ok(!JSON.stringify(after[NAME]).includes(KEY))
  assert.ok(!JSON.stringify(after[NAME]).includes('--key'))
  noKey(r)
  noKey(saved)
  assert.ok(saved && !saved.text.includes(KEY))

  const tracked = dir()
  write(path.join(tracked, '.mcp.json'), text)
  git(tracked, 'init', '-q')
  git(tracked, 'add', '.mcp.json')
  git(tracked, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'c')
  const bytes = mcp(tracked)
  const manual = await SW.switchNamedHttpToOperate({
    dir: tracked, key: KEY, officeUrl: 'https://office.test/api/office-mcp', knownServer: NAME,
    binding: { serverApiKey: KEY }, operateEntry: operate, live: true,
    confirmPrivate: () => ({ ok: true as const }),
    tryStart: async () => null, beforeKeyStored: () => {}, remember: () => {}
  }, NAME)
  assert.ok(manual.manual, JSON.stringify(Object.keys(manual)))
  assert.match(manual.manual.why, /git tracks/)
  assert.equal(mcp(tracked), bytes)
  noKey(manual)
  assert.ok(!manual.manual.entry.includes(KEY))
  const kept = JSON.parse(fs.readFileSync(path.join(tracked, '.autodev', 'settings.json'), 'utf8'))
  assert.equal(kept.serverApiKey, KEY, 'the pasted entry reads the key from .autodev')
  assert.equal(fs.statSync(path.join(tracked, '.autodev', 'settings.json')).mode & 0o777, 0o600)
})

test('connectSession writes the operator entry and the key only under .autodev', async () => {
  const d = dir()
  const c = client()
  const r = await c.connectSession(OFFICE, 3, d, 'sessA', 'Session One', true)
  assert.equal(r.ok, true, JSON.stringify({ error: r.error, message: r.message }))
  const text = mcp(d)
  assert.ok(!text.includes(KEY), 'no key in .mcp.json')
  assert.ok(!text.includes('Authorization'))
  assert.ok(!text.includes('--key'))
  assert.ok(!text.includes('X-Autodev-Wake'))
  assert.deepEqual(JSON.parse(text).mcpServers[`pixel-office-${r.agentSlug}`], EDIT.keylessOfficeEntry(d))
  const settingsPath = path.join(d, '.autodev', 'settings.json')
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
  assert.equal(settings.serverApiKey, KEY)
  assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600)
  const local = fs.readFileSync(path.join(d, '.autodev', 'office-mcp.json'), 'utf8')
  assert.ok(!local.includes(KEY))
  assert.equal(fs.existsSync(path.join(d, '.gitignore')), false, '.mcp.json is not gitignored')
  const e = CF.characterFolderFor(OFFICE, r.agentId, '')
  assert.equal(e?.mode, 'session')
  assert.equal(e?.connectSessions, true)
  assert.match(String(wakeOf(d)), /^\d{4}-/)
  assert.match(r.message, /Messages start a turn automatically/)
  assert.match(r.message, /\/mcp/)
  noKey(r)
})

test('connectSession wake false is remembered, and omitting wake does not lift a stored no', async () => {
  const c = client()
  const off = dir()
  const r1 = await c.connectSession(OFFICE, 3, off, 'sessB', 'Off', false)
  assert.equal(r1.ok, true, r1.error)
  assert.equal(wakeOf(off), false)
  assert.ok(!mcp(off).includes('X-Autodev-Wake'))
  assert.ok(!mcp(off).includes(KEY))

  const kept = dir()
  WAKE.setConsent(kept, false)
  const r2 = await c.connectSession(OFFICE, 3, kept, 'sessC', 'Kept', undefined)
  assert.equal(r2.ok, true, r2.error)
  assert.equal(wakeOf(kept), false)
  assert.ok(!mcp(kept).includes(KEY))

  const again = dir()
  WAKE.setConsent(again, false)
  const r3 = await c.connectSession(OFFICE, 3, again, 'sessD', 'Again', true)
  assert.equal(r3.ok, true, r3.error)
  assert.match(String(wakeOf(again)), /^\d{4}-/, 'an explicit tick turns a no back on')
  assert.ok(!mcp(again).includes('X-Autodev-Wake'))
  assert.ok(!mcp(again).includes(KEY))
})

test('a keyed http entry is reused, not rewritten; only our name is offered for migration', async () => {
  const c = client()
  const foreign = dir()
  const foreignText = JSON.stringify({ mcpServers: { mine: httpEntry(KEY), notes: { command: 'echo' } } }, null, 2)
  write(path.join(foreign, '.mcp.json'), foreignText)
  const fr = await c.connectSession(OFFICE, 3, foreign, 'sessE', 'Foreign')
  assert.equal(fr.ok, true, fr.error)
  assert.equal(mcp(foreign), foreignText)
  assert.equal(fs.existsSync(path.join(foreign, '.autodev', 'settings.json')), false)
  const fe = CF.characterFolderFor(OFFICE, fr.agentId, '')
  assert.equal(fe?.mcpAdded, false)
  assert.equal(fe?.mcpServer, 'mine')
  assert.equal(c.ourHttpOffer(OFFICE, fr.agentId).server, null)

  const ours = dir()
  const oursText = JSON.stringify({ mcpServers: { 'pixel-office-ours': httpEntry(KEY), ceo: httpEntry(KEY) } }, null, 2)
  write(path.join(ours, '.mcp.json'), oursText)
  const or = await c.connectSession(OFFICE, 3, ours, 'sessF', 'Ours')
  assert.equal(or.ok, true, or.error)
  assert.equal(mcp(ours), oursText, 'a reused http entry is not rewritten')
  assert.equal(c.ourHttpOffer(OFFICE, or.agentId).server, null, 'reused = the user’s, whatever its name: no button')
  assert.equal(CF.characterFolderFor(OFFICE, or.agentId, '')?.mcpAdded, false)
})

test('a tracked .mcp.json is not edited; the key stays in .autodev', async () => {
  const d = dir()
  const text = JSON.stringify({ mcpServers: { other: { command: 'node', args: ['x.js'] } } }, null, 2) + '\n'
  write(path.join(d, '.mcp.json'), text)
  git(d, 'init', '-q')
  git(d, 'add', '.mcp.json')
  git(d, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'c')
  const c = client()
  const r = await c.connectSession(OFFICE, 3, d, 'sessG', 'Tracked', true)
  assert.equal(r.ok, true, r.error)
  assert.equal(mcp(d), text)
  assert.ok(!mcp(d).includes(KEY))
  assert.match(r.message, /tracked by git/)
  assert.match(r.message, /once that server is in the file/)
  assert.match(String(wakeOf(d)), /^\d{4}-/, 'the tick is remembered even though the tracked file was not edited')
  assert.equal(git(d, 'status', '--porcelain', '--', '.mcp.json').trim(), '')
  const settings = JSON.parse(fs.readFileSync(path.join(d, '.autodev', 'settings.json'), 'utf8'))
  assert.equal(settings.serverApiKey, KEY)
  const local = fs.readFileSync(path.join(d, '.autodev', 'office-mcp.json'), 'utf8')
  assert.ok(!local.includes(KEY))
  assert.deepEqual(JSON.parse(local).mcpServers[`pixel-office-${r.agentSlug}`], EDIT.keylessOfficeEntry(d))
  noKey(r)
})

test('switch to automatic delivery replaces only our http entry and keeps a stored no', async () => {
  creds.set('9', { id: '9', apiKey: KEY, slug: SLUG, name: 'S' })
  const d = dir()
  const sibling = httpEntry(KEY)
  const text = JSON.stringify({ mcpServers: { [NAME]: httpEntry(KEY), ceo: sibling, 'pixel-office-dev': httpEntry(OTHER) } }, null, 2)
  write(path.join(d, '.mcp.json'), text)
  CF.setCharacterFolder(OFFICE, { id: '9', slug: SLUG, name: 'S' }, d, { mode: 'session', connectSessions: true })
  CF.recordCharacterConnection(OFFICE, '9', { mcpServer: NAME, mcpAdded: true, keyHash: EDIT.keyHash(KEY) })
  WAKE.setConsent(d, false)
  const c = client()
  const r = await c.switchToAutomaticDelivery(OFFICE, '9')
  assert.equal(r.ok, true, JSON.stringify({ error: r.error, manual: r.manual?.why }))
  const after = JSON.parse(mcp(d)).mcpServers
  assert.deepEqual(after[NAME], EDIT.keylessOfficeEntry(d))
  assert.deepEqual(after.ceo, sibling)
  assert.equal(EDIT.entryKey(after['pixel-office-dev']), OTHER)
  assert.ok(!JSON.stringify(after[NAME]).includes(KEY))
  assert.equal(wakeOf(d), false, 'a stored no is not turned on')
  assert.match(r.message, /Only when the session checks/)
  assert.match(r.message, /turned this off before/)
  assert.match(r.message, /Reconnect/)
  noKey(r)
  const map = fs.readFileSync(CF.characterFoldersPath(), 'utf8')
  assert.ok(!map.includes(KEY), 'the saved template keeps no key')
  assert.equal(c.ourHttpOffer(OFFICE, '9').server, null, 'the button’s offer is gone once it is the operator')

  const fresh = dir()
  write(path.join(fresh, '.mcp.json'), text)
  CF.setCharacterFolder(OFFICE, { id: '9', slug: SLUG, name: 'S' }, fresh, { mode: 'session', connectSessions: true })
  CF.recordCharacterConnection(OFFICE, '9', { mcpServer: NAME, mcpAdded: true, keyHash: EDIT.keyHash(KEY) })
  const freshKey = fs.realpathSync(fresh)
  const wakeFile = path.join(process.env.HOME!, '.autodev', 'wake.json')
  fs.mkdirSync(path.dirname(wakeFile), { recursive: true })
  fs.writeFileSync(wakeFile, JSON.stringify({ on: [{ path: freshKey, off: true }] }, null, 2) + '\n')
  const on = await c.switchToAutomaticDelivery(OFFICE, '9')
  assert.equal(on.ok, true, on.error)
  assert.match(String(wakeOf(fresh)), /^\d{4}-/)
  assert.match(on.message, /Messages start a turn automatically/)
  assert.ok(!mcp(fresh).includes('X-Autodev-Wake'))
  const stillPending = (JSON.parse(fs.readFileSync(wakeFile, 'utf8')).on as Array<{ path: string; off?: boolean }> | undefined)?.find((r) => r.path === freshKey)
  assert.equal(stillPending?.off, undefined, 'turning wake on clears a pending turn-off retry')

  const loop = dir()
  write(path.join(loop, '.mcp.json'), text)
  CF.setCharacterFolder(OFFICE, { id: '9', slug: SLUG, name: 'S' }, loop, { mode: 'loop', connectSessions: true })
  CF.recordCharacterConnection(OFFICE, '9', { mcpServer: NAME, mcpAdded: true, keyHash: EDIT.keyHash(KEY) })
  const lr = await c.switchToAutomaticDelivery(OFFICE, '9')
  assert.equal(lr.ok, true, lr.error)
  assert.equal(wakeOf(loop), undefined, 'a loop is not treated as the user’s session')
  assert.doesNotMatch(lr.message, /automatically/)

  const named = dir()
  const ceoOnly = JSON.stringify({ mcpServers: { ceo: httpEntry(KEY) } }, null, 2)
  write(path.join(named, '.mcp.json'), ceoOnly)
  CF.setCharacterFolder(OFFICE, { id: '9', slug: SLUG, name: 'S' }, named, { mode: 'session' })
  CF.recordCharacterConnection(OFFICE, '9', { mcpServer: 'ceo', mcpAdded: false, keyHash: EDIT.keyHash(KEY) })
  const denied = await c.switchToAutomaticDelivery(OFFICE, '9')
  assert.match(denied.error, /no plain http office entry/)
  assert.equal(mcp(named), ceoOnly)

  const tracked = dir()
  write(path.join(tracked, '.mcp.json'), text)
  git(tracked, 'init', '-q')
  git(tracked, 'add', '.mcp.json')
  git(tracked, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'c')
  CF.setCharacterFolder(OFFICE, { id: '9', slug: SLUG, name: 'S' }, tracked, { mode: 'session' })
  CF.recordCharacterConnection(OFFICE, '9', { mcpServer: NAME, mcpAdded: true, keyHash: EDIT.keyHash(KEY) })
  const bytes = mcp(tracked)
  const hand = await c.switchToAutomaticDelivery(OFFICE, '9')
  assert.ok(hand.manual, JSON.stringify({ error: hand.error }))
  assert.equal(mcp(tracked), bytes)
  noKey(hand)
})

})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
