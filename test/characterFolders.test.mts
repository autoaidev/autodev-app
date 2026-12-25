// characterFolders — "this office character works in an existing folder of yours".
//
// Locks: the shared map file (~/.autodev/character-folders.json) resolves EXACTLY
// like the CLI's `autodev office` (PARITY vectors duplicated byte-for-byte in
// autodev-cli/test/characterFolders.smoke.mjs), the path key mirrors
// workspaceRoot.pathKey (posix + Windows), set/clear/office-clear keep the folder
// and remember it as the user's (`released`), and the NEVER-DELETE rules: an
// attached (or once-attached) folder — or one containing it — is refused by every
// destructive path; a workspace-root move and the logout purge never touch it.
// Also: the attach validation (drive root / home / settings / AutoDev's own
// folders / symlink smuggling / file / missing), and git exclude (never .gitignore).
// Run: npm test
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  readCharacterFolders, characterFolderEntry, characterFolderFor, setCharacterFolder, clearCharacterFolder, clearOfficeFolders,
  attachedForOffice, attachedOwnerOf, deleteBlockedReason, isProtectedFolder, protectedFolders, folderKey,
  gitExcludeFile, ensureGitExclude, isGitRepo, gitIgnoreModeFor, characterFoldersPath, ATTACHED_EXCLUDE_ENTRIES, characterFoldersState,
  gitRepoOf, gitExcludeConfirmed, ensureAutodevExcluded, isSessionOperated, runsAttached, attachedModeUnknown
} from '../src/main/characterFolders.ts'
import { pathKey, attachFolderReason, validateAttachFolder, configureWorkspaceRoots, logoutPlan, ensureAgentDir } from '../src/main/workspaceRoot.ts'
import { moveOffice } from '../src/main/workspaceMove.ts'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'charfolders-'))
after(() => {
  configureWorkspaceRoots({ custom: null, legacy: [], defaultRoot: null, sensitiveDirs: [] })
  fs.rmSync(base, { recursive: true, force: true })
})
beforeEach(() => configureWorkspaceRoots({ custom: null, legacy: [], defaultRoot: null, sensitiveDirs: [] }))
let n = 0
function fresh(): string { const d = path.join(base, `c${n++}`); fs.mkdirSync(d, { recursive: true }); return d }
/** A user's project: a git repo with their own files. */
function project(dir: string): string {
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules\n')
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'console.log(1)\n')
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# mine\n')
  return dir
}
/** Path → content fingerprint (lstat, never follows). */
function snap(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      const st = fs.lstatSync(p)
      const rel = path.relative(dir, p)
      if (st.isSymbolicLink()) out[rel] = `L:${fs.readlinkSync(p)}`
      else if (st.isDirectory()) { out[rel] = 'D'; walk(p) } else out[rel] = `F:${fs.readFileSync(p, 'base64')}`
    }
  }
  walk(dir)
  return out
}

// ── PARITY VECTORS (keep in sync with autodev-cli/test/characterFolders.smoke.mjs) ──
const PARITY_FILE = {
  version: 1,
  offices: {
    'my-office': {
      '101': { path: '/home/u/code', slug: 'backend-dev-1a2b3', name: 'Backend', gitExclude: true },
      '102': { path: 'relative/dir', slug: 'bad-rel' },
      '103': { path: '/home/u/other/', slug: 'Front-End' },
    },
    'Mixed-Case': {
      '7': { path: '/srv/proj', slug: 'ops' },
    },
    'broken': 'not-an-object',
  },
}
const PARITY: Array<[string, string, string, string | null]> = [
  // [officeSlug, agentId, agentSlug, expected path | null]
  ['my-office', '101', 'whatever', '/home/u/code'],
  ['MY-OFFICE', '101', '', '/home/u/code'],
  ['my-office', '', 'backend-dev-1a2b3', '/home/u/code'],
  ['my-office', '', 'BACKEND-DEV-1A2B3', '/home/u/code'],
  ['my-office', '999', 'backend-dev-1a2b3', null],
  ['my-office', '102', 'bad-rel', null],
  ['my-office', '103', '', '/home/u/other'],
  ['my-office', '', 'front-end', '/home/u/other'],
  ['mixed-case', '7', 'ops', '/srv/proj'],
  ['other-office', '101', 'backend-dev-1a2b3', null],
  ['broken', '1', 'x', null],
  ['', '101', '', null],
]

test('parity vectors: app resolves exactly like the CLI', () => {
  const file = path.join(fresh(), 'character-folders.json')
  fs.writeFileSync(file, JSON.stringify(PARITY_FILE))
  const data = readCharacterFolders(file)
  for (const [office, id, slug, want] of PARITY) {
    assert.equal(characterFolderEntry(data, office, id, slug, path.posix)?.path ?? null, want, `${office}/${id}/${slug}`)
  }
})

test('exclude list is the CLI\'s (autodev-cli ATTACHED_EXCLUDE_ENTRIES): only .autodev/ — the user\'s own untracked files stay visible', () => {
  assert.deepEqual([...ATTACHED_EXCLUDE_ENTRIES], ['.autodev/'])
  assert.equal(characterFoldersPath('/home/u'), path.join('/home/u', '.autodev', 'character-folders.json'))
})

test('folderKey mirrors workspaceRoot.pathKey (posix + Windows drive letters / long paths)', () => {
  for (const p of ['/a/b/', '/a//b', '/', '/a/./b/..']) assert.equal(folderKey(p, path.posix), pathKey(p, path.posix), p)
  for (const p of ['C:\\Code\\App\\', 'c:\\code\\app', 'D:\\', '\\\\?\\C:\\Code\\App', '\\\\server\\share\\x\\']) {
    assert.equal(folderKey(p, path.win32), pathKey(p, path.win32), p)
  }
  assert.equal(folderKey('C:\\Code\\App\\', path.win32), folderKey('c:\\code\\app', path.win32))
})

test('set / lookup / change / clear: by id, slug only without id; old folders remembered as the user\'s', () => {
  const d = fresh()
  const file = path.join(d, 'cf.json')
  const a = project(path.join(d, 'a'))
  const b = project(path.join(d, 'b'))
  setCharacterFolder('Team', { id: '42', slug: 'dev-1', name: 'Dev' }, a, {}, file)
  assert.equal(characterFolderFor('team', '42', 'x', file)?.path, a)
  assert.equal(characterFolderFor('team', '', 'dev-1', file)?.path, a)
  assert.equal(characterFolderFor('team', '43', 'dev-1', file), null, 'a slug hit under another id is another character')
  assert.equal(characterFolderFor('team', '42', '', file)?.gitExclude, true, 'git exclude defaults ON')
  assert.equal(attachedOwnerOf(a + path.sep, file)?.agentId, '42')
  assert.equal(attachedForOffice('TEAM', file).length, 1)
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600')

  setCharacterFolder('team', { id: '42', slug: 'dev-1' }, b, { gitExclude: false }, file)
  assert.equal(characterFolderFor('team', '42', '', file)?.path, b)
  assert.ok(isProtectedFolder(a, file), 'the previous folder stays protected after a change')
  assert.equal(clearCharacterFolder('team', '42', file)?.path, b)
  assert.equal(characterFolderFor('team', '42', '', file), null)
  assert.ok(isProtectedFolder(b, file), 'and after a reset to the default folder')
  assert.equal(clearCharacterFolder('team', '42', file), null)
  // The folders themselves were never touched.
  for (const p of [a, b]) assert.equal(fs.readFileSync(path.join(p, 'src', 'app.js'), 'utf8'), 'console.log(1)\n')
})

test('clearOfficeFolders drops one office\'s mappings only; folders untouched + protected', () => {
  const d = fresh()
  const file = path.join(d, 'cf.json')
  const a = project(path.join(d, 'a'))
  const c = project(path.join(d, 'c'))
  setCharacterFolder('o1', { id: '1' }, a, {}, file)
  setCharacterFolder('o2', { id: '2' }, c, {}, file)
  const before = snap(a)
  assert.equal(clearOfficeFolders('O1', file).length, 1)
  assert.equal(characterFolderFor('o1', '1', '', file), null)
  assert.equal(characterFolderFor('o2', '2', '', file)?.path, c)
  assert.deepEqual(snap(a), before)
  assert.deepEqual(protectedFolders(file).sort(), [a, c].sort())
})

test('NEVER DELETE: the attached folder, anything inside it, a folder containing it, and a once-attached one are refused; unrelated is not', () => {
  const d = fresh()
  const file = path.join(d, 'cf.json')
  const a = project(path.join(d, 'work', 'a'))
  setCharacterFolder('o', { id: '1' }, a, {}, file)
  assert.match(deleteBlockedReason(a, null, file) ?? '', /never deletes it/)
  assert.match(deleteBlockedReason(a + '/', null, file) ?? '', /never deletes it/)
  assert.match(deleteBlockedReason(path.join(d, 'work'), null, file) ?? '', /contains/)
  assert.match(deleteBlockedReason(d, null, file) ?? '', /contains/)
  assert.match(deleteBlockedReason(path.join(a, 'src'), null, file) ?? '', /inside/)
  assert.equal(deleteBlockedReason(path.join(d, 'elsewhere'), null, file), null)
  clearCharacterFolder('o', '1', file)
  assert.match(deleteBlockedReason(a, null, file) ?? '', /never deletes it/, 'still the user\'s after the mapping is dropped')
  // Windows: case-insensitive.
  assert.ok(deleteBlockedReason('c:\\code\\APP', ['C:\\Code\\App'], file, path.win32))
  assert.ok(deleteBlockedReason('C:\\Code', ['C:\\Code\\App'], file, path.win32))
})

test('NEVER MOVE: a workspace-root move (rename + copy paths) leaves an attached folder and the map untouched', async () => {
  for (const forceCopy of [false, true]) {
    const d = fresh()
    const file = path.join(d, 'home', '.autodev', 'character-folders.json')
    const proj = project(path.join(d, 'my-project'))
    const r1 = path.join(d, 'root1')
    const r2 = path.join(d, 'root2')
    fs.mkdirSync(r2, { recursive: true })
    // The office keeps a default character folder AND has one attached outside it.
    const off = path.join(r1, 'office')
    fs.mkdirSync(path.join(off, 'a1', '.autodev'), { recursive: true })
    fs.writeFileSync(path.join(off, 'a1', 'TODO.md'), '- [ ] x\n')
    // Even a stray link from the office into the user's folder is never followed.
    fs.symlinkSync(proj, path.join(off, 'a1', 'link-to-project'))
    setCharacterFolder('office', { id: '7', slug: 'a2' }, proj, {}, file)
    const projBefore = snap(proj)
    const mapBefore = fs.readFileSync(file, 'utf8')
    const r = await moveOffice({ slug: 'office', srcDir: off, newRoot: r2, forceCopy })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.deepEqual(snap(proj), projBefore, `project untouched (forceCopy=${forceCopy})`)
    assert.equal(fs.readFileSync(file, 'utf8'), mapBefore, 'map not rewritten by a move')
    assert.equal(characterFolderFor('office', '7', '', file)?.path, proj)
    assert.equal(fs.readlinkSync(path.join(r2, 'office', 'a1', 'link-to-project')), proj)
  }
})

test('NEVER PURGE: sign-out clean-up plans never include an attached folder', () => {
  const d = fresh()
  const def = path.join(d, 'def')
  configureWorkspaceRoots({ custom: null, legacy: [], defaultRoot: def })
  assert.ok('ok' in ensureAgentDir('office', 'a1'))
  const proj = project(path.join(d, 'my-project'))
  const plan = logoutPlan()
  assert.ok(plan.purge.length >= 1)
  for (const p of [...plan.purge, ...plan.deprovision]) {
    assert.equal(deleteBlockedReason(p, [proj]), null, `${p} would touch the attached folder`)
  }
})

test('attachFolderReason: drive root, home, settings folders, AutoDev\'s own folders → refused; a project → fine', () => {
  const ctx = { home: '/home/u', sensitive: ['/home/u/.autodev', '/home/u/.claude'], knownRoots: ['/home/u/.autodev-app/offices', '/data/AutoDev'] }
  const P = path.posix
  assert.equal(attachFolderReason('/home/u/code/app', ctx, P), null)
  assert.equal(attachFolderReason('/srv/repo', ctx, P), null)
  assert.match(attachFolderReason('/', ctx, P)!.error, /top of a drive/)
  assert.match(attachFolderReason('/home/u', ctx, P)!.error, /whole home folder/)
  assert.match(attachFolderReason('/home/u/', ctx, P)!.error, /whole home folder/)
  assert.match(attachFolderReason('/home', ctx, P)!.error, /contains your home/)
  assert.match(attachFolderReason('/home/u/.claude/projects', ctx, P)!.error, /settings/)
  assert.match(attachFolderReason('/data/AutoDev/office/a1', ctx, P)!.error, /AutoDev’s own workspace/)
  assert.match(attachFolderReason('/data', ctx, P)!.error, /contains AutoDev’s workspace/)
  assert.match(attachFolderReason('relative/x', ctx, P)!.error, /full folder path/)
  assert.match(attachFolderReason('', ctx, P)!.error, /Pick a folder/)
  const W = path.win32
  const wctx = { home: 'C:\\Users\\u', sensitive: [], knownRoots: ['D:\\AutoDev'] }
  assert.match(attachFolderReason('D:\\', wctx, W)!.error, /top of a drive/)
  assert.match(attachFolderReason('c:\\users\\U', wctx, W)!.error, /whole home folder/)
  assert.match(attachFolderReason('d:\\autodev\\o\\a', wctx, W)!.error, /AutoDev’s own/)
  assert.equal(attachFolderReason('C:\\Users\\u\\code\\app', wctx, W), null)
})

test('validateAttachFolder: exists, is a dir, symlinks checked on their real path; nothing is written', () => {
  const d = fresh()
  const home = path.join(d, 'home')
  const proj = project(path.join(home, 'code', 'app'))
  const ctx = { home, sensitive: [path.join(home, '.autodev')], knownRoots: [path.join(home, '.autodev-app', 'offices')] }
  const before = snap(proj)
  assert.deepEqual(validateAttachFolder(proj, ctx), { ok: true, path: proj })
  assert.deepEqual(snap(proj), before, 'the check writes nothing')
  assert.match((validateAttachFolder(path.join(home, 'nope'), ctx) as { error: string }).error, /doesn’t exist/)
  fs.writeFileSync(path.join(home, 'file.txt'), 'x')
  assert.match((validateAttachFolder(path.join(home, 'file.txt'), ctx) as { error: string }).error, /file, not a folder/)
  fs.symlinkSync(home, path.join(d, 'sneaky'))
  assert.match((validateAttachFolder(path.join(d, 'sneaky'), ctx) as { error: string }).error, /whole home folder/)
})

const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' })
function repoWith(dir: string): string {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q')
  return dir
}

test('git exclude: real repo + linked worktree, idempotent, never .gitignore; non-repo untouched; CLI mode mapping', () => {
  const d = fresh()
  const proj = repoWith(path.join(d, 'p'))
  fs.writeFileSync(path.join(proj, '.gitignore'), 'node_modules\n')
  fs.mkdirSync(path.join(proj, '.git', 'info'), { recursive: true })
  fs.writeFileSync(path.join(proj, '.git', 'info', 'exclude'), '# mine\n*.log')
  assert.ok(isGitRepo(proj))
  assert.deepEqual(ensureGitExclude(proj), ['.autodev/'])
  assert.deepEqual(ensureGitExclude(proj), [])
  assert.ok(fs.readFileSync(path.join(proj, '.git', 'info', 'exclude'), 'utf8').startsWith('# mine\n*.log\n.autodev/\n'))
  assert.equal(fs.readFileSync(path.join(proj, '.gitignore'), 'utf8'), 'node_modules\n')
  assert.ok(gitExcludeConfirmed(proj))

  fs.writeFileSync(path.join(proj, 'f.txt'), 'x')
  git(proj, 'add', '.'); git(proj, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'i')
  const wt = path.join(d, 'wt')
  git(proj, 'worktree', 'add', '-q', wt)
  assert.equal(gitExcludeFile(wt), fs.realpathSync(path.join(proj, '.git', 'info', 'exclude')))

  const plain = path.join(d, 'plain')
  fs.mkdirSync(plain)
  assert.equal(isGitRepo(plain), false)
  assert.deepEqual(ensureGitExclude(plain), [])
  assert.deepEqual(fs.readdirSync(plain), [])
  assert.ok(gitExcludeConfirmed(plain), 'outside git: nothing to hide')

  assert.equal(gitIgnoreModeFor({ gitExclude: true }), 'exclude')
  assert.equal(gitIgnoreModeFor({}), 'exclude')
  assert.equal(gitIgnoreModeFor({ gitExclude: false }), 'off')
})

test('REGRESSION (review A / blocker 2): a package folder INSIDE a parent repo — anchored exclude in the parent\'s info/exclude, confirmed by git', () => {
  const d = fresh()
  const repo = repoWith(path.join(d, 'mono'))
  const sub = path.join(repo, 'packages', 'app')
  fs.mkdirSync(sub, { recursive: true })
  fs.writeFileSync(path.join(sub, 'index.js'), '1')
  git(repo, 'add', '.'); git(repo, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'i')
  const g = gitRepoOf(sub)
  assert.equal(g.kind, 'repo')
  assert.equal((g as { prefix: string }).prefix, 'packages/app/')
  assert.equal(gitExcludeConfirmed(sub), false, 'not yet ignored')
  assert.deepEqual(ensureAutodevExcluded(sub), { ok: true })
  assert.ok(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8').includes('/packages/app/.autodev/'))
  fs.mkdirSync(path.join(sub, '.autodev'))
  fs.writeFileSync(path.join(sub, '.autodev', 'settings.json'), '{"serverApiKey":"k_test_x"}')
  assert.equal(git(repo, 'status', '--porcelain', '-uall').trim(), '', 'git sees nothing of .autodev/')
  // A sibling package's own .autodev/ is NOT hidden by our anchored line.
  fs.mkdirSync(path.join(repo, 'packages', 'other', '.autodev'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'packages', 'other', '.autodev', 'x'), '1')
  assert.ok(git(repo, 'status', '--porcelain', '-uall').includes('packages/other/.autodev/x'))
})

test('fail closed: a .git git can\'t read → unknown → attach refuses', () => {
  const d = fresh()
  fs.mkdirSync(path.join(d, 'broken', '.git'), { recursive: true }) // not a real repo
  const g = gitRepoOf(path.join(d, 'broken'))
  assert.equal(g.kind, 'unknown')
  assert.equal(gitExcludeConfirmed(path.join(d, 'broken')), false)
  assert.ok('error' in ensureAutodevExcluded(path.join(d, 'broken')))
})

test('mapping keeps who runs the character: mode session|loop + connectSessions (defaults loop / true), kept on same-folder re-save', () => {
  const d = fresh()
  const file = path.join(d, 'cf.json')
  const p = fresh()
  setCharacterFolder('o', { id: '1' }, p, {}, file)
  assert.equal(characterFolderFor('o', '1', '', file)?.mode, 'loop')
  assert.equal(characterFolderFor('o', '1', '', file)?.connectSessions, true)
  setCharacterFolder('o', { id: '1' }, p, { mode: 'session', connectSessions: false }, file)
  assert.ok(isSessionOperated(characterFolderFor('o', '1', '', file)))
  setCharacterFolder('o', { id: '1' }, p, { gitExclude: false }, file)
  assert.equal(characterFolderFor('o', '1', '', file)?.mode, 'session')
  assert.equal(characterFolderFor('o', '1', '', file)?.connectSessions, false)
})

test('validateAttachFolder: a folder inside a SYMLINKED AutoDev root is refused (roots compared by real path)', () => {
  const d = fresh()
  const realRoot = path.join(d, 'real-root')
  fs.mkdirSync(path.join(realRoot, 'office', 'a1'), { recursive: true })
  const linkRoot = path.join(d, 'link-root')
  fs.symlinkSync(realRoot, linkRoot)
  const r = validateAttachFolder(path.join(realRoot, 'office', 'a1'), { home: path.join(d, 'home'), sensitive: [], knownRoots: [linkRoot] })
  assert.ok(!r.ok && /AutoDev’s own workspace/.test(r.error), JSON.stringify(r))
})

test('malformed / missing map file → no attachments, never throws', () => {
  const d = fresh()
  assert.deepEqual(readCharacterFolders(path.join(d, 'none.json')).offices, {})
  const bad = path.join(d, 'bad.json')
  fs.writeFileSync(bad, '{nope')
  assert.equal(characterFolderFor('o', '1', '', bad), null)
  // A corrupt map proves nothing: destructive ops are refused, the file is backed
  // up and never overwritten (so its `released` list survives).
  assert.equal(characterFoldersState(bad), 'corrupt')
  assert.match(deleteBlockedReason('/anything', null, bad) ?? '', /can’t read its list/)
  assert.equal(isProtectedFolder('/anything', bad), true)
  assert.throws(() => setCharacterFolder('o', { id: '1' }, d, {}, bad), /can’t read its list/)
  assert.equal(fs.readFileSync(bad, 'utf8'), '{nope')
  assert.ok(fs.readdirSync(d).some((f) => f.startsWith('bad.json.corrupt-')), 'backed up')
  assert.equal(characterFoldersState(path.join(d, 'none.json')), 'missing')
  assert.equal(deleteBlockedReason('/anything', null, path.join(d, 'none.json')), null)
})

test('REGRESSION (round 4 t1 / item 2): a TRACKED .autodev/ fails the ignored check (check-ignore --no-index alone said yes)', () => {
  const d = fresh()
  const repo = repoWith(path.join(d, 'r'))
  fs.mkdirSync(path.join(repo, '.autodev'))
  fs.writeFileSync(path.join(repo, '.autodev', 'settings.json'), '{}')
  git(repo, 'add', '.autodev')
  git(repo, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'i')
  const r = ensureAutodevExcluded(repo)
  assert.ok('error' in r && /tracks \.autodev\/settings\.json/.test(r.error), JSON.stringify(r))
  assert.equal(gitExcludeConfirmed(repo), false)
})

test('REGRESSION (round 4 t4 / item 4): a corrupt map protects every folder from DELETION but never makes a normal workspace run ATTACHED', () => {
  const d = fresh()
  const bad = path.join(d, 'cf.json')
  fs.writeFileSync(bad, '{broken')
  const normal = path.join(d, 'some', 'normal', 'ws')
  fs.mkdirSync(path.join(normal, '.autodev'), { recursive: true })
  fs.writeFileSync(path.join(normal, '.autodev', 'settings.json'), JSON.stringify({ provider: 'claude-cli' }))
  assert.equal(isProtectedFolder(normal, bad), true, 'deletion fails closed')
  assert.equal(runsAttached(normal, bad), false, 'mode is never guessed')
  // …but the folder's own settings still decide, and a readable map positively matches.
  fs.writeFileSync(path.join(normal, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true }))
  assert.equal(runsAttached(normal, bad), true)
  const good = path.join(d, 'good.json')
  const proj = fresh()
  setCharacterFolder('o', { id: '1' }, proj, {}, good)
  assert.equal(runsAttached(proj, good), true)
  clearCharacterFolder('o', '1', good)
  assert.equal(runsAttached(proj, good), true, 'a released folder still runs attached')
  assert.equal(runsAttached(fresh(), good), false)
})

test('REGRESSION (round 5 item 7): a corrupt map + a folder that can\'t be classified → the start is refused; AutoDev-root folders and self-declared attached folders still start', () => {
  const d = fresh()
  const bad = path.join(d, 'cf.json')
  fs.writeFileSync(bad, '{broken')
  const root = path.join(d, 'root')
  const inRoot = path.join(root, 'office', 'a1')
  fs.mkdirSync(inRoot, { recursive: true })
  const userRepo = path.join(d, 'repo')
  fs.mkdirSync(path.join(userRepo, '.autodev'), { recursive: true })
  assert.equal(attachedModeUnknown(userRepo, [root], bad), true, 'outside AutoDev roots: unknown → refuse')
  assert.equal(attachedModeUnknown(inRoot, [root], bad), false, 'inside an AutoDev root: never a user folder')
  fs.writeFileSync(path.join(userRepo, '.autodev', 'settings.json'), JSON.stringify({ attachedFolder: true }))
  assert.equal(attachedModeUnknown(userRepo, [root], bad), false, 'its own settings say attached → starts attached')
  const good = path.join(d, 'good.json')
  assert.equal(attachedModeUnknown(path.join(d, 'x'), [root], good), false, 'a missing map is fine')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
