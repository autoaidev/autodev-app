// Connect's PTY and AgentManager.start share one env builder. The only intended
// difference is AUTODEV_EXIT_WITH_PARENT, which a PTY must not inherit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loopLaunchEnv } from '../src/main/loopLaunchEnv.ts'
import { installTempCleanup } from './tmp.mts'

installTempCleanup()

test('operate and start match aside from exit-with-parent', () => {
  const flags = [false, true]
  for (const leader of flags) {
    for (const attached of flags) {
      for (const electronRunAsNode of flags) {
        for (const root of [null, '/custom/root']) {
          const common = { leader, attached, electronRunAsNode, customWorkspaceRoot: root }
          const operate = loopLaunchEnv({ ...common, exitWithParent: false })
          const start = loopLaunchEnv({ ...common, exitWithParent: true })
          assert.equal(operate.env.AUTODEV_EXIT_WITH_PARENT, undefined)
          assert.equal(start.env.AUTODEV_EXIT_WITH_PARENT, '1')
          const { AUTODEV_EXIT_WITH_PARENT: _ignored, ...startRest } = start.env
          assert.deepEqual(operate.env, startRest)
          assert.deepEqual(operate.unset, start.unset)
        }
      }
    }
  }
  const electron = loopLaunchEnv({ electronRunAsNode: true, exitWithParent: false })
  assert.deepEqual(electron.unset, ['AUTODEV_ATTACHED', 'AUTODEV_EXIT_WITH_PARENT'])
  assert.equal(electron.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(electron.env.NODE_NO_WARNINGS, '1')
  const system = loopLaunchEnv({ electronRunAsNode: false, exitWithParent: false })
  assert.deepEqual(system.unset, ['AUTODEV_ATTACHED', 'AUTODEV_EXIT_WITH_PARENT', 'ELECTRON_RUN_AS_NODE'])
  assert.equal(system.env.ELECTRON_RUN_AS_NODE, undefined)
  const attached = loopLaunchEnv({ attached: true, leader: true, customWorkspaceRoot: '/ws', exitWithParent: false })
  assert.equal(attached.env.AUTODEV_ATTACHED, '1')
  assert.equal(attached.env.AUTODEV_GROK_LEADER, '1')
  assert.equal(attached.env.AUTODEV_WORKSPACE_ROOT, '/ws')
})

test('operate, start, and office:operate all use the shared helpers', () => {
  const operate = readFileSync(new URL('../src/main/operateCommand.ts', import.meta.url), 'utf8')
  const office = readFileSync(new URL('../src/main/pixelOffice.ts', import.meta.url), 'utf8')
  const manager = readFileSync(new URL('../src/main/agentManager.ts', import.meta.url), 'utf8')
  const index = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  assert.match(operate, /loopLaunchEnv\(/)
  assert.match(office, /loopLaunchEnv\(/)
  assert.match(manager, /loopLaunchEnv\(/)
  assert.match(manager, /exitWithParent: true/)
  assert.match(operate, /exitWithParent: false/)
  const op = index.indexOf("ipcMain.handle('office:operate'")
  assert.ok(op >= 0)
  const next = index.indexOf("ipcMain.handle('office:connectOwnSession'", op)
  const slice = index.slice(op, next)
  assert.match(slice, /handoffOperate\(/)
  assert.match(slice, /prepare: \(\) => office\.operate\(/)
  assert.match(slice, /releaseLock:/)
  assert.doesNotMatch(slice.slice(0, slice.indexOf('handoffOperate')), /releaseLockForOperate/)
  // Leader mode is the running loop, captured before operate() rewrites provider.
  const leaderAt = slice.indexOf('leaderModeFor(cwd)')
  assert.ok(leaderAt >= 0 && leaderAt < slice.indexOf('handoffOperate('))
  assert.match(slice, /releaseLockForOperate\(cwd, leaderAtStop\)/)
  const handoff = readFileSync(new URL('../src/main/operateHandoff.ts', import.meta.url), 'utf8')
  const prepAt = handoff.indexOf('await opts.prepare()')
  const relAt = handoff.indexOf('await opts.releaseLock()')
  assert.ok(prepAt >= 0 && relAt > prepAt, 'the lock wait is after every operate() check')
  const method = manager.indexOf('async releaseLockForOperate')
  assert.ok(method >= 0)
  const body = manager.slice(method, manager.indexOf('\n  /**\n   * Stop a loop.', method))
  assert.match(body, /_killExternalAndWait\(path\)/)
  assert.match(body, /_clearUserStopped\(path\)/)
  assert.match(body, /SIGKILL/)
  assert.match(body, /operateStopSet\(/)
  assert.match(body, /leaderModeAtStop \?\? this\._leaderMode\(path\)/)
  const arm = body.indexOf('if (!leaderMode)')
  assert.ok(arm >= 0)
  const armBody = body.slice(arm, body.indexOf('if (child &&', arm))
  // The tree reap is awaited inside the non-leader arm, before the loop pid is signaled.
  assert.match(armBody, /await killTreeSettled\(pid\)/)
  assert.match(armBody, /plan\.treeKill/)
  assert.doesNotMatch(body.slice(0, arm), /killTree\(/)
  assert.doesNotMatch(body.slice(0, arm), /killTreeSettled\(/)
  assert.match(body, /if \(!child && external\.length === 0\)/)
  assert.doesNotMatch(body.slice(0, body.indexOf('if (!child && external.length === 0)')), /_markUserStopped/)
})
