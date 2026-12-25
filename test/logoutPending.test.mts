// logoutPending — a sign-out's owed workspace clean-up survives quit/crash.
//
// Locks: write merges dirs (atomic, 0600), read returns them, corrupt file still
// reads as pending (fail toward cleaning up), clear removes it.
// Run: npm test
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readLogoutPending, writeLogoutPending, clearLogoutPending } from '../src/main/logoutPending.ts'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'logoutpending-'))
after(() => fs.rmSync(base, { recursive: true, force: true }))

test('persisted pending purge: merge, read, corrupt ⇒ still pending, clear', () => {
  const f = path.join(base, 'logout-pending.json')
  assert.equal(readLogoutPending(f), null)
  writeLogoutPending(f, ['/r/o/a'])
  writeLogoutPending(f, ['/r/o/b', '/r/o/a'])
  assert.deepEqual(readLogoutPending(f)?.dirs, ['/r/o/a', '/r/o/b'])
  if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o600)
  assert.deepEqual(fs.readdirSync(base), ['logout-pending.json'], 'no temp file left')
  writeLogoutPending(f, []) // a purge with no deferred dirs is still owed
  assert.ok(readLogoutPending(f))
  fs.writeFileSync(f, '{broken')
  assert.deepEqual(readLogoutPending(f), { at: '', dirs: [] }, 'corrupt ⇒ still pending')
  clearLogoutPending(f)
  assert.equal(readLogoutPending(f), null)
  clearLogoutPending(f) // idempotent
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
