// Fleet "Restart with fresh backend" follows the effective runner and the
// always-open setting. It must not look at the folder's own provider field.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { showFreshBackendRestart } from '../src/renderer/src/lib/freshBackendMenu.ts'

test('fresh-backend menu item: grok effective runner and always-open on', () => {
  assert.equal(showFreshBackendRestart({ effectiveProvider: 'grok-acp', alwaysOpenSessions: true }), true)
  assert.equal(showFreshBackendRestart({ effectiveProvider: 'grok-tui' }), true)
  assert.equal(showFreshBackendRestart({ effectiveProvider: '  Grok-CLI  ', alwaysOpenSessions: true }), true)
})

test('fresh-backend menu item: hidden when always-open is off or the runner is not grok', () => {
  assert.equal(showFreshBackendRestart({ effectiveProvider: 'grok-acp', alwaysOpenSessions: false }), false)
  assert.equal(showFreshBackendRestart({ effectiveProvider: 'claude-cli', alwaysOpenSessions: true }), false)
  assert.equal(showFreshBackendRestart({ effectiveProvider: '', alwaysOpenSessions: true }), false)
  assert.equal(showFreshBackendRestart({ alwaysOpenSessions: true }), false)
  assert.equal(showFreshBackendRestart({ effectiveProvider: 'agrok', alwaysOpenSessions: true }), false)
})

test('fresh-backend menu item ignores the folder provider field', () => {
  assert.equal(showFreshBackendRestart({ provider: 'grok-acp', effectiveProvider: 'claude-cli', alwaysOpenSessions: true } as { effectiveProvider: string; alwaysOpenSessions: boolean }), false)
  assert.equal(showFreshBackendRestart({ provider: 'claude-cli', effectiveProvider: 'grok-tui', alwaysOpenSessions: true } as { effectiveProvider: string; alwaysOpenSessions: boolean }), true)
})
