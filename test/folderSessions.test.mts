// The renderer's poller for the conversation in a folder (services/folderSessions.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'

test('one poll per folder; keeps the last answer; asks again only while the window is active', async () => {
  const { createFolderSessions } = await importBundled('src/renderer/src/services/folderSessions.ts')
  let active = false
  const asked: any[] = []
  let answer: any = { status: 'found', provider: 'claude', session: { id: 'a' } }
  const s = createFolderSessions(async (o: any) => { asked.push(o); if (answer instanceof Error) throw answer; return answer }, () => active)
  const t = { cwd: '/code', provider: 'claude' }
  let changes = 0
  s.subscribe(() => changes++)
  const tick = (ms = 12): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const stop = s.watch(t, 5), stop2 = s.watch(t, 1000)
  await tick()
  assert.equal(s.get(t).session.id, 'a', 'the first answer comes even in an unfocused window')
  assert.equal(asked.length, 1, 'shared, and paused')
  active = true
  await tick(30)
  assert.ok(asked.length > 1)
  assert.equal(asked.at(-1).currentId, 'a', 'so the same conversation is kept')
  assert.equal(changes, 1, 'an unchanged answer notifies nobody')
  answer = new Error('busy')
  await tick()
  assert.equal(s.get(t).session.id, 'a')
  stop(); stop2()
  await tick(); const n = asked.length; await tick(30)
  assert.equal(asked.length, n)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
