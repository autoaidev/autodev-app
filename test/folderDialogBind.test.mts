// The folder dialog (add a character into a folder, or point an existing character
// at one) must refuse a folder `autodev connect` already bound — the same check
// Connect & resume uses — before any office character is created and before any
// file is written. An unbound folder still attaches exactly as before.
// Keys below are fake and must not appear in a message.
import { test, before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { importBundled } from './_bundle.mts'

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folder-dialog-bind-')))
process.env.HOME = path.join(base, 'home')
process.env.USERPROFILE = process.env.HOME
fs.mkdirSync(process.env.HOME, { recursive: true })

const CF = await import('../src/main/characterFolders.ts')

after(() => { fs.rmSync(base, { recursive: true, force: true }) })

const KEY = 'agt_TEST_CONNECT_KEY'
const OTHER = 'agt_TEST_OTHER_KEY'
const OFFICE = 'dev-office'
const AGENT = { id: '7', slug: 'keeper', name: 'Keeper' }
let n = 0
let seq = 0
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    const send = (code: number, o: unknown): void => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)) }
    const p = new URL(req.url ?? '/', 'http://x').pathname
    if (req.method === 'GET' && p === '/api/offices') {
      return send(200, { data: { offices: [{ slug: OFFICE, id: 3, name: 'Dev' }] } })
    }
    if (req.method === 'GET' && p === `/api/offices/${OFFICE}/agents`) {
      return send(200, { data: [{ id: AGENT.id, slug: AGENT.slug, name: AGENT.name }] })
    }
    const cred = p.match(/^\/api\/offices\/[^/]+\/agents\/([^/]+)\/credentials$/)
    if (req.method === 'GET' && cred) {
      const id = decodeURIComponent(cred[1])
      if (id === AGENT.id) return send(200, { data: { apiKey: KEY, slug: AGENT.slug } })
      return send(404, {})
    }
    if (req.method === 'POST' && p === '/api/agents') {
      const id = String(++seq)
      const reqBody = (() => { try { return JSON.parse(body) as { name?: string } } catch { return {} } })()
      const slug = String(reqBody.name || `s${id}`).toLowerCase().replace(/[^a-z0-9._-]+/g, '').replace(/^\.+/, '').slice(0, 64) || `s${id}`
      return send(200, { data: { id, slug, apiKey: KEY, name: String(reqBody.name || 'Agent') } })
    }
    send(404, {})
  })
})
let BASE = ''
let Client: new () => any
let BOUND = ''
let po: { folderHasOfficeKey: (dir: string) => boolean; boundFolderRefusal: (dir: string, self?: { officeSlug: string; agentId: string }) => string | null }
before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  BASE = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const mod = await importBundled('src/main/pixelOffice.ts')
  Client = mod.PixelOfficeClient
  BOUND = mod.BOUND_FOLDER_ERROR
  po = mod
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
function read(p: string): string { return fs.readFileSync(p, 'utf8') }
/** What `autodev connect --mcp-only` leaves behind: a key in settings and a key-less bridge. */
function cliBound(d: string): { settings: string; mcp: string } {
  const settings = JSON.stringify({ serverBaseUrl: BASE, serverApiKey: OTHER, webhookSlug: 'char-a', wsUrl: 'ws://x/ws', mcpOnly: true }, null, 2) + '\n'
  const mcp = JSON.stringify({ mcpServers: { 'pixel-office': { command: 'autodev', args: ['mcp-operate', '.'] } } }, null, 2)
  write(path.join(d, '.autodev', 'settings.json'), settings)
  write(path.join(d, '.mcp.json'), mcp)
  return { settings, mcp }
}
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}
const noKey = (x: unknown): void => { assert.equal(JSON.stringify(x ?? '').includes('agt_'), false, 'a key leaked into a result') }
function refuses(error: unknown): void {
  assert.equal(error, BOUND)
  assert.match(String(error), /another character/)
  assert.match(String(error), /[Dd]isconnect/)
  assert.match(String(error), /default/)
  noKey(error)
}
/** Files the attach writes, with this folder's own path blanked so two attaches compare. */
function tree(d: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dirpath: string): void => {
    for (const name of fs.readdirSync(dirpath)) {
      if (name === '.git') continue
      const p = path.join(dirpath, name)
      if (fs.statSync(p).isDirectory()) walk(p)
      else out[path.relative(d, p)] = read(p).split(d).join('<DIR>')
    }
  }
  walk(d)
  const exclude = path.join(d, '.git', 'info', 'exclude')
  if (fs.existsSync(exclude)) out['.git/info/exclude'] = read(exclude)
  return out
}
function mapOf(id: string): Record<string, unknown> {
  const e = CF.characterFolderFor(OFFICE, id, '')
  assert.ok(e, 'the character is attached')
  const { attachedAt: _at, path: _p, ...rest } = e!
  return rest
}

describe('folder dialog refuses a folder already bound to a character', { concurrency: false }, () => {

test('CLI-bound folder: creating a character for it is refused, and nothing is written', async () => {
  const d = dir()
  git(d, 'init', '-q')
  const { settings, mcp } = cliBound(d)
  const exclude = path.join(d, '.git', 'info', 'exclude')
  const excludeBefore = fs.existsSync(exclude) ? read(exclude) : null
  const made = seq
  const c = client()
  const r = await c.createCharacter(3, 'New One', { folder: d })
  assert.ok(r.error, 'must refuse before the office creates a character')
  refuses(r.error)
  assert.equal(seq, made, 'no office character is made for a refused folder')
  assert.equal(read(path.join(d, '.autodev', 'settings.json')), settings, 'the existing key is not replaced')
  assert.equal(read(path.join(d, '.mcp.json')), mcp)
  assert.equal(fs.existsSync(exclude) ? read(exclude) : null, excludeBefore, 'git exclude is not written on refusal')
  assert.equal(CF.isProtectedFolder(d), false, 'a refused folder is not marked protected')
  assert.equal(CF.attachedOwnerOf(d), null)
})

test('CLI-bound folder: attaching a character is refused before the map, the key, or a new character', async () => {
  const d = dir()
  const { settings, mcp } = cliBound(d)
  const made = seq
  let between = 0
  // Not on the roster: a missing guard would POST /api/agents (createOfficeAgent) and overwrite the key.
  const r = await client().attachCharacterFolder(OFFICE, { id: 'stranger', slug: 'stranger', name: 'Stranger' }, d, { mode: 'loop' }, () => { between++ })
  assert.ok(r.error, 'must refuse')
  refuses(r.error)
  assert.equal(between, 0, 'nothing runs after the refusal')
  assert.equal(seq, made, 'no office character is made for a refused folder')
  assert.equal(read(path.join(d, '.autodev', 'settings.json')), settings)
  assert.equal(read(path.join(d, '.mcp.json')), mcp)
  assert.equal(CF.isProtectedFolder(d), false)
  assert.equal(CF.attachedOwnerOf(d), null)
})

test('the check helper is the one Connect & resume uses, and only the mapped owner may keep the folder', async () => {
  const d = dir()
  cliBound(d)
  assert.equal(po.folderHasOfficeKey(d), true)
  assert.equal(po.boundFolderRefusal(d), BOUND)
  assert.equal(po.boundFolderRefusal(d, { officeSlug: OFFICE, agentId: AGENT.id }), BOUND, 'a key with no map owner is still someone else')
  CF.setCharacterFolder(OFFICE, AGENT, d, { mode: 'loop' })
  assert.equal(po.boundFolderRefusal(d, { officeSlug: OFFICE, agentId: AGENT.id }), null, 're-saving this character’s own folder stays allowed')
  assert.equal(po.boundFolderRefusal(d, { officeSlug: OFFICE, agentId: 'other' }), BOUND)
  // The map write above is this test's own fixture. Drop it without protecting the folder.
  CF.clearCharacterFolder(OFFICE, AGENT.id, undefined, { release: false })
  assert.equal(CF.isProtectedFolder(d), false)
  const plain = dir()
  assert.equal(po.folderHasOfficeKey(plain), false)
  assert.equal(po.boundFolderRefusal(plain, { officeSlug: OFFICE, agentId: AGENT.id }), null)
})

test('unbound folder: creating a character is unchanged (the folder is not written by create)', async () => {
  const d = dir()
  const made = seq
  const r = await client().createCharacter(3, 'Plain', { folder: d, avatarIndex: 1, color: '#112233', emoji: '🌟' })
  assert.equal(r.ok, true, String(r.error))
  assert.equal(seq, made + 1)
  assert.equal(r.name, 'Plain')
  assert.equal(fs.existsSync(path.join(d, '.autodev', 'settings.json')), false)
  assert.equal(fs.existsSync(path.join(d, '.mcp.json')), false)
  assert.equal(CF.isProtectedFolder(d), false, 'create alone does not attach the folder')
  noKey(r)
})

test('unbound folder: create with no folder still creates a character', async () => {
  const made = seq
  const r = await client().createCharacter(3, 'No Folder')
  assert.equal(r.ok, true, String(r.error))
  assert.equal(seq, made + 1)
  noKey(r)
})

test('unbound folder: attaching matches set-then-bind (key only in settings, key-less bridge, folder protected)', async () => {
  const oldDir = dir()
  const newDir = dir()
  git(oldDir, 'init', '-q')
  git(newDir, 'init', '-q')
  const c = client()
  CF.setCharacterFolder(OFFICE, AGENT, oldDir, { mode: 'loop', connectSessions: true, gitExclude: true })
  const oldR = await c.bindWorkspaceToOffice(oldDir, OFFICE, AGENT, false)
  assert.equal(oldR.ok, true, String(oldR.error))
  assert.equal(CF.isProtectedFolder(oldDir), true)
  const oldTree = tree(oldDir)
  const oldMap = mapOf(AGENT.id)
  // Undo only the map, the way a test fixture must, so the same character can attach the other folder.
  CF.clearCharacterFolder(OFFICE, AGENT.id, undefined, { release: false })
  let betweenSawKey = false
  const newR = await c.attachCharacterFolder(OFFICE, AGENT, newDir, { mode: 'loop', connectSessions: true, gitExclude: true }, () => {
    betweenSawKey = fs.existsSync(path.join(newDir, '.autodev', 'settings.json'))
  })
  assert.equal(newR.ok, true, String(newR.error))
  assert.equal(betweenSawKey, false, 'the key is written after the folder is mapped')
  assert.deepEqual(tree(newDir), oldTree, 'the folder dialog writes the same files as before')
  assert.deepEqual(mapOf(AGENT.id), oldMap)
  const settings = JSON.parse(read(path.join(newDir, '.autodev', 'settings.json')))
  assert.equal(settings.serverApiKey, KEY)
  assert.equal(settings.attachedFolder, true)
  const mcp = JSON.parse(read(path.join(newDir, '.mcp.json')))
  const entry = mcp.mcpServers[`pixel-office-${AGENT.slug}`]
  assert.ok(entry, 'a key-less office entry was added')
  assert.equal(JSON.stringify(entry).includes(KEY), false, 'the bridge does not carry the key')
  assert.ok([entry.command, ...(entry.args ?? [])].includes('mcp-operate'))
  assert.equal(CF.isProtectedFolder(newDir), true)
  assert.equal(newR.connection?.status, oldR.connection?.status)
  noKey(newR)
})

test('re-saving the character’s own folder, which already holds their key, is not refused', async () => {
  const d = dir()
  git(d, 'init', '-q')
  CF.setCharacterFolder(OFFICE, AGENT, d, { mode: 'loop', connectSessions: true })
  const first = await client().bindWorkspaceToOffice(d, OFFICE, AGENT, false)
  assert.equal(first.ok, true, String(first.error))
  const before = read(path.join(d, '.autodev', 'settings.json'))
  assert.equal(JSON.parse(before).serverApiKey, KEY)
  const again = await client().attachCharacterFolder(OFFICE, AGENT, d, { mode: 'session', connectSessions: true })
  assert.equal(again.ok, true, String(again.error))
  assert.equal(CF.characterFolderFor(OFFICE, AGENT.id, '')?.mode, 'session')
  assert.equal(JSON.parse(read(path.join(d, '.autodev', 'settings.json'))).serverApiKey, KEY, 'their own key stays theirs')
  assert.equal(CF.isProtectedFolder(d), true)
  noKey(again)
})

test('the dialog asks main to check the folder before it creates anyone, and the set path checks before it writes', () => {
  const index = fs.readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  const check = index.slice(index.indexOf('async function checkCharacterFolderBound'), index.indexOf("ipcMain.handle('characterFolder:check'"))
  assert.ok(check.indexOf('office.boundRefusalFor') > 0, 'the office-key check runs right after the read-only folder check')
  assert.match(index, /ipcMain\.handle\('characterFolder:check'[^\n]*\n\s*const c = await checkCharacterFolderBound\(/)
  const set = index.slice(index.indexOf("ipcMain.handle('characterFolder:set'"), index.indexOf('// --- Workspace root'))
  assert.ok(set.indexOf('await checkCharacterFolderBound(') > 0, 'the set path uses the same check')
  const ret = set.indexOf('if (!c.ok) return')
  const ex = set.indexOf('ensureAutodevExcluded')
  const attach = set.indexOf('attachCharacterFolder')
  assert.ok(ret > 0 && ret < ex && ex < attach, 'a refused folder returns before git exclude and before the bind')
  const modal = fs.readFileSync(new URL('../src/renderer/src/components/office/AddCharacterModal.tsx', import.meta.url), 'utf8')
  assert.match(modal, /folder: folder\.path/, 'adding a character sends the chosen folder so main can refuse before POST')
  const sel = fs.readFileSync(new URL('../src/renderer/src/composables/useOfficeSelection.ts', import.meta.url), 'utf8')
  assert.match(sel, /officeCreateCharacter\(office\.id, charName, \{ folder: path \}\)/)
  const create = fs.readFileSync(new URL('../src/main/pixelOffice.ts', import.meta.url), 'utf8')
  const fn = create.slice(create.indexOf('async createCharacter('), create.indexOf('async steer('))
  assert.ok(fn.indexOf('folderHasOfficeKey') < fn.indexOf("postJson('/api/agents'"), 'create checks the key before the office mints a character')
})

})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
