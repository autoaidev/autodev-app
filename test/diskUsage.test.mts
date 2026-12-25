// diskUsage — on-demand, non-blocking size of a workspace folder.
//
// Locks: exact byte/file/dir counts on a known tree; symlinks are NEVER followed
// (a link to a big file adds only the link itself); the top-level breakdown order
// + "(other)" fold; timeout ⇒ partial; cancel ⇒ partial/cancelled; 60s cache hit
// (`cached:true`), `refresh` bypass, concurrent-call dedupe; missing folder.
// Run: npm test
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { computeDiskUsage, getDiskUsage, cancelDiskUsage, clearDiskUsageCache } from '../src/main/diskUsage.ts'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'diskusage-'))
after(() => fs.rmSync(base, { recursive: true, force: true }))

function wide(dir: string, dirs: number, filesPer: number): void {
  for (let i = 0; i < dirs; i++) {
    const d = path.join(dir, `d${i}`)
    fs.mkdirSync(d, { recursive: true })
    for (let j = 0; j < filesPer; j++) fs.writeFileSync(path.join(d, `f${j}`), 'x')
  }
}

test('exact counts on a known tree; symlink to a big file is not followed', async () => {
  const root = path.join(base, 'known')
  fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true })
  fs.writeFileSync(path.join(root, 'a.txt'), Buffer.alloc(100))
  fs.writeFileSync(path.join(root, 'src', 'b.bin'), Buffer.alloc(2000))
  fs.writeFileSync(path.join(root, 'src', 'deep', 'c.bin'), Buffer.alloc(30))
  const big = path.join(base, 'big-outside.bin')
  fs.writeFileSync(big, Buffer.alloc(1024 * 1024))
  fs.symlinkSync(big, path.join(root, 'big-link'))
  fs.symlinkSync(path.join(root, 'src'), path.join(root, 'dir-link')) // would double-count if followed
  const linkBytes = fs.lstatSync(path.join(root, 'big-link')).size + fs.lstatSync(path.join(root, 'dir-link')).size
  const r = await computeDiskUsage(root)
  assert.equal(r.partial, false)
  assert.equal(r.reason, undefined)
  assert.equal(r.bytes, 100 + 2000 + 30 + linkBytes)
  assert.ok(r.bytes < 1024 * 1024, 'big target not counted')
  assert.equal(r.files, 5) // 3 files + 2 links
  assert.equal(r.dirs, 2)  // src, src/deep
  assert.equal(r.path, root)
  assert.equal(r.cached, false)
  assert.ok(r.ms >= 0 && r.computedAt > 0)
})

test('top breakdown: largest first, max 6, rest folded into "(other)"', async () => {
  const root = path.join(base, 'top')
  fs.mkdirSync(root)
  const sizes = [10, 800, 50, 400, 3000, 1, 70, 200] // 8 entries
  sizes.forEach((s, i) => {
    if (i % 2) { fs.mkdirSync(path.join(root, `e${i}`)); fs.writeFileSync(path.join(root, `e${i}`, 'f'), Buffer.alloc(s)) }
    else fs.writeFileSync(path.join(root, `e${i}`), Buffer.alloc(s))
  })
  const r = await computeDiskUsage(root)
  assert.deepEqual(r.top.map((e) => [e.name, e.bytes]), [
    ['e4', 3000], ['e1', 800], ['e3', 400], ['e7', 200], ['e6', 70], ['e2', 50], ['(other)', 11]
  ])
  assert.equal(r.top.find((e) => e.name === 'e1')?.dir, true)
  assert.equal(r.top.find((e) => e.name === 'e4')?.dir, false)
  assert.equal(r.bytes, sizes.reduce((a, b) => a + b, 0))
})

test('timeout ⇒ partial result with reason', async () => {
  const root = path.join(base, 'slow')
  wide(root, 60, 20)
  const r = await computeDiskUsage(root, { timeoutMs: 1, concurrency: 1 })
  assert.equal(r.partial, true)
  assert.equal(r.reason, 'timeout')
  assert.ok(r.files < 1200)
})

test('missing folder ⇒ reason missing, not partial', async () => {
  const r = await computeDiskUsage(path.join(base, 'nope'))
  assert.deepEqual([r.bytes, r.files, r.partial, r.reason], [0, 0, false, 'missing'])
})

test('cache hit, refresh bypass, concurrent dedupe', async () => {
  const root = path.join(base, 'cache')
  wide(root, 3, 3)
  clearDiskUsageCache()
  const p1 = getDiskUsage(root)
  const p2 = getDiskUsage(root)
  assert.equal(p1, p2, 'concurrent calls share one walk')
  const first = await p1
  assert.equal(first.cached, false)
  assert.equal(first.files, 9)
  fs.writeFileSync(path.join(root, 'new'), Buffer.alloc(5))
  const hit = await getDiskUsage(root)
  assert.equal(hit.cached, true)
  assert.equal(hit.files, 9, 'served from cache')
  const fresh = await getDiskUsage(root, { refresh: true })
  assert.equal(fresh.cached, false)
  assert.equal(fresh.files, 10)
  const expired = await getDiskUsage(root, { cacheMs: 0 })
  assert.equal(expired.cached, false)
})

test('cancel ⇒ partial/cancelled, not cached', async () => {
  const root = path.join(base, 'cancel')
  wide(root, 80, 20)
  clearDiskUsageCache()
  const p = getDiskUsage(root)
  assert.equal(cancelDiskUsage(root), true)
  const r = await p
  assert.equal(r.partial, true)
  assert.equal(r.reason, 'cancelled')
  assert.equal(cancelDiskUsage(root), false, 'nothing in flight any more')
  const again = await getDiskUsage(root)
  assert.equal(again.cached, false)
  assert.equal(again.partial, false)
  assert.equal(again.files, 1600)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
