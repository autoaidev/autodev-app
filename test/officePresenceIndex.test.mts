// Presence lookup must never cross offices on a shared slug (e.g. two `lead`s).
// Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildPresenceIndex, lookupPresence } from '../src/main/officePresenceIndex.ts'

const rows = [
  { id: 101, slug: 'lead', officeSlug: 'atlas', online: true, isLeader: true },
  { id: 202, slug: 'lead', officeSlug: 'beacon', online: false, isLeader: false },
  { id: '303', slug: 'Ada', officeSlug: 'atlas', online: true }
]
const idx = buildPresenceIndex(rows)

test('agentId wins over a (colliding) slug', () => {
  assert.equal(lookupPresence(idx, { agentId: '202', slug: 'lead' })?.officeSlug, 'beacon')
  assert.equal(lookupPresence(idx, { agentId: 101, slug: 'lead' })?.isLeader, true)
})

test('a slug shared by two offices is never resolved bare', () => {
  assert.equal(lookupPresence(idx, { slug: 'lead' }), undefined)
  assert.equal(lookupPresence(idx, { agentId: '999', slug: 'lead' }), undefined)
})

test('office-scoped slug resolves the right office', () => {
  assert.equal(lookupPresence(idx, { slug: 'lead', officeSlug: 'beacon' })?.agentId, '202')
  assert.equal(lookupPresence(idx, { slug: 'LEAD', officeSlug: 'Atlas' })?.agentId, '101')
  // Unknown office → falls back to bare, which is ambiguous here → nothing.
  assert.equal(lookupPresence(idx, { slug: 'lead', officeSlug: 'nope' }), undefined)
})

test('a unique slug still resolves bare (case-insensitive); empty index/ref → undefined', () => {
  assert.equal(lookupPresence(idx, { slug: 'ada' })?.agentId, '303')
  assert.equal(lookupPresence(idx, { slug: 'ada', officeSlug: 'elsewhere' })?.agentId, '303')
  assert.equal(lookupPresence(new Map(), { slug: 'ada' }), undefined)
  assert.equal(lookupPresence(idx, {}), undefined)
  assert.equal(idx.get('id:101')?.isLeader, true)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
