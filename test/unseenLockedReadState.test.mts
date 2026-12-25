// An unseen loop the office places on this computer stays on readState's online
// branch, so a second loop the workspace lock refused (exit 75) used to come
// back with no exitCode. The retry then waited 6.5s and said "Restarted".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { importBundled, testDir } from './_bundle.mts'

test('unseen loop here + second loop exited 75 -> readState exitCode', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const { unseenRetrySettled, EXIT_ROOT_BUSY } = await importBundled('src/renderer/src/services/model.ts')
  const dir = testDir('unseen-locked-')
  mkdirSync(join(dir, '.autodev'))
  writeFileSync(join(dir, '.autodev', 'settings.json'), JSON.stringify({ agentId: 4242, sessionName: 'QA', provider: 'claude' }))
  const m = new AgentManager()
  ;(m as any)._externalPid = () => null // the unseen loop: /proc cannot see it
  m.setOfficeOnline([{ id: 4242, slug: 'qa', officeSlug: 'o', online: true, status: 'idle', hostPlace: 'here' }])
  try {
    // The retry's second loop is our child while it waits on the lock. An old 75
    // must not count yet: start() clears _lastExit before the child exists, and
    // this branch is ownProc, not the online one.
    ;(m as any)._procs.set(dir, {})
    ;(m as any)._lastExit.set(dir, EXIT_ROOT_BUSY)
    const during = m.readState(dir)
    assert.equal(during.localLoop, true)
    assert.equal(during.exitCode, undefined)
    assert.equal(unseenRetrySettled(during), 'pending')

    // The child is gone. The unseen loop is still online on this computer.
    ;(m as any)._procs.delete(dir)
    const after = m.readState(dir)
    assert.equal(after.online, true)
    assert.equal(after.localLoop, false)
    assert.equal(after.runsOn, 'here')
    assert.equal(after.activity, 'idle')
    assert.equal(after.exitCode, EXIT_ROOT_BUSY)
    assert.equal(unseenRetrySettled(after), 'locked')

    // Any other code stays off the online row. Only the lock refusal is the signal.
    ;(m as any)._lastExit.set(dir, 1)
    const other = m.readState(dir)
    assert.equal(other.exitCode, undefined)
    assert.equal(other.activity, 'idle')
    assert.equal(unseenRetrySettled(other), 'pending')

    // Cleared (what start() does) so a previous 75 cannot leak into the next retry.
    ;(m as any)._lastExit.delete(dir)
    const cleared = m.readState(dir)
    assert.equal(cleared.exitCode, undefined)
    assert.equal(unseenRetrySettled(cleared), 'pending')

    // Offline, the same 75 is still a plain stop, not a crash.
    m.setOfficeOnline([])
    ;(m as any)._lastExit.set(dir, EXIT_ROOT_BUSY)
    const stopped = m.readState(dir)
    assert.equal(stopped.online, false)
    assert.equal(stopped.localLoop, false)
    assert.equal(stopped.activity, 'stopped')
    assert.equal(stopped.exitCode, EXIT_ROOT_BUSY)
    assert.match(stopped.error ?? '', /harness\.lock/)
  } finally {
    ;(m as any)._procs.delete(dir)
    m.disposeAll?.()
  }
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
