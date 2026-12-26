// officePick — which office the Office tab opens: the user's last choice, else the most
// recent one on THIS machine, never one running elsewhere; and the choice is stored at
// once, by explicit selections only. Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'

const { pickOffice } = await importBundled('src/renderer/src/components/office/officePick.ts')

const g = (slug: string, day: number) => ({ slug, name: slug, agents: [], onlineCount: 0, lastActivityAt: `2026-12-${String(day).padStart(2, '0')}T00:00:00Z` })
const remote = g('clientpulse', 20)
const devs = g('microweber-devs', 10)
const older = g('old-local', 5)
const pick = (o: object) => pickOffice({ current: '', remembered: '', offices: [remote, devs, older], local: [devs, older], ready: true, localReady: true, ...o })

test('the remembered office wins over a more recent one', () => {
  assert.equal(pick({ remembered: 'old-local' }), 'old-local')
  assert.equal(pick({ remembered: 'clientpulse' }), 'clientpulse', 'elsewhere, but the user chose it')
})
test('nothing remembered: the most recent LOCAL office, not the more recent remote one, whatever the sort', () => {
  assert.equal(pick({}), 'microweber-devs')
  assert.equal(pick({ local: [older, devs] }), 'microweber-devs')
})
test('no office on this machine: none is selected', () => {
  assert.equal(pick({ local: [] }), '')
})
test('remembered office deleted: local fallback, or none', () => {
  assert.equal(pick({ remembered: 'gone' }), 'microweber-devs')
  assert.equal(pick({ remembered: 'gone', local: [] }), '')
  assert.equal(pick({ current: 'gone', remembered: 'gone' }), 'microweber-devs', 'deleted while selected')
})
test('data arriving late: wait, then the same answer', () => {
  assert.equal(pick({ ready: false, offices: [], local: [], remembered: 'old-local' }), '', 'list / remembered choice not there yet')
  assert.equal(pick({ localReady: false, local: [] }), '', 'machine not scanned yet')
  assert.equal(pick({ localReady: false, local: [older] }), '', 'half-scanned: the older one must not win')
  assert.equal(pick({ localReady: false, local: [], remembered: 'old-local' }), 'old-local', 'the remembered one needs no scan')
})
test('a late or re-sorted list never changes a valid selection', () => {
  assert.equal(pick({ current: 'old-local' }), 'old-local')
  assert.equal(pick({ current: 'old-local', offices: [older, remote, devs], remembered: 'microweber-devs' }), 'old-local')
  assert.equal(pick({ current: 'old-local', ready: false, offices: [] }), 'old-local')
})
test('an office just opened stays selected before the list includes it', () => {
  assert.equal(pick({ requested: 'launched-office', current: 'old-local', remembered: 'old-local' }), 'launched-office')
  assert.equal(pick({ requested: 'launched-office', ready: false, offices: [], local: [], current: 'old-local' }), 'launched-office')
  assert.equal(pick({ current: 'old-local' }), 'old-local', 'no request: the current office stays')
})

test('lastOffice is on disk as soon as it is set', async () => {
  const s = await importBundled('src/main/appSettings.ts')
  assert.equal(s.getSettings().lastOffice, '')
  assert.equal(s.updateSettings({ lastOffice: 'microweber-devs' }).lastOffice, 'microweber-devs')
  s.updateSettings({ advancedMode: true })
  assert.equal(s.getSettings().lastOffice, 'microweber-devs', 'other settings keep it')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
