// Agents-table Folder column cache — one fetch per character, kept until something
// invalidates it; a stale in-flight answer after an invalidate is dropped.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFolderCache, type FolderRef } from '../src/renderer/src/components/office/characterFolderCache.ts'

const tick = () => new Promise((r) => setTimeout(r, 0))
const ada: FolderRef = { officeSlug: 'atlas', id: '1', slug: 'ada' }
const bob: FolderRef = { officeSlug: 'atlas', id: '2', slug: 'bob' }

function fake() {
  const calls: string[] = []
  const resolvers: Array<(v: { path: string; attached: boolean } | null) => void> = []
  const cache = createFolderCache((ref) => {
    calls.push(ref.id)
    return new Promise((res) => { resolvers.push(res) })
  })
  return { cache, calls, resolvers }
}

test('fetches each character once, however often ensure runs', async () => {
  const { cache, calls, resolvers } = fake()
  let notified = 0
  cache.subscribe(() => { notified++ })
  cache.ensure([ada, bob])
  cache.ensure([ada, bob]) // still in flight
  assert.deepEqual(calls, ['1', '2'])
  assert.equal(cache.get(ada), undefined)
  resolvers[0]({ path: '/w/ada', attached: false })
  resolvers[1]({ path: '/p/site', attached: true })
  await tick()
  assert.deepEqual(cache.get(bob), { path: '/p/site', attached: true })
  assert.equal(notified, 2)
  cache.ensure([ada, bob])
  assert.deepEqual(calls, ['1', '2'])
})

test('invalidate re-reads only the matching character', async () => {
  const { cache, calls, resolvers } = fake()
  cache.ensure([ada, bob])
  resolvers[0]({ path: '/w/ada', attached: false })
  resolvers[1]({ path: '/w/bob', attached: false })
  await tick()
  const v0 = cache.version()
  cache.invalidate((r) => r.id === '2')
  assert.ok(cache.version() > v0)
  assert.equal(cache.get(bob), undefined)
  assert.deepEqual(cache.get(ada), { path: '/w/ada', attached: false })
  cache.ensure([ada, bob])
  assert.deepEqual(calls, ['1', '2', '2'])
})

test('an answer that lands after an invalidate is ignored; failures read as null', async () => {
  const { cache, resolvers } = fake()
  cache.ensure([ada])
  cache.invalidate()
  cache.ensure([ada])
  resolvers[0]({ path: '/old', attached: false }) // the stale first request
  await tick()
  assert.equal(cache.get(ada), undefined)
  resolvers[1](null)
  await tick()
  assert.equal(cache.get(ada), null)
  const failing = createFolderCache(() => Promise.reject(new Error('boom')))
  failing.ensure([bob])
  await tick()
  assert.equal(failing.get(bob), null)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
