// runningAgents — find AI agents already running on this machine (read-only), so a
// new office character can work in the same folder.
//
// Locks: argv classification (native binaries, node-hosted CLIs, IDE vs terminal
// host, one-shot subcommands ignored); /proc parsing from FIXTURES (never live
// processes): start time, EACCES/gone skipped, AutoDev's own excluded (cwd inside a
// workspace root, descendants of an `autodev start|office|mcp-operate` process or of
// the app itself); dedupe by provider + folder (pids merged, process beats session,
// Windows case); macOS ps/lsof parsing (paths with spaces); session stores (Claude
// jsonl cwd from the newest line, grok url-encoded dirs, the 30-min window, budget).
// Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyAgentArgv, isAutodevOwnerArgv, parseProcStat, parseBootTime, scanProc, dedupeAgents, cwdKey,
  parsePs, parseLsofCwd, argvFromPsCommand, agentsFromPs, psAgentPids, cwdFromClaudeJsonlTail, scanSessionStores,
  within, isAutodevEnv, type ProcReader, type RunningAgent, type SessionFs
} from '../src/main/runningAgents.ts'

const VSCODE_CLAUDE = '/home/u/.vscode/extensions/anthropic.claude-code-2.1.327-linux-x64/resources/native-binary/claude'

test('classifyAgentArgv: native binaries, IDE vs terminal host', () => {
  assert.deepEqual(classifyAgentArgv([VSCODE_CLAUDE, '--output-format', 'stream-json', '--verbose']), { provider: 'claude', host: 'VS Code' })
  assert.deepEqual(classifyAgentArgv(['claude']), { provider: 'claude', host: 'terminal' })
  assert.deepEqual(classifyAgentArgv(['/home/u/.local/bin/claude', '--resume', 'abc']), { provider: 'claude', host: 'terminal' })
  assert.deepEqual(classifyAgentArgv(['/home/u/.vscode-server/extensions/anthropic.claude-code-2/native-binary/claude']), { provider: 'claude', host: 'VS Code (remote)' })
  assert.deepEqual(classifyAgentArgv(['/home/u/.cursor/extensions/anthropic.claude-code-2/native-binary/claude']), { provider: 'claude', host: 'Cursor' })
  assert.deepEqual(classifyAgentArgv(['/home/u/.grok/bin/grok', 'agent', '--always-approve', 'stdio']), { provider: 'grok', host: 'editor' })
  assert.deepEqual(classifyAgentArgv(['grok']), { provider: 'grok', host: 'terminal' })
  assert.deepEqual(classifyAgentArgv(['/usr/local/bin/opencode']), { provider: 'opencode', host: 'terminal' })
  assert.deepEqual(classifyAgentArgv(['codex', 'exec', 'fix it']), { provider: 'codex', host: 'terminal', oneShot: true })
  assert.deepEqual(classifyAgentArgv(['C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd']), { provider: 'claude', host: 'terminal' })
})

test('classifyAgentArgv: node-hosted CLIs (runtime flags skipped)', () => {
  assert.equal(classifyAgentArgv(['node', '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js'])?.provider, 'claude')
  assert.equal(classifyAgentArgv(['/usr/bin/node', '--no-warnings', '/usr/lib/node_modules/@openai/codex/bin/codex.js'])?.provider, 'codex')
  assert.equal(classifyAgentArgv(['node', '/usr/lib/node_modules/@google/gemini-cli/dist/index.js'])?.provider, 'gemini')
  assert.equal(classifyAgentArgv(['node', '/usr/lib/node_modules/@github/copilot/index.js'])?.provider, 'copilot')
  assert.equal(classifyAgentArgv(['bun', '/home/u/.bun/install/global/node_modules/opencode-ai/bin/opencode'])?.provider, 'opencode')
  assert.equal(classifyAgentArgv(['node', '/usr/local/bin/gemini'])?.provider, 'gemini')
})

test('classifyAgentArgv: not an agent session → null', () => {
  assert.equal(classifyAgentArgv([]), null)
  assert.equal(classifyAgentArgv(['node', '/srv/app/server.js']), null)
  assert.equal(classifyAgentArgv(['node', '/home/u/.npm/_npx/x/node_modules/.bin/mcp-server-memory']), null)
  assert.equal(classifyAgentArgv(['claude', 'mcp', 'serve']), null)
  assert.equal(classifyAgentArgv(['claude', '--version']), null)
  assert.equal(classifyAgentArgv(['opencode', 'serve', '--port', '4096']), null)
  assert.equal(classifyAgentArgv(['vim', 'claude']), null)
  assert.equal(classifyAgentArgv(['node']), null)
  assert.equal(classifyAgentArgv(['grok', 'agent', '--always-approve', 'leader', '--no-exit-on-disconnect', '--leader-socket', '/s']), null)
  assert.ok(isAutodevEnv('A=1\0AUTODEV_LOOP_ROOT=/x\0'))
  assert.ok(!isAutodevEnv('MY_AUTODEV_LOOP_ROOT=/x\0'))
})

test('isAutodevOwnerArgv: loops, office supervisor, harness, MCP bridge — not a one-shot status', () => {
  assert.ok(isAutodevOwnerArgv(['/usr/bin/node', '/tmp/.mount_X/resources/autodev-cli/bin/autodev.js', 'start', '/home/u/.autodev-app/offices/o/a', '-p', 'grok-acp']))
  assert.ok(isAutodevOwnerArgv(['autodev', 'office', 'team']))
  assert.ok(isAutodevOwnerArgv(['node', '/x/autodev-cli/out/cli.js', 'mcp-operate', '--key', 'agt_x']))
  assert.ok(isAutodevOwnerArgv(['node', '/x/autodev.js', 'harness', 'serve', '/w']))
  assert.ok(!isAutodevOwnerArgv(['autodev', 'status']))
  assert.ok(!isAutodevOwnerArgv(['node', 'server.js', 'start']))
})

test('parseProcStat: comm with spaces/parens; parseBootTime', () => {
  const stat = '1458407 (claude (x) y) S 1458300 1458407 1458300 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 30 0 987654 1 2'
  assert.deepEqual(parseProcStat(stat), { ppid: 1458300, startTicks: 987654, tty: false })
  assert.equal(parseProcStat('garbage'), null)
  assert.equal(parseBootTime('cpu 1 2 3\nbtime 1700000000\nprocesses 5\n'), 1700000000)
  assert.equal(parseBootTime('cpu 1'), null)
})

type P = { comm?: string; cmdline?: string[]; cwd?: string | null; ppid?: number; start?: number; env?: string[] }
/** A fake /proc. cwd null = EACCES (another user). */
function fakeProc(procs: Record<number, P>, btime = 1_700_000_000): ProcReader {
  const sync = {
    readdir: (): string[] => ['self', 'stat', 'sys', ...Object.keys(procs)],
    readFile: (p: string): string => {
      if (p === '/proc/stat') return `cpu 0\nbtime ${btime}\n`
      const m = p.match(/^\/proc\/(\d+)\/(\w+)$/)
      const pr = m ? procs[Number(m[1])] : undefined
      if (!m || !pr) throw new Error('ENOENT')
      if (m[2] === 'comm') return (pr.comm ?? 'x') + '\n'
      if (m[2] === 'cmdline') return (pr.cmdline ?? []).join('\0') + '\0'
      if (m[2] === 'stat') return `${m[1]} (${pr.comm ?? 'x'}) S ${pr.ppid ?? 1} 0 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${pr.start ?? 100} 0 0`
      if (m[2] === 'environ') { if (pr.cwd === null) throw new Error('EACCES'); return (pr.env ?? ['PATH=/usr/bin']).join('\0') + '\0' }
      throw new Error('ENOENT')
    },
    readlink: (p: string): string => {
      const m = p.match(/^\/proc\/(\d+)\/cwd$/)
      const pr = m ? procs[Number(m[1])] : undefined
      if (!pr || pr.cwd === null || pr.cwd === undefined) throw new Error('EACCES')
      return pr.cwd
    }
  }
  return {
    readdir: async (d) => sync.readdir(d),
    readFile: async (p) => sync.readFile(p),
    readlink: async (p) => sync.readlink(p)
  }
}

const SELF = 5000
const ROOT = '/home/u/.autodev-app/offices'
function world(): Record<number, P> {
  return {
    1: { comm: 'systemd', cmdline: ['/sbin/init'], cwd: '/' },
    100: { comm: 'code', cmdline: ['/usr/share/code/code'], cwd: '/home/u', ppid: 1 },
    // The user's VS Code Claude Code + its MCP children.
    200: { comm: 'claude', cmdline: [VSCODE_CLAUDE, '--output-format', 'stream-json'], cwd: '/home/u/code', ppid: 100, start: 500 },
    201: { comm: 'node', cmdline: ['node', '/home/u/.npm/_npx/a/node_modules/.bin/mcp-server-memory'], cwd: '/home/u/code', ppid: 200 },
    // A second Claude in the same folder from a terminal → merged.
    210: { comm: 'bash', cmdline: ['bash'], cwd: '/home/u/code', ppid: 1 },
    211: { comm: 'claude', cmdline: ['claude'], cwd: '/home/u/code', ppid: 210, start: 900 },
    // grok in a terminal elsewhere.
    300: { comm: 'grok', cmdline: ['/home/u/.grok/bin/grok'], cwd: '/home/u/other', ppid: 1, start: 700 },
    // Another user's Claude: cwd unreadable → skipped silently.
    400: { comm: 'claude', cmdline: ['/home/x/.vscode/extensions/anthropic.claude-code/native-binary/claude'], cwd: null, ppid: 1 },
    // AutoDev loop (cwd in an office) + its provider child in a user folder (attached character) → both ours.
    500: { comm: 'node', cmdline: ['/usr/bin/node', '/opt/autodev-cli/bin/autodev.js', 'start', '/home/u/proj', '-p', 'claude-cli'], cwd: '/home/u/proj', ppid: SELF },
    501: { comm: 'sh', cmdline: ['sh', '-c', 'claude -p'], cwd: '/home/u/proj', ppid: 500 },
    502: { comm: 'claude', cmdline: ['claude', '-p', 'do the task'], cwd: '/home/u/proj', ppid: 501 },
    // grok ACP under an `autodev start` launched by a terminal (not the app) → ours.
    600: { comm: 'node', cmdline: ['node', '/x/autodev.js', 'start', `${ROOT}/o/a`], cwd: `${ROOT}/o/a`, ppid: 1 },
    601: { comm: 'grok', cmdline: ['/home/u/.grok/bin/grok', 'agent', 'stdio'], cwd: '/home/u/elsewhere', ppid: 600 },
    // A claude in an office dir with no autodev parent (operate PTY reparented) → excluded by cwd.
    700: { comm: 'claude', cmdline: ['claude'], cwd: `${ROOT}/o/b`, ppid: 1 },
    // The app's own operate PTY (descendant of SELF).
    800: { comm: 'bash', cmdline: ['bash'], cwd: '/home/u/proj2', ppid: SELF },
    801: { comm: 'claude', cmdline: ['claude', '--continue'], cwd: '/home/u/proj2', ppid: 800 },
    // Deleted cwd → skipped.
    900: { comm: 'codex', cmdline: ['codex'], cwd: '/tmp/gone (deleted)', ppid: 1 },
    // AutoDev's grok leader daemon (reparented to init) + a provider carrying the loop's env marker.
    960: { comm: 'grok', cmdline: ['/home/u/.grok/bin/grok', 'agent', '--always-approve', 'leader', '--leader-socket', '/home/u/p/.autodev/l.sock'], cwd: '/home/u/p', ppid: 1 },
    970: { comm: 'claude', cmdline: ['claude', '-p', 'x'], cwd: '/home/u/attached', ppid: 1, env: ['HOME=/home/u', 'AUTODEV_LOOP_ROOT=/home/u/attached'] },
    // Unrelated comm never gets its cmdline read as an agent.
    950: { comm: 'python3', cmdline: ['python3', 'claude'], cwd: '/home/u', ppid: 1 },
    [SELF]: { comm: 'autodev', cmdline: ['/opt/AutoDev/autodev'], cwd: '/home/u', ppid: 1 }
  }
}
const excluded = (c: string): boolean => c === ROOT || c.startsWith(ROOT + '/')

test('scanProc: finds the user\'s agents with cwd + start time; skips other users, AutoDev\'s own (ancestry, env marker, grok leader), deleted cwds', async () => {
  const out = await scanProc(fakeProc(world()), { selfPid: SELF, isExcludedCwd: excluded, clkTck: 100 })
  const pids = out.map((a) => a.pid).sort((a, b) => (a ?? 0) - (b ?? 0))
  assert.deepEqual(pids, [200, 211, 300])
  const vs = out.find((a) => a.pid === 200)!
  assert.equal(vs.cwd, '/home/u/code')
  assert.equal(vs.label, 'Claude Code · VS Code')
  assert.equal(vs.source, 'process')
  assert.equal(vs.startedAt, 1_700_000_000_000 + 5000) // btime + 500 ticks / 100
})

test('dedupeAgents: one row per provider+folder; pids merged, oldest start, IDE host wins; running first', async () => {
  const out = dedupeAgents(await scanProc(fakeProc(world()), { selfPid: SELF, isExcludedCwd: excluded }), false)
  assert.equal(out.length, 2)
  const code = out.find((a) => a.cwd === '/home/u/code')!
  assert.deepEqual(code.pids, [200, 211])
  assert.equal(code.pid, 200)
  assert.equal(code.host, 'VS Code')
  assert.equal(code.label, 'Claude Code · VS Code')
  // grok started at tick 700 > claude 500 → newest first.
  assert.equal(out[0].provider, 'grok')
})

test('dedupeAgents: a running process beats a recent session; sessions sorted by recency; Windows paths case-insensitive', () => {
  const s = (cwd: string, t: number, provider: RunningAgent['provider'] = 'claude'): RunningAgent =>
    ({ provider, cwd, host: 'recent session', label: 'x', source: 'session', lastActiveAt: t })
  const p: RunningAgent = { provider: 'claude', cwd: '/a', host: 'terminal', label: 'Claude Code · terminal', source: 'process', pid: 9, startedAt: 1 }
  const out = dedupeAgents([s('/a', 50), p, s('/b', 10), s('/c', 30), s('/c/', 40)], false)
  assert.deepEqual(out.map((a) => [a.cwd, a.source]), [['/a', 'process'], ['/c/', 'session'], ['/b', 'session']])
  const win = dedupeAgents([s('C:\\Code\\App', 1), s('c:\\code\\app\\', 2), s('C:\\Code\\App', 3, 'grok')], true)
  assert.equal(win.length, 2)
  assert.equal(cwdKey('C:\\Code\\App\\', true), 'c:\\code\\app')
})

test('macOS: ps rows (lstart, spaces in paths) + lsof cwd → agents; other uid / AutoDev children excluded', () => {
  const ps = [
    '  100     1   501 Mon Dec 14 09:00:00 2026 /Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    '  200   100   501 Mon Dec 14 09:05:00 2026 /Users/u/Library/Application Support/Code/User/globalStorage/x/claude --output-format stream-json',
    '  300     1   501 Tue Dec 15 10:00:00 2026 /opt/homebrew/bin/grok',
    '  400     1   502 Tue Dec 15 10:00:00 2026 /usr/local/bin/claude',
    '  500     1   501 Tue Dec 15 10:00:00 2026 /usr/local/bin/node /usr/local/lib/node_modules/autodev-cli/bin/autodev.js start /Users/u/p',
    '  501   500   501 Tue Dec 15 10:00:01 2026 /usr/local/bin/claude -p task',
    'garbage line'
  ].join('\n')
  const rows = parsePs(ps)
  assert.equal(rows.length, 6)
  assert.equal(rows[1].startedAt, Date.parse('Dec 14 09:05:00 2026'))
  assert.deepEqual(argvFromPsCommand(rows[1].command).slice(0, 2), ['/Users/u/Library/Application Support/Code/User/globalStorage/x/claude', '--output-format'])
  assert.deepEqual(psAgentPids(rows, 501), [200, 300, 501])
  const cwds = parseLsofCwd('p200\nfcwd\nn/Users/u/code\np300\nfcwd\nn/Users/u/other\np501\nfcwd\nn/Users/u/p\n')
  assert.equal(cwds.get(300), '/Users/u/other')
  const out = agentsFromPs(rows, cwds, { selfPid: 4242, uid: 501, isExcludedCwd: () => false })
  assert.deepEqual(out.map((a) => [a.pid, a.provider, a.host, a.cwd]), [
    [200, 'claude', 'VS Code', '/Users/u/code'],
    [300, 'grok', 'terminal', '/Users/u/other']
  ])
})

test('cwdFromClaudeJsonlTail: newest line with a cwd; tolerates a cut first line', () => {
  const tail = 'tial":1,"cwd":"/broken"}\n' +
    JSON.stringify({ type: 'user', cwd: '/home/u/old' }) + '\n' +
    JSON.stringify({ type: 'assistant', cwd: '/home/u/code' }) + '\n' +
    JSON.stringify({ type: 'summary' }) + '\n'
  assert.equal(cwdFromClaudeJsonlTail(tail), '/home/u/code')
  assert.equal(cwdFromClaudeJsonlTail('{"type":"x"}\n'), null)
})

function fakeSessionFs(files: Record<string, { mtimeMs: number; body?: string }>): SessionFs & { stats: number } {
  const dirs = new Map<string, Set<string>>()
  for (const f of Object.keys(files)) {
    const parts = f.split('/')
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join('/') || '/'
      if (!dirs.has(d)) dirs.set(d, new Set())
      dirs.get(d)!.add(parts[i])
    }
  }
  const self = {
    stats: 0,
    readdir: async (d: string) => { const s = dirs.get(d); if (!s) throw new Error('ENOENT'); return [...s] },
    stat: async (p: string) => {
      self.stats++
      const f = files[p]
      if (f) return { mtimeMs: f.mtimeMs, isDirectory: () => false }
      if (dirs.has(p)) return { mtimeMs: 0, isDirectory: () => true }
      throw new Error('ENOENT')
    },
    readTail: async (p: string, bytes: number) => (files[p]?.body ?? '').slice(-bytes)
  }
  return self
}

test('scanSessionStores: Claude cwd from the transcript (not the lossy dir name), grok url-encoded dirs, 30-min window', async () => {
  const now = 10_000_000
  const H = '/h'
  const fs = fakeSessionFs({
    [`${H}/.claude/projects/-home-u-my-app/s1.jsonl`]: { mtimeMs: now - 60_000, body: JSON.stringify({ cwd: '/home/u/my-app' }) + '\n' },
    [`${H}/.claude/projects/-home-u-my-app/s0.jsonl`]: { mtimeMs: now - 5 * 60_000, body: JSON.stringify({ cwd: '/home/u/WRONG' }) + '\n' },
    [`${H}/.claude/projects/-home-u-old/s.jsonl`]: { mtimeMs: now - 2 * 3600_000, body: JSON.stringify({ cwd: '/home/u/old' }) + '\n' },
    [`${H}/.claude/projects/-office/s.jsonl`]: { mtimeMs: now - 1000, body: JSON.stringify({ cwd: `${ROOT}/o/a` }) + '\n' },
    [`${H}/.grok/sessions/${encodeURIComponent('/home/u/g app')}/id1/chat_history.jsonl`]: { mtimeMs: now - 120_000 },
    [`${H}/.grok/sessions/${encodeURIComponent('/home/u/stale')}/id2/chat_history.jsonl`]: { mtimeMs: now - 3600_000 }
  })
  const out = await scanSessionStores(fs, { home: H, now, isExcludedCwd: excluded, join: (...p) => p.join('/') })
  assert.deepEqual(out.map((a) => [a.provider, a.cwd, a.source]).sort(), [
    ['claude', '/home/u/my-app', 'session'],
    ['grok', '/home/u/g app', 'session']
  ])
  assert.equal(out.find((a) => a.provider === 'claude')!.lastActiveAt, now - 60_000)
})

test('scanSessionStores: bounded by maxStats; missing stores → []', async () => {
  const files: Record<string, { mtimeMs: number; body?: string }> = {}
  for (let i = 0; i < 50; i++) files[`/h/.claude/projects/p${i}/s.jsonl`] = { mtimeMs: 1, body: '{"cwd":"/x"}\n' }
  const fs = fakeSessionFs(files)
  await scanSessionStores(fs, { home: '/h', now: 2, maxStats: 10, isExcludedCwd: () => false, join: (...p) => p.join('/') })
  assert.ok(fs.stats <= 10, `stats ${fs.stats}`)
  assert.deepEqual(await scanSessionStores(fakeSessionFs({}), { home: '/nope', now: 1, isExcludedCwd: () => false, join: (...p) => p.join('/') }), [])
})

test('within: a slow source gives up with the fallback, never rejects', async () => {
  assert.deepEqual(await within(new Promise<number[]>(() => {}), 20, []), [])
  assert.deepEqual(await within(Promise.reject(new Error('x')), 20, ['f']), ['f'])
  assert.deepEqual(await within(Promise.resolve([1]), 20, []), [1])
})

// ── which conversation a Claude process has open ──
const { claudeSessionRecord, agentStillIn, scanProc: scan2, parseWindowsProcesses: win } = await import('../src/main/runningAgents.ts')

test('claudeSessionRecord: only when the record is certainly this process’s', () => {
  const rec = (o: object = {}): string => JSON.stringify({ pid: 7, sessionId: 'abc', procStart: '1815', startedAt: 10_500, ...o })
  assert.deepEqual(claudeSessionRecord(rec(), { pid: 7, startTicks: 1815 }), { sessionId: 'abc' })
  assert.equal(claudeSessionRecord(rec(), { pid: 7, startTicks: 999 }), null, 'a reused process number')
  assert.equal(claudeSessionRecord(rec({ pid: 8 }), { pid: 7, startTicks: 1815 }), null)
  assert.equal(claudeSessionRecord('{half', { pid: 7, startTicks: 1815 }), null)
  assert.deepEqual(claudeSessionRecord(rec(), { pid: 7, startedAt: 10_000 }), { sessionId: 'abc' }, 'clock time elsewhere')
  assert.equal(claudeSessionRecord(rec(), { pid: 7, startedAt: 900_000 }), null)
  assert.equal(claudeSessionRecord(rec(), { pid: 7 }), null)
})

test('npm’s `claude.exe` program name is seen on Linux', async () => {
  const files: Record<string, string> = { '/proc/stat': 'btime 1\n', '/proc/10/comm': 'claude.exe\n', '/proc/10/cmdline': 'claude\0', '/proc/10/stat': '10 (claude.exe) S 1 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 500 0' }
  const list = await scan2({ readdir: async () => ['10'], readFile: async (p) => { if (p in files) return files[p]; throw new Error('x') }, readlink: async () => '/code' }, { selfPid: 1, isExcludedCwd: () => false })
  assert.deepEqual(list.map((x) => x.cwd), ['/code'])
})

test('macOS: a process number taken over by another program is not the session any more', async () => {
  const line = (cmd: string, at = 'Thu Dec 17 10:00:00 2026'): string => `  7     1   501 ${at} ${cmd}`
  const started = Date.parse('Dec 17 10:00:00 2026')
  const look = (text: string, at?: number) => agentStillIn(7, '/code', at, 'darwin', undefined as any, async () => text)
  assert.equal(await look(line('claude --resume x'), started), true)
  assert.equal(await look(line('/usr/bin/vim'), started), false)
  assert.equal(await look(line('claude', 'Thu Dec 17 11:00:00 2026'), started), false, 'a later one')
  assert.equal(await look('', started), false)
})

test('Windows: what AutoDev started is told apart by its parents', () => {
  const list = win(JSON.stringify([
    { ProcessId: 5, ParentProcessId: 1, CommandLine: 'AutoDev.exe' },
    { ProcessId: 6, ParentProcessId: 5, CommandLine: 'node C:\\x\\autodev.js start C:\\o' },
    { ProcessId: 7, ParentProcessId: 6, CommandLine: 'claude.exe', CreationDate: '/Date(1797501048079)/' },
    { ProcessId: 8, ParentProcessId: 1, CommandLine: 'claude.exe' }
  ]), 5)!
  assert.deepEqual(list.map((x) => [x.pid, !!x.owned, x.startedAt]), [[7, true, 1797501048079], [8, false, undefined]])
})

test('a batch of starts: one process list on Windows, with time for PowerShell; a fresh one elsewhere', async () => {
  const { batchScan, scanTimeoutMs } = await import('../src/main/runningAgents.ts')
  for (const [platform, want] of [['win32', 1], ['linux', 3], ['darwin', 3]] as const) {
    let n = 0
    const scan = batchScan(platform, async () => { n++; return [] })
    await Promise.all([scan(), scan()]); await scan()
    assert.equal(n, want, platform)
  }
  assert.ok(scanTimeoutMs('win32') >= 15_000 && scanTimeoutMs('linux') <= 5000)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
