// Incremental /proc scanner: same detection as the old full walk, but pids already
// known NOT to be loop candidates are skipped on later scans. Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ProcScanner, sameCandidates, matchCandidates, isAutodevStartCmdline, type ProcFs } from '../src/main/procScan.ts'

type Proc = { comm?: string | null; cmdline?: string | null; cwd?: string | null }

/** A fake /proc: pid → files. `null` = unreadable. Counts every read. */
function fakeProc(procs: Record<string, Proc>) {
  const reads: string[] = []
  const get = (path: string): { pid: string; file: string } => {
    const m = path.match(/^\/proc\/(\d+)\/(\w+)$/)
    if (!m) throw new Error('bad path ' + path)
    return { pid: m[1], file: m[2] }
  }
  const fs: ProcFs = {
    readdir: () => ['self', 'sys', ...Object.keys(procs)],
    readdirAsync: async () => ['self', 'sys', ...Object.keys(procs)],
    readFile: (path) => {
      reads.push(path)
      const { pid, file } = get(path)
      const p = procs[pid]
      const v = p?.[file as 'comm' | 'cmdline']
      if (v == null) throw new Error('ENOENT')
      return v
    },
    readlink: (path) => {
      reads.push(path)
      const { pid } = get(path)
      const v = procs[pid]?.cwd
      if (v == null) throw new Error('EACCES')
      return v
    }
  }
  return { fs, reads, procs }
}

const RUNNERS = new Set(['node', 'bash', 'sh', 'electron'])
const loopCmd = (dir: string): string => ['node', '/usr/lib/node_modules/autodev-cli/bin/autodev.js', 'start', dir, '--loop'].join('\0') + '\0'

function world() {
  const procs: Record<string, Proc> = {
    '1': { comm: 'systemd\n', cmdline: '/sbin/init\0' },
    '200': { comm: 'node\n', cmdline: 'node\0server.js\0' },
    '300': { comm: 'node\n', cmdline: loopCmd('/home/u/agents/a1'), cwd: '/home/u/agents/a1' },
    '400': { comm: 'Xvfb\n', cmdline: 'Xvfb\0:1\0' }
  }
  for (let i = 1000; i < 1050; i++) procs[String(i)] = { comm: 'kworker/0:1\n', cmdline: '' }
  return fakeProc(procs)
}

test('finds an autodev start loop with its cwd; ignores everything else', () => {
  const { fs } = world()
  const s = new ProcScanner(fs, RUNNERS)
  const out = s.scan(0)
  assert.equal(out.length, 1)
  assert.equal(out[0].pid, 300)
  assert.equal(out[0].cwd, '/home/u/agents/a1')
  assert.ok(isAutodevStartCmdline(out[0].cmdline))
})

test('non-candidates are skipped after two negative checks (steady state reads only candidates)', () => {
  const { fs, reads } = world()
  const s = new ProcScanner(fs, RUNNERS)
  s.scan(0); s.scan(1000)
  reads.length = 0
  const out = s.scan(2000)
  assert.deepEqual(out.map((c) => c.pid), [300])
  // Only the candidate is re-read (comm + cmdline + cwd); the 53 others are skipped.
  assert.deepEqual(reads.sort(), ['/proc/300/cmdline', '/proc/300/comm', '/proc/300/cwd'])
  assert.equal(s.lastStats.skipped, 53)
  assert.equal(s.lastStats.probed, 1)
})

test('fork-then-exec: a pid first seen as its parent is caught once it execs into a loop', () => {
  const { fs, procs } = world()
  const s = new ProcScanner(fs, RUNNERS)
  s.scan(0); s.scan(1000)
  procs['500'] = { comm: 'bash\n', cmdline: 'bash\0' } // forked, not yet exec'd
  assert.deepEqual(s.scan(2000).map((c) => c.pid), [300])
  procs['500'] = { comm: 'node\n', cmdline: loopCmd('/home/u/agents/a2'), cwd: '/home/u/agents/a2' }
  assert.deepEqual(s.scan(3000).map((c) => c.pid).sort(), [300, 500])
})

test('negative entries expire after the TTL and are probed again', () => {
  const { fs, procs } = world()
  const s = new ProcScanner(fs, RUNNERS, 10_000)
  s.scan(0); s.scan(1000)
  // pid 200 later re-execs into a loop (rare) — found once its negative entry expires
  procs['200'] = { comm: 'node\n', cmdline: loopCmd('/w/b'), cwd: '/w/b' }
  assert.deepEqual(s.scan(5000).map((c) => c.pid), [300])
  assert.deepEqual(s.scan(12_000).map((c) => c.pid).sort(), [200, 300])
})

test('a pid that leaves /proc is forgotten, so a reused pid is probed as new', () => {
  const { fs, procs } = world()
  const s = new ProcScanner(fs, RUNNERS)
  s.scan(0); s.scan(1000)
  const before = s.negativeSize
  delete procs['200']
  s.scan(2000)
  assert.equal(s.negativeSize, before - 1)
  procs['200'] = { comm: 'node\n', cmdline: loopCmd('/w/c'), cwd: '/w/c' }
  assert.deepEqual(s.scan(3000).map((c) => c.pid).sort(), [200, 300])
})

test('candidates are re-read every scan: a stopped loop disappears, a cwd change shows', () => {
  const { fs, procs } = world()
  const s = new ProcScanner(fs, RUNNERS)
  s.scan(0); s.scan(1000)
  procs['300'].cwd = '/home/u/agents/moved'
  assert.equal(s.scan(2000)[0].cwd, '/home/u/agents/moved')
  delete procs['300']
  assert.deepEqual(s.scan(3000), [])
})

test('unreadable comm falls through to the cmdline check; unreadable cwd keeps the candidate', () => {
  const { fs } = fakeProc({ '7': { comm: null, cmdline: loopCmd('/other/user/w'), cwd: null } })
  const out = new ProcScanner(fs, RUNNERS).scan(0)
  assert.equal(out.length, 1)
  assert.equal(out[0].cwd, undefined)
})

test('scanAsync matches scan and shares the negative cache', async () => {
  const { fs, reads } = world()
  const s = new ProcScanner(fs, RUNNERS)
  const a = s.scan(0)
  const b = await s.scanAsync(1000)
  assert.deepEqual(b, a)
  reads.length = 0
  await s.scanAsync(2000)
  assert.equal(reads.length, 3)
})

test('unreadable /proc degrades to an empty scan', async () => {
  const fs: ProcFs = { readdir: () => { throw new Error('x') }, readdirAsync: async () => { throw new Error('x') }, readFile: () => '', readlink: () => '' }
  const s = new ProcScanner(fs, RUNNERS)
  assert.deepEqual(s.scan(), [])
  assert.deepEqual(await s.scanAsync(), [])
})

test('sameCandidates / matchCandidates', () => {
  const a = [{ pid: 1, cwd: '/a', cwdReal: '/real/a' }, { pid: 2, cwd: '/b', cwdReal: '/b' }]
  assert.equal(sameCandidates(a, [...a].reverse()), true)
  assert.equal(sameCandidates(a, [a[0]]), false)
  assert.equal(sameCandidates(a, [a[0], { ...a[1], cwd: '/c' }]), false)
  assert.equal(matchCandidates(a, '/a', '/real/a'), '1')
  assert.equal(matchCandidates(a, '/link/a', '/real/a'), '1')
  assert.equal(matchCandidates([...a, { pid: 0, cwd: '/a', cwdReal: '/a' }], '/a', '/a'), '0,1')
  assert.equal(matchCandidates(a, '/z', '/z'), '')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
