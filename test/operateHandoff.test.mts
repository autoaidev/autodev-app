// Connect must not kill a loop until operate() has passed every check, and the
// success path must wait for that lock. Outside leader mode the provider child
// is part of the stop set; in leader mode only the loop pid is.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handoffOperate } from '../src/main/operateHandoff.ts'
import { operateStopSet, type ProcNode } from '../src/main/operateStop.ts'

const PRECONDITIONS = [
  'Not connected to a pixel-office.',
  'Couldn\'t bind this character to the office for the ACP loop — refused',
  'Not started: your own session has, or may have, the conversation open that this agent would continue. Two copies at once lose messages. Close that session first.',
  'AutoDev needs Node.js 22.12 or newer to run its CLI.'
]

test('a failed operate precondition leaves an external loop untouched', async () => {
  for (const error of PRECONDITIONS) {
    let stopped = false
    const r = await handoffOperate({
      path: '/work/office/agent',
      loopRunning: true,
      alreadyOperating: false,
      provider: 'grok-acp',
      prepare: async () => ({ error }),
      releaseLock: async () => { stopped = true; return true }
    })
    assert.equal(stopped, false, error)
    assert.deepEqual(r, { error })
  }
})

test('the success path waits for the lock before the new session is launched', async () => {
  const order: string[] = []
  let openGate: () => void = () => {}
  const gate = new Promise<void>((resolve) => { openGate = resolve })
  const pending = handoffOperate({
    path: '/work/office/agent',
    loopRunning: true,
    alreadyOperating: false,
    provider: 'claude',
    prepare: async () => { order.push('prepare'); return { ok: true as const, cwd: '/work/office/agent' } },
    releaseLock: () => {
      order.push('release-start')
      return gate.then(() => { order.push('release-end'); return true })
    },
    launch: async (prepared) => { order.push('launch'); return prepared }
  })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(order, ['prepare', 'release-start'])
  openGate()
  const r = await pending
  assert.deepEqual(order, ['prepare', 'release-start', 'release-end', 'launch'])
  assert.equal(r.ok, true)
  if (!('ok' in r) || !r.ok) return
  assert.deepEqual(r.previousLoop, { path: '/work/office/agent', provider: 'claude' })
})

test('a launch that fails after the lock is released offers Restart previous', async () => {
  let waited = false
  const r = await handoffOperate({
    path: '/work/office/agent',
    loopRunning: true,
    alreadyOperating: false,
    provider: 'grok-acp',
    prepare: async () => ({ ok: true as const, cwd: '/work/office/agent' }),
    releaseLock: async () => { waited = true; return true },
    launch: async () => ({ error: 'Could not start the session: bind error' })
  })
  assert.equal(waited, true)
  assert.deepEqual(r, {
    error: 'Could not start the session: bind error',
    restartPrevious: { path: '/work/office/agent', provider: 'grok-acp' }
  })
})

test('a launch failure with no loop running does not offer a restart', async () => {
  const r = await handoffOperate({
    path: '/work/office/agent',
    loopRunning: false,
    alreadyOperating: false,
    prepare: async () => ({ ok: true as const, cwd: '/work/office/agent' }),
    releaseLock: async () => false,
    launch: async () => ({ error: 'pty failed' })
  })
  assert.deepEqual(r, { error: 'pty failed' })
})

test('an already-operating folder is not stopped again', async () => {
  let stopped = false
  const r = await handoffOperate({
    path: '/work/office/agent',
    loopRunning: true,
    alreadyOperating: true,
    prepare: async () => ({ ok: true as const, cwd: '/work/office/agent' }),
    releaseLock: async () => { stopped = true; return true }
  })
  assert.equal(stopped, false)
  assert.equal('previousLoop' in r, false)
})

// Loop 100, its provider 200, that provider's child 201, and an unrelated 300.
const tree: ProcNode[] = [
  { pid: 100, ppid: 1 },
  { pid: 200, ppid: 100 },
  { pid: 201, ppid: 200 },
  { pid: 300, ppid: 1 }
]

test('leader mode stops the loop pid and leaves the provider tree alone', () => {
  const plan = operateStopSet(tree, [100], true)
  assert.deepEqual(plan.signal, [100])
  assert.deepEqual(plan.treeKill, [])
  assert.ok(!plan.signal.includes(200))
  assert.ok(!plan.signal.includes(201))
})

test('outside leader mode the provider child is stopped with the loop', () => {
  const plan = operateStopSet(tree, [100], false)
  assert.deepEqual(plan.signal, [100, 200, 201])
  assert.deepEqual(plan.treeKill, [100])
  assert.ok(!plan.signal.includes(300))
})

test('with no visible tree, outside leader mode still tree-kills the loop pid', () => {
  // Windows has no /proc snapshot. killTree (taskkill /T) is the whole tree.
  const plain = operateStopSet([], [100], false)
  assert.deepEqual(plain.signal, [100])
  assert.deepEqual(plain.treeKill, [100])
  const leader = operateStopSet([], [100], true)
  assert.deepEqual(leader.signal, [100])
  assert.deepEqual(leader.treeKill, [])
})

test('two loops each take their own provider child outside leader mode', () => {
  const nodes: ProcNode[] = [
    { pid: 10, ppid: 1 },
    { pid: 11, ppid: 10 },
    { pid: 20, ppid: 1 },
    { pid: 21, ppid: 20 }
  ]
  const leader = operateStopSet(nodes, [10, 20], true)
  assert.deepEqual(leader.signal, [10, 20])
  assert.deepEqual(leader.treeKill, [])
  const plain = operateStopSet(nodes, [10, 20], false)
  assert.deepEqual(plain.signal, [10, 20, 11, 21])
  assert.deepEqual(plain.treeKill, [10, 20])
})
