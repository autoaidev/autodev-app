// "Connect" on a character run by the user's own session while none is running.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RESTART_GAP_MS, OwnSessionStarter, openVerdict, resumeCommand, knownPlace, type AgentProcess } from '../src/main/ownSessionStart.ts'
import { parseWindowsProcesses, scanProc, classifyAgentArgv } from '../src/main/runningAgents.ts'

const ID = '0305b849-5bc3-46cb-968a-e30a8d15e8b1'
const sameFolder = (a: string, b: string): boolean => a === b
const proc = (o: Partial<AgentProcess> = {}): AgentProcess => ({ provider: 'claude', cwd: '/elsewhere', host: 'VS Code', argv: ['claude'], record: { sessionId: 'another' }, ...o })
const verdict = (ps: AgentProcess[] | null, sessionId: string | undefined = ID) => openVerdict(ps, { folder: '/code', provider: 'claude', sessionId, sameFolder })

test('is the conversation open anywhere?', () => {
  assert.deepEqual(verdict([]), { open: 'no' })
  assert.deepEqual(verdict([proc(), proc({ provider: 'grok', cwd: '/code' })]), { open: 'no' }, 'it says it has another one open; another agent')
  assert.deepEqual(verdict([proc({ cwd: '/code' })]), { open: 'yes', place: 'VS Code' })
  assert.deepEqual(verdict([proc({ argv: ['claude', `--resume=${ID}`] })]), { open: 'yes', place: 'VS Code' }, 'by id, wherever it runs')
})

test('opened from another folder (a worktree, a picker): found by Claude’s own record', () => {
  assert.deepEqual(verdict([proc({ cwd: '/code-worktree', record: { sessionId: ID } })]), { open: 'yes', place: 'VS Code' })
})

test('a one-off `claude -p --continue` in the folder has it open too', () => {
  assert.equal(verdict([proc({ cwd: '/code', argv: ['claude', '-p', '--continue', 'x'], oneShot: true } as any)]).open, 'yes')
})

test('can’t be told → unknown, never “no”', () => {
  assert.deepEqual(verdict(null), { open: 'unknown' })
  assert.deepEqual(verdict([proc({ record: undefined })]), { open: 'unknown' }, 'a Claude elsewhere without a trustworthy record')
  assert.deepEqual(verdict([proc({ record: undefined, argv: ['claude', '--resume', 'adee2a32-138d-439f-851d-70fff30f8020'] })]), { open: 'unknown' }, 'it can have moved on since')
  assert.deepEqual(openVerdict([proc({ provider: 'opencode' , record: undefined })], { folder: '/code', provider: 'opencode', sessionId: 'ses_1234567890abcdef', sameFolder }), { open: 'unknown' })
  assert.deepEqual(openVerdict([proc({ record: undefined })], { folder: '/code', provider: 'claude', sameFolder }), { open: 'no' }, 'a new conversation collides with nothing')
})

test('a place is named only when known', () => {
  assert.equal(knownPlace({ host: 'VS Code' }), 'VS Code')
  assert.equal(knownPlace({ host: 'terminal', tty: true }), 'a terminal')
  assert.equal(knownPlace({ host: 'terminal' }), undefined)
})

test('the command: the last conversation, the user’s own settings, no extra flags', () => {
  assert.equal(resumeCommand('claude', ID), `claude --resume ${ID}`)
  assert.equal(resumeCommand('claude'), 'claude')
  assert.equal(resumeCommand('grok', 'x'), 'grok --continue')
  assert.equal(resumeCommand('mystery', 'x'), null)
  assert.equal(resumeCommand('claude', 'x; rm -rf /'), null)
  for (const p of ['claude', 'grok', 'opencode', 'copilot']) assert.doesNotMatch(resumeCommand(p, ID)!, /skip|bypass|approve|mcp|allow|settings/i)
})

function rig(over: Record<string, any> = {}) {
  const s: any = { now: 1e12, writtenAt: undefined, lastSeen: undefined, procs: [], checks: 0, here: false, id: ID, missing: null, ...over }
  const starter = new OwnSessionStarter({
    conversation: async () => ({ provider: 'claude', id: s.id, writtenAt: s.writtenAt }), lastSeen: () => s.lastSeen,
    processes: async () => { s.checks++; return typeof s.procs === 'function' ? s.procs() : s.procs },
    sameFolder, startedHere: () => s.here, missing: () => s.missing, now: () => s.now, sleep: async (ms) => { s.now += ms }
  })
  return { s, starter }
}

test('checks right before starting, and only what it checked may be spawned, once', async () => {
  const { s, starter } = rig()
  const r: any = await starter.start('/code')
  assert.deepEqual([r.ok, r.command, r.resumed], [true, `claude --resume ${ID}`, true])
  assert.equal(s.checks, 1)
  assert.equal(starter.take('/code', 'claude'), false)
  assert.equal(starter.take('/other', r.command), false)
  assert.equal(starter.take('/code', r.command), true)
  assert.equal(starter.take('/code', r.command), false)
})

test('no earlier conversation → a new one', async () => {
  const r: any = await rig({ id: undefined }).starter.start('/code')
  assert.deepEqual([r.command, r.resumed], ['claude', false])
})

test('open elsewhere since the card was drawn, or not knowable → nothing starts, and it says why', async () => {
  const open = rig({ procs: [proc({ cwd: '/code' })] })
  const r: any = await open.starter.start('/code')
  assert.equal(r.readOnly, true)
  assert.match(r.reason, /already running in VS Code/)
  assert.equal(open.starter.take('/code', `claude --resume ${ID}`), false)
  const unknown: any = await rig({ procs: null }).starter.start('/code')
  assert.equal(unknown.readOnly, true)
  assert.match(unknown.reason, /couldn’t tell/)
  assert.doesNotMatch(unknown.reason, /VS Code/)
})

test('a double click starts one', async () => {
  const { s, starter } = rig()
  const both: any[] = await Promise.all([starter.start('/code'), starter.start('/code')])
  assert.deepEqual(both.map((r) => !!r.ok), [true, false])
  assert.equal((await starter.start('/code') as any).error, 'Already connecting.', 'until that one was spawned')
  assert.equal(starter.take('/code', both[0].command), true)
  s.here = true
  assert.ok((await starter.start('/code') as any).error)
})

test('restart: waits for our own terminal’s process to be gone', async () => {
  let n = 0
  const { starter } = rig({ procs: () => (++n < 3 ? [proc({ cwd: '/code' })] : []) })
  starter.closed('/code')
  assert.equal((await starter.start('/code') as any).ok, true)
})

test('a missing program is an error, not a start', async () => {
  const r: any = await rig({ missing: 'Claude Code not found' }).starter.start('/code')
  assert.equal(r.error, 'Claude Code not found')
})

test('the process list: AutoDev’s own included, unreadable folders kept, one-off runs marked', async () => {
  const files: Record<string, string> = {
    '/proc/stat': 'btime 1\n',
    '/proc/10/comm': 'claude\n', '/proc/10/cmdline': `claude\0--resume\0${ID}\0`, '/proc/10/stat': '10 (claude) S 999 1 1 34816 0 0 0 0 0 0 0 0 0 0 0 0 0 0 500 0', '/proc/10/status': 'Uid:\t5\t5\t5\t5\n',
    '/proc/11/comm': 'claude\n', '/proc/11/cmdline': 'claude\0', '/proc/11/stat': '11 (claude) S 1 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 500 0', '/proc/11/status': 'Uid:\t5\t5\t5\t5\n',
    '/proc/12/comm': 'claude\n', '/proc/12/cmdline': 'claude\0', '/proc/12/stat': '12 (claude) S 1 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 500 0', '/proc/12/status': 'Uid:\t6\t6\t6\t6\n'
  }
  const fs = {
    readdir: async () => ['10', '11', '12', 'self'],
    readFile: async (p: string) => { if (p in files) return files[p]; throw new Error('ENOENT') },
    readlink: async (p: string) => { if (p === '/proc/10/cwd') return '/code'; throw new Error('EACCES') }
  }
  const list = await scanProc(fs, { selfPid: 999, isExcludedCwd: () => false, everything: { uid: 5 } })
  assert.deepEqual(list.map((p) => [p.pid, p.cwd, p.tty]), [[10, '/code', true], [11, '', undefined]], 'another user’s is none of ours')
  assert.equal(classifyAgentArgv(['claude', '-p', 'x'])?.oneShot, true)
})

test('Windows: command lines, or null when there is no list', () => {
  assert.equal(parseWindowsProcesses(''), null)
  assert.equal(parseWindowsProcesses('[]'), null)
  const list = parseWindowsProcesses(JSON.stringify([
    { ProcessId: 1, CommandLine: null, ExecutablePath: null },
    { ProcessId: 2, CommandLine: `"C:\\Users\\A B\\.vscode\\extensions\\x\\claude.exe" --resume=${ID}` }
  ]))!
  assert.deepEqual(list.map((p) => [p.pid, p.provider, p.host, p.argv?.[1]]), [[2, 'claude', 'VS Code', `--resume=${ID}`]])
  assert.equal(verdict(list as any).open, 'yes')
})

test('a moment after it was in use (VS Code restarting) → asks, and checks again after the yes', async () => {
  for (const over of [{ lastSeen: 1e12 - 20_000 }, { writtenAt: 1e12 - 20_000 }]) {
    const { s, starter } = rig(over)
    const r: any = await starter.start('/code')
    assert.match(r.ask, /in use a moment ago/)
    assert.doesNotMatch(r.ask, /VS Code/)
    assert.equal(starter.take('/code', `claude --resume ${ID}`), false, 'nothing may start yet')
    s.procs = [proc({ cwd: '/code' })]
    assert.equal((await starter.start('/code', undefined, { evenIfRecent: true }) as any).readOnly, true, 'it did come back')
    s.procs = []
    assert.equal((await starter.start('/code', undefined, { evenIfRecent: true }) as any).ok, true)
  }
  assert.equal((await rig({ lastSeen: 1e12 - RESTART_GAP_MS - 1, writtenAt: 1e12 - RESTART_GAP_MS - 1 }).starter.start('/code') as any).ok, true)
  const own = rig({ writtenAt: 1e12 })
  own.starter.closed('/code')
  assert.equal((await own.starter.start('/code') as any).ok, true, 'what our own terminal just wrote is no reason to ask')
})

test('may an agent of ours continue a default folder’s conversation?', async () => {
  const ask = async (over: object): Promise<string> => (await rig(over).starter.inUse('/code', 'claude')).open
  assert.equal(await ask({}), 'no')
  assert.equal(await ask({ procs: [proc({ cwd: '/code' })] }), 'yes')
  assert.equal(await ask({ procs: [proc({ cwd: '/code', owned: true })] }), 'no', 'AutoDev’s own agent there is not the user')
  assert.equal(await ask({ procs: [proc({ record: { sessionId: ID } })] }), 'yes', 'from another folder')
  assert.equal(await ask({ procs: null }), 'unknown')
  assert.equal(await ask({ procs: null, id: undefined }), 'no', 'there is nothing to continue')
  assert.equal(await ask({ lastSeen: 1e12 - 1000 }), 'yes', 'in the gap of a restart')
})

test('may a loop of ours start? it resumes its own stored session, so the user’s next to it is no conflict', async () => {
  const OWN = 'aaaaaaaa-1111-4111-8111-111111111111'
  const ask = (provider: string, o: object, over: object): Promise<boolean> => rig(over).starter.loopWouldJoin('/code', provider, { fallback: false, ...o })
  const unrelated = (provider: string, cwd = '/elsewhere') => proc({ provider, cwd, record: undefined, argv: [provider] })
  // Unrelated agents elsewhere, with or without a folder (Windows), or no list at all.
  for (const provider of ['opencode', 'copilot', 'grok', 'claude']) for (const procs of [[unrelated(provider)], [unrelated(provider, '')], null]) {
    assert.equal(await ask(provider, { stored: OWN, fallback: provider !== 'copilot' }, { procs }), false, provider)
    assert.equal(await ask(provider, { fallback: true }, { procs }), false, `${provider}, newest`)
  }
  // The project is open in VS Code, on the user's own conversation.
  assert.equal(await ask('claude', { stored: OWN }, { procs: [proc({ cwd: '/code', record: { sessionId: ID } })] }), false)
  assert.equal(await ask('copilot', { stored: OWN }, { procs: [unrelated('copilot', '/code')] }), false, 'the newest one there is the user’s')
  assert.equal(await ask('claude', { stored: undefined }, { procs: [proc({ cwd: '/code' })] }), false, 'nothing stored: it starts a new one')
  assert.equal(await ask('claude', { stored: OWN }, { lastSeen: 1e12 - 1000 }), false)
  // Really the same one.
  assert.equal(await ask('claude', { stored: ID }, { procs: [proc({ cwd: '/other', record: { sessionId: ID } })] }), true)
  assert.equal(await ask('grok', { stored: ID }, { procs: [proc({ provider: 'grok', cwd: '', record: undefined, argv: ['grok', '--resume', ID] })] }), true)
  assert.equal(await ask('copilot', { stored: ID }, { procs: [unrelated('copilot', '/code')] }), true, 'in the folder, and its own is the newest')
  // Runners that take the newest one: a session in the folder, or one that just left it.
  assert.equal(await ask('grok', { fallback: true }, { procs: [unrelated('grok', '/code')] }), true)
  assert.equal(await ask('grok', { fallback: true }, { lastSeen: 1e12 - 1000 }), true)
  assert.equal(await ask('grok', { stored: ID, fallback: true }, { procs: [{ ...unrelated('grok', '/code'), owned: true }] }), false, 'AutoDev’s own')
})

test('a batch can share one process list', async () => {
  let scans = 0
  const processes = async () => { scans++; return [] }
  const { s, starter } = rig()
  await starter.loopWouldJoin('/code', 'claude', { stored: ID, fallback: false, processes })
  assert.deepEqual([scans, s.checks], [1, 0])
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
