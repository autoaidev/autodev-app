import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

// Every IPC that turns a renderer-supplied folder into a root (registered,
// attached, picked) asks the native confirm in main first.
const index = fs.readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')

function handler(name: string): string {
  const start = index.indexOf(`ipcMain.handle('${name}'`)
  assert.ok(start >= 0, `${name} handler exists`)
  const next = index.indexOf('\nipcMain.handle(', start + 1)
  return index.slice(start, next < 0 ? undefined : next)
}

test('attaching a typed folder to a character is confirmed before anything is stopped or written', () => {
  const set = handler('characterFolder:set')
  const gate = set.indexOf('await confirmAgentFolder(')
  assert.ok(gate > 0, 'characterFolder:set confirms the folder')
  assert.ok(gate < set.indexOf('manager.remove(prev.path)'), 'before the old loop is removed')
  assert.ok(gate < set.indexOf('ensureAutodevExcluded'), 'before git exclude is written')
  assert.ok(set.indexOf('checkCharacterFolderBound(') < gate, 'a refused folder never shows the dialog')
})

test('connecting a session folder is confirmed in main', () => {
  const h = handler('office:connectSession')
  const gate = h.indexOf('await confirmAgentFolder(')
  assert.ok(gate > 0 && gate < h.indexOf('office.connectSession('))
  assert.ok(h.indexOf('validateAttachFolder(') < gate)
})

test('the character folder picker grants what the user chose, like dialog:pickFolder', () => {
  assert.match(handler('characterFolder:pick'), /pinPickedDir\(r\.filePaths\[0\]\)/)
  assert.match(handler('dialog:pickFolder'), /pinPickedDir\(r\.filePaths\[0\]\)/)
})

test('dialog:confirmFolder only grants through the native confirm', () => {
  const h = handler('dialog:confirmFolder')
  assert.match(h, /await confirmAgentFolder\(/)
  assert.doesNotMatch(h, /pickedDirs\.add|pinPickedDir/)
})

test('Make app confirms a typed team folder once, before the per-agent inits', () => {
  const src = fs.readFileSync(new URL('../src/renderer/src/MakeAppView.tsx', import.meta.url), 'utf8')
  const c = src.indexOf('window.api.confirmFolder(folder)')
  assert.ok(c > 0 && c < src.indexOf("const args = ['init', path, '--provider', e.provider]"))
})
