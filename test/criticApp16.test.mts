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

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'critic-app16-')))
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


describe('critic app #16 round 1', { concurrency: false }, () => {

test('C1: connectSession refuses the home folder (same rules as the folder dialog)', async () => {
  const home = process.env.HOME!
  const c = client()
  const r = await c.connectSession(OFFICE, 3, home, 'sessHome', 'Home')
  assert.ok(r.error, 'home folder must be refused: ' + JSON.stringify(Object.keys(r)))
  assert.equal(CF.characterFolderFor(OFFICE, r.agentId ?? '', ''), null)
  assert.equal(fs.existsSync(path.join(home, '.autodev', 'settings.json')), false, 'the key must not land in ~/.autodev/settings.json')
  assert.equal(fs.existsSync(path.join(home, '.mcp.json')), false)
})

test('C1b: connectSession does not create a folder that is not there', async () => {
  const gone = path.join(base, 'no-such-folder')
  const c = client()
  const r = await c.connectSession(OFFICE, 3, gone, 'sessGone', 'Gone')
  assert.ok(r.error, 'a missing folder must be refused, not created')
  assert.equal(fs.existsSync(gone), false)
})

test('C2: a refused connect does not lock the folder for good', async () => {
  const d = dir()
  git(d, 'init', '-q')
  write(path.join(d, '.autodev', 'settings.json'), '{}\n')
  git(d, 'add', '.autodev/settings.json')
  git(d, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'c')
  const c = client()
  const r1 = await c.connectSession(OFFICE, 3, d, 'sessT1', 'T1')
  assert.ok(r1.error, 'tracked .autodev/settings.json is refused')
  // the user fixes it the way the error says
  git(d, 'rm', '-q', '--cached', '.autodev/settings.json')
  git(d, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'untrack')
  assert.equal(CF.isProtectedFolder(d), false, 'nothing is attached here, so nothing protects it')
  const r2 = await c.connectSession(OFFICE, 3, d, 'sessT2', 'T2')
  assert.equal(r2.ok, true, 'retry after the fix must work: ' + String(r2.error))
})

test('C3: an http entry the map records as the user’s (mcpAdded:false) is not offered, even named pixel-office-<slug>', async () => {
  // This is exactly what the office’s Connect panel hands out (AgentController mcpJson).
  creds.set('21', { id: '21', apiKey: KEY, slug: SLUG, name: 'S' })
  const d = dir()
  const text = JSON.stringify({ mcpServers: { [NAME]: httpEntry(KEY), notes: { command: 'echo' } } }, null, 2)
  write(path.join(d, '.mcp.json'), text)
  CF.setCharacterFolder(OFFICE, { id: '21', slug: SLUG, name: 'S' }, d, { mode: 'session', connectSessions: true })
  CF.recordCharacterConnection(OFFICE, '21', { mcpServer: NAME, mcpAdded: false, keyHash: EDIT.keyHash(KEY) })
  const c = client()
  assert.equal(c.ourHttpOffer(OFFICE, '21').server, null, 'the user pasted it; the button must not show')
  const r = await c.switchToAutomaticDelivery(OFFICE, '21')
  assert.ok(r.error, 'the switch must refuse someone else’s entry')
  assert.equal(mcp(d), text, 'left byte for byte')
})

})

test('C4: the Sessions “Connect & resume” bar shows the bypass warning with the tick', () => {
  const view = fs.readFileSync(new URL('../src/renderer/src/views/SessionsView.tsx', import.meta.url), 'utf8')
  const svc = fs.readFileSync(new URL('../src/renderer/src/services/sessionsService.ts', import.meta.url), 'utf8')
  assert.match(svc, /bypasses/, 'resume() must keep characterFolderCheck().bypasses for the bar')
  assert.match(view, /WAKE_COPY\.bypass/, 'the bar must show WAKE_COPY.bypass (as CharacterFolderPicker does)')
  assert.match(view, /WAKE_COPY\.mayBypass/, 'and WAKE_COPY.mayBypass when it can’t tell')
  // One label. Unticked it used to say “Only when the session checks”, which reads inverted.
  assert.doesNotMatch(view, /connect\.wake \? DELIVERY_COPY\.auto : DELIVERY_COPY\.checks/)
  assert.match(view, /\{DELIVERY_COPY\.auto\}/)
  const resume = svc.slice(svc.indexOf('async function resume'), svc.indexOf('async function confirmResume'))
  const wakeAt = resume.indexOf('characterFolderCheck')
  const officeAt = resume.indexOf('officeStatus')
  assert.ok(wakeAt >= 0 && officeAt > wakeAt, 'the stored wake choice is read before anything else')
  assert.match(resume, /chk\.wakeRefused/)
  assert.doesNotMatch(resume, /chk\.ok && chk\.wakeRefused/, 'a refused folder (home) still carries a stored no')
})

test('C5: “Switch to automatic delivery” asks first, with the bypass warning, before wake goes on', () => {
  const src = fs.readFileSync(new URL('../src/renderer/src/components/office/AutomaticDelivery.tsx', import.meta.url), 'utf8')
  assert.match(src, /confirmDialog/, 'turning wake on needs the question after the click (WakeUndecidedLine does)')
  assert.match(src, /WAKE_COPY\.bypass/)
})

test('guard: a connected session never gets a loop (no mcpOnly, autoStartLoop false) and runs npx @latest, not a bare autodev', async () => {
  const d = dir()
  const c = client()
  const r = await c.connectSession(OFFICE, 3, d, 'sessGuard', 'Guard', true)
  assert.equal(r.ok, true, String(r.error))
  const s = JSON.parse(fs.readFileSync(path.join(d, '.autodev', 'settings.json'), 'utf8'))
  assert.equal(s.autoStartLoop, false)
  assert.equal(s.mcpOnly, undefined)
  const e = JSON.parse(mcp(d)).mcpServers[`pixel-office-${r.agentSlug}`]
  const argv = [e.command, ...e.args]
  assert.notEqual(e.command, 'autodev')
  assert.ok(argv.includes('autodev-cli@latest') && argv.includes('mcp-operate') && argv.includes(d) && argv.includes('--no-worker'), JSON.stringify(argv))
  assert.equal(EDIT.keylessOfficeEntry(d, '--no-worker', 'win32').command, 'cmd')
})

test('a keyed mcp-operate --key entry still checks the installed CLI before wake is turned on', async () => {
  const old = path.join(base, 'old-cli-exit.mjs')
  fs.writeFileSync(old, 'process.exit(1)\n')
  const prev = process.env.AUTODEV_CLI_JS
  process.env.AUTODEV_CLI_JS = old
  try {
    const d = dir()
    const name = 'pixel-office'
    write(path.join(d, '.mcp.json'), JSON.stringify({ mcpServers: { [name]: { command: 'autodev', args: ['mcp-operate', d, '--key', KEY, '--url', `${BASE}/mcp`] } } }))
    creds.set('31', { id: '31', apiKey: KEY, slug: 'old', name: 'Old' })
    CF.setCharacterFolder(OFFICE, { id: '31', slug: 'old', name: 'Old' }, d, { mode: 'session', connectSessions: true })
    CF.recordCharacterConnection(OFFICE, '31', { mcpServer: name, mcpAdded: false, keyHash: EDIT.keyHash(KEY) })
    const c = client()
    const said = await c.applyWakeChoice(OFFICE, '31', true)
    assert.equal(wakeOf(d), undefined, 'an old CLI must not be told delivery is on')
    assert.doesNotMatch(said, /Messages start a turn automatically/)
    assert.match(said, /can’t start work/, 'the old-cli check refuses the tick')
    noKey(said)
  } finally {
    if (prev === undefined) delete process.env.AUTODEV_CLI_JS
    else process.env.AUTODEV_CLI_JS = prev
  }
})

test('a connect that fails after the key is written is stripped on sign-out', async () => {
  const d = dir()
  // A directory where the office file should be, so setup fails after settings.json holds the key.
  fs.mkdirSync(path.join(d, '.autodev', 'office-mcp.json'), { recursive: true })
  const c = client()
  const r = await c.connectSession(OFFICE, 3, d, 'sessKey', 'Key', true)
  assert.ok('error' in r && r.error, 'setup must fail once the office file cannot be written')
  assert.equal(fs.existsSync(path.join(d, '.autodev', 'settings.json')), true, 'the key was written before the failure')
  noKey(r)
  c.logout()
  const after = fs.existsSync(path.join(d, '.autodev', 'settings.json')) ? fs.readFileSync(path.join(d, '.autodev', 'settings.json'), 'utf8') : ''
  assert.ok(!after.includes('agt_'), 'sign-out strips the key')
  assert.doesNotMatch(after, /"serverApiKey"\s*:/)
})

test('R2-C6: a folder already bound by `autodev connect` keeps its character (no silent key swap, no lock, no strip)', async () => {
  const d = dir()
  // What `autodev connect --mcp-only` leaves: settings.json bound to character A + a key-less bridge.
  const bound = JSON.stringify({ serverBaseUrl: BASE, serverApiKey: OTHER, webhookSlug: 'char-a', wsUrl: 'ws://x/ws', mcpOnly: true }, null, 2) + '\n'
  write(path.join(d, '.autodev', 'settings.json'), bound)
  const mcpText = JSON.stringify({ mcpServers: { 'pixel-office': { command: 'autodev', args: ['mcp-operate', '.'] } } }, null, 2)
  write(path.join(d, '.mcp.json'), mcpText)
  const made = seq
  const c = client()
  const r = await c.connectSession(OFFICE, 3, d, 'sessBound', 'Bound', true)
  assert.ok(r.error, 'must refuse: the folder already is character A’s')
  noKey(r)
  assert.equal(fs.readFileSync(path.join(d, '.autodev', 'settings.json'), 'utf8'), bound, 'A’s key is not replaced')
  assert.equal(mcp(d), mcpText)
  assert.equal(seq, made, 'no office character is made for a refused folder')
  assert.equal(CF.isProtectedFolder(d), false)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
