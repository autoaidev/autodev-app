// Floating menu placement — opens below, flips above near the bottom, shifts left
// near the right edge, scrolls when neither side fits; plus arrow-key wrap.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { placeMenu, nextMenuIndex, anchorOutOfView, anchorMoved } from '../src/renderer/src/lib/menuPlacement.ts'

const view = { viewW: 1000, viewH: 800 }
const btn = (top: number, left: number, size = 28) => ({ top, left, right: left + size, bottom: top + size })

test('opens below the trigger, right edges lined up', () => {
  const p = placeMenu({ anchor: btn(100, 500), menuW: 200, menuH: 150, ...view })
  assert.equal(p.side, 'below')
  assert.equal(p.top, 132) // bottom 128 + gap 4
  assert.equal(p.left, 328) // right 528 - 200
  assert.equal(p.maxHeight, 800 - 8 - 132)
})

test('flips above when it would run off the bottom (the bottom-row card case)', () => {
  const p = placeMenu({ anchor: btn(700, 500), menuW: 200, menuH: 150, ...view })
  assert.equal(p.side, 'above')
  assert.equal(p.top, 700 - 4 - 150)
  assert.ok(p.top + 150 <= 700)
})

test('shifts left to stay inside the window near the right edge, and right near the left edge', () => {
  const right = placeMenu({ anchor: btn(100, 980, 18), menuW: 200, menuH: 100, ...view, align: 'start' })
  assert.equal(right.left, 1000 - 8 - 200)
  const left = placeMenu({ anchor: btn(100, 2), menuW: 200, menuH: 100, ...view })
  assert.equal(left.left, 8)
})

test('a menu wider than the window pins to the left margin', () => {
  const p = placeMenu({ anchor: btn(100, 300), menuW: 1200, menuH: 100, ...view })
  assert.equal(p.left, 8)
})

test('fits neither side: takes the roomier side and limits its height (scrolls)', () => {
  const low = placeMenu({ anchor: btn(600, 300), menuW: 200, menuH: 900, ...view })
  assert.equal(low.side, 'above')
  assert.equal(low.top, 8)
  assert.equal(low.maxHeight, 600 - 4 - 8)
  const high = placeMenu({ anchor: btn(100, 300), menuW: 200, menuH: 900, ...view })
  assert.equal(high.side, 'below')
  assert.equal(high.maxHeight, 800 - 8 - 132)
})

test('exact fit below stays below; one pixel more flips', () => {
  const a = btn(100, 300)
  const room = 800 - 8 - (a.bottom + 4)
  assert.equal(placeMenu({ anchor: a, menuW: 100, menuH: room, ...view }).side, 'below')
  assert.equal(placeMenu({ anchor: a, menuW: 100, menuH: room + 1, ...view }).side, 'below') // above has only 88px → roomier below
  const b = btn(500, 300)
  const roomB = 800 - 8 - (b.bottom + 4)
  assert.equal(placeMenu({ anchor: b, menuW: 100, menuH: roomB + 1, ...view }).side, 'above')
})

test('arrow keys wrap; Home/End jump; nothing focused starts at an end', () => {
  assert.equal(nextMenuIndex(0, 4, 'ArrowDown'), 1)
  assert.equal(nextMenuIndex(3, 4, 'ArrowDown'), 0)
  assert.equal(nextMenuIndex(0, 4, 'ArrowUp'), 3)
  assert.equal(nextMenuIndex(-1, 4, 'ArrowDown'), 0)
  assert.equal(nextMenuIndex(-1, 4, 'ArrowUp'), 3)
  assert.equal(nextMenuIndex(2, 4, 'Home'), 0)
  assert.equal(nextMenuIndex(1, 4, 'End'), 3)
  assert.equal(nextMenuIndex(0, 0, 'ArrowDown'), -1)
})

test('a trigger fully off any window edge is out of view; partly visible is not', () => {
  assert.equal(anchorOutOfView(btn(100, 100), 1000, 800), false)
  assert.equal(anchorOutOfView(btn(-10, 100), 1000, 800), false) // partly above the top
  assert.equal(anchorOutOfView(btn(-28, 100), 1000, 800), true)
  assert.equal(anchorOutOfView(btn(800, 100), 1000, 800), true)
  assert.equal(anchorOutOfView(btn(100, -28), 1000, 800), true)
  assert.equal(anchorOutOfView(btn(100, 1000), 1000, 800), true)
})

test('anchorMoved ignores sub-pixel jitter but catches a real move', () => {
  const a = btn(100, 100)
  assert.equal(anchorMoved(null, a), true)
  assert.equal(anchorMoved(a, { ...a }), false)
  assert.equal(anchorMoved(a, { ...a, top: a.top + 0.2, bottom: a.bottom + 0.2 }), false)
  assert.equal(anchorMoved(a, { ...a, top: a.top + 12, bottom: a.bottom + 12 }), true)
  assert.equal(anchorMoved(a, { ...a, right: a.right + 1 }), true)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
