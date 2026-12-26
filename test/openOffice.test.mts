// openOffice holds the office slug until OfficeView subscribes, the same way
// openAgent holds a ref until AgentsView mounts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

test('a slug published before anyone listens is delivered to the first subscriber', async () => {
  const { createPendingHandoff } = await importBundled('src/renderer/src/services/appActions.tsx')
  const handoff = createPendingHandoff()
  const seen: string[] = []
  handoff.publish('launched-office')
  assert.deepEqual(seen, [])
  const stop = handoff.subscribe((slug: string) => seen.push(slug))
  assert.deepEqual(seen, [], 'delivery waits until after the subscriber mounts')
  await flush()
  assert.deepEqual(seen, ['launched-office'])
  stop()
})

test('a subscriber that is already mounted receives the slug immediately', async () => {
  const { createPendingHandoff } = await importBundled('src/renderer/src/services/appActions.tsx')
  const handoff = createPendingHandoff()
  const seen: string[] = []
  const stop = handoff.subscribe((slug: string) => seen.push(slug))
  handoff.publish('already-open')
  assert.deepEqual(seen, ['already-open'])
  await flush()
  assert.deepEqual(seen, ['already-open'], 'nothing is delivered a second time')
  stop()
})

test('a subscriber that leaves before delivery hands the slug to the next one', async () => {
  const { createPendingHandoff } = await importBundled('src/renderer/src/services/appActions.tsx')
  const handoff = createPendingHandoff()
  const seen: string[] = []
  handoff.publish('held-office')
  const stop = handoff.subscribe(() => seen.push('first'))
  stop()
  await flush()
  assert.deepEqual(seen, [])
  handoff.subscribe((slug: string) => seen.push(slug))
  await flush()
  assert.deepEqual(seen, ['held-office'])
})

test('a newer slug replaces one nobody has taken, and a late delivery does not restore the old one', async () => {
  const { createPendingHandoff } = await importBundled('src/renderer/src/services/appActions.tsx')
  const handoff = createPendingHandoff()
  const seen: string[] = []
  handoff.publish('first-office')
  handoff.publish('second-office')
  const stop = handoff.subscribe((slug: string) => seen.push(slug))
  await flush()
  assert.deepEqual(seen, ['second-office'])

  seen.length = 0
  handoff.publish('third-office')
  assert.deepEqual(seen, ['third-office'])
  handoff.publish('fourth-office')
  await flush()
  assert.deepEqual(seen, ['third-office', 'fourth-office'])
  stop()
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
