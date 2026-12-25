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
  findServerByKey, entryKey, freeServerName, isTrackedByGit, stripAutodevHooks, writeFileAtomic, OFFICE_MCP_FILE, isAutodevHookEntry, keyHash, removeServerText, editableUnlessTracked,
  keylessOfficeEntry, isOutdatedOfficeEntry, upgradedOfficeEntry, migrateOfficeEntries, isOperateEntryFor, officeLauncher
} from '../src/main/mcpJsonEdit.ts'
import { cliShimText } from '../src/main/cliShim.ts'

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
  ({ slug: 'dev-1', key: MY_KEY, entry: keylessOfficeEntry(dir), isTracked: untracked, ...extra })

test('entries are KEY-LESS: npx -y autodev-cli@latest mcp-operate <dir> --no-worker (cmd /c on Windows), never the shim path', () => {
  assert.deepEqual(keylessOfficeEntry('/home/u/code', '--no-worker', 'linux'),
    { command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', '/home/u/code', '--no-worker'] })
  assert.deepEqual(keylessOfficeEntry('/Users/u/code', undefined, 'darwin'),
    { command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', '/Users/u/code', '--no-worker'] })
  assert.deepEqual(keylessOfficeEntry('C:\\Users\\u\\my code', '--no-worker', 'win32'),
    { command: 'cmd', args: ['/c', 'npx', '-y', 'autodev-cli@latest', 'mcp-operate', 'C:\\Users\\u\\my code', '--no-worker'] })
  assert.deepEqual(keylessOfficeEntry('/d', null, 'linux').args, ['-y', 'autodev-cli@latest', 'mcp-operate', '/d'])
  const e = keylessOfficeEntry('/home/u/code')
  assert.equal(entryKey(e), null)
  assert.ok(!JSON.stringify(e).includes('.autodev/bin'))
  for (const p of ['linux', 'win32'] as const) assert.ok(isOperateEntryFor(keylessOfficeEntry('/home/u/code', '--no-worker', p), '/home/u/code'))
  assert.equal(isOperateEntryFor(keylessOfficeEntry('/home/u/code'), '/elsewhere'), false)
  assert.deepEqual(officeLauncher(['mcp-operate', '--key', 'k'], 'linux'), { command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', '--key', 'k'] })
  const sh = cliShimText({ node: '/usr/bin/node', cliJs: "/opt/it's/cli.js", electronRunAsNode: false, win: false })
  assert.ok(sh.includes(`'/opt/it'\\''s/cli.js'`) && sh.includes("exec npx -y 'autodev-cli@latest' \"$@\""))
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
  assert.deepEqual(JSON.parse(local).mcpServers['pixel-office-dev-1'], keylessOfficeEntry(dir))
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
  const stale = ensureCharacterConnection(dir, want(dir, { ours: 'pixel-office-dev-1', entry: keylessOfficeEntry(dir, '--no-socket') }))
  assert.deepEqual(stale, { ok: true, status: 'updated', server: 'pixel-office-dev-1' })
  assert.deepEqual(read(dir).mcpServers['pixel-office-dev-1'].args.slice(-1), ['--no-socket'])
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
  const r = ensureCharacterConnection(dir, { slug: 'dev-1', key: MY_KEY, entry: keylessOfficeEntry(dir) })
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

test('M9 + nit 13: a symlinked .mcp.json is followed only INSIDE the folder (stays a link, keeps its mode); a link out of the folder is refused', () => {
  const dir = fresh()
  fs.mkdirSync(path.join(dir, 'cfg'))
  const inside = path.join(dir, 'cfg', 'mcp.json')
  fs.writeFileSync(inside, JSON.stringify({ mcpServers: { a: { command: 'a' } } }, null, 2), { mode: 0o640 })
  fs.chmodSync(inside, 0o640)
  fs.symlinkSync(inside, path.join(dir, '.mcp.json'))
  const r = ensureCharacterConnection(dir, want(dir))
  assert.equal(r.ok && r.status, 'added')
  assert.ok(fs.lstatSync(path.join(dir, '.mcp.json')).isSymbolicLink(), 'still a symlink')
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(inside, 'utf8')).mcpServers), ['a', 'pixel-office-dev-1'])
  assert.equal((fs.statSync(inside).mode & 0o777).toString(8), '640')

  const dir2 = fresh()
  const outside = path.join(fresh(), 'shared-mcp.json')
  fs.writeFileSync(outside, JSON.stringify({ mcpServers: { a: { command: 'a' } } }, null, 2))
  const before = fs.readFileSync(outside, 'utf8')
  fs.symlinkSync(outside, path.join(dir2, '.mcp.json'))
  const r2 = ensureCharacterConnection(dir2, want(dir2))
  assert.equal(r2.ok && r2.status, 'local-only')
  assert.match((r2 as { reason: string }).reason, /outside this folder/)
  assert.equal(fs.readFileSync(outside, 'utf8'), before)

  const nf = path.join(fresh(), 'n.json')
  writeFileAtomic(nf, '{}', 0o600)
  assert.equal((fs.statSync(nf).mode & 0o777).toString(8), '600')
})

test('REGRESSION (review A): package folder inside a repo whose .mcp.json there is TRACKED → git decides → untouched, local-only', () => {
  const repo = fresh()
  execFileSync('git', ['init', '-q'], { cwd: repo })
  const sub = path.join(repo, 'pkg')
  fs.mkdirSync(sub)
  fs.writeFileSync(path.join(sub, '.mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'x' } } }, null, 2) + '\n')
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'i'], { cwd: repo })
  assert.equal(isTrackedByGit(sub, '.mcp.json'), true)
  const before = fs.readFileSync(path.join(sub, '.mcp.json'), 'utf8')
  const r = ensureCharacterConnection(sub, { slug: 'bob', key: MY_KEY, entry: keylessOfficeEntry(sub) })
  assert.equal(r.ok && r.status, 'local-only')
  assert.equal(fs.readFileSync(path.join(sub, '.mcp.json'), 'utf8'), before)
})

test('REGRESSION (review B / item 4): sign-out strips AutoDev\'s KEYED bridge entries even with no mapping; the user\'s http entry stays', () => {
  const d = fresh()
  const keyed = { command: 'autodev', args: ['mcp-operate', '--key', MY_KEY, '--url', 'https://x'] }
  fs.writeFileSync(path.join(d, '.mcp.json'), JSON.stringify({ mcpServers: { 'pixel-office': keyed, 'pixel-office-ceo': USER_FILE.mcpServers['pixel-office-claude-ceo-f38e3'], 'my-db': { command: 'db' } } }, null, 2))
  releaseOfficeConnection(d, {}, { stripAllKeyed: true, isTracked: untracked }) // the review repro's released/corrupt-map case = sign-out
  const text = fs.readFileSync(path.join(d, '.mcp.json'), 'utf8')
  assert.ok(!text.includes(MY_KEY), 'keyed AutoDev bridge entry gone')
  assert.deepEqual(Object.keys(JSON.parse(text).mcpServers), ['pixel-office-ceo', 'my-db'])
})

test('REGRESSION (review C / item 7): detach removes Copilot hooks (no marker), AutoDev\'s generated .autodev files and the key', () => {
  const c = fresh()
  const hookFile = path.join(c, '.github', 'copilot', 'settings.local.json')
  fs.mkdirSync(path.dirname(hookFile), { recursive: true })
  const mine = { type: 'command', bash: 'echo mine' }
  fs.writeFileSync(hookFile, JSON.stringify({ hooks: { sessionStart: [{ type: 'command', bash: `node "${c}/.autodev/hooks/x.mjs" "${c}/.autodev/hooks-events.jsonl"`, timeoutSec: 30 }, mine] } }, null, 2))
  fs.mkdirSync(path.join(c, '.autodev', 'opencode'), { recursive: true })
  for (const f of ['claude-mcp.json', 'copilot-mcp.json', 'claude-settings.json', 'mcp-remote.json', 'office-mcp.json']) fs.writeFileSync(path.join(c, '.autodev', f), '{}')
  fs.writeFileSync(path.join(c, '.autodev', 'notes.md'), 'kept')
  fs.writeFileSync(path.join(c, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true, serverApiKey: MY_KEY }))
  const r = releaseOfficeConnection(c, {})
  assert.deepEqual(r.errors, [])
  assert.deepEqual(JSON.parse(fs.readFileSync(hookFile, 'utf8')), { hooks: { sessionStart: [mine] } })
  assert.deepEqual(fs.readdirSync(path.join(c, '.autodev')).sort(), ['notes.md', 'settings.json'])
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(c, '.autodev', 'settings.json'), 'utf8'))), ['attachedFolder'])
  assert.ok(isAutodevHookEntry({ __autodev_hooks__: true }) && !isAutodevHookEntry(mine))
})

test('connectSessions OFF: no .mcp.json entry; turning it off removes the one we added (theirs untouched)', () => {
  const dir = fresh()
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify(USER_FILE, null, 2) + '\n')
  const r = ensureCharacterConnection(dir, want(dir))
  assert.equal(r.ok && r.status, 'added')
  const off = ensureCharacterConnection(dir, want(dir, { ours: 'pixel-office-dev-1', writeMcpJson: false }))
  assert.equal(off.ok && off.status, 'local-only')
  assert.deepEqual(read(dir), USER_FILE)
  assert.ok(fs.existsSync(path.join(dir, OFFICE_MCP_FILE)), 'the loop still has its local connection')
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
  assert.deepEqual(rel, { removed: true, errors: [], manual: [] })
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

test('REGRESSION (round 4 t2 / item 3): detach strips only THIS character\'s keyed entries (by key hash); other characters\' and pre-existing ones stay; sign-out strips all', () => {
  const d = fresh()
  const bridge = (k: string): Record<string, unknown> => ({ command: 'autodev', args: ['mcp-operate', '--key', k, '--url', 'https://x'] })
  const servers = { 'pixel-office-alice': bridge(MY_KEY), 'pixel-office-bob': bridge(OTHER_KEY), 'pixel-office-alice-old': bridge(MY_KEY) }
  fs.writeFileSync(path.join(d, '.mcp.json'), JSON.stringify({ mcpServers: servers }, null, 2))
  // Not a reuse (AutoDev added its own entry): every keyed AutoDev entry with THIS key goes.
  const r = releaseOfficeConnection(d, { mcpServer: 'pixel-office-alice', mcpAdded: true, keyHash: keyHash(MY_KEY) }, { isTracked: untracked })
  assert.deepEqual(Object.keys(read(d).mcpServers), ['pixel-office-bob'], 'every keyed AutoDev entry with THIS key goes; bob untouched')
  assert.deepEqual(r.manual, [])
  releaseOfficeConnection(d, {}, { stripAllKeyed: true, isTracked: untracked })
  assert.deepEqual(Object.keys(read(d).mcpServers), [], 'sign-out removes every AutoDev keyed entry')
  assert.equal(keyHash(MY_KEY).length, 16)
  assert.ok(!keyHash(MY_KEY).includes(MY_KEY))
})

test('REGRESSION (round 4 t3 / item 7): .mcp.json tracked AFTER attach → unchecking + detach never edit it and say what to remove by hand', () => {
  const dir = fresh()
  execFileSync('git', ['init', '-q'], { cwd: dir })
  const r = ensureCharacterConnection(dir, { slug: 'alice', key: MY_KEY, entry: keylessOfficeEntry(dir), ours: null })
  assert.equal(r.ok && r.status, 'added')
  execFileSync('git', ['add', '.mcp.json'], { cwd: dir })
  execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'mcp'], { cwd: dir })
  const before = fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')
  const off = ensureCharacterConnection(dir, { slug: 'alice', key: MY_KEY, entry: keylessOfficeEntry(dir), ours: 'pixel-office-alice', writeMcpJson: false })
  assert.match((off as { reason: string }).reason, /tracked \.mcp\.json — remove “pixel-office-alice” from it by hand/)
  const det = releaseOfficeConnection(dir, { mcpServer: 'pixel-office-alice', mcpAdded: true })
  assert.equal(det.removed, false)
  assert.match(det.manual.join(' '), /remove “pixel-office-alice” from it by hand/)
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), before)
  assert.equal(execFileSync('git', ['status', '--porcelain', '--', '.mcp.json'], { cwd: dir, encoding: 'utf8' }), '')
  // untracked + turned off: ours is removed and the result says so (the mapping is cleared by the caller)
  const dir2 = fresh()
  ensureCharacterConnection(dir2, want(dir2))
  const off2 = ensureCharacterConnection(dir2, want(dir2, { ours: 'pixel-office-dev-1', writeMcpJson: false }))
  assert.equal((off2 as { removedOurs?: boolean }).removedOurs, true)
})

test('nit (round 4): removal / insertion / hook stripping keep sibling entries\' formatting byte-for-byte', () => {
  const t = '{\n  "mcpServers": {\n    "a": { "command": "a", "args": ["x"] },\n    "pixel-office-alice": { "command": "s", "args": ["mcp-operate", "/d"] },\n    "b": { "command": "b" } // c\n  }\n}\n'
  const rm = removeServerText(t, 'pixel-office-alice') as { text: string }
  assert.equal(rm.text, '{\n  "mcpServers": {\n    "a": { "command": "a", "args": ["x"] },\n    "b": { "command": "b" } // c\n  }\n}\n')
  const add = upsertServerText(t, 'pixel-office-bob', { command: 's' }) as { text: string }
  assert.ok(add.text.includes('    "a": { "command": "a", "args": ["x"] },\n    "pixel-office-alice": { "command": "s", "args": ["mcp-operate", "/d"] },\n    "b": { "command": "b" }'), add.text)
  assert.deepEqual((parseMcpText(add.text) as { root: any }).root.mcpServers['pixel-office-bob'], { command: 's' })
  const dir = fresh()
  const f = path.join(dir, 'settings.json')
  fs.writeFileSync(f, '{\n  "hooks": {\n    "Stop": [{ "matcher": "", "hooks": [] }, { "__autodev_hooks__": true }]\n  },\n  "model": "x"\n}\n')
  stripAutodevHooks(f)
  assert.equal(fs.readFileSync(f, 'utf8'), '{\n  "hooks": {\n    "Stop": [{ "matcher": "", "hooks": [] }]\n  },\n  "model": "x"\n}\n')
})

test('review fix: a REUSED entry (mcpAdded:false) is never removed on detach — mcp-operate --key or http Bearer alike — and the user is told it still holds the key (never the key itself)', () => {
  const d = fresh()
  const bridge = { command: 'autodev', args: ['mcp-operate', '--key', MY_KEY, '--url', 'https://x'] }
  const http = { type: 'http', url: 'https://x/api/office-mcp', headers: { Authorization: `Bearer ${MY_KEY}` } }
  fs.writeFileSync(path.join(d, '.mcp.json'), JSON.stringify({ mcpServers: { 'pixel-office-alice': bridge, old: bridge, mine: { command: 'm' } } }, null, 2))
  const r = releaseOfficeConnection(d, { mcpServer: 'pixel-office-alice', mcpAdded: false, keyHash: keyHash(MY_KEY), name: 'Alice' }, { isTracked: untracked })
  assert.deepEqual(Object.keys(read(d).mcpServers), ['pixel-office-alice', 'old', 'mine'], 'a reuse gates the fingerprint removal entirely')
  assert.deepEqual(r.manual, [
    'Your .mcp.json entry “pixel-office-alice” still holds Alice’s office key. Remove it if you don’t want that session to keep acting as Alice.',
    'Your .mcp.json entry “old” still holds Alice’s office key. Remove it if you don’t want that session to keep acting as Alice.'
  ])
  assert.ok(!r.manual.join(' ').includes(MY_KEY))
  const h = fresh()
  fs.writeFileSync(path.join(h, '.mcp.json'), JSON.stringify({ mcpServers: { ceo: http } }, null, 2))
  const rh = releaseOfficeConnection(h, { mcpServer: 'ceo', mcpAdded: false, keyHash: keyHash(MY_KEY), slug: 'alice' }, { isTracked: untracked })
  assert.deepEqual(Object.keys(read(h).mcpServers), ['ceo'])
  assert.match(rh.manual.join(' '), /“ceo” still holds alice’s office key/)
  // Sign-out (strip-all) keeps every reused entry too — also against ANOTHER owner's pass.
  const keep = { names: ['pixel-office-alice'], keyHashes: [keyHash(MY_KEY)] }
  const so = releaseOfficeConnection(d, {}, { stripAllKeyed: true, isTracked: untracked, keep })
  assert.deepEqual(Object.keys(read(d).mcpServers), ['pixel-office-alice', 'old', 'mine'])
  assert.deepEqual(so.manual, [])
  const so2 = releaseOfficeConnection(d, { mcpServer: 'pixel-office-alice', mcpAdded: false, keyHash: keyHash(MY_KEY), name: 'Alice' }, { stripAllKeyed: true, isTracked: untracked, keep })
  assert.equal(so2.manual.length, 2, 'sign-out reports each entry still holding the key')
  // …while an entry AutoDev ADDED (mcpAdded:true) is still removed.
  const a = fresh()
  fs.writeFileSync(path.join(a, '.mcp.json'), JSON.stringify({ mcpServers: { 'pixel-office-alice': bridge } }, null, 2))
  releaseOfficeConnection(a, { mcpServer: 'pixel-office-alice', mcpAdded: true, keyHash: keyHash(MY_KEY) }, { isTracked: untracked })
  assert.deepEqual(read(a).mcpServers, {})
  const e = fresh()
  const keyless = { command: SHIM, args: ['mcp-operate', e] }
  fs.writeFileSync(path.join(e, '.mcp.json'), JSON.stringify({ mcpServers: { 'pixel-office-alice': keyless } }, null, 2))
  releaseOfficeConnection(e, { mcpServer: 'pixel-office-alice', mcpAdded: false, keyHash: keyHash(MY_KEY) }, { isTracked: untracked })
  assert.deepEqual(read(e).mcpServers, { 'pixel-office-alice': keyless }, 'a pre-existing key-less entry is the user\'s')
})

test('REGRESSION (round 5 item 2): sign-out treats an UNKNOWN git status as editable (keys removed); a TRACKED file is reported for manual removal', () => {
  const d = fresh()
  const bridge = { command: 'autodev', args: ['mcp-operate', '--key', MY_KEY, '--url', 'https://x'] }
  const body = JSON.stringify({ mcpServers: { 'pixel-office': bridge } }, null, 2)
  fs.writeFileSync(path.join(d, '.mcp.json'), body)
  // detach semantics: unknown → not edited, reported
  const det = releaseOfficeConnection(d, {}, { stripAllKeyed: true, isTracked: () => null })
  assert.equal(det.removed, false)
  assert.equal(det.manual.length, 1)
  // sign-out semantics: unknown → editable
  const so = releaseOfficeConnection(d, {}, { stripAllKeyed: true, isTracked: editableUnlessTracked(() => null) })
  assert.equal(so.removed, true)
  assert.ok(!fs.readFileSync(path.join(d, '.mcp.json'), 'utf8').includes(MY_KEY))
  fs.writeFileSync(path.join(d, '.mcp.json'), body)
  const tr = releaseOfficeConnection(d, {}, { stripAllKeyed: true, isTracked: editableUnlessTracked(() => true) })
  assert.equal(tr.removed, false)
  assert.match(tr.manual[0], /tracked \.mcp\.json — remove “pixel-office” from it by hand/)
  assert.ok(noKey(tr.manual.join(' ')), 'the note never carries the key')
})

test('REGRESSION (round 5 item 8): removing the FIRST sibling keeps the next one\'s bytes', () => {
  const t = '{\n  "mcpServers": {\n    "pixel-office-alice": { "command": "s" },\n    "a": { "command": "a", "args": ["x"] },\n    "b": { "command": "b" }\n  }\n}\n'
  assert.equal((removeServerText(t, 'pixel-office-alice') as { text: string }).text, '{\n  "mcpServers": {\n    "a": { "command": "a", "args": ["x"] },\n    "b": { "command": "b" }\n  }\n}\n')
  // an only child: still valid JSON, the parent kept
  const p = parseMcpText((removeServerText('{"mcpServers":{"a":{}},"x":1}', 'a') as { text: string }).text)
  assert.ok(p.ok)
  assert.deepEqual((p as { root: any }).root, { mcpServers: {}, x: 1 })
})

test('MIGRATION: shim-path and bare-npx office entries → npx autodev-cli@latest (same args); foreign entries untouched', () => {
  const dir = fresh()
  const winShim = { command: 'C:\\Users\\u\\.autodev\\bin\\autodev.cmd', args: ['mcp-operate', dir, '--no-worker'] }
  const shim = { type: 'stdio', command: SHIM, args: ['mcp-operate', dir, '--no-socket'], env: { A: '1' } }
  const bare = { command: 'npx', args: ['-y', 'autodev-cli', 'mcp-operate', dir, '--no-worker'] }
  const bareWin = { command: 'cmd', args: ['/c', 'npx', '-y', 'autodev-cli', 'mcp-operate', dir] }
  const current = keylessOfficeEntry(dir, '--no-worker', 'linux')
  const foreign = {
    'my-db': { command: 'node', args: ['db.js'] },
    'user-autodev': { command: 'autodev', args: ['mcp-operate', dir] }, // the user's own launcher
    'keyed-shim': { command: SHIM, args: ['mcp-operate', '--key', MY_KEY, '--url', OFFICE] }, // carries a key
    'other-dir': { command: SHIM, args: ['mcp-operate', '/some/other/dir'] },
    'pinned': { command: 'npx', args: ['-y', 'autodev-cli@1.10.6', 'mcp-operate', dir] }, // the user's pin
    'http': { type: 'http', url: OFFICE, headers: { Authorization: `Bearer ${OTHER_KEY}` } },
    'current': current
  }
  for (const [n, e] of Object.entries(foreign)) assert.equal(isOutdatedOfficeEntry(e, dir), false, n)
  for (const e of [winShim, shim, bare, bareWin]) assert.equal(isOutdatedOfficeEntry(e, dir), true, JSON.stringify(e.args.slice(0, 2)))
  assert.deepEqual(upgradedOfficeEntry(shim, 'linux'), { type: 'stdio', command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', dir, '--no-socket'], env: { A: '1' } })
  assert.deepEqual(upgradedOfficeEntry(winShim, 'win32'), { command: 'cmd', args: ['/c', 'npx', '-y', 'autodev-cli@latest', 'mcp-operate', dir, '--no-worker'] })
  assert.deepEqual(upgradedOfficeEntry(bareWin, 'win32'), { command: 'cmd', args: ['/c', 'npx', '-y', 'autodev-cli@latest', 'mcp-operate', dir] })

  const servers = { 'pixel-office-a': shim, 'pixel-office-b': bare, ...foreign }
  const text = '{\n  // mine\n  "mcpServers": ' + JSON.stringify(servers, null, 2).split('\n').join('\n  ') + '\n}\n'
  fs.writeFileSync(path.join(dir, '.mcp.json'), text)
  fs.mkdirSync(path.join(dir, '.autodev'), { recursive: true })
  fs.writeFileSync(path.join(dir, OFFICE_MCP_FILE), JSON.stringify({ mcpServers: { 'pixel-office-a': winShim } }))
  // A tracked .mcp.json is not edited; our own office-mcp.json still is.
  const t = migrateOfficeEntries(dir, { isTracked: () => true, platform: 'linux' })
  assert.deepEqual(t.migrated, [`${OFFICE_MCP_FILE}:pixel-office-a`])
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), text)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, OFFICE_MCP_FILE), 'utf8')).mcpServers['pixel-office-a'].args, ['-y', 'autodev-cli@latest', 'mcp-operate', dir, '--no-worker'])
  const r = migrateOfficeEntries(dir, { isTracked: untracked, platform: 'linux' })
  assert.deepEqual(r, { migrated: ['.mcp.json:pixel-office-a', '.mcp.json:pixel-office-b'], errors: [] })
  const out = fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')
  assert.ok(out.includes('// mine'), 'comments kept')
  const j = parseMcpText(out) as any
  assert.deepEqual(j.root.mcpServers['pixel-office-a'], upgradedOfficeEntry(shim, 'linux'))
  assert.deepEqual(j.root.mcpServers['pixel-office-b'], { command: 'npx', args: ['-y', 'autodev-cli@latest', 'mcp-operate', dir, '--no-worker'] })
  for (const [n, e] of Object.entries(foreign)) assert.deepEqual(j.root.mcpServers[n], e, n)
  // Idempotent.
  assert.deepEqual(migrateOfficeEntries(dir, { isTracked: untracked, platform: 'linux' }).migrated, [])
})

test('MIGRATION in ensureCharacterConnection: the user\'s switched key-less entry in the old shim form gets the new launcher', () => {
  const dir = fresh()
  const old = { command: SHIM, args: ['mcp-operate', dir, '--no-worker'] }
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { 'my-db': USER_FILE.mcpServers['my-db'], 'mine': old } }, null, 2))
  const r = ensureCharacterConnection(dir, want(dir))
  assert.deepEqual(r, { ok: true, status: 'updated', server: 'mine' })
  assert.deepEqual(read(dir).mcpServers.mine, upgradedOfficeEntry(old))
  assert.deepEqual(read(dir).mcpServers['my-db'], USER_FILE.mcpServers['my-db'])
  assert.deepEqual(ensureCharacterConnection(dir, want(dir)), { ok: true, status: 'existing', server: 'mine' })
  // A user's own `autodev mcp-operate <dir>` entry is reused as it is.
  const u = fresh()
  const own = { command: 'autodev', args: ['mcp-operate', u] }
  fs.writeFileSync(path.join(u, '.mcp.json'), JSON.stringify({ mcpServers: { own } }))
  assert.deepEqual(ensureCharacterConnection(u, want(u)), { ok: true, status: 'existing', server: 'own' })
  assert.deepEqual(read(u).mcpServers.own, own)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
