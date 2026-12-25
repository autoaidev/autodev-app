// Which local folder is which office character. This decides whose conversation a
// chat pane shows, who a typed message goes to, and which folder "Open agent" opens.
// The cases are the cross-office same-name ones: Acme and Marketing each have a
// "frontend-dev" — including what happens when one of those offices is deleted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { matchCharacter, indexLocal, findLocal, findCharacter, resolveOpen, chatRoute } from '../src/renderer/src/components/office/localMatch.ts'
import { buildPresenceIndex, identityPresence, matchPresence, officeSegmentOf, folderEvidence } from '../src/main/officePresenceIndex.ts'

type L = { path: string; officeSlug?: string; officeAgentSlug?: string; officeAgentId?: string; folderOffice?: string; folderAgentId?: string }
/** A folder in the app's layout `<root>/<office>/<slug>`: the office segment is its evidence. */
const inLayout = (office: string, slug: string, identity: { officeSlug?: string; officeAgentId?: string } = {}): L =>
  ({ path: `/w/${office}/${slug}`, officeAgentSlug: slug, folderOffice: office, ...identity })
/** A folder outside the layout, with nothing stored about whose it is. */
const elsewhere = (path: string, slug: string, identity: { officeSlug?: string; officeAgentId?: string } = {}): L =>
  ({ path, officeAgentSlug: slug, ...identity })

const acmeFE = { id: 'a3', slug: 'frontend-dev', officeSlug: 'acme' }
const mktFE = { id: 'm2', slug: 'frontend-dev', officeSlug: 'marketing' }
const acmeQA = { id: 'a4', slug: 'qa-tester', officeSlug: 'acme' }
const roster = [acmeFE, mktFE, acmeQA]
/** The same account after Acme was deleted: Marketing's frontend-dev is now the only one. */
const afterDelete = [mktFE]

test('a folder is the character of the office it lives under — before presence says anything', () => {
  const f = inLayout('acme', 'frontend-dev')
  assert.equal(matchCharacter(f, acmeFE), 'slug')
  assert.equal(matchCharacter(f, mktFE), null)
  const idx = indexLocal([f])
  assert.equal(findLocal(idx, acmeFE)?.path, '/w/acme/frontend-dev')
  assert.equal(findLocal(idx, mktFE), undefined, 'Marketing does not get Acme\'s folder')
  assert.equal(findCharacter(f, roster), acmeFE)
})

test('DELETED OFFICE: its folder is nobody\'s, though the slug is now unique elsewhere', () => {
  // Acme is gone; main gives the folder no identity (see the main-side test below).
  const dead = inLayout('acme', 'frontend-dev')
  assert.equal(matchCharacter(dead, mktFE), null, 'not re-targeted to Marketing')
  assert.equal(findLocal(indexLocal([dead]), mktFE), undefined, 'Marketing\'s Frontend Dev has no folder ("Connect all" stays)')
  assert.equal(findCharacter(dead, afterDelete), undefined)
  // The open Agents-view chat on that folder: no conversation, nothing sent.
  assert.deepEqual(chatRoute(dead, undefined, afterDelete), { ok: false, reason: 'orphaned' })
  // And the Office chat cannot be pointed at it either.
  assert.deepEqual(chatRoute(dead, { officeSlug: 'marketing', agentId: 'm2' }, afterDelete), { ok: false, reason: 'wrong-character' })
  assert.equal(resolveOpen([dead], { officeSlug: 'marketing', agentSlug: 'frontend-dev', agentId: 'm2' }), undefined)
})

test('DELETED OFFICE, main side: no identity from the bare slug — not office, id, name, or online', () => {
  const idx = buildPresenceIndex([{ slug: 'frontend-dev', id: 'm2', online: true, officeSlug: 'marketing', name: 'Marketing FE' }])
  // The weak lookup still finds "something with that slug"…
  assert.equal(matchPresence(idx, { slug: 'frontend-dev', officeSlug: 'acme' })?.by, 'bare')
  // …but the folder's identity is taken only from an id or an own-office match.
  const roots = ['/w']
  const ev = folderEvidence('/w/acme/frontend-dev', roots)
  assert.deepEqual(ev, { folderOffice: 'acme' })
  assert.equal(identityPresence(idx, { evidence: ev, slug: 'frontend-dev' }), undefined)
  // Its own office, while it exists, and an id from its settings both identify it.
  const both = buildPresenceIndex([
    { slug: 'frontend-dev', id: 'a3', online: true, officeSlug: 'acme', name: 'Acme FE' },
    { slug: 'frontend-dev', id: 'm2', online: false, officeSlug: 'marketing', name: 'Marketing FE' }
  ])
  assert.equal(identityPresence(both, { evidence: ev, slug: 'frontend-dev' })?.agentId, 'a3')
  assert.equal(identityPresence(idx, { evidence: ev, settingsAgentId: 'm2', slug: 'frontend-dev' })?.agentId, 'm2', 'an id is proof')
  // A folder outside the layout with nothing stored: never by slug.
  assert.equal(identityPresence(idx, { evidence: folderEvidence('/home/me/code/frontend-dev', roots), slug: 'frontend-dev' }), undefined)
  // An attached folder goes by its stored binding (office + character id).
  const attached = folderEvidence('/home/me/project', roots, { officeSlug: 'marketing', agentId: 'm2' })
  assert.deepEqual(attached, { folderOffice: 'marketing', folderAgentId: 'm2' })
  assert.equal(identityPresence(idx, { evidence: attached, slug: 'whatever' })?.agentId, 'm2')
  assert.equal(identityPresence(buildPresenceIndex([{ slug: 'frontend-dev', id: 'zz', online: true, officeSlug: 'other' }]), { evidence: attached, slug: 'frontend-dev' }), undefined, 'its character is gone: not the same-slug one elsewhere')
})

test('the workspace layout is exactly <root>/<office>/<character>', () => {
  const roots = ['/home/me/AutoDev/offices', '/mnt/big/offices/']
  assert.equal(officeSegmentOf('/home/me/AutoDev/offices/acme/frontend-dev', roots), 'acme')
  assert.equal(officeSegmentOf('/mnt/big/offices/acme/frontend-dev/', roots), 'acme')
  assert.equal(officeSegmentOf('/home/me/AutoDev/offices/acme', roots), undefined, 'the office folder itself')
  assert.equal(officeSegmentOf('/home/me/AutoDev/offices/acme/frontend-dev/src', roots), undefined, 'deeper')
  assert.equal(officeSegmentOf('/home/me/code/frontend-dev', roots), undefined, 'outside every root')
  assert.equal(officeSegmentOf('C:\\ws\\acme\\dev', ['C:\\ws'], '\\'), 'acme')
})

test('RENAMED OFFICE SLUG: an identified folder follows it; an unidentified one is orphaned, never misrouted', () => {
  // The office "acme" is now "acme-inc"; the folder still lives in …/acme/.
  const renamed = { id: 'a3', slug: 'frontend-dev', officeSlug: 'acme-inc' }
  const nowRoster = [renamed, mktFE]
  // Main identified it by id (its settings carry the agent id): identity wins over the path.
  const known = inLayout('acme', 'frontend-dev', { officeSlug: 'acme-inc', officeAgentId: 'a3' })
  assert.equal(matchCharacter(known, renamed), 'id')
  assert.equal(matchCharacter(known, mktFE), null)
  assert.deepEqual(chatRoute(known, undefined, nowRoster), { ok: true, officeSlug: 'acme-inc', ref: 'a3', target: 'a3' })
  // No id anywhere: the path names an office that no longer exists → nobody's.
  const unknown = inLayout('acme', 'frontend-dev')
  assert.equal(matchCharacter(unknown, renamed), null)
  assert.equal(matchCharacter(unknown, mktFE), null)
  assert.deepEqual(chatRoute(unknown, undefined, nowRoster), { ok: false, reason: 'orphaned' })
  // Main side: the renamed office's scoped key is acme-inc/frontend-dev, the bare slug is shared → no identity.
  const idx = buildPresenceIndex([{ slug: 'frontend-dev', id: 'a3', online: true, officeSlug: 'acme-inc' }, { slug: 'frontend-dev', id: 'm2', online: true, officeSlug: 'marketing' }])
  assert.equal(identityPresence(idx, { evidence: { folderOffice: 'acme' }, slug: 'frontend-dev' }), undefined)
  assert.equal(identityPresence(idx, { evidence: { folderOffice: 'acme' }, settingsAgentId: 'a3', slug: 'frontend-dev' })?.officeSlug, 'acme-inc')
})

test('a folder with neither identity nor evidence matches nobody — even a unique slug', () => {
  const stray = elsewhere('/home/me/code/qa-tester', 'qa-tester')
  assert.equal(matchCharacter(stray, acmeQA), null)
  assert.equal(findLocal(indexLocal([stray]), acmeQA), undefined)
  assert.equal(findCharacter(stray, roster), undefined)
  assert.deepEqual(chatRoute(stray, undefined, roster), { ok: false, reason: 'unknown' })
})

test('identity by id: only that id, whatever the slug or the path says', () => {
  const l = elsewhere('/x/frontend-dev', 'frontend-dev', { officeAgentId: 'a3' })
  assert.equal(matchCharacter(l, acmeFE), 'id')
  assert.equal(matchCharacter(l, mktFE), null)
  assert.equal(matchCharacter(l, { id: 'A3', slug: 'renamed' }), 'id', 'ids compare case-insensitively; the slug may differ')
  // A stored binding (attached folder) is an id too.
  const bound: L = { path: '/home/me/project', officeAgentSlug: 'frontend-dev', folderOffice: 'marketing', folderAgentId: 'm2' }
  assert.equal(matchCharacter(bound, mktFE), 'id')
  assert.equal(matchCharacter(bound, acmeFE), null)
  // An id match wins over a slug match.
  const idx = indexLocal([inLayout('acme', 'project-manager'), elsewhere('/w/right', 'old-name', { officeSlug: 'acme', officeAgentId: 'a2' })])
  assert.equal(findLocal(idx, { id: 'a2', slug: 'project-manager', officeSlug: 'acme' })?.path, '/w/right')
  assert.equal(indexLocal([{ path: '/w/unbound' } as L]).size, 0, 'an unbound workspace is not indexed')
})

test('the same slug in two offices, both local: each gets its own folder', () => {
  const idx = indexLocal([inLayout('acme', 'frontend-dev'), inLayout('marketing', 'frontend-dev')])
  assert.equal(findLocal(idx, acmeFE)?.path, '/w/acme/frontend-dev')
  assert.equal(findLocal(idx, mktFE)?.path, '/w/marketing/frontend-dev')
})

test('same-host loops use the same rule', () => {
  // A terminal `autodev start` in …/acme/frontend-dev.
  const loop = indexLocal([{ officeAgentSlug: 'frontend-dev', folderOffice: 'acme', foreign: false }])
  assert.ok(findLocal(loop, acmeFE))
  assert.equal(findLocal(loop, mktFE), undefined, 'Marketing\'s is not "started here"')
  assert.equal(findLocal(loop, mktFE) ?? findLocal(indexLocal([{ officeAgentSlug: 'frontend-dev', foreign: false }]), mktFE), undefined, 'a loop in some other directory: nobody\'s')
})

test('"Open agent" for Marketing\'s Frontend Dev never opens Acme\'s folder', () => {
  const fleet = [inLayout('acme', 'frontend-dev'), inLayout('acme', 'qa-tester', { officeSlug: 'acme', officeAgentId: 'a4' })]
  assert.equal(resolveOpen(fleet, { officeSlug: 'marketing', agentSlug: 'frontend-dev', agentId: 'm2' }), undefined)
  assert.equal(resolveOpen(fleet, { officeSlug: 'marketing', agentSlug: 'frontend-dev' }), undefined)
  assert.equal(resolveOpen(fleet, { officeSlug: 'acme', agentSlug: 'qa-tester', agentId: 'a4' })?.path, '/w/acme/qa-tester')
  assert.equal(resolveOpen(fleet, { officeSlug: 'acme', agentSlug: 'frontend-dev' })?.path, '/w/acme/frontend-dev')
  assert.equal(resolveOpen(fleet, { path: '/w/acme/frontend-dev' })?.path, '/w/acme/frontend-dev', 'a path is exact')
  assert.equal(resolveOpen(fleet, { path: '/nowhere' }), undefined)
  assert.equal(resolveOpen(fleet, { agentSlug: 'qa-tester' }), undefined, 'a bare slug opens nothing')
})

// chatRoute is the ONE decision a chat pane takes: whose conversation to load and who
// a typed message goes to. ChatTab loads `officeSlug`+`ref`, steers `target`, and
// sends nothing when `ok` is false.
test('Office Chat (the shown character is named): that character, or nothing', () => {
  const expectMkt = { officeSlug: 'marketing', agentId: 'm2' }
  assert.deepEqual(chatRoute(inLayout('marketing', 'frontend-dev'), expectMkt, roster), { ok: true, officeSlug: 'marketing', ref: 'm2', target: 'm2' })
  assert.deepEqual(chatRoute(inLayout('marketing', 'frontend-dev', { officeSlug: 'marketing', officeAgentId: 'm2' }), expectMkt, roster), { ok: true, officeSlug: 'marketing', ref: 'm2', target: 'm2' })
  // Acme's folder under Marketing's name — by identity, or by where it lives.
  assert.deepEqual(chatRoute(inLayout('acme', 'frontend-dev', { officeSlug: 'acme', officeAgentId: 'a3' }), expectMkt, roster), { ok: false, reason: 'wrong-character' })
  assert.deepEqual(chatRoute(inLayout('acme', 'frontend-dev'), expectMkt, roster), { ok: false, reason: 'wrong-character' })
  assert.deepEqual(chatRoute({ path: '/p', officeAgentSlug: 'x', folderOffice: 'marketing', folderAgentId: 'zz' }, expectMkt, roster), { ok: false, reason: 'wrong-character' }, 'bound to another character')
})

test('Agents view (a folder is shown): its own character, or nothing', () => {
  assert.deepEqual(chatRoute(inLayout('acme', 'frontend-dev'), undefined, roster), { ok: true, officeSlug: 'acme', ref: 'a3', target: 'a3' })
  assert.deepEqual(chatRoute(inLayout('acme', 'frontend-dev'), undefined, undefined), { ok: false, reason: 'unknown' }, 'no roster yet: nothing assumed')
  assert.deepEqual(chatRoute(elsewhere('/x', 'frontend-dev', { officeAgentId: 'm2' }), undefined, undefined), { ok: true, officeSlug: '', ref: 'm2', target: 'm2' }, 'an id names the character by itself')
  assert.deepEqual(chatRoute({ path: '/code/scratch' } as L, undefined, roster), { ok: false, reason: 'unlinked' })
  assert.deepEqual(chatRoute(inLayout('acme', 'deleted-character'), undefined, roster), { ok: false, reason: 'unknown' }, 'the office exists, the character does not')
  const dup = [{ id: 'x1', slug: 'dev', officeSlug: 'o' }, { id: 'x2', slug: 'dev', officeSlug: 'o' }]
  assert.deepEqual(chatRoute(inLayout('o', 'dev'), undefined, dup), { ok: false, reason: 'ambiguous' })
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
