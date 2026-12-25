/**
 * CLI ≥1.6.0 root lock. `autodev start` takes .autodev/harness.lock; when another
 * live loop (`start`, `harness serve`, `harness stdio`) owns the workspace it waits
 * ~4.5 s and exits 75 (EX_TEMPFAIL). The app must (a) read 75 as "already running
 * in this workspace" — never a crash to auto-retry or paint red — and (b) see the
 * harness hosts as the workspace's live loop in its /proc scan.
 * Run: `npm test`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyLoopExit, EXIT_ROOT_BUSY, RESTART_EXIT_WAIT_MS } from '../src/main/loopExit.ts'
import { isAutodevStartCmdline, parseLoopCmdline, candidateMatches, matchCandidates, sameCandidates, ProcScanner, type ProcFs } from '../src/main/procScan.ts'
import {
  describeExit,
  rowMeta,
  attentionSummary,
  isRootBusyStop,
  EXIT_ROOT_BUSY as RENDERER_EXIT_ROOT_BUSY,
  type AgentState
} from '../src/renderer/src/services/model.ts'

const cmd = (...a: string[]): string => a.join('\0') + '\0'
const BIN = '/usr/lib/node_modules/autodev-cli/bin/autodev.js'

test('exit 75 is root-busy, not a crash; 0 stays clean; anything else is a crash', () => {
  assert.equal(EXIT_ROOT_BUSY, 75)
  assert.equal(RENDERER_EXIT_ROOT_BUSY, EXIT_ROOT_BUSY)
  assert.equal(classifyLoopExit(75), 'root-busy')
  assert.equal(classifyLoopExit(0), 'clean')
  for (const c of [1, 2, 124, 130, 137, 143, null]) assert.equal(classifyLoopExit(c), 'crash')
})

test('restart waits long enough for the old loop (SIGKILL fallback at 4 s)', () => {
  assert.ok(RESTART_EXIT_WAIT_MS > 4_000)
})

test('loose predicate: start + harness serve/stdio hosts are loops; harness clients are not', () => {
  assert.ok(isAutodevStartCmdline(cmd('node', BIN, 'start', '/w/a')))
  assert.ok(isAutodevStartCmdline(cmd('node', BIN, 'harness', 'serve', '/w/a', '--port', '0')))
  assert.ok(isAutodevStartCmdline(cmd('node', BIN, 'harness', 'stdio')))
  assert.ok(isAutodevStartCmdline(cmd('autodev', 'harness', 'serve')))
  // A client call from inside the workspace whose text mentions "start".
  assert.equal(isAutodevStartCmdline(cmd('node', BIN, 'harness', 'steer', 'start the build')), false)
  assert.equal(isAutodevStartCmdline(cmd('node', BIN, 'harness', 'status')), false)
  assert.equal(isAutodevStartCmdline(cmd('node', 'server.js', 'start')), false)
})

test('strict parse: verb + workspace dir, skipping option values', () => {
  assert.deepEqual(parseLoopCmdline(cmd('node', BIN, 'start', '/w/a', '--loop')), { verb: 'start', dir: '/w/a' })
  assert.deepEqual(parseLoopCmdline(cmd('node', BIN, 'start', '-p', 'grok-acp', '/w/a')), { verb: 'start', dir: '/w/a' })
  assert.deepEqual(parseLoopCmdline(cmd('node', BIN, 'harness', 'serve', '--port', '8123', '--socket', '/w/b')), { verb: 'harness serve', dir: '/w/b' })
  assert.deepEqual(parseLoopCmdline(cmd('node', BIN, 'harness', 'stdio', '-m', 'opus')), { verb: 'harness stdio', dir: undefined })
  assert.deepEqual(parseLoopCmdline(cmd('/usr/bin/autodev', 'harness', 'serve', 'rel/dir')), { verb: 'harness serve', dir: 'rel/dir' })
  assert.equal(parseLoopCmdline(cmd('node', BIN, 'harness', 'status')), null)
  assert.equal(parseLoopCmdline(cmd('node', BIN, 'sessions', '--all')), null)
  assert.equal(parseLoopCmdline(cmd('node', '/x/notautodev.js', 'start', '/w/a')), null)
})

test('a harness host started from elsewhere matches its workspace by the dir argument', () => {
  const c = { pid: 9, cwd: '/home/u', cwdReal: '/home/u', dir: '/w/a', dirReal: '/real/w/a' }
  assert.ok(candidateMatches(c, '/w/a', '/real/w/a'))
  assert.ok(candidateMatches(c, '/elsewhere', '/real/w/a'))
  assert.ok(candidateMatches(c, '/home/u', '/home/u'))
  assert.equal(candidateMatches(c, '/w/b', '/real/w/b'), false)
  assert.equal(matchCandidates([c, { pid: 3, cwd: '/w/a', cwdReal: '/w/a' }], '/w/a', '/real/w/a'), '3,9')
  // A changed dir is a changed candidate set (pushes a fresh state).
  assert.equal(sameCandidates([c], [{ ...c, dir: '/w/z', dirReal: '/w/z' }]), false)
  assert.ok(sameCandidates([c], [{ ...c }]))
})

test('the scanner picks up harness hosts as loop candidates', () => {
  const procs: Record<string, { comm: string; cmdline: string; cwd?: string }> = {
    '10': { comm: 'node\n', cmdline: cmd('node', BIN, 'harness', 'serve', '/w/a'), cwd: '/home/u' },
    '11': { comm: 'node\n', cmdline: cmd('node', BIN, 'harness', 'stdio'), cwd: '/w/b' },
    '12': { comm: 'node\n', cmdline: cmd('node', BIN, 'harness', 'status'), cwd: '/w/b' }
  }
  const fs: ProcFs = {
    readdir: () => Object.keys(procs),
    readdirAsync: async () => Object.keys(procs),
    readFile: (p) => {
      const [, pid, f] = p.match(/^\/proc\/(\d+)\/(\w+)$/)!
      return (procs[pid] as Record<string, string>)[f]
    },
    readlink: (p) => {
      const pid = p.match(/^\/proc\/(\d+)\//)![1]
      const v = procs[pid].cwd
      if (!v) throw new Error('EACCES')
      return v
    }
  }
  const out = new ProcScanner(fs, new Set(['node'])).scan(0)
  assert.deepEqual(out.map((c) => c.pid).sort(), [10, 11])
})

function stopped(over: Partial<AgentState> = {}): AgentState {
  return { path: '/w/office/dev', name: 'dev', running: false, activity: 'stopped', tasks: { total: 2, remaining: 1, done: 1 }, ...over }
}

test('renderer: a root-busy stop says "already running elsewhere", a plain stop says nothing', () => {
  const busy = stopped({ exitCode: 75 })
  assert.ok(isRootBusyStop(busy))
  assert.equal(describeExit(75), 'already running elsewhere')
  assert.deepEqual(rowMeta(busy), { text: 'already running elsewhere', tone: 'amber', mono: false })
  assert.match(attentionSummary(busy) ?? '', /another autodev loop or harness already owns this workspace/)
  const plain = stopped()
  assert.equal(isRootBusyStop(plain), false)
  assert.equal(attentionSummary(plain), null)
  // Running again (e.g. the owner is now visible as an external loop) → no banner.
  assert.equal(isRootBusyStop(stopped({ exitCode: 75, running: true })), false)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
