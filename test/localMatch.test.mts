// Which local agent runs which office character. This match decides whose
// conversation a chat pane shows, who a typed message goes to, and which folder
// "Open agent" opens. The cases are the cross-office same-name ones: two offices
// each with a "frontend-dev".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  matchCharacter, indexLocal, findLocal, findCharacter, rosterOptions, slugCounts, resolveOpen, chatRoute
} from '../src/renderer/src/components/office/localMatch.ts'

const local = (path: string, officeSlug: string | undefined, officeAgentSlug: string | undefined, officeAgentId?: string) =>
  ({ path, officeSlug, officeAgentSlug, officeAgentId })

// The roster of the account: Acme and Marketing both have a Frontend Dev.
const acmeFE = { id: 'a3', slug: 'frontend-dev', officeSlug: 'acme' }
const mktFE = { id: 'm2', slug: 'frontend-dev', officeSlug: 'marketing' }
const acmeQA = { id: 'a4', slug: 'qa-tester', officeSlug: 'acme' }
const roster = [acmeFE, mktFE, acmeQA]
const opts = rosterOptions(roster)

test('a folder whose office IS known never matches the other office', () => {
  const idx = indexLocal([local('/w/acme/frontend-dev', 'acme', 'frontend-dev', 'a3')])
  assert.equal(findLocal(idx, acmeFE, opts)?.path, '/w/acme/frontend-dev')
  assert.equal(findLocal(idx, mktFE, opts), undefined)
})

test('a folder whose office is UNKNOWN matches nobody when two offices share the slug', () => {
  // Before the first presence poll, a deleted office, another account's office:
  // the folder only knows its slug. It must not become every office's Frontend Dev.
  const unknown = local('/w/acme/frontend-dev', undefined, 'frontend-dev')
  assert.equal(matchCharacter(unknown, acmeFE, opts), null)
  assert.equal(matchCharacter(unknown, mktFE, opts), null)
  const idx = indexLocal([unknown])
  assert.equal(findLocal(idx, mktFE, opts), undefined, 'Marketing does not get Acme\'s folder')
  assert.equal(findLocal(idx, acmeFE, opts), undefined, 'nor is it guessed to be Acme\'s')
  assert.equal(findCharacter(unknown, roster), undefined)
})

test('…and by slug alone only when that slug is unique across ALL offices', () => {
  const qa = local('/w/x/qa-tester', undefined, 'qa-tester')
  assert.equal(matchCharacter(qa, acmeQA, opts), 'slug')
  assert.equal(findLocal(indexLocal([qa]), acmeQA, opts)?.path, '/w/x/qa-tester')
  assert.equal(findCharacter(qa, roster), acmeQA)
  // No roster (not loaded yet) = nothing is known to be unique = no slug-only match.
  assert.equal(matchCharacter(qa, acmeQA), null)
  assert.equal(findLocal(indexLocal([qa]), acmeQA), undefined)
  assert.deepEqual([...slugCounts(roster)], [['frontend-dev', 2], ['qa-tester', 1]])
})

test('the same slug in two offices, both local: each gets its own folder', () => {
  const idx = indexLocal([
    local('/w/acme/frontend-dev', 'acme', 'frontend-dev', 'a3'),
    local('/w/marketing/frontend-dev', 'marketing', 'frontend-dev', 'm2')
  ])
  assert.equal(findLocal(idx, acmeFE, opts)?.path, '/w/acme/frontend-dev')
  assert.equal(findLocal(idx, mktFE, opts)?.path, '/w/marketing/frontend-dev')
})

test('a local agent bound to a character id matches only that id', () => {
  const l = local('/w/x/frontend-dev', undefined, 'frontend-dev', 'a3')
  assert.equal(matchCharacter(l, acmeFE, opts), 'id')
  assert.equal(matchCharacter(l, mktFE, opts), null)
  assert.equal(matchCharacter(l, { id: 'A3', slug: 'renamed' }), 'id', 'ids compare case-insensitively; the slug may differ')
})

test('a known office and the same slug match without an id; an id match wins over a slug match', () => {
  assert.equal(matchCharacter(local('/w/acme/qa', 'acme', 'qa-tester'), { id: 'a4', slug: 'QA-Tester', officeSlug: 'acme' }), 'slug')
  assert.equal(matchCharacter(local('/w/none', 'acme', undefined), acmeQA, opts), null)
  const idx = indexLocal([local('/w/wrong', 'acme', 'project-manager'), local('/w/right', 'acme', 'old-name', 'a2')])
  assert.equal(findLocal(idx, { id: 'a2', slug: 'project-manager', officeSlug: 'acme' })?.path, '/w/right')
  assert.equal(indexLocal([local('/w/unbound', undefined, undefined)]).size, 0, 'an unbound workspace is not indexed')
})

test('same-host loops use the same rule: a loop for one office is not every office\'s', () => {
  // A terminal `autodev start` in acme/frontend-dev, placed by presence…
  const placed = indexLocal([{ officeSlug: 'acme', officeAgentSlug: 'frontend-dev', officeAgentId: 'a3', foreign: false }])
  assert.ok(findLocal(placed, acmeFE, opts))
  assert.equal(findLocal(placed, mktFE, opts), undefined, 'Marketing\'s is not "started here"')
  // …and one main could not place (no office): unknown, so only a unique slug counts.
  const unplaced = indexLocal([{ officeAgentSlug: 'frontend-dev', foreign: false }, { officeAgentSlug: 'qa-tester', foreign: false }])
  assert.equal(findLocal(unplaced, acmeFE, opts), undefined)
  assert.equal(findLocal(unplaced, mktFE, opts), undefined)
  assert.ok(findLocal(unplaced, acmeQA, opts))
})

test('"Open agent" for Marketing\'s Frontend Dev never opens Acme\'s folder', () => {
  const fleet = [local('/w/acme/frontend-dev', undefined, 'frontend-dev'), local('/w/acme/qa-tester', 'acme', 'qa-tester', 'a4')]
  // The reported misroute: office + slug, the only folder of that slug has no office.
  assert.equal(resolveOpen(fleet, { officeSlug: 'marketing', agentSlug: 'frontend-dev', agentId: 'm2' }, opts), undefined)
  assert.equal(resolveOpen(fleet, { officeSlug: 'marketing', agentSlug: 'frontend-dev' }, opts), undefined, 'no slug-only fallback once an office is named')
  // A known folder of that office is found; a path is always exact.
  assert.equal(resolveOpen(fleet, { officeSlug: 'acme', agentSlug: 'qa-tester', agentId: 'a4' }, opts)?.path, '/w/acme/qa-tester')
  assert.equal(resolveOpen(fleet, { path: '/w/acme/frontend-dev', officeSlug: 'marketing', agentId: 'm2' }, opts)?.path, '/w/acme/frontend-dev')
  assert.equal(resolveOpen(fleet, { path: '/nowhere' }, opts), undefined)
  // Slug only, no office named (old callers): the single agent of that name.
  assert.equal(resolveOpen(fleet, { agentSlug: 'qa-tester' })?.path, '/w/acme/qa-tester')
  const two = [...fleet, local('/w/marketing/frontend-dev', 'marketing', 'frontend-dev', 'm2')]
  assert.equal(resolveOpen(two, { agentSlug: 'frontend-dev' }), undefined, 'two of that name: nobody is guessed')
  assert.equal(resolveOpen(two, { officeSlug: 'marketing', agentSlug: 'frontend-dev', agentId: 'm2' }, opts)?.path, '/w/marketing/frontend-dev')
})

// chatRoute is the ONE decision a chat pane takes: whose conversation to load and
// who a typed message goes to. ChatTab loads `officeSlug`+`ref` and steers `target`,
// and sends nothing when `ok` is false.
test('Office Chat (the shown character is named): the conversation and the recipient are that character', () => {
  const expectMkt = { officeSlug: 'marketing', agentId: 'm2' }
  // The folder has no office and no id (matched nowhere, or wrongly): the pane still
  // loads MARKETING's conversation by id — never "any office with that slug".
  assert.deepEqual(chatRoute(local('/w/x', undefined, 'frontend-dev'), expectMkt, roster), { ok: true, officeSlug: 'marketing', ref: 'm2', target: 'm2' })
  // The folder is known to be Acme's: nothing is shown, nothing is sent.
  assert.deepEqual(chatRoute(local('/w/acme/frontend-dev', 'acme', 'frontend-dev', 'a3'), expectMkt, roster), { ok: false, reason: 'wrong-character' })
  assert.deepEqual(chatRoute(local('/w/acme/frontend-dev', 'acme', 'frontend-dev'), expectMkt, roster), { ok: false, reason: 'wrong-character' }, 'another office, id unknown')
  assert.deepEqual(chatRoute(local('/w/m', 'marketing', 'frontend-dev', 'm2'), expectMkt, roster), { ok: true, officeSlug: 'marketing', ref: 'm2', target: 'm2' })
})

test('Agents view (a folder is shown): a slug-only folder sends only when exactly one character fits', () => {
  // The reported send: Acme's folder with no office, opened in the Agents view. The
  // old pane searched every office for "frontend-dev" and steered whoever came back.
  assert.deepEqual(chatRoute(local('/w/acme/frontend-dev', undefined, 'frontend-dev'), undefined, roster), { ok: false, reason: 'unknown' })
  // Its office is known: its own character, by id.
  assert.deepEqual(chatRoute(local('/w/acme/frontend-dev', 'acme', 'frontend-dev'), undefined, roster), { ok: true, officeSlug: 'acme', ref: 'a3', target: 'a3' })
  // A unique slug resolves through the roster; with no roster nothing is assumed.
  assert.deepEqual(chatRoute(local('/w/x/qa', undefined, 'qa-tester'), undefined, roster), { ok: true, officeSlug: 'acme', ref: 'a4', target: 'a4' })
  assert.deepEqual(chatRoute(local('/w/x/qa', undefined, 'qa-tester'), undefined, undefined), { ok: false, reason: 'unknown' })
  // An id names the character by itself.
  assert.deepEqual(chatRoute(local('/w/x', undefined, 'frontend-dev', 'm2'), undefined, undefined), { ok: true, officeSlug: '', ref: 'm2', target: 'm2' })
  assert.deepEqual(chatRoute(local('/code/scratch', undefined, undefined), undefined, roster), { ok: false, reason: 'unlinked' })
  // Two characters of one slug in the SAME office (should not exist): never a guess.
  const dup = [{ id: 'x1', slug: 'dev', officeSlug: 'o' }, { id: 'x2', slug: 'dev', officeSlug: 'o' }]
  assert.deepEqual(chatRoute(local('/w/o/dev', 'o', 'dev'), undefined, dup), { ok: false, reason: 'ambiguous' })
})
