// mcpJsonEdit — a character attached to the user's folder gets its office
// connection there: an existing one for THIS character is reused (no new key, no
// duplicate), otherwise one is added. The user's `.mcp.json` is merged, never
// overwritten (other servers, order, disabled flags, another character's
// pixel-office-* entry, JSONC comments all kept), an unparseable file is never
// touched, and detaching removes ONLY the entry AutoDev added.
// Keys below are fake placeholders; no assertion message ever includes one.
// Run: npm test
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ensureCharacterConnection, releaseOfficeConnection, upsertMcpServer, removeMcpServer, parseMcpText, stripJsonc,
  findCharacterServer, entryKey, entryUrl, freeServerName
} from '../src/main/mcpJsonEdit.ts'
import { setCharacterFolder, recordCharacterConnection, characterFolderFor } from '../src/main/characterFolders.ts'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpedit-'))
after(() => fs.rmSync(base, { recursive: true, force: true }))
let n = 0
const fresh = (): string => { const d = path.join(base, `c${n++}`); fs.mkdirSync(d, { recursive: true }); return d }

const OFFICE = 'https://office.example.test/api/office-mcp'
const MY_KEY = 'k_test_mine'
const OTHER_KEY = 'k_test_other'
/** The user's own file: their server, a disabled one, another character's http entry. */
const USER_FILE = {
  mcpServers: {
    'my-db': { command: 'node', args: ['db.js'] },
    'old-tool': { command: 'tool', enabled: false },
    'pixel-office-claude-ceo-f38e3': { type: 'http', url: OFFICE, headers: { Authorization: `Bearer ${OTHER_KEY}` } }
  },
  someTopLevel: true
}
const bridge = (key: string): Record<string, unknown> => ({ type: 'stdio', command: 'node', args: ['/cli.js', 'mcp-operate', '--key', key, '--url', OFFICE] })
const read = (dir: string): any => JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'))
const noKeyIn = (s: string): void => { assert.ok(!s.includes(MY_KEY) && !s.includes(OTHER_KEY), 'message must not carry a key') }

test('entry helpers: key/url from http bearer and bridge args; free names', () => {
  assert.equal(entryKey(USER_FILE.mcpServers['pixel-office-claude-ceo-f38e3']), OTHER_KEY)
  assert.equal(entryKey(bridge(MY_KEY)), MY_KEY)
  assert.equal(entryKey({ command: 'x' }), null)
  assert.equal(entryUrl(bridge(MY_KEY)), OFFICE)
  assert.equal(freeServerName({ a: {}, 'a-2': {} }, 'a'), 'a-3')
  assert.equal(findCharacterServer(USER_FILE.mcpServers, { name: 'pixel-office-dev', key: MY_KEY, officeUrl: OFFICE }), null)
  assert.equal(findCharacterServer(USER_FILE.mcpServers, { name: 'x', key: OTHER_KEY, officeUrl: OFFICE }), 'pixel-office-claude-ceo-f38e3')
})

test('KEEP EXISTING by name + office URL: nothing written, the key is never even fetched', async () => {
  const dir = fresh()
  const file = { mcpServers: { ...USER_FILE.mcpServers, 'pixel-office-dev-1': { type: 'http', url: OFFICE + '?x=1', headers: { Authorization: `Bearer ${MY_KEY}` } } } }
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify(file, null, 2))
  const before = fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')
  let fetched = 0
  const r = await ensureCharacterConnection(dir, { slug: 'dev-1', officeUrl: OFFICE, getKey: async () => { fetched++; return MY_KEY }, buildEntry: bridge })
  assert.deepEqual(r, { ok: true, status: 'existing', server: 'pixel-office-dev-1' })
  assert.equal(fetched, 0)
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), before)
})

test('KEEP EXISTING by agent key under any name (e.g. the web UI\'s http entry): no duplicate', async () => {
  const dir = fresh()
  const file = { mcpServers: { ...USER_FILE.mcpServers, 'my-office-link': { type: 'http', url: OFFICE, headers: { Authorization: `Bearer ${MY_KEY}` } } } }
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify(file))
  const before = fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')
  const r = await ensureCharacterConnection(dir, { slug: 'dev-1', officeUrl: OFFICE, getKey: async () => MY_KEY, buildEntry: bridge })
  assert.deepEqual(r, { ok: true, status: 'existing', server: 'my-office-link' })
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), before)
})

test('ADD NEW + MERGE: other servers, order, disabled flags, top-level keys and the other character\'s entry kept', async () => {
  const dir = fresh()
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify(USER_FILE, null, 4) + '\n')
  const r = await ensureCharacterConnection(dir, { slug: 'dev-1', officeUrl: OFFICE, getKey: async () => MY_KEY, buildEntry: bridge })
  assert.deepEqual(r, { ok: true, status: 'added', server: 'pixel-office-dev-1' })
  const j = read(dir)
  assert.deepEqual(Object.keys(j.mcpServers), ['my-db', 'old-tool', 'pixel-office-claude-ceo-f38e3', 'pixel-office-dev-1'])
  assert.deepEqual(j.mcpServers['my-db'], USER_FILE.mcpServers['my-db'])
  assert.equal(j.mcpServers['old-tool'].enabled, false)
  assert.deepEqual(j.mcpServers['pixel-office-claude-ceo-f38e3'], USER_FILE.mcpServers['pixel-office-claude-ceo-f38e3'])
  assert.equal(entryKey(j.mcpServers['pixel-office-dev-1']), MY_KEY)
  assert.equal(j.someTopLevel, true)
  const text = fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')
  assert.ok(text.includes('\n    "mcpServers"'), 'keeps the file\'s 4-space indent')
  assert.ok(text.endsWith('}\n'))
  assert.equal((fs.statSync(path.join(dir, '.mcp.json')).mode & 0o777).toString(8), '600')
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'atomic: no temp left')
  // Idempotent: the second run finds it.
  const again = await ensureCharacterConnection(dir, { slug: 'dev-1', officeUrl: OFFICE, getKey: async () => MY_KEY, buildEntry: bridge })
  assert.equal(again.ok && again.status, 'existing')
  assert.equal(Object.keys(read(dir).mcpServers).length, 4)
})

test('ADD NEW into a missing file; a same-name entry for ANOTHER office is left alone (free name used)', async () => {
  const dir = fresh()
  const r = await ensureCharacterConnection(dir, { slug: 'dev-1', officeUrl: OFFICE, getKey: async () => MY_KEY, buildEntry: bridge })
  assert.equal(r.ok && r.status, 'added')
  assert.deepEqual(Object.keys(read(dir).mcpServers), ['pixel-office-dev-1'])

  const dir2 = fresh()
  const theirs = { type: 'http', url: 'https://other-office.test/api/office-mcp', headers: { Authorization: `Bearer ${OTHER_KEY}` } }
  fs.writeFileSync(path.join(dir2, '.mcp.json'), JSON.stringify({ mcpServers: { 'pixel-office-dev-1': theirs } }))
  const r2 = await ensureCharacterConnection(dir2, { slug: 'dev-1', officeUrl: OFFICE, getKey: async () => MY_KEY, buildEntry: bridge })
  assert.deepEqual(r2, { ok: true, status: 'added', server: 'pixel-office-dev-1-2' })
  assert.deepEqual(read(dir2).mcpServers['pixel-office-dev-1'], theirs)
})

test('UNPARSEABLE file: never touched, clear message without any key', async () => {
  const dir = fresh()
  const broken = '{ "mcpServers": { "my-db": { "command": "node", } \n'
  fs.writeFileSync(path.join(dir, '.mcp.json'), broken)
  const r = await ensureCharacterConnection(dir, { slug: 'dev-1', officeUrl: OFFICE, getKey: async () => MY_KEY, buildEntry: bridge })
  assert.equal(r.ok, false)
  assert.match((r as { error: string }).error, /Didn’t change .*\.mcp\.json — it isn’t valid JSON/)
  noKeyIn((r as { error: string }).error)
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), broken)
  const u = upsertMcpServer(path.join(dir, '.mcp.json'), 'x', bridge(MY_KEY))
  assert.ok('error' in u)
  noKeyIn((u as { error: string }).error)
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), broken)
  assert.equal(parseMcpText('[1,2]').ok, false)
})

test('JSONC: the entry is inserted textually — comments and formatting survive; removal is refused', async () => {
  const dir = fresh()
  const jsonc = '{\n  // my servers\n  "mcpServers": {\n    "my-db": { "command": "node" }, /* keep */\n  },\n}\n'
  assert.equal(parseMcpText(jsonc).ok && (parseMcpText(jsonc) as { kind: string }).kind, 'jsonc')
  fs.writeFileSync(path.join(dir, '.mcp.json'), jsonc)
  const r = await ensureCharacterConnection(dir, { slug: 'dev-1', officeUrl: OFFICE, getKey: async () => MY_KEY, buildEntry: bridge })
  assert.equal(r.ok && r.status, 'added')
  const out = fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')
  assert.ok(out.includes('// my servers') && out.includes('/* keep */'))
  const parsed = JSON.parse(stripJsonc(out))
  assert.deepEqual(Object.keys(parsed.mcpServers).sort(), ['my-db', 'pixel-office-dev-1'])
  assert.equal(entryKey(parsed.mcpServers['pixel-office-dev-1']), MY_KEY)
  const rm = removeMcpServer(path.join(dir, '.mcp.json'), 'pixel-office-dev-1')
  assert.ok('error' in rm && /by hand/.test(rm.error))
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), out)
})

test('DETACH removes only ours: added entry + its trust go; a pre-existing entry and everything else stay', async () => {
  const dir = fresh()
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify(USER_FILE, null, 2) + '\n')
  fs.mkdirSync(path.join(dir, '.claude'))
  fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), JSON.stringify({ enabledMcpjsonServers: ['my-db'], other: 1 }, null, 2))
  const r = await ensureCharacterConnection(dir, { slug: 'dev-1', officeUrl: OFFICE, getKey: async () => MY_KEY, buildEntry: bridge })
  assert.equal(r.ok && r.status, 'added')
  // (the app then adds the trust entry for it)
  const sl = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.local.json'), 'utf8'))
  sl.enabledMcpjsonServers.push('pixel-office-dev-1')
  fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), JSON.stringify(sl, null, 2))

  assert.deepEqual(releaseOfficeConnection(dir, { mcpServer: 'pixel-office-dev-1', mcpAdded: true, mcpTrustAdded: true }), { removed: true })
  assert.deepEqual(read(dir), USER_FILE, 'back to exactly the user\'s file')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.local.json'), 'utf8')), { enabledMcpjsonServers: ['my-db'], other: 1 })

  // A PRE-EXISTING connection (mcpAdded false) is never removed.
  assert.deepEqual(releaseOfficeConnection(dir, { mcpServer: 'pixel-office-claude-ceo-f38e3', mcpAdded: false }), { removed: false })
  assert.deepEqual(releaseOfficeConnection(dir, {}), { removed: false })
  assert.deepEqual(read(dir), USER_FILE)
})

test('mapping tracks what we added: re-finding our own entry keeps it "added"; a same-folder re-save keeps the record', () => {
  const d = fresh()
  const file = path.join(d, 'cf.json')
  const proj = fresh()
  setCharacterFolder('o', { id: '1', slug: 'dev-1' }, proj, {}, file)
  recordCharacterConnection('o', '1', { mcpServer: 'pixel-office-dev-1', mcpAdded: true, mcpTrustAdded: true }, file)
  // Next launch finds it again → status 'existing', but it is still ours.
  recordCharacterConnection('o', '1', { mcpServer: 'pixel-office-dev-1', mcpAdded: false, mcpTrustAdded: false }, file)
  let e = characterFolderFor('o', '1', '', file)!
  assert.equal(e.mcpAdded, true)
  assert.equal(e.mcpTrustAdded, true)
  setCharacterFolder('o', { id: '1', slug: 'dev-1' }, proj, { gitExclude: false }, file)
  e = characterFolderFor('o', '1', '', file)!
  assert.equal(e.mcpServer, 'pixel-office-dev-1')
  assert.equal(e.mcpAdded, true)
  // A pre-existing entry stays "not ours".
  recordCharacterConnection('o', '1', { mcpServer: 'pixel-office-claude-ceo-f38e3', mcpAdded: false }, file)
  assert.equal(characterFolderFor('o', '1', '', file)!.mcpAdded, false)
  // Moving to another folder drops the record.
  setCharacterFolder('o', { id: '1' }, fresh(), {}, file)
  assert.equal(characterFolderFor('o', '1', '', file)!.mcpServer, undefined)
})
