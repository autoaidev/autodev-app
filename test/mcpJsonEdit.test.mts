// mcpJsonEdit — a character attached to the user's folder gets a KEY-LESS office
// connection: always in the local-only `.autodev/office-mcp.json`, and in the
// folder's `.mcp.json` only when it is untracked and parses. An entry carrying THIS
// character's key is reused (matched by key only); the entry we added before is
// refreshed; a same-name entry with another key is left alone. Edits go through
// jsonc-parser (comments, order, formatting kept; verified before writing), an
// unparseable file is never touched, writes follow symlinks and keep the mode, and
// detaching removes ONLY what AutoDev added + unbinds the folder.
// Keys below are fake placeholders; no assertion message ever includes one.
// Run: npm test
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  ensureCharacterConnection, releaseOfficeConnection, upsertMcpServer, removeMcpServer, parseMcpText, upsertServerText,
  findServerByKey, entryKey, freeServerName, isTrackedByGit, stripAutodevHooks, writeFileAtomic, OFFICE_MCP_FILE
} from '../src/main/mcpJsonEdit.ts'
import { cliShimText, keylessOfficeEntry } from '../src/main/cliShim.ts'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpedit-'))
after(() => fs.rmSync(base, { recursive: true, force: true }))
let n = 0
const fresh = (): string => { const d = path.join(base, `c${n++}`); fs.mkdirSync(d, { recursive: true }); return d }

const OFFICE = 'https://office.example.test/api/office-mcp'
const MY_KEY = 'k_test_mine'
const OTHER_KEY = 'k_test_other'
const SHIM = '/home/u/.autodev/bin/autodev'
const USER_FILE = {
  mcpServers: {
    'my-db': { command: 'node', args: ['db.js'] },
    'old-tool': { command: 'tool', enabled: false },
    'pixel-office-claude-ceo-f38e3': { type: 'http', url: OFFICE, headers: { Authorization: `Bearer ${OTHER_KEY}` } }
  },
  someTopLevel: true
}
const untracked = (): boolean => false
const read = (dir: string): any => JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'))
const noKey = (s: string): boolean => !s.includes(MY_KEY) && !s.includes(OTHER_KEY)
const want = (dir: string, extra: Partial<Parameters<typeof ensureCharacterConnection>[1]> = {}): Parameters<typeof ensureCharacterConnection>[1] =>
  ({ slug: 'dev-1', key: MY_KEY, entry: keylessOfficeEntry(SHIM, dir), isTracked: untracked, ...extra })

test('entries are KEY-LESS (mcp-operate <dir> via the stable shim); the shim falls back to npx', () => {
  const e = keylessOfficeEntry(SHIM, '/home/u/code')
  assert.deepEqual(e, { command: SHIM, args: ['mcp-operate', '/home/u/code'] })
  assert.equal(entryKey(e), null)
  const sh = cliShimText({ node: '/usr/bin/node', cliJs: "/opt/it's/cli.js", electronRunAsNode: false, win: false })
  assert.ok(sh.includes(`'/opt/it'\\''s/cli.js'`) && sh.includes('exec npx -y autodev-cli "$@"'))
  assert.ok(cliShimText({ node: 'C:\\n.exe', cliJs: 'C:\\c.js', electronRunAsNode: true, win: true }).includes('ELECTRON_RUN_AS_NODE=1'))
})

test('helpers: key from http bearer / bridge --key; key-only match; free names', () => {
  assert.equal(entryKey(USER_FILE.mcpServers['pixel-office-claude-ceo-f38e3']), OTHER_KEY)
  assert.equal(entryKey({ args: ['mcp-operate', '--key', MY_KEY] }), MY_KEY)
  assert.equal(findServerByKey(USER_FILE.mcpServers, OTHER_KEY), 'pixel-office-claude-ceo-f38e3')
  assert.equal(findServerByKey(USER_FILE.mcpServers, MY_KEY), null)
  assert.equal(freeServerName({ a: {}, 'a-2': {} }, 'a'), 'a-3')
})

test('KEEP EXISTING: an entry with THIS character\'s key (any name) is reused; .mcp.json untouched; local file written key-less', () => {
  const dir = fresh()
  const file = { mcpServers: { ...USER_FILE.mcpServers, 'my-office-link': { type: 'http', url: OFFICE, headers: { Authorization: `Bearer ${MY_KEY}` } } } }
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify(file))
  const before = fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')
  const r = ensureCharacterConnection(dir, want(dir))
  assert.deepEqual(r, { ok: true, status: 'existing', server: 'my-office-link' })
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), before)
  const local = fs.readFileSync(path.join(dir, OFFICE_MCP_FILE), 'utf8')
  assert.ok(noKey(local), 'local office-mcp.json carries no key')
  assert.deepEqual(JSON.parse(local).mcpServers['pixel-office-dev-1'], keylessOfficeEntry(SHIM, dir))
})

test('M1 same-origin, different character/office: a same-NAME entry with another key is not ours → new name, theirs untouched', () => {
  const dir = fresh()
  const theirs = { type: 'http', url: OFFICE, headers: { Authorization: `Bearer ${OTHER_KEY}` } }
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { 'pixel-office-dev-1': theirs } }, null, 2))
  const r = ensureCharacterConnection(dir, want(dir))
  assert.deepEqual(r, { ok: true, status: 'added', server: 'pixel-office-dev-1-2' })
  assert.deepEqual(read(dir).mcpServers['pixel-office-dev-1'], theirs)
  assert.ok(noKey(JSON.stringify(read(dir).mcpServers['pixel-office-dev-1-2'])))
})

test('ADD NEW + MERGE: other servers, order, disabled flags, top-level keys, the other character\'s entry, indent, mode kept', () => {
  const dir = fresh()
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify(USER_FILE, null, 4) + '\n', { mode: 0o644 })
  const r = ensureCharacterConnection(dir, want(dir))
  assert.deepEqual(r, { ok: true, status: 'added', server: 'pixel-office-dev-1' })
  const j = read(dir)
  assert.deepEqual(Object.keys(j.mcpServers), ['my-db', 'old-tool', 'pixel-office-claude-ceo-f38e3', 'pixel-office-dev-1'])
  assert.deepEqual({ ...j, mcpServers: { ...j.mcpServers, 'pixel-office-dev-1': undefined } }, { ...USER_FILE, mcpServers: { ...USER_FILE.mcpServers, 'pixel-office-dev-1': undefined } })
  const text = fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')
  assert.ok(text.includes('\n    "mcpServers"'), '4-space indent kept')
  assert.equal((fs.statSync(path.join(dir, '.mcp.json')).mode & 0o777).toString(8), '644', 'user file keeps its mode')
  assert.ok(!text.includes(MY_KEY), 'no key in .mcp.json')
  // Re-run: our entry is recognised (by the mapping), not duplicated.
  const again = ensureCharacterConnection(dir, want(dir, { ours: 'pixel-office-dev-1' }))
  assert.deepEqual(again, { ok: true, status: 'existing', server: 'pixel-office-dev-1' })
  // A stale entry of OURS (e.g. an old launcher path) is refreshed in place.
  const stale = ensureCharacterConnection(dir, want(dir, { ours: 'pixel-office-dev-1', entry: keylessOfficeEntry('/new/shim', dir) }))
  assert.deepEqual(stale, { ok: true, status: 'updated', server: 'pixel-office-dev-1' })
  assert.equal(read(dir).mcpServers['pixel-office-dev-1'].command, '/new/shim')
  assert.equal(Object.keys(read(dir).mcpServers).length, 4)
})

test('B3: a TRACKED .mcp.json is never edited (real git repo) — local-only connection', () => {
  const dir = fresh()
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify(USER_FILE, null, 2))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['add', '.mcp.json'], { cwd: dir })
  assert.equal(isTrackedByGit(dir, '.mcp.json'), true)
  assert.equal(isTrackedByGit(dir, 'nope.json'), false)
  assert.equal(isTrackedByGit(fresh(), '.mcp.json'), false)
  const before = fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')
  const r = ensureCharacterConnection(dir, { slug: 'dev-1', key: MY_KEY, entry: keylessOfficeEntry(SHIM, dir) })
  assert.equal(r.ok && r.status, 'local-only')
  assert.match((r as { reason: string }).reason, /tracked by git/)
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), before)
  assert.ok(fs.existsSync(path.join(dir, OFFICE_MCP_FILE)))
})

test('UNPARSEABLE file: never touched; local-only with a clear reason (no key in any message)', () => {
  const dir = fresh()
  const broken = '{ "mcpServers": { "my-db": { "command": "node", } \n'
  fs.writeFileSync(path.join(dir, '.mcp.json'), broken)
  const r = ensureCharacterConnection(dir, want(dir))
  assert.equal(r.ok && r.status, 'local-only')
  assert.match((r as { reason: string }).reason, /isn’t valid JSON/)
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), broken)
  const u = upsertMcpServer(path.join(dir, '.mcp.json'), 'x', { command: 'y', args: ['--key', MY_KEY] })
  assert.ok('error' in u && noKey(u.error))
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), broken)
  assert.equal(parseMcpText('[1,2]').ok, false)
})

test('B2 JSONC: a commented-out "mcpServers": {, one inside a /* */ block and a NESTED one never mislead the edit', () => {
  const e = { command: 'x', args: ['mcp-operate', '/d'] }
  const cases = [
    '{\n  // "mcpServers": { "fake": {} },\n  "mcpServers": {\n    "my-db": { "command": "node" }, // keep\n  },\n}\n',
    '{\n  /* "mcpServers": {\n  } */\n  "other": 1,\n}\n',
    '{\n  "nested": { "mcpServers": { "inner": {} } },\n  // top-level comes later\n  "mcpServers": { "a": { "command": "a" } }\n}\n'
  ]
  for (const src of cases) {
    const r = upsertServerText(src, 'pixel-office-dev-1', e)
    assert.ok(r.ok, src)
    const out = (r as { text: string }).text
    const p = parseMcpText(out)
    assert.ok(p.ok, out)
    const root = (p as { root: any }).root
    assert.deepEqual(root.mcpServers['pixel-office-dev-1'], e, out)
    for (const c of ['// keep', '/* "mcpServers": {', '// top-level comes later', '// "mcpServers": { "fake": {} },']) if (src.includes(c)) assert.ok(out.includes(c), `comment kept: ${c}`)
    if (src.includes('"nested"')) assert.deepEqual(Object.keys(root.nested.mcpServers), ['inner'], 'nested object untouched')
    if (src.includes('"fake"')) assert.equal(root.mcpServers.fake, undefined)
  }
})

test('M9: a symlinked .mcp.json stays a symlink (the target is updated) and keeps its mode', () => {
  const dir = fresh()
  const realDir = fresh()
  const target = path.join(realDir, 'shared-mcp.json')
  fs.writeFileSync(target, JSON.stringify({ mcpServers: { a: { command: 'a' } } }, null, 2), { mode: 0o640 })
  fs.chmodSync(target, 0o640)
  fs.symlinkSync(target, path.join(dir, '.mcp.json'))
  const r = ensureCharacterConnection(dir, want(dir))
  assert.equal(r.ok && r.status, 'added')
  assert.ok(fs.lstatSync(path.join(dir, '.mcp.json')).isSymbolicLink(), 'still a symlink')
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(target, 'utf8')).mcpServers), ['a', 'pixel-office-dev-1'])
  assert.equal((fs.statSync(target).mode & 0o777).toString(8), '640')
  // a brand-new file gets the requested mode
  const nf = path.join(fresh(), 'n.json')
  writeFileAtomic(nf, '{}', 0o600)
  assert.equal((fs.statSync(nf).mode & 0o777).toString(8), '600')
})

test('DETACH removes only ours + unbinds: our entry, trust, binding/key/autoStartLoop, office-mcp.json, AutoDev hooks; theirs stays', () => {
  const dir = fresh()
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify(USER_FILE, null, 2) + '\n')
  fs.mkdirSync(path.join(dir, '.claude'))
  fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), JSON.stringify({ enabledMcpjsonServers: ['my-db', 'pixel-office-dev-1'], other: 1 }, null, 2))
  const userHook = { matcher: '', hooks: [{ type: 'command', command: 'echo mine' }] }
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [userHook, { __autodev_hooks__: true, matcher: '', hooks: [] }], Stop: [{ __autodev_hooks__: true }] }, model: 'x' }, null, 2))
  fs.mkdirSync(path.join(dir, '.autodev'))
  fs.writeFileSync(path.join(dir, '.autodev', 'settings.json'), JSON.stringify({ provider: 'claude-cli', wsUrl: 'wss://o/ws?token=t', serverApiKey: 'k_test_mine', serverBaseUrl: 'https://o', webhookSlug: 'dev-1', autoStartLoop: false, attachedFolder: true }, null, 2))
  const r = ensureCharacterConnection(dir, want(dir))
  assert.equal(r.ok && r.status, 'added')

  const rel = releaseOfficeConnection(dir, { mcpServer: 'pixel-office-dev-1', mcpAdded: true, mcpTrustAdded: true })
  assert.deepEqual(rel, { removed: true, errors: [] })
  assert.deepEqual(read(dir), USER_FILE, 'back to exactly the user\'s servers')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.local.json'), 'utf8')), { enabledMcpjsonServers: ['my-db'], other: 1 })
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')), { hooks: { PreToolUse: [userHook] }, model: 'x' })
  const s = JSON.parse(fs.readFileSync(path.join(dir, '.autodev', 'settings.json'), 'utf8'))
  assert.deepEqual(s, { provider: 'claude-cli', attachedFolder: true }, 'binding + key + autoStartLoop stripped')
  assert.equal(fs.existsSync(path.join(dir, OFFICE_MCP_FILE)), false)

  // A PRE-EXISTING connection (mcpAdded false) is never removed.
  releaseOfficeConnection(dir, { mcpServer: 'pixel-office-claude-ceo-f38e3', mcpAdded: false })
  assert.deepEqual(read(dir), USER_FILE)
})

test('stripAutodevHooks / removeMcpServer leave unparseable files alone', () => {
  const dir = fresh()
  const f = path.join(dir, 's.json')
  fs.writeFileSync(f, '{ nope')
  assert.ok('error' in stripAutodevHooks(f))
  assert.ok('error' in removeMcpServer(f, 'x'))
  assert.equal(fs.readFileSync(f, 'utf8'), '{ nope')
})
