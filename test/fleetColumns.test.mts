/**
 * Fleet's columns in a narrow pane: the row actions must stay on screen, so MODEL,
 * then ELAPSED, then OFFICE give way. Run: `npm test`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fleetColumns, FLEET_MODEL_MIN, FLEET_ELAPSED_MIN, FLEET_OFFICE_MIN } from '../src/renderer/src/components/fleet/fleetColumns.ts'

test('a wide table shows every column its mode allows', () => {
  assert.deepEqual(fleetColumns({ width: 1400, advanced: true, anyRunning: true }), { check: true, office: true, model: true, elapsed: true })
  // Basic never shows the expert columns, however wide.
  assert.deepEqual(fleetColumns({ width: 1400, advanced: false, anyRunning: true }), { check: false, office: true, model: false, elapsed: false })
  // Nobody running: ELAPSED would be a column of dashes.
  assert.equal(fleetColumns({ width: 1400, advanced: true, anyRunning: false }).elapsed, false)
})

test('columns give way in order: model, elapsed, office', () => {
  const at = (width: number): string => {
    const c = fleetColumns({ width, advanced: true, anyRunning: true })
    return [c.model && 'model', c.elapsed && 'elapsed', c.office && 'office'].filter(Boolean).join(',')
  }
  assert.equal(at(FLEET_MODEL_MIN), 'model,elapsed,office')
  assert.equal(at(FLEET_MODEL_MIN - 1), 'elapsed,office')
  assert.equal(at(FLEET_ELAPSED_MIN - 1), 'office')
  assert.equal(at(FLEET_OFFICE_MIN - 1), '')
  assert.ok(FLEET_MODEL_MIN > FLEET_ELAPSED_MIN && FLEET_ELAPSED_MIN > FLEET_OFFICE_MIN)
})

test('an unmeasured table (width 0) hides nothing', () => {
  assert.deepEqual(fleetColumns({ width: 0, advanced: true, anyRunning: true }), { check: true, office: true, model: true, elapsed: true })
})
