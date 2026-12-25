// Attaching a character to a repo that commits SOME of AutoDev's files on purpose
// (a team's .autodev/SOUL.md, CONTRACTS.md, skills/*/SKILL.md) — the round-4 check
// refused ANY tracked file under .autodev/. Only AutoDev's secret / per-machine
// files (ATTACHED_PRIVATE_FILES — .autodev/settings.json & co) must be untracked
// and ignored; the rest is fine. Also: session mode reusing an existing keyed
// .mcp.json entry (http Bearer) writes NO key into .autodev/.
//   (a) a repo like the user's: tracked SOUL.md etc. + ignored settings.json → attach succeeds
//   (b) a tracked settings.json → refused (+ the one-click untrack fix)
//   (c) reuse of an http Bearer entry → no key written
// Run: `npm test`
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'att-tracked-'))
// The folder map (~/.autodev/character-folders.json) and the CLI shim live under HOME.
process.env.HOME = path.join(base, 'home')
process.env.USERPROFILE = process.env.HOME
fs.mkdirSync(process.env.HOME, { recursive: true })

const CF = await import('../src/main/characterFolders.ts')
const { keyedServerIn } = await import('../src/main/mcpJsonEdit.ts')
const { importBundled } = await import('./_bundle.mts')

after(() => { fs.rmSync(base, { recursive: true, force: true }) })

let n = 0
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}
function write(p: string, text: string): void { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text) }
function commit(repo: string): void { git(repo, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'c') }

/** A repo like the user's: it commits its team files under .autodev/ on purpose and
 *  its .gitignore has `.autodev/` (so new files there — settings.json — are ignored). */
function teamRepo(): string {
  const repo = path.join(base, `r${n++}`)
  fs.mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q')
  write(path.join(repo, 'src', 'app.js'), '1\n')
  for (const f of ['CONTRACTS.md', 'JOURNAL.md', 'SOUL.md', 'skills/filament-admin-scope/SKILL.md', 'skills/touch-floor/SKILL.md']) {
    write(path.join(repo, '.autodev', f), `# ${f}\n`)
  }
  git(repo, 'add', '-f', '.')
  write(path.join(repo, '.gitignore'), 'node_modules\n.autodev/\n')
  git(repo, 'add', '.gitignore')
  commit(repo)
  return repo
}

const TEAM = ['.autodev/CONTRACTS.md', '.autodev/JOURNAL.md', '.autodev/SOUL.md', '.autodev/skills/filament-admin-scope/SKILL.md', '.autodev/skills/touch-floor/SKILL.md']

test('private-file list mirrors the CLI (autodev-cli ATTACHED_PRIVATE_FILES) and covers the key + per-provider configs', () => {
  for (const f of ['settings.json', 'office-mcp.json', 'mcp-remote.json', 'claude-mcp.json', 'claude-settings.json', 'copilot-mcp.json', 'opencode/opencode.json', 'opencode-acp.json']) {
    assert.ok(CF.ATTACHED_PRIVATE_FILES.includes(f), f)
  }
  // Globs / folders / per-session files.
  for (const p of ['.autodev/hooks-events.jsonl', '.autodev/hooks-events-ses_123.jsonl', '.autodev/opencode/plugins/autodev-hooks.ts',
    '.autodev/current-turn.json', '.autodev/seen-deliveries.json', '.autodev/harness.lock', '.autodev/harness/tasks.json', '.autodev/warnings.json']) {
    assert.ok(CF.isAttachedPrivatePath(p), p)
  }
  for (const p of ['.autodev/SOUL.md', '.autodev/skills/x/SKILL.md', '.autodev/hooks-events/x.jsonl', '.autodev/opencode/AGENTS.md', 'settings.json']) {
    assert.ok(!CF.isAttachedPrivatePath(p), p)
  }
  assert.ok(!CF.isAttachedPrivatePath('.autodev/Settings.json'))
  assert.ok(CF.isAttachedPrivatePath('.AutoDev/Settings.JSON', true), 'case-insensitive when git/disk is')
  // Parity with the CLI source when the sibling checkout is there.
  const cli = path.resolve(import.meta.dirname, '..', '..', 'autodev-cli', 'src', 'core', 'projectGitignore.ts')
  if (fs.existsSync(cli)) {
    const m = fs.readFileSync(cli, 'utf8').match(/ATTACHED_PRIVATE_FILES: readonly string\[\] = \[([\s\S]*?)\]/)
    assert.ok(m, 'CLI list found')
    const cliList = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1])
    assert.deepEqual(cliList, [...CF.ATTACHED_PRIVATE_FILES])
  }
})

test('(a) team files tracked under .autodev/ + an ignored settings.json → confirmed; the team files are reported for the loop note', () => {
  const repo = teamRepo()
  write(path.join(repo, '.autodev', 'settings.json'), '{"serverApiKey":"agt_x"}')
  const st = CF.autodevGitStatus(repo)
  assert.equal(st.kind, 'repo')
  assert.deepEqual((st as any).privateTracked, [])
  assert.deepEqual((st as any).privateVisible, [])
  assert.deepEqual((st as any).otherTracked, TEAM)
  assert.equal(CF.gitExcludeConfirmed(repo), true)
  assert.deepEqual(CF.ensureAutodevExcluded(repo), { ok: true })
  // The anchored exclude is still added — NEW files under .autodev/ stay out of git.
  assert.match(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8'), /^\.autodev\/$/m)
  write(path.join(repo, '.autodev', 'office-mcp.json'), '{}')
  assert.equal(git(repo, 'status', '--porcelain', '-uall').trim(), '', 'git sees none of AutoDev’s new files')
})

test('(a) the same repo WITHOUT its own .gitignore line: our exclude alone confirms it', () => {
  const repo = teamRepo()
  write(path.join(repo, '.gitignore'), 'node_modules\n')
  git(repo, 'add', '.gitignore'); commit(repo)
  assert.equal(CF.gitExcludeConfirmed(repo), false, 'settings.json would be visible before the exclude')
  assert.deepEqual((CF.autodevGitStatus(repo) as any).privateVisible.includes('.autodev/settings.json'), true)
  assert.deepEqual(CF.ensureAutodevExcluded(repo), { ok: true })
})

test('(b) a TRACKED settings.json → refused, naming the file and how to untrack it; the one-click fix untracks ONLY it', () => {
  const repo = teamRepo()
  write(path.join(repo, '.autodev', 'settings.json'), '{"provider":"claude-cli"}')
  git(repo, 'add', '-f', '.autodev/settings.json'); commit(repo)
  const r = CF.ensureAutodevExcluded(repo)
  assert.ok('error' in r, JSON.stringify(r))
  assert.match(r.error, /tracks \.autodev\/settings\.json/)
  assert.match(r.hint ?? '', /git rm --cached -- \.autodev\/settings\.json/)
  assert.deepEqual(r.untrack, ['.autodev/settings.json'])
  assert.equal(CF.gitExcludeConfirmed(repo), false)

  const u = CF.untrackAutodevPrivate(repo)
  assert.deepEqual(u, { ok: true, untracked: ['.autodev/settings.json'] })
  assert.equal(fs.readFileSync(path.join(repo, '.autodev', 'settings.json'), 'utf8'), '{"provider":"claude-cli"}', 'kept on disk')
  assert.equal(git(repo, 'ls-files', '--', '.autodev/settings.json').trim(), '')
  assert.deepEqual(git(repo, 'ls-files', '--', '.autodev').trim().split('\n'), TEAM, 'team files still tracked')
  assert.equal(git(repo, 'status', '--porcelain').trim(), 'D  .autodev/settings.json', 'only that removal is staged')
  assert.equal(CF.gitExcludeConfirmed(repo), true)
})

test('(b) a tracked per-provider config (opencode/opencode.json) is refused too; a folder outside git needs nothing', () => {
  const repo = teamRepo()
  write(path.join(repo, '.autodev', 'opencode', 'opencode.json'), '{}')
  git(repo, 'add', '-f', '.autodev/opencode/opencode.json'); commit(repo)
  const r = CF.ensureAutodevExcluded(repo)
  assert.ok('error' in r && r.untrack?.[0] === '.autodev/opencode/opencode.json', JSON.stringify(r))
  const plain = path.join(base, `plain${n++}`)
  fs.mkdirSync(plain)
  assert.deepEqual(CF.autodevGitStatus(plain), { kind: 'none' })
  assert.deepEqual(CF.untrackAutodevPrivate(plain), { ok: true, untracked: [] })
})

test('(c) keyedServerIn recognises this character’s key in an http Bearer entry and in an mcp-operate --key bridge — by key, never by name', () => {
  const dir = path.join(base, `k${n++}`)
  fs.mkdirSync(dir)
  const mcp = (servers: Record<string, unknown>): void => write(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: servers }, null, 2))
  mcp({ 'pixel-office-claude-ceo-f38e3': { type: 'http', url: 'https://app.pixeloffice.org/api/office-mcp', headers: { Authorization: 'Bearer agt_CEO' } } })
  assert.equal(keyedServerIn(dir, 'agt_CEO'), 'pixel-office-claude-ceo-f38e3')
  assert.equal(keyedServerIn(dir, 'agt_OTHER'), null)
  mcp({ mine: { type: 'http', url: 'https://x/api/office-mcp', headers: { authorization: 'bearer agt_CEO' } } })
  assert.equal(keyedServerIn(dir, 'agt_CEO'), 'mine', 'header case does not matter')
  mcp({ 'pixel-office': { command: 'npx', args: ['-y', 'autodev-cli', 'mcp-operate', '--key', 'agt_CEO', '--url', 'https://x'] } })
  assert.equal(keyedServerIn(dir, 'agt_CEO'), 'pixel-office')
  mcp({ 'pixel-office-claude-ceo-f38e3': { command: '/home/u/.autodev/bin/autodev', args: ['mcp-operate', dir] } })
  assert.equal(keyedServerIn(dir, 'agt_CEO'), null, 'a key-less entry named like ours is not proof')
  write(path.join(dir, '.mcp.json'), '{not json')
  assert.equal(keyedServerIn(dir, 'agt_CEO'), null)
})

// ── end to end through PixelOfficeClient.bindWorkspaceToOffice (fake office) ──────

const KEY = 'agt_MgTESTKEY0123456789'
const server = http.createServer((req, res) => {
  const send = (status: number, body: unknown): void => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
  const p = new URL(req.url ?? '/', 'http://x').pathname
  if (req.method === 'GET' && p === '/api/offices/microweber-devs/agents') return send(200, { success: true, data: [{ id: '7', slug: 'claude-ceo-f38e3', name: 'Claude CEO' }] })
  if (req.method === 'GET' && p === '/api/offices/microweber-devs/agents/7/credentials') return send(200, { success: true, data: { apiKey: KEY, slug: 'claude-ceo-f38e3' } })
  send(404, { message: 'Not Found' })
})
let BASE = ''
before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  BASE = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(() => { server.close() })
async function client(): Promise<any> {
  const { PixelOfficeClient } = await importBundled('src/main/pixelOffice.ts')
  const c = new PixelOfficeClient()
  ;(c as any).base = BASE
  ;(c as any)._authed = true
  return c
}
const AGENT = { id: '7', slug: 'claude-ceo-f38e3', name: 'Claude CEO' }

test('(a) end to end: loop mode in the team repo binds (key only in the ignored settings.json; git sees nothing new)', async () => {
  const repo = teamRepo()
  CF.setCharacterFolder('microweber-devs', AGENT, repo, { mode: 'loop' })
  const c = await client()
  const r = await c.bindWorkspaceToOffice(repo, 'microweber-devs', AGENT, false)
  assert.ok(r.ok, JSON.stringify(r))
  const s = JSON.parse(fs.readFileSync(path.join(repo, '.autodev', 'settings.json'), 'utf8'))
  assert.equal(s.serverApiKey, KEY)
  assert.equal(s.attachedFolder, true)
  assert.equal(r.connection?.status, 'added', JSON.stringify(r.connection))
  // .mcp.json is untracked here, so a key-less entry was added — git shows only that.
  assert.deepEqual(git(repo, 'status', '--porcelain', '-uall').trim().split('\n'), ['?? .mcp.json'])
  assert.ok(!fs.readFileSync(path.join(repo, '.mcp.json'), 'utf8').includes(KEY), 'no key in .mcp.json')
})

test('(c) end to end: session mode + the user’s http Bearer entry → reused, NO key written, even though settings.json is tracked', async () => {
  const repo = teamRepo()
  write(path.join(repo, '.autodev', 'settings.json'), '{"team":"shared"}')
  git(repo, 'add', '-f', '.autodev/settings.json'); commit(repo)
  const mcpText = JSON.stringify({ mcpServers: {
    syntheticmem: { type: 'http', url: 'https://syntheticmem.com/api/mcp', headers: { Authorization: 'Bearer agt_other' } },
    'pixel-office-claude-ceo-f38e3': { type: 'http', url: 'https://app.pixeloffice.org/api/office-mcp', headers: { Authorization: `Bearer ${KEY}` } }
  } }, null, 2)
  write(path.join(repo, '.mcp.json'), mcpText)
  assert.ok('error' in CF.ensureAutodevExcluded(repo), 'a loop would be refused here')

  CF.setCharacterFolder('microweber-devs', AGENT, repo, { mode: 'session' })
  const c = await client()
  assert.equal(await c.keyedSessionEntry(repo, 'microweber-devs', '7'), 'pixel-office-claude-ceo-f38e3')
  const r = await c.bindWorkspaceToOffice(repo, 'microweber-devs', AGENT, false)
  assert.ok(r.ok, JSON.stringify(r))
  assert.deepEqual(r.connection, { ok: true, status: 'existing', server: 'pixel-office-claude-ceo-f38e3' })
  assert.equal(fs.readFileSync(path.join(repo, '.autodev', 'settings.json'), 'utf8'), '{"team":"shared"}', 'tracked settings.json untouched — no key')
  assert.equal(fs.existsSync(path.join(repo, '.autodev', 'office-mcp.json')), false)
  assert.equal(fs.readFileSync(path.join(repo, '.mcp.json'), 'utf8'), mcpText, 'the user’s .mcp.json untouched')
  assert.equal(git(repo, 'status', '--porcelain', '-uall').trim(), '?? .mcp.json', 'nothing else changed in the repo')
  const e = CF.characterFolderFor('microweber-devs', '7', '')
  assert.equal(e?.mcpServer, 'pixel-office-claude-ceo-f38e3')
  assert.equal(e?.mcpAdded, false, 'the user’s entry — a detach never removes it')
})

test('(c) session reuse with an IGNORED settings.json drops a key an older bind left there', async () => {
  const repo = teamRepo()
  write(path.join(repo, '.autodev', 'settings.json'), JSON.stringify({ provider: 'claude-cli', serverApiKey: KEY, wsUrl: `wss://x/ws?token=${KEY}&endpoint=e` }))
  write(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { ceo: { type: 'http', url: 'https://x/api/office-mcp', headers: { Authorization: `Bearer ${KEY}` } } } }))
  CF.setCharacterFolder('microweber-devs', AGENT, repo, { mode: 'session' })
  const r = await (await client()).bindWorkspaceToOffice(repo, 'microweber-devs', AGENT, false)
  assert.ok(r.ok, JSON.stringify(r))
  const s = JSON.parse(fs.readFileSync(path.join(repo, '.autodev', 'settings.json'), 'utf8'))
  assert.deepEqual(s, { provider: 'claude-cli' })
})

test('(b) end to end: loop mode with a tracked settings.json is refused and nothing is written', async () => {
  const repo = teamRepo()
  write(path.join(repo, '.autodev', 'settings.json'), '{"team":"shared"}')
  git(repo, 'add', '-f', '.autodev/settings.json'); commit(repo)
  CF.setCharacterFolder('microweber-devs', AGENT, repo, { mode: 'loop' })
  const r = await (await client()).bindWorkspaceToOffice(repo, 'microweber-devs', AGENT, false)
  assert.ok('error' in r && /tracks \.autodev\/settings\.json/.test(r.error), JSON.stringify(r))
  assert.equal(fs.readFileSync(path.join(repo, '.autodev', 'settings.json'), 'utf8'), '{"team":"shared"}')
  assert.equal(git(repo, 'status', '--porcelain', '-uall').trim(), '')
})

test('detach never edits or deletes a file git tracks under .autodev/ (a team’s settings.json / a committed generated file)', async () => {
  const { releaseOfficeConnection } = await import('../src/main/mcpJsonEdit.ts')
  const repo = teamRepo()
  write(path.join(repo, '.autodev', 'settings.json'), '{"team":"shared","webhookSlug":"x"}')
  write(path.join(repo, '.autodev', 'SKILLS.md'), '# team skills\n')
  git(repo, 'add', '-f', '.autodev/settings.json', '.autodev/SKILLS.md'); commit(repo)
  write(path.join(repo, '.autodev', 'office-mcp.json'), '{}') // ours, untracked
  const r = releaseOfficeConnection(repo, { mcpServer: 'ceo', mcpAdded: false })
  assert.deepEqual(r.errors, [])
  assert.equal(fs.readFileSync(path.join(repo, '.autodev', 'settings.json'), 'utf8'), '{"team":"shared","webhookSlug":"x"}')
  assert.equal(fs.readFileSync(path.join(repo, '.autodev', 'SKILLS.md'), 'utf8'), '# team skills\n')
  assert.equal(fs.existsSync(path.join(repo, '.autodev', 'office-mcp.json')), false, 'our untracked file is removed')
  assert.equal(git(repo, 'status', '--porcelain').trim(), '')
})

test('review fix: a case-insensitive repo (core.ignorecase=true) can’t slip a tracked .autodev/Settings.json past the check', () => {
  const repo = teamRepo()
  git(repo, 'config', 'core.ignorecase', 'true')
  write(path.join(repo, '.autodev', 'Settings.json'), '{}')
  git(repo, '-c', 'core.ignorecase=true', 'add', '-f', '.autodev/Settings.json'); commit(repo)
  assert.equal(CF.gitIgnoresCase(repo, 'linux'), true)
  const st = CF.autodevGitStatus(repo) as any
  assert.deepEqual(st.privateTracked, ['.autodev/Settings.json'])
  const r = CF.ensureAutodevExcluded(repo)
  assert.ok('error' in r && r.untrack?.[0] === '.autodev/Settings.json', JSON.stringify(r))
  assert.deepEqual(CF.untrackAutodevPrivate(repo), { ok: true, untracked: ['.autodev/Settings.json'] })
  assert.equal(CF.gitExcludeConfirmed(repo), true)
  assert.equal(CF.gitIgnoresCase(repo, 'darwin'), true)
  assert.equal(CF.gitIgnoresCase(teamRepo(), 'linux'), false)
})

test('review fix: tracked per-session hook logs / opencode plugins are private; a .gitignore that un-ignores .autodev/ is predicted (and refused) before saving', () => {
  const repo = teamRepo()
  write(path.join(repo, '.autodev', 'hooks-events-ses_1.jsonl'), '{}\n')
  write(path.join(repo, '.autodev', 'opencode', 'plugins', 'autodev-hooks.ts'), '//')
  git(repo, 'add', '-f', '.autodev/hooks-events-ses_1.jsonl', '.autodev/opencode/plugins/autodev-hooks.ts'); commit(repo)
  assert.deepEqual((CF.autodevGitStatus(repo) as any).privateTracked, ['.autodev/hooks-events-ses_1.jsonl', '.autodev/opencode/plugins/autodev-hooks.ts'])

  const fresh = teamRepo()
  write(path.join(fresh, '.gitignore'), 'node_modules\n')
  git(fresh, 'add', '.gitignore'); commit(fresh)
  const before = CF.autodevGitStatus(fresh) as any
  assert.ok(before.privateVisible.length > 0, 'visible before the exclude')
  assert.deepEqual(before.privateVisibleAfterExclude, [], 'but our exclude will hide them — the save succeeds')
  assert.equal(fs.existsSync(path.join(fresh, '.git', 'info', 'exclude')) && /\.autodev/.test(fs.readFileSync(path.join(fresh, '.git', 'info', 'exclude'), 'utf8')), false, 'prediction wrote nothing')

  const neg = teamRepo()
  write(path.join(neg, '.gitignore'), '!.autodev/\n')
  git(neg, 'add', '.gitignore'); commit(neg)
  const st = CF.autodevGitStatus(neg) as any
  assert.ok(st.privateVisibleAfterExclude.includes('.autodev/settings.json'), JSON.stringify(st))
  assert.ok('error' in CF.ensureAutodevExcluded(neg), 'save-time refusal matches the prediction')
})

test('review fix: session reuse strips a stale key from an UNTRACKED settings.json even when git doesn’t ignore it; a TRACKED one is left alone with a rotate note', async () => {
  const repo = teamRepo()
  write(path.join(repo, '.gitignore'), 'node_modules\n') // .autodev/ not ignored by the repo
  git(repo, 'add', '.gitignore'); commit(repo)
  write(path.join(repo, '.autodev', 'settings.json'), JSON.stringify({ provider: 'claude-cli', serverApiKey: KEY, wsUrl: `wss://x/ws?token=${KEY}` }))
  write(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { ceo: { type: 'http', url: 'https://x/api/office-mcp', headers: { Authorization: `Bearer ${KEY}` } } } }))
  CF.setCharacterFolder('microweber-devs', AGENT, repo, { mode: 'session' })
  const r = await (await client()).bindWorkspaceToOffice(repo, 'microweber-devs', AGENT, false)
  assert.ok(r.ok && !r.connection.reason, JSON.stringify(r))
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, '.autodev', 'settings.json'), 'utf8')), { provider: 'claude-cli' })

  const t = teamRepo()
  const body = JSON.stringify({ serverApiKey: KEY })
  write(path.join(t, '.autodev', 'settings.json'), body)
  git(t, 'add', '-f', '.autodev/settings.json'); commit(t)
  write(path.join(t, '.mcp.json'), JSON.stringify({ mcpServers: { ceo: { type: 'http', url: 'https://x/api/office-mcp', headers: { Authorization: `Bearer ${KEY}` } } } }))
  CF.setCharacterFolder('microweber-devs', AGENT, t, { mode: 'session' })
  const rt = await (await client()).bindWorkspaceToOffice(t, 'microweber-devs', AGENT, false)
  assert.ok(rt.ok, JSON.stringify(rt))
  assert.match(rt.connection.reason ?? '', /tracks \.autodev\/settings\.json .*rotate Claude CEO’s key/)
  assert.ok(!String(rt.connection.reason).includes(KEY), 'the note never carries the key')
  assert.equal(fs.readFileSync(path.join(t, '.autodev', 'settings.json'), 'utf8'), body, 'tracked file never edited')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
