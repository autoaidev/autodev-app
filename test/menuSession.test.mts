// One overflow menu at a time, and the opening click must not close it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CLOSED_MENU,
  armMenu,
  closeMenuFor,
  dismissMenus,
  menuAction,
  menuBlur,
  menuEscape,
  menuIsOpen,
  menuState,
  openingClick,
  outsideMenu,
  reduceMenu,
  resetMenuSession,
  toggleMenu,
  type MenuState
} from '../src/renderer/src/lib/menuSession.ts'

const closed: MenuState = CLOSED_MENU

test('the first click opens, and that same gesture cannot close it', () => {
  const opened = reduceMenu(closed, { type: 'toggle', id: 'card-a', gesture: 50 })
  assert.equal(opened.openId, 'card-a')
  assert.equal(opened.armed, false)
  // The document listener can see this gesture before the menu is armed.
  assert.equal(reduceMenu(opened, { type: 'outside', gesture: 50 }), opened)
  assert.equal(reduceMenu(opened, { type: 'outside', gesture: 80 }), opened)
  const armed = reduceMenu(opened, { type: 'arm' })
  assert.equal(armed.armed, true)
  // Still the opening gesture, even after arm.
  assert.equal(reduceMenu(armed, { type: 'outside', gesture: 50 }).openId, 'card-a')
  assert.equal(reduceMenu(armed, { type: 'outside', gesture: 90 }).openId, null)
})

test('the click that belongs to the opening pointerdown is ignored; a keyboard click is not', () => {
  assert.equal(openingClick(50, 50), true)
  assert.equal(openingClick(50, 80), true)
  assert.equal(openingClick(50, 1200), false)
  assert.equal(openingClick(0, 50), false)
})

test('only one menu is open; toggling the same one closes it', () => {
  const a = reduceMenu(closed, { type: 'toggle', id: 'a', gesture: 1 })
  const b = reduceMenu(a, { type: 'toggle', id: 'b', gesture: 2 })
  assert.equal(b.openId, 'b')
  assert.equal(b.armed, false)
  assert.equal(reduceMenu(b, { type: 'toggle', id: 'b', gesture: 3 }).openId, null)
})

test('Escape, an action, and a route or view change close the open menu', () => {
  const open = reduceMenu(closed, { type: 'toggle', id: 'a', gesture: 1 })
  assert.equal(reduceMenu(open, { type: 'escape' }).openId, null)
  assert.equal(reduceMenu(open, { type: 'action' }).openId, null)
  assert.equal(reduceMenu(open, { type: 'route' }).openId, null)
  assert.equal(reduceMenu(closed, { type: 'escape' }), closed)
})

test('blur is ignored until the menu is armed, then it closes', () => {
  const open = reduceMenu(closed, { type: 'toggle', id: 'a', gesture: 1 })
  assert.equal(reduceMenu(open, { type: 'blur' }), open)
  const armed = reduceMenu(open, { type: 'arm' })
  assert.equal(reduceMenu(armed, { type: 'blur' }).openId, null)
})

test('unmount and a replaced anchor close only that menu', () => {
  const open = reduceMenu(closed, { type: 'toggle', id: 'a', gesture: 1 })
  assert.equal(reduceMenu(open, { type: 'unmount', id: 'other' }).openId, 'a')
  assert.equal(reduceMenu(open, { type: 'anchor', id: 'other' }).openId, 'a')
  assert.equal(reduceMenu(open, { type: 'unmount', id: 'a' }).openId, null)
  assert.equal(reduceMenu(open, { type: 'anchor', id: 'a' }).openId, null)
})

test('the store: first open survives the opening outside event, then one signal closes it', () => {
  resetMenuSession()
  toggleMenu('a', 10)
  assert.equal(menuIsOpen('a'), true)
  outsideMenu(10)
  outsideMenu(11)
  assert.equal(menuIsOpen('a'), true, 'not armed yet')
  armMenu('a')
  outsideMenu(10)
  assert.equal(menuIsOpen('a'), true, 'same gesture')
  toggleMenu('b', 12)
  assert.equal(menuIsOpen('a'), false)
  assert.equal(menuIsOpen('b'), true)
  menuEscape()
  assert.equal(menuState().openId, null)

  toggleMenu('a', 20)
  armMenu('a')
  menuAction()
  assert.equal(menuIsOpen('a'), false)

  toggleMenu('a', 21)
  armMenu('a')
  menuBlur()
  assert.equal(menuIsOpen('a'), false)

  toggleMenu('a', 22)
  dismissMenus()
  assert.equal(menuIsOpen('a'), false)

  toggleMenu('a', 23)
  closeMenuFor('a', 'unmount')
  assert.equal(menuIsOpen('a'), false)

  toggleMenu('a', 24)
  closeMenuFor('other', 'anchor')
  assert.equal(menuIsOpen('a'), true)
  closeMenuFor('a', 'anchor')
  assert.equal(menuIsOpen('a'), false)
  resetMenuSession()
})
