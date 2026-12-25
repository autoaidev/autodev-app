// Restart refusals are strings actions.restart returns, not throws. A bulk restart
// must collect them and say how many were not restarted. Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collectRestartRefusals, restartRefusalSummary } from '../src/renderer/src/services/restartNotices.ts'

test('bulk restart collects every refusal, including a throw, and summarizes them', async () => {
  const calls: string[] = []
  const refused = await collectRestartRefusals(['/a', '/b', '/c'], async (key) => {
    calls.push(key)
    if (key === '/a') return 'a runs on another computer, so it is not started here.'
    if (key === '/b') throw new Error('your workspace folder is being changed')
    return undefined
  })
  assert.deepEqual(calls, ['/a', '/b', '/c'], 'one refusal must not skip the remaining agents')
  assert.deepEqual(refused, [
    'a runs on another computer, so it is not started here.',
    'your workspace folder is being changed'
  ])
  assert.equal(restartRefusalSummary([]), null)
  assert.equal(restartRefusalSummary(['   ']), null)
  assert.equal(
    restartRefusalSummary(refused),
    '2 agents not restarted. a runs on another computer, so it is not started here. your workspace folder is being changed.'
  )
  assert.equal(restartRefusalSummary(['lock held']), '1 agent not restarted. lock held.')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
