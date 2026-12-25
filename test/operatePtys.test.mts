// An Agents-tab row exists exactly as long as its Operate terminal (src/main/operatePtys.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OperatePtys } from '../src/main/operatePtys.ts'

function rig(over: Record<string, unknown> = {}) {
  const rows = new Set<string>(), live = new Set<string>(), own: string[] = []
  const o: any = { permit: true, fails: false, ...over }
  const p = new OperatePtys<{ name: string }>({
    spawn: (id) => { if (o.fails) return { error: 'no such program' }; live.add(id); return { ok: true } },
    isLive: (id) => live.has(id), isOwnFolder: (cwd) => cwd === '/code', takePermit: () => o.permit,
    register: (cwd) => rows.add(cwd), endOperate: (cwd) => rows.delete(cwd), ownStarted: (id) => own.push(id)
  })
  return { p, rows, live, own, o }
}

test('a user’s own session: the row appears with its terminal, not before', () => {
  const { p, rows, own } = rig()
  p.announce('/code', { name: 'CEO' })
  assert.deepEqual([...rows], [])
  assert.deepEqual(p.spawn('op-t-1', { cwd: '/code' }), { ok: true })
  assert.deepEqual([[...rows], own], [['/code'], ['op-t-1']])
  assert.deepEqual(p.spawn('op-t-1', { cwd: '/code' }), { ok: true }, 'a remounted pane asks again: still the same one')
})

test('refused → no terminal and no row left behind', () => {
  const { p, rows, live } = rig({ permit: false })
  rows.add('/code')
  assert.ok('error' in p.spawn('op-t-1', { cwd: '/code' }))
  assert.deepEqual([[...rows], [...live], [...p.cwds]], [[], [], []])
})

test('a terminal that can’t start takes its row with it; a running one keeps its row', () => {
  const { p, rows, o } = rig()
  rows.add('/d')
  o.fails = true
  assert.ok('error' in p.spawn('op-t-2', { cwd: '/d' }))
  assert.deepEqual([...rows], [])
  o.fails = false
  rows.add('/d'); p.spawn('op-t-3', { cwd: '/d' })
  o.fails = true; p.spawn('op-t-4', { cwd: '/d' })
  assert.deepEqual([...rows], ['/d'])
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
