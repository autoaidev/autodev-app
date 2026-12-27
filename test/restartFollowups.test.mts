// Shared-folder leader guard, effective-runner menu fields, and the stop plan.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachedFolderReason, leaderStopPlan, sharedFolderReason } from '../src/main/leaderShare.ts'
import { showFreshBackendRestart } from '../src/renderer/src/lib/freshBackendMenu.ts'
import { importBundled, testDir } from './_bundle.mts'

const lines = (...evs: unknown[]): string => evs.map((e) => JSON.stringify(e)).join('\n') + '\n'
const failedTurn = lines({ hook_event_name: 'UserPromptSubmit' }, { hook_event_name: 'StopFailure' })
const healthyTurn = lines({ hook_event_name: 'UserPromptSubmit' }, { hook_event_name: 'Stop' })

test('leaderStopPlan: stuck restart drops the leader only when nobody else is in the folder', () => {
  assert.deepEqual(leaderStopPlan({ restart: true, freshBackend: true, leaderMode: true, shared: null }), { keepLeader: false, spareLeader: false, log: null })
  const shared = leaderStopPlan({ restart: true, freshBackend: true, leaderMode: true, shared: 'Ada still uses this folder' })
  assert.equal(shared.keepLeader, true)
  assert.equal(shared.spareLeader, true)
  assert.match(shared.log || '', /Ada still uses this folder/)
  assert.match(shared.log || '', /restarting normally/)
})

test('leaderStopPlan: a healthy restart keeps the leader and stays quiet', () => {
  assert.deepEqual(leaderStopPlan({ restart: true, freshBackend: false, leaderMode: true, shared: null }), { keepLeader: true, spareLeader: false, log: null })
  assert.deepEqual(leaderStopPlan({ restart: true, freshBackend: false, leaderMode: true, shared: 'Ada still uses this folder' }), { keepLeader: true, spareLeader: false, log: null })
})

test('leaderStopPlan: user Stop tears the loop down but spares a shared leader', () => {
  const shared = leaderStopPlan({ restart: false, freshBackend: false, leaderMode: true, shared: 'Bob still uses this folder' })
  assert.equal(shared.keepLeader, false)
  assert.equal(shared.spareLeader, true)
  assert.match(shared.log || '', /Bob still uses this folder/)
  assert.doesNotMatch(shared.log || '', /restarting normally/)
  assert.deepEqual(leaderStopPlan({ restart: false, freshBackend: false, leaderMode: true, shared: null }), { keepLeader: false, spareLeader: false, log: null })
})

test('leaderStopPlan: always-open off does not spare or log', () => {
  assert.deepEqual(leaderStopPlan({ restart: true, freshBackend: true, leaderMode: false, shared: 'Ada still uses this folder' }), { keepLeader: true, spareLeader: false, log: null })
  assert.deepEqual(leaderStopPlan({ restart: false, freshBackend: false, leaderMode: false, shared: 'Ada still uses this folder' }), { keepLeader: false, spareLeader: false, log: null })
})

test('sharedFolderReason skips self and treats a single unknown runner as this stop', () => {
  assert.equal(sharedFolderReason('a', [{ id: 'a', name: 'Ann', running: true }, { id: 'b', name: 'Bob', running: false }]), null)
  assert.equal(sharedFolderReason('a', [{ id: 'a', name: 'Ann', running: true }, { id: 'b', name: 'Bob', running: true }]), 'Bob still uses this folder')
  assert.equal(sharedFolderReason(undefined, [{ name: 'Ann', running: true }]), null)
  assert.equal(sharedFolderReason(undefined, [{ name: 'Ann', running: true }, { name: 'Bob', running: true }]), 'Bob still uses this folder')
  assert.equal(sharedFolderReason('a', [{ id: 'b', running: true }]), 'another character still uses this folder')
})

test('attachedFolderReason: two owners, and a remote character is not a local user', () => {
  const owners = [
    { id: 'a', name: 'Ann', slug: 'ann', officeSlug: 'team' },
    { id: 'b', name: 'Bob', slug: 'bob', officeSlug: 'team' }
  ]
  assert.equal(attachedFolderReason('a', [owners[0]], () => ({ online: true })), null)
  assert.equal(attachedFolderReason('a', owners, (o) => (o.id === 'b' ? { online: true, name: 'Robert' } : { online: false })), 'Robert still uses this folder')
  assert.equal(attachedFolderReason('a', owners, (o) => (o.id === 'b' ? { online: true, hostPlace: 'elsewhere', name: 'Bob' } : { online: true })), null)
  assert.equal(attachedFolderReason('a', owners, (o) => (o.id === 'a' ? { online: true, name: 'Ann' } : { online: false })), null)
  assert.equal(attachedFolderReason(undefined, owners, () => ({ online: true })), 'Bob still uses this folder')
})

function workspace(provider: string | undefined, hooks?: string): string {
  const dir = testDir('restart-follow-')
  mkdirSync(join(dir, '.autodev'))
  const settings: Record<string, string> = {}
  if (provider !== undefined) settings.provider = provider
  writeFileSync(join(dir, '.autodev', 'settings.json'), JSON.stringify(settings))
  if (hooks !== undefined) writeFileSync(join(dir, '.autodev', 'hooks-events.jsonl'), hooks)
  return dir
}

function fakeChild(): { pid: number; exitCode: null; signalCode: null; kill: (sig?: string) => boolean; signals: string[] } {
  const signals: string[] = []
  return {
    pid: 2_000_000_001,
    exitCode: null,
    signalCode: null,
    signals,
    kill(sig?: string) { signals.push(sig || 'SIGTERM'); return true }
  }
}

function arm(m: any): { reaped: string[]; logs: string[] } {
  const reaped: string[] = []
  const logs: string[] = []
  m._reapLeader = (p: string) => { reaped.push(p) }
  m._descendantPids = () => []
  m._externalPids = () => []
  m.on('log', (e: { line: string }) => logs.push(e.line))
  return { reaped, logs }
}

test('AgentManager.stop: stuck Restart reaps the leader when the folder is not shared', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager() as any
  const dir = workspace('grok-acp', failedTurn)
  const child = fakeChild()
  m._paths = [dir]
  m._procs.set(dir, child)
  const { reaped } = arm(m)
  m.stop(dir, { keepLeader: true })
  assert.deepEqual(reaped, [dir])
  assert.deepEqual(child.signals, ['SIGTERM'])
})

test('AgentManager.stop: a shared folder restarts normally and does not reap', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager() as any
  const dir = workspace('grok-acp', failedTurn)
  const child = fakeChild()
  m._paths = [dir]
  m._procs.set(dir, child)
  m.setExtraFolderUser(() => 'Ada still uses this folder')
  const { reaped, logs } = arm(m)
  m.stop(dir, { keepLeader: true })
  assert.deepEqual(reaped, [])
  assert.match(logs.join('\n'), /Ada still uses this folder/)
  assert.match(logs.join('\n'), /restarting normally/)
  assert.deepEqual(child.signals, ['SIGTERM'])
})

test('AgentManager.stop: user Stop with a symlink sharer skips the reap and says why', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager() as any
  const real = workspace('grok-acp', failedTurn)
  const link = join(testDir('restart-link-'), 'alias')
  symlinkSync(real, link)
  const child = fakeChild()
  m._paths = [real, link]
  m._procs.set(real, child)
  m._operating.set(link, { name: 'Bob' })
  const { reaped, logs } = arm(m)
  m.stop(real)
  assert.deepEqual(reaped, [])
  assert.match(logs.join('\n'), /Bob still uses this folder/)
  assert.doesNotMatch(logs.join('\n'), /restarting normally/)
  assert.equal(child.signals[0], 'SIGTERM')
})

test('AgentManager.stop: user Stop with no sharer reaps the leader', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager() as any
  const dir = workspace('grok-acp', failedTurn)
  const child = fakeChild()
  m._paths = [dir]
  m._procs.set(dir, child)
  const { reaped } = arm(m)
  m.stop(dir)
  assert.deepEqual(reaped, [dir])
})

test('AgentManager.stop: a healthy restart with a sharer keeps the leader and does not say it is restarting normally', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager() as any
  const dir = workspace('grok-acp', healthyTurn)
  const child = fakeChild()
  m._paths = [dir]
  m._procs.set(dir, child)
  m.setExtraFolderUser(() => 'Ada still uses this folder')
  const { reaped, logs } = arm(m)
  m.stop(dir, { keepLeader: true })
  assert.deepEqual(reaped, [])
  assert.doesNotMatch(logs.join('\n'), /restarting normally/)
  assert.deepEqual(child.signals, ['SIGTERM'])
})

test('AgentManager.stop: a character in a different folder does not protect the leader', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager() as any
  const dir = workspace('grok-acp', failedTurn)
  const other = workspace('grok-acp', failedTurn)
  const child = fakeChild()
  m._paths = [dir, other]
  m._procs.set(dir, child)
  m._operating.set(other, { name: 'Zoe' })
  const { reaped, logs } = arm(m)
  m.stop(dir, { keepLeader: true })
  assert.deepEqual(reaped, [dir])
  assert.doesNotMatch(logs.join('\n'), /Zoe/)
})

test('AgentManager.stop: a same-folder row that is not running does not protect the leader', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager() as any
  const real = workspace('grok-acp', failedTurn)
  const link = join(testDir('restart-idle-'), 'alias')
  symlinkSync(real, link)
  const child = fakeChild()
  m._paths = [real, link]
  m._procs.set(real, child)
  const { reaped } = arm(m)
  m.stop(real, { keepLeader: true })
  assert.deepEqual(reaped, [real])
})

test('AgentManager.stop: the last of two running rows is the one that reaps', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager() as any
  const real = workspace('grok-acp', failedTurn)
  const link = join(testDir('restart-seq-'), 'alias')
  symlinkSync(real, link)
  m._paths = [real, link]
  m._procs.set(real, fakeChild())
  m._procs.set(link, fakeChild())
  const { reaped } = arm(m)
  m.stop(real)
  assert.deepEqual(reaped, [])
  m.stop(link)
  assert.deepEqual(reaped, [link])
})

test('runningCharacterSharing: the operate path does not count its own leader PTY', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager() as any
  const real = workspace('grok-acp', failedTurn)
  const link = join(testDir('restart-op-'), 'alias')
  symlinkSync(real, link)
  m._paths = [real, link]
  m._operating.set(real, { name: 'Self' })
  m._operating.set(link, { name: 'Bob' })
  m.setExtraFolderUser(() => 'another session still uses this folder')
  assert.equal(m.runningCharacterSharing(real), 'another session still uses this folder')
  assert.equal(m.runningCharacterSharing(real, { leaderPtys: false }), 'Bob still uses this folder')
  m._operating.delete(link)
  assert.equal(m.runningCharacterSharing(real, { leaderPtys: false }), null)
  const dropped = m.leaderStopDecision(real, true, { leaderPtys: false })
  assert.equal(dropped.keepLeader, false)
  assert.equal(dropped.spareLeader, false)
})

test('AgentManager.stop: a non-grok loop does not reap even when a sharer is reported', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager() as any
  const dir = workspace('claude', failedTurn)
  const child = fakeChild()
  m._paths = [dir]
  m._procs.set(dir, child)
  m.setExtraFolderUser(() => 'Ada still uses this folder')
  const { reaped, logs } = arm(m)
  m.stop(dir, { keepLeader: true })
  assert.deepEqual(reaped, [])
  assert.deepEqual(logs, [])
  assert.equal(child.signals[0], 'SIGINT')
})

function electronStub(userData: string): string {
  return `
    const userData = ${JSON.stringify(userData)}
    export const app = { getPath: () => userData, getAppPath: () => userData, getVersion: () => '0.0.0-test', isPackaged: false, on() {}, whenReady: () => Promise.resolve() }
    export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => String(b) }
    export const shell = { openPath: async () => '', openExternal: async () => {} }
    export const BrowserWindow = class { static getAllWindows() { return [] } static getFocusedWindow() { return null } }
    export const ipcMain = { handle() {}, on() {}, removeHandler() {} }
    export const clipboard = { readText() { return '' }, read() { return '' }, readImage() { return { isEmpty() { return true }, toPNG() { return Buffer.alloc(0) } } } }
    export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }
    export default { app, safeStorage, shell, BrowserWindow, ipcMain, clipboard, dialog }
  `
}

async function managerWithSettings(settings: object): Promise<any> {
  const userData = testDir('runner-settings-')
  writeFileSync(join(userData, 'app-settings.json'), JSON.stringify(settings))
  const { AgentManager } = await importBundled('src/main/agentManager.ts', { stubs: { electron: electronStub(userData) } })
  return new AgentManager()
}

test('readState exposes the effective runner the fresh-backend menu uses', async () => {
  const m = await managerWithSettings({ defaultProvider: 'grok-acp', alwaysOpenSessions: true })
  const none = workspace(undefined, failedTurn)
  const state = m.readState(none)
  assert.equal(state.provider, undefined)
  assert.equal(state.effectiveProvider, 'grok-acp')
  assert.equal(state.alwaysOpenSessions, true)
  assert.equal(m.needsFreshBackend(none), true)
  assert.equal(showFreshBackendRestart(state), true)

  const ownClaude = workspace('claude', failedTurn)
  const claude = m.readState(ownClaude)
  assert.equal(claude.effectiveProvider, 'claude')
  assert.equal(m.needsFreshBackend(ownClaude), false)
  assert.equal(showFreshBackendRestart(claude), false)

  const ownGrok = workspace('grok-tui', failedTurn)
  const grok = m.readState(ownGrok)
  assert.equal(grok.effectiveProvider, 'grok-tui')
  assert.equal(m.needsFreshBackend(ownGrok), true)
  assert.equal(showFreshBackendRestart(grok), true)

  const emptyKey = testDir('restart-empty-provider-')
  mkdirSync(join(emptyKey, '.autodev'))
  writeFileSync(join(emptyKey, '.autodev', 'settings.json'), JSON.stringify({ provider: '' }))
  writeFileSync(join(emptyKey, '.autodev', 'hooks-events.jsonl'), failedTurn)
  assert.equal(m.readState(emptyKey).effectiveProvider, 'grok-acp')
  assert.equal(m.needsFreshBackend(emptyKey), true)
})

test('readState: always-open off hides the fresh-backend item and a restart does not reap', async () => {
  const m = await managerWithSettings({ defaultProvider: 'grok-acp', alwaysOpenSessions: false })
  const dir = workspace('grok-acp', failedTurn)
  const state = m.readState(dir)
  assert.equal(state.effectiveProvider, 'grok-acp')
  assert.equal(state.alwaysOpenSessions, false)
  assert.equal(showFreshBackendRestart(state), false)
  const child = fakeChild()
  m._paths = [dir]
  m._procs.set(dir, child)
  const { reaped, logs } = arm(m)
  m.stop(dir, { keepLeader: true })
  assert.deepEqual(reaped, [])
  assert.deepEqual(logs, [])
})

test('AgentManager.stop: a spared leader is not SIGKILLed with the loop\'s descendants', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager() as any
  const dir = workspace('grok-acp')
  const LEADER = 2_000_000_101, KEEPALIVE = 2_000_000_102, LEADER_CHILD = 2_000_000_103, TURN = 2_000_000_104
  writeFileSync(join(dir, '.autodev', 'leader.json'), JSON.stringify({ pid: LEADER, keepalivePid: KEEPALIVE }))
  const child = fakeChild()
  m._paths = [dir]
  m._procs.set(dir, child)
  m.setExtraFolderUser(() => 'Ada still uses this folder')
  const { reaped } = arm(m)
  // The leader and keepalive are still ppid-descendants of the loop that spawned them.
  m._descendantPids = (roots: number[]) => roots.includes(child.pid)
    ? [LEADER, KEEPALIVE, LEADER_CHILD, TURN]
    : roots.includes(LEADER) ? [LEADER_CHILD] : []
  const killed: number[] = []
  const realKill = process.kill
  const realTimeout = globalThis.setTimeout
  ;(process as any).kill = (pid: number) => { killed.push(pid); return true }
  ;(globalThis as any).setTimeout = (fn: () => void) => { fn(); return { unref() {} } }
  try { m.stop(dir) } finally {
    ;(process as any).kill = realKill
    ;(globalThis as any).setTimeout = realTimeout
  }
  assert.deepEqual(reaped, [])
  assert.deepEqual(killed, [TURN], 'only the in-flight turn dies; the shared leader tree stays up')
})

test('AgentManager.stop: an unshared Stop still SIGKILLs the whole descendant tree', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager() as any
  const dir = workspace('grok-acp')
  writeFileSync(join(dir, '.autodev', 'leader.json'), JSON.stringify({ pid: 2_000_000_201 }))
  const child = fakeChild()
  m._paths = [dir]
  m._procs.set(dir, child)
  const { reaped } = arm(m)
  m._descendantPids = (roots: number[]) => roots.includes(child.pid) ? [2_000_000_201, 2_000_000_202] : []
  const killed: number[] = []
  const realKill = process.kill
  const realTimeout = globalThis.setTimeout
  ;(process as any).kill = (pid: number) => { killed.push(pid); return true }
  ;(globalThis as any).setTimeout = (fn: () => void) => { fn(); return { unref() {} } }
  try { m.stop(dir) } finally {
    ;(process as any).kill = realKill
    ;(globalThis as any).setTimeout = realTimeout
  }
  assert.deepEqual(reaped, [dir])
  assert.deepEqual(killed, [2_000_000_201, 2_000_000_202])
})

test('agentEqual sees a runner or always-open change, so the fresh-backend item follows Settings', async () => {
  const model = await importBundled('src/renderer/src/services/model.ts')
  const a = { path: '/w/x', name: 'x', running: true, activity: 'idle', tasks: { total: 0, remaining: 0, done: 0 }, effectiveProvider: 'grok-acp', alwaysOpenSessions: true }
  assert.equal(model.agentEqual(a, { ...a }), true)
  assert.equal(model.agentEqual(a, { ...a, alwaysOpenSessions: false }), false)
  assert.equal(model.agentEqual(a, { ...a, effectiveProvider: 'claude' }), false)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
