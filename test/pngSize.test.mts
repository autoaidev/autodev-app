// pngSize — reads a PNG data URI's dimensions from its IHDR header, so AgentAvatar
// can tell a square portrait from the 112×96 sprite sheet before it loads.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pngSize } from '../src/renderer/src/lib/pngSize.ts'

function pngHeader(w: number, h: number): string {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'ascii')
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  return 'data:image/png;base64,' + b.toString('base64')
}

test('reads width and height of a PNG data URI', () => {
  assert.deepEqual(pngSize(pngHeader(176, 176)), { w: 176, h: 176 })
  assert.deepEqual(pngSize(pngHeader(112, 96)), { w: 112, h: 96 })
})

test('anything else is null', () => {
  assert.equal(pngSize(undefined), null)
  assert.equal(pngSize(''), null)
  assert.equal(pngSize('data:image/jpeg;base64,/9j/4AAQSkZJRg=='), null)
  assert.equal(pngSize('data:image/png;base64,AAAA'), null)
  assert.equal(pngSize('https://example.com/x.png'), null)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
