// The ⋯ menu shared by the office character card and the agents table: one item
// list, grouped with separators, Delete alone at the bottom.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { characterMenu } from '../src/renderer/src/components/office/characterMenu.ts'

const noop = (): void => {}
const labels = (items: ReturnType<typeof characterMenu>['items']) =>
  items.map((e) => ('separator' in e ? '—' : e.label))

const all = {
  onSettings: noop, onOpenEvents: noop, onOpenFolder: noop, onFolderSize: noop,
  onTogglePin: noop, onMakeLeader: noop, onRemoveLeader: noop, onRename: noop, onDelete: noop
}

test('a teammate gets the full list in groups, Delete last and red', () => {
  const m = characterMenu(false, all)
  assert.deepEqual(labels(m.items), ['Settings…', 'Show events', 'Open folder', 'Folder size', '—', 'Pin to top', 'Make team leader', '—', 'Rename…', '—', 'Delete…'])
  const del = m.items.at(-1) as { danger?: boolean }
  assert.equal(del.danger, true)
  assert.equal(m.header, undefined)
})

test('the leader gets "Remove as leader" under a header', () => {
  const m = characterMenu(true, all)
  assert.ok(labels(m.items).includes('Remove as leader'))
  assert.ok(!labels(m.items).includes('Make team leader'))
  assert.equal(m.header, 'Team leader ★')
})

test('missing handlers hide items and never leave stray separators', () => {
  const m = characterMenu(false, { onOpenFolder: noop, onDelete: noop })
  assert.deepEqual(labels(m.items), ['Open folder', '—', 'Delete…'])
  assert.deepEqual(characterMenu(true, {}).items, [])
  assert.equal(characterMenu(true, { onRename: noop }).header, undefined)
})

test('items call their handlers', () => {
  let hit = ''
  const m = characterMenu(false, { onRename: () => { hit = 'rename' } })
  const it = m.items[0] as { onClick?: () => void }
  it.onClick?.()
  assert.equal(hit, 'rename')
})

test('pin item follows the pinned state and calls the toggle', () => {
  let n = 0
  const toggle = (): void => { n++ }
  const off = characterMenu(false, { onTogglePin: toggle, pinned: false }).items[0] as { label: string; icon: string; onClick: () => void }
  assert.deepEqual([off.label, off.icon], ['Pin to top', 'star'])
  const on = characterMenu(false, { onTogglePin: toggle, pinned: true }).items[0] as { label: string; icon: string; onClick: () => void }
  assert.deepEqual([on.label, on.icon], ['Unpin', 'star-fill'])
  on.onClick()
  assert.equal(n, 1)
  assert.deepEqual(labels(characterMenu(false, { pinned: true }).items), [])
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
