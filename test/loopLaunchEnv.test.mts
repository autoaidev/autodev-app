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
  const slice = index.slice(op, op + 1600)
  assert.match(slice, /await manager\.releaseLockForOperate\(/)
  const method = manager.indexOf('async releaseLockForOperate')
  assert.ok(method >= 0)
  const body = manager.slice(method, manager.indexOf('\n  /**\n   * Stop a loop.', method))
  assert.match(body, /_killExternalAndWait\(path\)/)
  assert.match(body, /_clearUserStopped\(path\)/)
  assert.match(body, /SIGKILL/)
  assert.doesNotMatch(body, /killTree\(/)
  assert.match(body, /if \(!child && external\.length === 0\)/)
  assert.doesNotMatch(body.slice(0, body.indexOf('if (!child && external.length === 0)')), /_markUserStopped/)
})
