// workspaceMove — moving offices to a new workspace root without ever losing data.
//
// Locks: same-device atomic rename; the cross-device COPY→VERIFY→SWAP→DELETE path
// (forced on one device) preserving content, symlinks (relative/outside verbatim,
// absolute in-tree ones RE-BASED onto the destination, never followed — the target
// of an outside link survives the source delete), modes and mtimes; office marker
// stamped; a mid-copy failure, a verify mismatch, a symlink EPERM and a "something
// started running" re-check all ROLL BACK (source byte-identical, nothing left);
// conflict refusal; journal recovery ('copying'/'swapping'/'swapped') and journal
// REJECTION (foreign machine / tampered paths → `.ignored`, nothing touched);
// stored-path fixups (JSON-escaped Windows, file:// URIs, atomic, mode kept); the
// multi-office orchestrator (blocked stop, lingering process, unexpected throw).
// Run: npm test
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  moveOffice, recoverInterruptedMove, rewritePaths, fixupOfficePaths, runWorkspaceMove, scanTree, remapPath,
  claudeProjectKey, migrateProviderSessions, processesWithCwdInside, waitForProcessesGone, readJournal,
  rebaseLinkTarget, rebaseSymlinksIn, agentDirRemaps, machineId, journalEntryValid, JOURNAL_NAME, OFFICE_MARKER, tempNameFor, oldNameFor, type JournalEntry
} from '../src/main/workspaceMove.ts'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wsmove-'))
after(() => fs.rmSync(base, { recursive: true, force: true }))
let n = 0
function roots(): { r1: string; r2: string } {
  const d = path.join(base, `c${n++}`)
  const r1 = path.join(d, 'root1')
  const r2 = path.join(d, 'root2')
  fs.mkdirSync(r1, { recursive: true })
  fs.mkdirSync(r2, { recursive: true })
  return { r1, r2 }
}
const HOME = path.join(base, 'fake-home')

/** An office with two agents: config files that embed the office path, a nested
 *  dir, an executable with a fixed mtime, a relative + a dangling absolute symlink,
 *  and stale runtime files. */
function buildOffice(root: string, slug = 'office'): string {
  const off = path.join(root, slug)
  for (const ag of ['a1', 'a2']) {
    const a = path.join(off, ag)
    fs.mkdirSync(path.join(a, '.autodev'), { recursive: true })
    fs.mkdirSync(path.join(a, '.claude'), { recursive: true })
    fs.mkdirSync(path.join(a, 'src', 'deep'), { recursive: true })
    fs.writeFileSync(path.join(a, 'TODO.md'), `- [ ] task for ${ag}\n`)
    fs.writeFileSync(path.join(a, 'src', 'deep', 'data.bin'), Buffer.alloc(4096 + ag.length, ag === 'a1' ? 7 : 9))
    fs.writeFileSync(path.join(a, '.mcp.json'), JSON.stringify({ mcpServers: { x: { command: 'node', args: [path.join(a, 'tool.js')], cwd: a } } }, null, 2))
    fs.writeFileSync(path.join(a, '.autodev', 'settings.json'), JSON.stringify({ provider: 'grok-tui', workspace: a, sibling: a + '2' }))
    fs.writeFileSync(path.join(a, '.claude', 'settings.local.json'), JSON.stringify({ enableAllProjectMcpServers: true }))
    fs.writeFileSync(path.join(a, '.autodev', 'leader.json'), JSON.stringify({ pid: 1 }))
    fs.writeFileSync(path.join(a, '.autodev', 'mcp-operate.lock'), '1')
    const run = path.join(a, 'run.sh')
    fs.writeFileSync(run, '#!/bin/sh\necho hi\n')
    fs.chmodSync(run, 0o755)
    fs.utimesSync(run, new Date('2020-01-02T03:04:05Z'), new Date('2020-01-02T03:04:05Z'))
    fs.symlinkSync('TODO.md', path.join(a, 'todo-link'))
    fs.symlinkSync('/nonexistent/autodev/target', path.join(a, 'dangling'))
  }
  return off
}

type Snap = Record<string, string>
/** Path → type/content/link/mode/mtime fingerprint (lstat, never follows). */
function snap(dir: string, skip: (rel: string) => boolean = () => false): Snap {
  const out: Snap = {}
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      const rel = path.relative(dir, p)
      if (skip(rel)) continue
      const st = fs.lstatSync(p)
      if (st.isSymbolicLink()) out[rel] = `L:${fs.readlinkSync(p)}`
      else if (st.isDirectory()) { out[rel] = `D:${(st.mode & 0o777).toString(8)}`; walk(p) }
      else out[rel] = `F:${(st.mode & 0o777).toString(8)}:${Math.floor(st.mtimeMs / 1000)}:${fs.readFileSync(p).toString('base64')}`
    }
  }
  walk(dir)
  return out
}
const noMarker = (rel: string): boolean => rel === OFFICE_MARKER
const pathBearing = (rel: string): boolean => /(\.mcp\.json|settings\.json|leader\.json|mcp-operate\.lock)$/.test(rel) || rel === OFFICE_MARKER

test('same device: atomic rename + path fixups + office marker + in-tree absolute links re-based', async () => {
  const { r1, r2 } = roots()
  const src = buildOffice(r1)
  fs.symlinkSync(path.join(src, 'a1', 'TODO.md'), path.join(src, 'a2', 'abs-in-tree'))
  const before = snap(src, (rel) => pathBearing(rel) || rel.endsWith('abs-in-tree'))
  const r = await moveOffice({ slug: 'office', srcDir: src, newRoot: r2 })
  assert.equal(r.ok, true)
  assert.equal((r as { method: string }).method, 'rename')
  const dest = path.join(r2, 'office')
  assert.equal(fs.existsSync(src), false)
  assert.deepEqual(snap(dest, (rel) => pathBearing(rel) || rel.endsWith('abs-in-tree')), before)
  assert.equal(fs.readlinkSync(path.join(dest, 'a2', 'abs-in-tree')), path.join(dest, 'a1', 'TODO.md'))
  assert.equal(fs.readFileSync(path.join(dest, 'a2', 'abs-in-tree'), 'utf8'), '- [ ] task for a1\n')
  assert.ok(fs.existsSync(path.join(dest, OFFICE_MARKER)), 'marker backfilled')
  const mcp = fs.readFileSync(path.join(dest, 'a1', '.mcp.json'), 'utf8')
  assert.ok(mcp.includes(path.join(dest, 'a1', 'tool.js')) && !mcp.includes(src))
  assert.equal(fs.existsSync(path.join(r2, JOURNAL_NAME)), false)
})

test('forced copy path: copy → verify → swap → delete; links verbatim/re-based; outside link target survives', async () => {
  const { r1, r2 } = roots()
  const src = buildOffice(r1)
  const big = path.join(r1, 'big.bin')
  fs.writeFileSync(big, Buffer.alloc(256 * 1024, 1))
  fs.symlinkSync(big, path.join(src, 'a1', 'big-link'))                                  // outside → verbatim
  fs.symlinkSync(path.join(src, 'a2', 'src'), path.join(src, 'a1', 'abs-dir-in-tree'))   // inside → re-based
  const before = snap(src, (rel) => pathBearing(rel) || rel.endsWith('abs-dir-in-tree'))
  const progress: string[] = []
  const r = await moveOffice({ slug: 'office', srcDir: src, newRoot: r2, forceCopy: true, onProgress: (p) => progress.push(p.phase) })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal((r as { method: string }).method, 'copy')
  const dest = path.join(r2, 'office')
  assert.equal(fs.existsSync(src), false, 'source deleted after the verified swap')
  assert.deepEqual(snap(dest, (rel) => pathBearing(rel) || rel.endsWith('abs-dir-in-tree')), before)
  assert.equal(fs.readlinkSync(path.join(dest, 'a1', 'big-link')), big, 'outside link kept verbatim')
  assert.equal(fs.statSync(big).size, 256 * 1024, 'deleting the source never followed the link')
  assert.equal(fs.readlinkSync(path.join(dest, 'a1', 'abs-dir-in-tree')), path.join(dest, 'a2', 'src'), 'in-tree link re-based')
  assert.ok(fs.existsSync(path.join(dest, 'a1', 'abs-dir-in-tree', 'deep', 'data.bin')), 're-based link resolves inside dest')
  assert.ok(fs.existsSync(path.join(dest, OFFICE_MARKER)))
  assert.equal(fs.existsSync(path.join(r2, tempNameFor('office'))), false)
  assert.equal(fs.existsSync(path.join(r2, JOURNAL_NAME)), false)
  for (const ph of ['scanning', 'copying', 'verifying', 'fixing', 'removing-source']) assert.ok(progress.includes(ph), ph)
  const s = JSON.parse(fs.readFileSync(path.join(dest, 'a2', '.autodev', 'settings.json'), 'utf8'))
  assert.equal(s.workspace, path.join(dest, 'a2'))
  assert.equal(s.sibling, path.join(dest, 'a2') + '2')
  assert.equal(fs.existsSync(path.join(dest, 'a1', '.autodev', 'leader.json')), false)
  assert.equal(fs.existsSync(path.join(dest, 'a1', '.autodev', 'mcp-operate.lock')), false)
})

test('rebaseLinkTarget: only absolute in-tree targets move', () => {
  assert.equal(rebaseLinkTarget('/r1/o/a/x', '/r1/o', '/r2/o'), '/r2/o/a/x')
  assert.equal(rebaseLinkTarget('/r1/o', '/r1/o', '/r2/o'), '/r2/o')
  assert.equal(rebaseLinkTarget('/r1/o2/x', '/r1/o', '/r2/o'), '/r1/o2/x', 'sibling prefix untouched')
  assert.equal(rebaseLinkTarget('../x', '/r1/o', '/r2/o'), '../x', 'relative untouched')
  assert.equal(rebaseLinkTarget('/etc/hosts', '/r1/o', '/r2/o'), '/etc/hosts')
})

test('read-only directories are copied with their mode and the source is still removed', { skip: process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0) }, async () => {
  const { r1, r2 } = roots()
  const src = buildOffice(r1)
  const ro = path.join(src, 'a1', 'gomod')
  fs.mkdirSync(ro)
  fs.writeFileSync(path.join(ro, 'mod.go'), 'package x')
  fs.chmodSync(ro, 0o555)
  const r = await moveOffice({ slug: 'office', srcDir: src, newRoot: r2, forceCopy: true })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal((r as { warning?: string }).warning, undefined)
  assert.equal(fs.existsSync(src), false)
  const dro = path.join(r2, 'office', 'a1', 'gomod')
  assert.equal(fs.statSync(dro).mode & 0o777, 0o555)
  fs.chmodSync(dro, 0o755)
})

test('mid-copy failure rolls back: source byte-identical, no temp / dest / journal', async () => {
  const { r1, r2 } = roots()
  const src = buildOffice(r1)
  const before = snap(src, noMarker)
  let copied = 0
  const r = await moveOffice({
    slug: 'office', srcDir: src, newRoot: r2, forceCopy: true,
    onBeforeCopyFile: () => { if (++copied === 4) throw new Error('simulated disk error') }
  })
  assert.equal(r.ok, false)
  assert.equal((r as { rolledBack: boolean }).rolledBack, true)
  assert.match((r as { error: string }).error, /simulated disk error/)
  assert.deepEqual(snap(src, noMarker), before)
  assert.ok(fs.existsSync(path.join(src, OFFICE_MARKER)), 'marker stamped into the SOURCE before moving')
  assert.deepEqual(fs.readdirSync(r2), [])
})

test('verify mismatch rolls back', async () => {
  const { r1, r2 } = roots()
  const src = buildOffice(r1)
  const before = snap(src, noMarker)
  const r = await moveOffice({
    slug: 'office', srcDir: src, newRoot: r2, forceCopy: true,
    onBeforeVerify: (tmp) => { fs.writeFileSync(path.join(tmp, 'a1', 'TODO.md'), 'truncated') }
  })
  assert.match((r as { error: string }).error, /didn't verify/)
  assert.deepEqual(snap(src, noMarker), before)
  assert.deepEqual(fs.readdirSync(r2), [])
})

test('symlink EPERM (Windows without Developer Mode) → rollback with a specific hint', async () => {
  const { r1, r2 } = roots()
  const src = buildOffice(r1)
  const before = snap(src, noMarker)
  const r = await moveOffice({
    slug: 'office', srcDir: src, newRoot: r2, forceCopy: true,
    symlink: async () => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }) }
  })
  assert.equal(r.ok, false)
  assert.match((r as { hint: string }).hint, /Developer Mode/)
  assert.doesNotMatch((r as { hint: string }).hint, /in use/)
  assert.deepEqual(snap(src, noMarker), before)
  assert.deepEqual(fs.readdirSync(r2), [])
})

test('re-check before the swap: something started running → roll back (copy) / refuse (rename)', async () => {
  const a = roots()
  const srcA = buildOffice(a.r1)
  const beforeA = snap(srcA, noMarker)
  const r = await moveOffice({ slug: 'office', srcDir: srcA, newRoot: a.r2, forceCopy: true, beforeSwap: async () => 'an agent is still running in x' })
  assert.equal(r.ok, false)
  assert.match((r as { error: string }).error, /still running/)
  assert.deepEqual(snap(srcA, noMarker), beforeA)
  assert.deepEqual(fs.readdirSync(a.r2), [])
  const b = roots()
  const srcB = buildOffice(b.r1)
  const rb = await moveOffice({ slug: 'office', srcDir: srcB, newRoot: b.r2, beforeSwap: async () => 'busy' })
  assert.equal(rb.ok, false)
  assert.ok(fs.existsSync(srcB))
  assert.deepEqual(fs.readdirSync(b.r2), [])
})

test('re-check before deleting the source: busy → old copy kept with a warning', async () => {
  const { r1, r2 } = roots()
  const src = buildOffice(r1)
  const r = await moveOffice({ slug: 'office', srcDir: src, newRoot: r2, forceCopy: true, beforeDeleteSource: async () => 'a process is still running inside it' })
  assert.equal(r.ok, true)
  assert.match((r as { warning: string }).warning, /kept because a process/)
  assert.ok(fs.existsSync(src))
  assert.ok(fs.existsSync(path.join(r2, 'office', 'a1', 'TODO.md')))
})

test('conflict: a non-empty <newRoot>/<slug> is refused; an empty one is replaced', async () => {
  const { r1, r2 } = roots()
  const src = buildOffice(r1)
  fs.mkdirSync(path.join(r2, 'office'))
  fs.writeFileSync(path.join(r2, 'office', 'mine.txt'), 'keep me')
  const before = snap(src, noMarker)
  const r = await moveOffice({ slug: 'office', srcDir: src, newRoot: r2, forceCopy: true })
  assert.equal(r.ok, false)
  assert.ok((r as { hint?: string }).hint)
  assert.deepEqual(snap(src, noMarker), before)
  assert.equal(fs.readFileSync(path.join(r2, 'office', 'mine.txt'), 'utf8'), 'keep me')
  fs.rmSync(path.join(r2, 'office', 'mine.txt'))
  assert.equal((await moveOffice({ slug: 'office', srcDir: src, newRoot: r2, forceCopy: true })).ok, true)
})

function writeJournal(root: string, entries: JournalEntry[], machine = machineId()): void {
  fs.writeFileSync(path.join(root, JOURNAL_NAME), JSON.stringify({ opId: 't', to: root, machine, startedAt: Date.now(), offices: entries }))
}
const entryFor = (r1: string, r2: string, state: JournalEntry['state'], method: JournalEntry['method'] = 'copy'): JournalEntry =>
  ({ slug: 'office', from: r1, src: path.join(r1, 'office'), temp: path.join(r2, tempNameFor('office')), dest: path.join(r2, 'office'), method, state })
const recOpts = (r1: string, r2: string) => ({ configuredRoots: [r1, r2], home: HOME })

test("recovery 'copying': temp copy deleted, source untouched, journal removed", async () => {
  const { r1, r2 } = roots()
  const src = buildOffice(r1)
  const before = snap(src, noMarker)
  const temp = path.join(r2, tempNameFor('office'))
  fs.mkdirSync(path.join(temp, 'a1'), { recursive: true })
  fs.writeFileSync(path.join(temp, 'a1', 'partial'), 'x')
  writeJournal(r2, [entryFor(r1, r2, 'copying')])
  const rec = await recoverInterruptedMove(r2, recOpts(r1, r2))
  assert.deepEqual(rec.map((x) => x.action), ['rolled-back'])
  assert.equal(fs.existsSync(temp), false)
  assert.deepEqual(snap(src, noMarker), before)
  assert.equal(readJournal(r2), null)
  assert.equal(fs.existsSync(path.join(r2, JOURNAL_NAME)), false)
})

test("recovery 'swapped': finishes — fixes paths, marks the office, deletes the source", async () => {
  const { r1, r2 } = roots()
  const src = buildOffice(r1)
  const dest = path.join(r2, 'office')
  fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true })
  writeJournal(r2, [entryFor(r1, r2, 'swapped')])
  const rec = await recoverInterruptedMove(r2, recOpts(r1, r2))
  assert.deepEqual(rec.map((x) => [x.action, x.from, x.to]), [['completed', src, dest]])
  assert.equal(fs.existsSync(src), false)
  assert.ok(fs.existsSync(path.join(dest, OFFICE_MARKER)))
  const mcp = fs.readFileSync(path.join(dest, 'a1', '.mcp.json'), 'utf8')
  assert.ok(mcp.includes(path.join(dest, 'a1')) && !mcp.includes(src))
  assert.equal(fs.existsSync(path.join(r2, JOURNAL_NAME)), false)
})

test("recovery 'swapping': temp present ⇒ roll back; temp gone + dest present ⇒ complete; dest missing ⇒ never delete source", async () => {
  const a = roots()
  const srcA = buildOffice(a.r1)
  fs.cpSync(srcA, path.join(a.r2, tempNameFor('office')), { recursive: true, verbatimSymlinks: true })
  writeJournal(a.r2, [entryFor(a.r1, a.r2, 'swapping')])
  assert.equal((await recoverInterruptedMove(a.r2, recOpts(a.r1, a.r2)))[0].action, 'rolled-back')
  assert.equal(fs.existsSync(path.join(a.r2, tempNameFor('office'))), false)
  assert.equal(fs.existsSync(srcA), true)

  const b = roots()
  const srcB = buildOffice(b.r1)
  fs.cpSync(srcB, path.join(b.r2, 'office'), { recursive: true, verbatimSymlinks: true })
  writeJournal(b.r2, [entryFor(b.r1, b.r2, 'swapping')])
  assert.equal((await recoverInterruptedMove(b.r2, recOpts(b.r1, b.r2)))[0].action, 'completed')
  assert.equal(fs.existsSync(srcB), false)

  const c = roots()
  const srcC = buildOffice(c.r1)
  writeJournal(c.r2, [entryFor(c.r1, c.r2, 'swapped')])
  assert.equal((await recoverInterruptedMove(c.r2, recOpts(c.r1, c.r2)))[0].action, 'rolled-back')
  assert.equal(fs.existsSync(srcC), true)
})

test('recovery REJECTS a journal from another machine or with tampered paths → renamed .ignored, nothing touched', async () => {
  // foreign machine
  const a = roots()
  const srcA = buildOffice(a.r1)
  fs.cpSync(srcA, path.join(a.r2, 'office'), { recursive: true, verbatimSymlinks: true })
  writeJournal(a.r2, [entryFor(a.r1, a.r2, 'swapped')], 'other-host/someone')
  assert.deepEqual(await recoverInterruptedMove(a.r2, recOpts(a.r1, a.r2)), [])
  assert.ok(fs.existsSync(srcA), 'source NOT deleted')
  assert.ok(fs.existsSync(path.join(a.r2, JOURNAL_NAME + '.ignored')))
  assert.equal(fs.existsSync(path.join(a.r2, JOURNAL_NAME)), false)

  // src pointing at a victim folder outside the configured roots
  const b = roots()
  const victim = path.join(path.dirname(b.r1), 'victim', 'office')
  fs.mkdirSync(victim, { recursive: true })
  fs.writeFileSync(path.join(victim, 'precious.txt'), 'x')
  fs.mkdirSync(path.join(b.r2, 'office', 'a'), { recursive: true })
  writeJournal(b.r2, [{ ...entryFor(b.r1, b.r2, 'swapped'), src: victim }])
  assert.deepEqual(await recoverInterruptedMove(b.r2, recOpts(b.r1, b.r2)), [])
  assert.ok(fs.existsSync(path.join(victim, 'precious.txt')))

  // temp pointing elsewhere / dest outside the root / name mismatch / home as src root
  const c = roots()
  const tmpVictim = path.join(path.dirname(c.r1), 'other')
  fs.mkdirSync(tmpVictim, { recursive: true })
  for (const bad of [
    { ...entryFor(c.r1, c.r2, 'copying'), temp: tmpVictim },
    { ...entryFor(c.r1, c.r2, 'copying'), dest: path.join(c.r1, 'office') },
    { ...entryFor(c.r1, c.r2, 'copying'), src: path.join(c.r1, 'different') },
    { ...entryFor(c.r1, c.r2, 'copying'), src: path.join(HOME, 'office') },
    { ...entryFor(c.r1, c.r2, 'copying'), src: '/office' }
  ]) {
    assert.equal(journalEntryValid(bad, c.r2, [c.r1, c.r2, HOME, '/'], HOME), false, JSON.stringify(bad))
    writeJournal(c.r2, [bad])
    assert.deepEqual(await recoverInterruptedMove(c.r2, { configuredRoots: [c.r1, c.r2], home: HOME }), [])
    assert.ok(fs.existsSync(tmpVictim))
    fs.rmSync(path.join(c.r2, JOURNAL_NAME + '.ignored'), { force: true })
  }
  assert.equal(journalEntryValid(entryFor(c.r1, c.r2, 'copying'), c.r2, [c.r1, c.r2], HOME), true)
})

test('M4: the source is renamed aside (.<slug>.autodev-old) then deleted; a stale old copy is replaced', async () => {
  const { r1, r2 } = roots()
  const src = buildOffice(r1)
  fs.mkdirSync(path.join(r1, oldNameFor('office'), 'stale'), { recursive: true })
  const r = await moveOffice({ slug: 'office', srcDir: src, newRoot: r2, forceCopy: true })
  assert.equal(r.ok, true)
  assert.equal((r as { warning?: string }).warning, undefined)
  assert.deepEqual(fs.readdirSync(r1), [], 'neither the source nor an .autodev-old copy is left')
})

test('M4: renaming the source aside fails (in use) → old copy kept untouched + warning', { skip: process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0) }, async () => {
  const { r1, r2 } = roots()
  const src = buildOffice(r1)
  const before = snap(src, noMarker)
  // Make the rename fail the way Windows does for an in-use dir (parent not writable).
  let locked = false
  const r = await moveOffice({
    slug: 'office', srcDir: src, newRoot: r2, forceCopy: true,
    beforeDeleteSource: async () => { fs.chmodSync(r1, 0o500); locked = true; return null }
  })
  if (locked) fs.chmodSync(r1, 0o700)
  assert.equal(r.ok, true)
  assert.match((r as { warning: string }).warning, /still in use/)
  assert.deepEqual(snap(src, noMarker), before, 'old copy untouched')
  assert.ok(fs.existsSync(path.join(r2, 'office', 'a1', 'TODO.md')))
})

test("recovery: 'rolling-back' ⇒ roll back; 'removing-source' ⇒ delete the renamed-aside copy; busy ⇒ keep the source", async () => {
  const a = roots()
  const srcA = buildOffice(a.r1)
  fs.cpSync(srcA, path.join(a.r2, tempNameFor('office')), { recursive: true, verbatimSymlinks: true })
  writeJournal(a.r2, [entryFor(a.r1, a.r2, 'rolling-back')])
  assert.equal((await recoverInterruptedMove(a.r2, recOpts(a.r1, a.r2)))[0].action, 'rolled-back')
  assert.equal(fs.existsSync(path.join(a.r2, tempNameFor('office'))), false)
  assert.ok(fs.existsSync(srcA))

  const b = roots()
  const srcB = buildOffice(b.r1)
  fs.cpSync(srcB, path.join(b.r2, 'office'), { recursive: true, verbatimSymlinks: true })
  const oldB = path.join(b.r1, oldNameFor('office'))
  fs.renameSync(srcB, oldB)
  writeJournal(b.r2, [{ ...entryFor(b.r1, b.r2, 'removing-source'), old: oldB }])
  assert.equal((await recoverInterruptedMove(b.r2, recOpts(b.r1, b.r2)))[0].action, 'completed')
  assert.deepEqual(fs.readdirSync(b.r1), [])

  const c = roots()
  const srcC = buildOffice(c.r1)
  fs.cpSync(srcC, path.join(c.r2, 'office'), { recursive: true, verbatimSymlinks: true })
  writeJournal(c.r2, [entryFor(c.r1, c.r2, 'swapped')])
  const rec = await recoverInterruptedMove(c.r2, { ...recOpts(c.r1, c.r2), isBusy: async () => 'a process is still running inside it' })
  assert.equal(rec[0].action, 'completed')
  assert.match(rec[0].warning ?? '', /kept the old copy/)
  assert.ok(fs.existsSync(path.join(srcC, 'a1', 'TODO.md')), 'busy source NOT deleted')

  // a tampered `old` path is rejected like any other journal path
  const d = roots()
  const victim = path.join(path.dirname(d.r1), 'victim')
  fs.mkdirSync(victim, { recursive: true })
  writeJournal(d.r2, [{ ...entryFor(d.r1, d.r2, 'removing-source'), old: victim }])
  assert.deepEqual(await recoverInterruptedMove(d.r2, recOpts(d.r1, d.r2)), [])
  assert.ok(fs.existsSync(victim))
})

test('same-device recovery re-bases absolute in-tree links', async () => {
  const { r1, r2 } = roots()
  const src = buildOffice(r1)
  fs.symlinkSync(path.join(src, 'a1', 'TODO.md'), path.join(src, 'a2', 'abs'))
  fs.renameSync(src, path.join(r2, 'office')) // crash right after the rename
  writeJournal(r2, [entryFor(r1, r2, 'swapping', 'rename')])
  assert.equal((await recoverInterruptedMove(r2, recOpts(r1, r2)))[0].action, 'completed')
  assert.equal(fs.readlinkSync(path.join(r2, 'office', 'a2', 'abs')), path.join(r2, 'office', 'a1', 'TODO.md'))
})

test('rebaseSymlinksIn never deletes first: a failed relink leaves the original link', async () => {
  const { r1, r2 } = roots()
  const dest = path.join(r2, 'o')
  fs.mkdirSync(dest, { recursive: true })
  const oldRoot = path.join(r1, 'o')
  fs.symlinkSync(path.join(oldRoot, 'x'), path.join(dest, 'link'))
  const n = await rebaseSymlinksIn(dest, oldRoot, async () => { throw new Error('nope') })
  assert.equal(n, 0)
  assert.equal(fs.readlinkSync(path.join(dest, 'link')), path.join(oldRoot, 'x'))
  assert.deepEqual(fs.readdirSync(dest), ['link'], 'no temp link left behind')
})

test('rebaseSymlinksIn (Windows dir-link case): rename-over refused → unlink old + move new in; if that fails too, the original is restored', async () => {
  const { r1, r2 } = roots()
  const oldRoot = path.join(r1, 'o')
  const dest = path.join(r2, 'o')
  fs.mkdirSync(path.join(dest, 'target'), { recursive: true })
  fs.symlinkSync(path.join(oldRoot, 'target'), path.join(dest, 'link'))
  let calls = 0
  const refuseFirst = async (a: string, b: string): Promise<void> => {
    if (++calls === 1) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    await fs.promises.rename(a, b)
  }
  assert.equal(await rebaseSymlinksIn(dest, oldRoot, undefined, refuseFirst), 1)
  assert.equal(fs.readlinkSync(path.join(dest, 'link')), path.join(dest, 'target'))
  assert.deepEqual(fs.readdirSync(dest).sort(), ['link', 'target'])

  const dest2 = path.join(r2, 'o2')
  fs.mkdirSync(dest2, { recursive: true })
  fs.symlinkSync(path.join(oldRoot, 'x'), path.join(dest2, 'link'))
  const alwaysRefuse = async (): Promise<void> => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) }
  assert.equal(await rebaseSymlinksIn(dest2, oldRoot, undefined, alwaysRefuse), 0)
  assert.equal(fs.readlinkSync(path.join(dest2, 'link')), path.join(oldRoot, 'x'), 'original link restored')
  assert.deepEqual(fs.readdirSync(dest2), ['link'], 'no temp link left')
  // rename AND restore both fail → the temp link is kept (one link survives)
  const dest3 = path.join(r2, 'o3')
  fs.mkdirSync(dest3, { recursive: true })
  fs.symlinkSync(path.join(oldRoot, 'y'), path.join(dest3, 'link'))
  let made = 0
  const firstOnly = async (t: string, p: string): Promise<void> => {
    if (++made > 1) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    await fs.promises.symlink(t, p)
  }
  assert.equal(await rebaseSymlinksIn(dest3, oldRoot, firstOnly, alwaysRefuse), 0)
  const left = fs.readdirSync(dest3)
  assert.equal(left.length, 1, 'exactly one link survives')
  assert.match(left[0], /^link\.autodev-relink-/)
  assert.equal(fs.readlinkSync(path.join(dest3, left[0])), path.join(dest3, 'y'))
})

test('fixups cover the CLI-written files: .github/copilot/settings.json, opencode plugin, .vscode/mcp.json', () => {
  const { r1 } = roots()
  const off = path.join(r1, 'o')
  const a = path.join(off, 'a')
  const old = '/old/root/o'
  const files = ['.github/copilot/settings.json', '.opencode/plugins/autodev-hooks.ts', '.vscode/mcp.json', '.vscode/autodev.json']
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(a, f)), { recursive: true })
    fs.writeFileSync(path.join(a, f), `{"cmd":"node ${old}/a/.autodev/hook.js","dir":"${old}/a/.autodev"}`)
  }
  assert.equal(fixupOfficePaths(old, off, false).rewritten, files.length)
  for (const f of files) {
    const t = fs.readFileSync(path.join(a, f), 'utf8')
    assert.ok(t.includes(`${off}/a/.autodev`) && !t.includes(old), f)
  }
})

test('rewritePaths: raw, JSON-escaped, forward-slash and file:// spellings; boundaries respected', () => {
  const oldDir = 'C:\\Users\\me\\.autodev-app\\offices\\o'
  const newDir = 'D:\\AutoDev\\o'
  const text = JSON.stringify({
    cwd: 'C:\\Users\\me\\.autodev-app\\offices\\o\\a1',
    fwd: 'C:/Users/me/.autodev-app/offices/o/a1/.mcp.json',
    uri: 'file:///C:/Users/me/.autodev-app/offices/o/a1/x.md',
    other: 'C:\\Users\\me\\.autodev-app\\offices\\o2\\a1',
    upper: 'c:\\users\\ME\\.autodev-app\\offices\\o\\a2'
  })
  const out = JSON.parse(rewritePaths(text, oldDir, newDir, true))
  assert.equal(out.cwd, 'D:\\AutoDev\\o\\a1')
  assert.equal(out.fwd, 'D:/AutoDev/o/a1/.mcp.json')
  assert.equal(out.uri, 'file:///D:/AutoDev/o/a1/x.md')
  assert.equal(out.other, 'C:\\Users\\me\\.autodev-app\\offices\\o2\\a1', 'sibling office untouched')
  assert.equal(out.upper, 'D:\\AutoDev\\o\\a2', 'case-insensitive on Windows')
  assert.equal(rewritePaths('dir = C:\\Users\\me\\.autodev-app\\offices\\o\\a1', oldDir, newDir, true), 'dir = D:\\AutoDev\\o\\a1')
  assert.equal(rewritePaths('"/r/o/a" "/r/o2/a" "/x/r/o/a" "/r/o"', '/r/o', '/n/o', false), '"/n/o/a" "/r/o2/a" "/x/r/o/a" "/n/o"')
  assert.equal(rewritePaths('see file:///r/my%20o/a and file:///r/my%20o2', '/r/my o', '/n/my o', false), 'see file:///n/my%20o/a and file:///r/my%20o2')
  const once = rewritePaths('"/r/o/a"', '/r/o', '/n/o', false)
  assert.equal(rewritePaths(once, '/r/o', '/n/o', false), once, 'idempotent')
})

test('fixupOfficePaths: whitelisted small files only, atomic, mode kept, .grok toml too', () => {
  const { r1 } = roots()
  const off = path.join(r1, 'o')
  const a = path.join(off, 'a')
  fs.mkdirSync(path.join(a, '.grok'), { recursive: true })
  fs.mkdirSync(path.join(a, 'src'), { recursive: true })
  const old = '/old/root/o'
  fs.writeFileSync(path.join(a, '.grok', 'config.toml'), `[folders."${old}/a"]\n`)
  fs.writeFileSync(path.join(a, 'opencode.json'), JSON.stringify({ p: `${old}/a` }), { mode: 0o600 })
  fs.chmodSync(path.join(a, 'opencode.json'), 0o600)
  fs.writeFileSync(path.join(a, 'src', 'code.json'), JSON.stringify({ p: `${old}/a` }))
  fs.writeFileSync(path.join(a, '.mcp.json'), JSON.stringify({ p: `${old}/a`, pad: 'x'.repeat(1024 * 1024) }))
  const r = fixupOfficePaths(old, off, false)
  assert.equal(r.rewritten, 2)
  assert.equal(fs.readFileSync(path.join(a, '.grok', 'config.toml'), 'utf8'), `[folders."${off}/a"]\n`)
  assert.ok(fs.readFileSync(path.join(a, 'opencode.json'), 'utf8').includes(off))
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(a, 'opencode.json')).mode & 0o777, 0o600, 'mode kept')
  assert.deepEqual(fs.readdirSync(a).filter((x) => x.includes('autodev-fix')), [], 'no temp files left')
  assert.ok(fs.readFileSync(path.join(a, 'src', 'code.json'), 'utf8').includes(old), 'non-whitelisted file untouched')
  assert.ok(fs.readFileSync(path.join(a, '.mcp.json'), 'utf8').includes(old), '>1MB file untouched')
})

test('runWorkspaceMove: moves, remaps, restarts at the new path; skips blocked / lingering offices (restarting them in place); 1-based index', async () => {
  const { r1, r2 } = roots()
  const good = buildOffice(r1, 'good')
  const busy = buildOffice(r1, 'busy')
  const stuck = buildOffice(r1, 'stuck')
  const stopped: string[] = []
  const movedCalls: Array<[string, string]> = []
  let restartItems: Array<{ path: string; provider?: string }> = []
  const phases: string[] = []
  const idx: Array<[string | undefined, number | undefined, number | undefined]> = []
  const events: Array<{ phase: string; office?: string; officeIndex?: number; message?: string }> = []
  const res = await runWorkspaceMove(
    [{ slug: 'good', root: r1, dir: good }, { slug: 'busy', root: r1, dir: busy }, { slug: 'stuck', root: r1, dir: stuck }],
    r2,
    {
      forceCopy: true,
      stopOffice: async (dir) => {
        stopped.push(dir)
        const restart = [{ path: path.join(dir, 'a1'), provider: 'grok-tui' }]
        return dir === stuck ? { restart, blocked: { error: 'Couldn\'t stop everything within 20 seconds', hint: 'Stop it' } } : { restart }
      },
      lingering: async (dir) => (dir === busy ? [4242] : []),
      quietCheck: async () => null,
      onOfficeMoved: (from, to) => { movedCalls.push([from, to]) },
      restart: async (items) => { restartItems = items; return items.length },
      onProgress: (p) => { phases.push(p.phase); events.push(p); if (p.phase === 'stopping') idx.push([p.office, p.officeIndex, p.officeCount]) }
    }
  )
  assert.deepEqual(res.moved, ['good'])
  assert.deepEqual(res.kept, [{ slug: 'busy', root: r1 }, { slug: 'stuck', root: r1 }])
  assert.match(res.failed[0].error, /still running/)
  assert.match(res.failed[1].error, /20 seconds/)
  assert.deepEqual(stopped, [good, busy, stuck])
  assert.deepEqual(movedCalls, [[good, path.join(r2, 'good')]])
  assert.deepEqual(restartItems, [
    { path: path.join(r2, 'good', 'a1'), provider: 'grok-tui' },
    { path: path.join(busy, 'a1'), provider: 'grok-tui' },
    { path: path.join(stuck, 'a1'), provider: 'grok-tui' }
  ])
  assert.equal(res.restarted, 3)
  assert.deepEqual([...res.remapped].sort((x, y) => x.from.localeCompare(y.from)), [
    { from: path.join(good, 'a1'), to: path.join(r2, 'good', 'a1') },
    { from: path.join(good, 'a2'), to: path.join(r2, 'good', 'a2') }
  ], 'agent dirs of the moved office only')
  assert.deepEqual(agentDirRemaps(path.join(r1, 'nope'), path.join(r2, 'nope')), [])
  assert.ok(fs.existsSync(path.join(busy, 'a1', 'TODO.md')) && fs.existsSync(path.join(stuck, 'a1', 'TODO.md')), 'skipped offices left in place')
  assert.deepEqual(idx, [['good', 1, 3], ['busy', 2, 3], ['stuck', 3, 3]], 'officeIndex is 1-based')
  const restartEv = events.find((e) => e.phase === 'restarting')
  assert.equal(restartEv?.office, undefined, 'the restart event covers all offices')
  assert.equal(restartEv?.officeIndex, undefined)
  assert.equal(restartEv?.message, 'Restarting 3 agents…')
  assert.equal(events.filter((e) => e.phase === 'stopping').length, 3, 'one stopping event per office')
  assert.ok(events.every((e) => !/["‘’“”']/.test(e.message ?? '')), 'no quotes in progress messages')
  assert.ok(phases.includes('restarting') && phases.at(-1) === 'done')
})

test('runWorkspaceMove never throws: an unexpected error in one office still restarts agents', async () => {
  const { r1, r2 } = roots()
  const off = buildOffice(r1, 'o')
  let restarted: unknown[] = []
  const res = await runWorkspaceMove([{ slug: 'o', root: r1, dir: off }], r2, {
    forceCopy: true,
    stopOffice: async (dir) => ({ restart: [{ path: path.join(dir, 'a1') }] }),
    freeSpace: async () => { throw new Error('boom') }, // swallowed → unknown space
    onBeforeVerify: () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }) },
    restart: async (items) => { restarted = items; return items.length }
  })
  assert.equal(res.failed.length, 1)
  assert.deepEqual(restarted, [{ path: path.join(off, 'a1') }], 'restarted in place')
  assert.ok(fs.existsSync(path.join(off, 'a1', 'TODO.md')))
})

test('runWorkspaceMove: a journal write failure (unwritable root) fails the office but still restarts + never throws', { skip: process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0) }, async () => {
  const { r1, r2 } = roots()
  const off = buildOffice(r1, 'o')
  fs.chmodSync(r2, 0o500)
  try {
    let restarted: unknown[] = []
    const res = await runWorkspaceMove([{ slug: 'o', root: r1, dir: off }], r2, {
      stopOffice: async (dir) => ({ restart: [{ path: path.join(dir, 'a1') }] }),
      restart: async (items) => { restarted = items; return items.length }
    })
    assert.equal(res.moved.length, 0)
    assert.equal(res.failed.length, 1)
    assert.deepEqual(restarted, [{ path: path.join(off, 'a1') }])
    assert.ok(fs.existsSync(path.join(off, 'a1', 'TODO.md')), 'source intact')
  } finally { fs.chmodSync(r2, 0o700) }
})

test('scanTree / remapPath / claudeProjectKey / migrateProviderSessions', async () => {
  const { r1, r2 } = roots()
  const off = buildOffice(r1)
  const s = await scanTree(off)
  assert.equal(s.symlinks, 4)
  assert.ok(s.files > 0 && s.dirs > 0)
  assert.equal(remapPath(path.join(off, 'a1'), off, path.join(r2, 'office')), path.join(r2, 'office', 'a1'))
  assert.equal(remapPath(off + '2', off, r2), null)
  assert.equal(claudeProjectKey('/home/u/.autodev-app/offices/o/a_1'), '-home-u--autodev-app-offices-o-a-1')
  const claude = path.join(r1, 'claude-projects')
  const grok = path.join(r1, 'grok-sessions')
  fs.mkdirSync(path.join(claude, claudeProjectKey('/old/o/a')), { recursive: true })
  fs.mkdirSync(path.join(grok, encodeURIComponent('/old/o/a')), { recursive: true })
  assert.equal(migrateProviderSessions('/old/o/a', '/new/o/a', { claudeProjectsDir: claude, grokSessionsDir: grok }).length, 2)
  assert.ok(fs.existsSync(path.join(claude, claudeProjectKey('/new/o/a'))))
  assert.ok(fs.existsSync(path.join(grok, encodeURIComponent('/new/o/a'))))
})

test('processesWithCwdInside finds a child running in the dir (Linux)', { skip: process.platform !== 'linux' }, async () => {
  const { r1 } = roots()
  const dir = path.join(r1, 'office', 'a1')
  fs.mkdirSync(dir, { recursive: true })
  const child = spawn('sleep', ['30'], { cwd: dir, stdio: 'ignore' })
  try {
    await new Promise((r) => setTimeout(r, 150))
    assert.ok(processesWithCwdInside(path.join(r1, 'office')).includes(child.pid as number))
    assert.deepEqual(processesWithCwdInside(path.join(r1, 'other')), [])
  } finally { child.kill('SIGKILL') }
  assert.deepEqual(await waitForProcessesGone(path.join(r1, 'office'), 3000), [])
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
