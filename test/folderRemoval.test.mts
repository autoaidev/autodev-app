// folderRemoval — the delete ALLOWLIST behind Agents-tab Remove, "Remove office",
// character delete and the hosted-office removal. These drive the exact functions
// AgentManager.removeFolder / index.ts call (removeWorkspaceFolder,
// removeOfficeFolders, forgetCharacter) with the real rmSync on a real tree.
//
// Locks: a recursive delete happens ONLY for a folder strictly inside an AutoDev
// workspace root (realpath) and nowhere near an attached folder (equal / inside /
// containing — realpath, so a symlink can't smuggle one in); a user's own folder
// (attached, once attached, or just outside the roots) is untracked and KEPT; a
// corrupt folder map refuses; the denylist still applies as a second layer.
// Run: npm test
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removalDecision, removeWorkspaceFolder, removeOfficeFolders, forgetCharacter, type RemoveFolderDeps } from '../src/main/folderRemoval.ts'
import { setCharacterFolder, clearCharacterFolder, protectedFolders, characterFolderFor } from '../src/main/characterFolders.ts'

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folderrm-')))
after(() => fs.rmSync(base, { recursive: true, force: true }))
let n = 0
function world(): { d: string; root: string; office: string; a1: string; proj: string; map: string } {
  const d = path.join(base, `w${n++}`)
  const root = path.join(d, 'root')
  const office = path.join(root, 'office')
  const a1 = path.join(office, 'a1')
  fs.mkdirSync(path.join(a1, '.autodev'), { recursive: true })
  fs.writeFileSync(path.join(a1, 'TODO.md'), 'x')
  const proj = path.join(d, 'my-project')
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true })
  fs.writeFileSync(path.join(proj, 'src', 'app.js'), 'console.log(1)\n')
  fs.mkdirSync(path.join(proj, '.autodev'))
  return { d, root, office, a1, proj, map: path.join(d, 'home', '.autodev', 'character-folders.json') }
}
function deps(w: ReturnType<typeof world>, log: string[]): RemoveFolderDeps {
  return {
    ctx: { roots: [w.root], attached: protectedFolders(w.map) },
    untrack: (p) => log.push(`untrack ${p}`),
    rm: (p) => { log.push(`rm ${p}`); fs.rmSync(p, { recursive: true, force: true }) }
  }
}

test('removeWorkspaceFolder: an AutoDev character folder inside the root is deleted', () => {
  const w = world(); const log: string[] = []
  assert.deepEqual(removeWorkspaceFolder(w.a1, deps(w, log)), { ok: true })
  assert.equal(fs.existsSync(w.a1), false)
  assert.deepEqual(log, [`untrack ${w.a1}`, `rm ${w.a1}`])
})

test('removeWorkspaceFolder: an ATTACHED folder (and anything inside it) is untracked and kept byte-for-byte', () => {
  const w = world(); const log: string[] = []
  setCharacterFolder('office', { id: '7' }, w.proj, {}, w.map)
  for (const p of [w.proj, path.join(w.proj, 'src')]) {
    const r = removeWorkspaceFolder(p, deps(w, log))
    assert.ok('ok' in r && r.kept, JSON.stringify(r))
  }
  assert.equal(fs.readFileSync(path.join(w.proj, 'src', 'app.js'), 'utf8'), 'console.log(1)\n')
  assert.ok(!log.some((l) => l.startsWith('rm')))
})

test('removeWorkspaceFolder: a folder CONTAINING an attached folder is refused', () => {
  const w = world(); const log: string[] = []
  setCharacterFolder('office', { id: '7' }, w.proj, {}, w.map)
  const r = removeWorkspaceFolder(w.d, deps(w, log))
  assert.ok('error' in r && /contains/.test(r.error))
  assert.ok(fs.existsSync(w.proj))
  assert.deepEqual(log, [])
})

test('removeWorkspaceFolder: a ONCE-attached folder (mapping dropped) is still kept', () => {
  const w = world(); const log: string[] = []
  setCharacterFolder('office', { id: '7' }, w.proj, {}, w.map)
  clearCharacterFolder('office', '7', w.map)
  const r = removeWorkspaceFolder(w.proj, deps(w, log))
  assert.ok('ok' in r && r.kept)
  assert.ok(fs.existsSync(path.join(w.proj, 'src', 'app.js')))
})

test('removeWorkspaceFolder: a user folder OUTSIDE every root (never attached) is untracked, not deleted', () => {
  const w = world(); const log: string[] = []
  const r = removeWorkspaceFolder(w.proj, deps(w, log))
  assert.ok('ok' in r && r.kept && /isn’t one AutoDev made/.test(r.reason ?? ''))
  assert.ok(fs.existsSync(path.join(w.proj, 'src', 'app.js')))
})

test('SYMLINKS: a link inside the root that points at an attached folder is never followed into it', () => {
  const w = world(); const log: string[] = []
  setCharacterFolder('office', { id: '7' }, w.proj, {}, w.map)
  const link = path.join(w.office, 'a2')
  fs.symlinkSync(w.proj, link)
  // The link itself resolves to the user's folder → untrack only.
  const r = removeWorkspaceFolder(link, deps(w, log))
  assert.ok('ok' in r && r.kept, JSON.stringify(r))
  assert.ok(fs.existsSync(path.join(w.proj, 'src', 'app.js')))
  // A real AutoDev folder holding a link to the user's folder: deleting it removes
  // the LINK, never the target.
  fs.symlinkSync(w.proj, path.join(w.a1, 'link-to-project'))
  assert.deepEqual(removeWorkspaceFolder(w.a1, deps(w, log)), { ok: true })
  assert.equal(fs.existsSync(w.a1), false)
  assert.equal(fs.readFileSync(path.join(w.proj, 'src', 'app.js'), 'utf8'), 'console.log(1)\n')
  // A root reached through a symlinked parent is matched by realpath too.
  const aliasRoot = path.join(w.d, 'root-alias')
  fs.symlinkSync(w.root, aliasRoot)
  assert.equal(removalDecision(path.join(aliasRoot, 'office', 'zz'), { roots: [w.root], attached: [] }).action, 'delete')
})

test('corrupt folder map → refuse; the denylist still applies as a second layer', () => {
  const w = world(); const log: string[] = []
  fs.mkdirSync(path.dirname(w.map), { recursive: true })
  fs.writeFileSync(w.map, '{broken')
  const r = removeWorkspaceFolder(w.a1, deps(w, log))
  assert.ok('error' in r && /can’t read its list/.test(r.error))
  assert.ok(fs.existsSync(w.a1))
  const w2 = world()
  const denied = removeWorkspaceFolder(w2.a1, { ...deps(w2, log), deny: () => 'nope' })
  assert.deepEqual(denied, { error: 'nope' })
  assert.ok(fs.existsSync(w2.a1))
  assert.equal(removalDecision(w2.root, { roots: [w2.root], attached: [] }).action, 'untrack', 'the root itself is never deleted')
})

test('removeOfficeFolders ("Remove office"): AutoDev folders deleted, the attached character\'s folder untracked + kept', () => {
  const w = world(); const log: string[] = []
  setCharacterFolder('office', { id: '7' }, w.proj, {}, w.map)
  const res = removeOfficeFolders([w.a1, w.proj], [w.proj], deps(w, log))
  assert.deepEqual(res, { removed: 2, kept: 1, errors: [] })
  assert.equal(fs.existsSync(w.a1), false)
  assert.ok(fs.existsSync(path.join(w.proj, 'src', 'app.js')))
  assert.ok(log.includes(`untrack ${w.proj}`) && !log.includes(`rm ${w.proj}`))
})

test('forgetCharacter (character deleted / dropped from the roster): untrack + detach, nothing deleted; an Operate session is left alone', () => {
  const w = world(); const log: string[] = []
  setCharacterFolder('office', { id: '7' }, w.proj, {}, w.map)
  forgetCharacter(w.proj, { tracked: () => true, operating: () => false, untrack: (p) => log.push(`untrack ${p}`), detach: () => { clearCharacterFolder('office', '7', w.map) } })
  assert.deepEqual(log, [`untrack ${w.proj}`])
  assert.equal(characterFolderFor('office', '7', '', w.map), null)
  assert.ok(fs.existsSync(path.join(w.proj, 'src', 'app.js')))
  const log2: string[] = []
  forgetCharacter(w.proj, { tracked: () => true, operating: () => true, untrack: (p) => log2.push(p), detach: () => log2.push('detach') })
  assert.deepEqual(log2, ['detach'])
})

test('REGRESSION (review D): map missing (no attachments) + a folder outside every root → untracked and kept, never deleted', () => {
  const w = world()
  const sub = path.join(w.d, 'mono', 'pkg')
  fs.mkdirSync(sub, { recursive: true })
  const d = removalDecision(sub, { roots: [path.join(w.d, 'roots')], attached: [] })
  assert.equal(d.action, 'untrack')
  // The CLI's own office root (~/.autodev/offices) counts as AutoDev's when listed.
  const cliRoot = path.join(w.d, 'home', '.autodev', 'offices')
  fs.mkdirSync(path.join(cliRoot, 'team', 'alice'), { recursive: true })
  assert.equal(removalDecision(path.join(cliRoot, 'team', 'alice'), { roots: [w.root, cliRoot], attached: [] }).action, 'delete')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
