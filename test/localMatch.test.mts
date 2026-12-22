// Which local agent runs which office character. This match decides whose
// conversation the Office Chat view opens and who a typed message goes to.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { matchCharacter, indexLocal, findLocal } from '../src/renderer/src/components/office/localMatch.ts'

const local = (path: string, officeSlug: string | undefined, officeAgentSlug: string | undefined, officeAgentId?: string) =>
  ({ path, officeSlug, officeAgentSlug, officeAgentId })

test('the reported bug: a same-named character in ANOTHER office gets no local agent', () => {
  // Acme has a Frontend Dev with a folder here; Marketing has one too, without.
  const idx = indexLocal([local('/w/acme/frontend-dev', 'acme', 'frontend-dev', 'a3')])
  const acme = { id: 'a3', slug: 'frontend-dev', officeSlug: 'acme' }
  const marketing = { id: 'm2', slug: 'frontend-dev', officeSlug: 'marketing' }
  assert.equal(findLocal(idx, acme)?.path, '/w/acme/frontend-dev')
  assert.equal(findLocal(idx, marketing), undefined, 'never the other office\'s folder (and recipient)')
})

test('the same slug in two offices, both local: each gets its own folder', () => {
  const idx = indexLocal([
    local('/w/acme/frontend-dev', 'acme', 'frontend-dev', 'a3'),
    local('/w/marketing/frontend-dev', 'marketing', 'frontend-dev', 'm2')
  ])
  assert.equal(findLocal(idx, { id: 'a3', slug: 'frontend-dev', officeSlug: 'acme' })?.path, '/w/acme/frontend-dev')
  assert.equal(findLocal(idx, { id: 'm2', slug: 'frontend-dev', officeSlug: 'marketing' })?.path, '/w/marketing/frontend-dev')
})

test('a local agent bound to a character id matches only that id', () => {
  // officeSlug not known locally (bound, offline): the id still tells them apart.
  const l = local('/w/x/frontend-dev', undefined, 'frontend-dev', 'a3')
  assert.equal(matchCharacter(l, { id: 'a3', slug: 'frontend-dev', officeSlug: 'acme' }), 'id')
  assert.equal(matchCharacter(l, { id: 'm2', slug: 'frontend-dev', officeSlug: 'marketing' }), null)
  assert.equal(matchCharacter(l, { id: 'A3', slug: 'other' }), 'id', 'ids compare case-insensitively, the slug may differ (rename)')
})

test('with no id on the local side the slug decides, inside the same office', () => {
  const l = local('/w/acme/qa', 'acme', 'qa-tester')
  assert.equal(matchCharacter(l, { id: 'a4', slug: 'QA-Tester', officeSlug: 'acme' }), 'slug')
  assert.equal(matchCharacter(l, { id: 'z9', slug: 'qa-tester', officeSlug: 'other' }), null)
  assert.equal(matchCharacter(local('/w/qa', undefined, 'qa-tester'), { id: 'a4', slug: 'qa-tester', officeSlug: 'acme' }), 'slug', 'office unknown locally: allowed')
  assert.equal(matchCharacter(local('/w/none', 'acme', undefined), { id: 'a4', slug: 'qa-tester', officeSlug: 'acme' }), null)
})

test('an id match wins over a slug match', () => {
  const byId = local('/w/right', 'acme', 'old-name', 'a2')
  const bySlug = local('/w/wrong', 'acme', 'project-manager')
  const idx = indexLocal([bySlug, byId])
  assert.equal(findLocal(idx, { id: 'a2', slug: 'project-manager', officeSlug: 'acme' })?.path, '/w/right')
})

test('numeric ids and empty values', () => {
  const idx = indexLocal([local('/w/a', 'acme', 'dev', '42'), local('/w/unbound', undefined, undefined)])
  assert.equal(findLocal(idx, { id: 42, slug: 'dev', officeSlug: 'acme' })?.path, '/w/a')
  assert.equal(findLocal(idx, { id: '', slug: '', officeSlug: 'acme' }), undefined)
  assert.equal(idx.size, 2, 'an unbound workspace is not indexed')
})
