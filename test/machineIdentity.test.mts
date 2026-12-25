// Machine fingerprint (app side) + "where did this character last run" comparison.
// PARITY: autodev-cli test/machineIdentity.smoke.mjs pins the SAME vector — the app
// and the CLI must hash the same raw id to the same fingerprint.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fingerprintFromRawId, machineHereOf, machineSelf, MACHINE_FP_SALT } from '../src/main/machineIdentity.ts'

const FP = '645fdaf802f8de7649eb64f2584982e2'

test('shared parity vector with autodev-cli', () => {
  assert.equal(MACHINE_FP_SALT, 'autodev-machine-fp:v1:')
  assert.equal(fingerprintFromRawId('0123456789abcdef0123456789abcdef'), FP)
  assert.equal(fingerprintFromRawId('  0123456789ABCDEF0123456789ABCDEF\n'), FP)
  assert.equal(fingerprintFromRawId(''), undefined)
  assert.equal(fingerprintFromRawId(undefined), undefined)
})

test('local identity is a hash, never the raw id', () => {
  const me = machineSelf()
  assert.ok(me.osUser)
  if (process.platform === 'linux' && existsSync('/etc/machine-id')) {
    const raw = readFileSync('/etc/machine-id', 'utf8').trim()
    assert.match(me.machineFp ?? '', /^[0-9a-f]{32}$/)
    assert.ok(!JSON.stringify(me).includes(raw))
  }
})

test('machineHereOf: same machine other user / same user / other machine / old CLI', () => {
  const self = { machineFp: FP, osUser: 'mwdev' }
  assert.deepEqual(machineHereOf({ machineFp: FP, osUser: 'chunkfs' }, self, 'linux'), { user: 'chunkfs', sameUser: false })
  assert.deepEqual(machineHereOf({ machineFp: FP.toUpperCase(), osUser: 'mwdev' }, self, 'linux'), { user: 'mwdev', sameUser: true })
  assert.equal(machineHereOf({ machineFp: 'ffff' + FP.slice(4), osUser: 'chunkfs' }, self, 'linux'), undefined)
  assert.equal(machineHereOf(null, self), undefined) // old CLI: office has no host
  assert.equal(machineHereOf(undefined, self), undefined)
  assert.equal(machineHereOf({ machineFp: FP, osUser: 'chunkfs' }, { osUser: 'mwdev' }), undefined) // no local fp
  // Windows/macOS user names are case-insensitive; Linux ones are not.
  assert.equal(machineHereOf({ machineFp: FP, osUser: 'MWDev' }, self, 'win32')?.sameUser, true)
  assert.equal(machineHereOf({ machineFp: FP, osUser: 'MWDev' }, self, 'linux')?.sameUser, false)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
