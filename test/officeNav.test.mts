// Modern skin, pass 2: the sidebar's office navigator, the office-action rule it
// shares with the Classic office card, long-message folding, the renamed-character
// headline, and the removed slash-command chips.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { importBundled } from './_bundle.mts'
import { mayNeedFold } from '../src/renderer/src/components/modern/chatModel.ts'
import { buildPresenceIndex, lookupPresence } from '../src/main/officePresenceIndex.ts'

const nav = await importBundled('src/renderer/src/components/modern/navModel.ts')
const { buildSections, defaultOpen, looseAgents, liveLabel, rowViewOf } = nav

const read = (rel: string): string => readFileSync(new URL('../' + rel, import.meta.url), 'utf8')

const ch = (id: string, name: string, role?: string) => ({ id, name, slug: name.toLowerCase().replace(/\s+/g, '-'), role })
const offices = [
  { slug: 'acme', name: 'Acme App', onlineCount: 2, agents: [ch('a1', 'Lead Engineer', 'Tech lead'), ch('a2', 'Project Manager'), ch('a3', 'Frontend Dev')] },
  { slug: 'marketing', name: 'Marketing site', onlineCount: 0, agents: [ch('m1', 'Creative Director'), ch('m2', 'Frontend Dev')] },
  { slug: 'docs', name: 'Docs portal', onlineCount: 0, agents: [] }
]
type Sec = { slug: string; open: boolean; live: number; total: number; rows: Array<{ id: string }> }
const slugs = (s: Array<{ slug: string }>): string[] => s.map((x) => x.slug)

test('navigator: every office is a section; live and selected ones start open', () => {
  const s = buildSections(offices, { selectedSlug: 'docs', saved: {}, query: '' })
  assert.deepEqual(slugs(s), ['acme', 'marketing', 'docs'], 'the given order is kept')
  assert.deepEqual(s.map((x: Sec) => x.open), [true, false, true], 'live office, quiet office, selected office')
  assert.deepEqual(s.map((x: Sec) => [x.live, x.total]), [[2, 3], [0, 2], [0, 0]])
  assert.equal(defaultOpen({ slug: 'x', onlineCount: 0 }, 'y'), false)
})

test('navigator: the user\'s fold choice wins over the default, both ways', () => {
  const s = buildSections(offices, { selectedSlug: '', saved: { acme: false, marketing: true }, query: '' })
  assert.deepEqual(s.map((x: Sec) => x.open), [false, true, false])
})

test('navigator search: office name keeps its whole team; else only matching characters', () => {
  const byOffice = buildSections(offices, { selectedSlug: '', saved: { acme: false }, query: ' acme ' })
  assert.deepEqual(slugs(byOffice), ['acme'])
  assert.equal(byOffice[0].rows.length, 3)
  assert.equal(byOffice[0].open, true, 'a match is shown open even if the user folded it')

  const byName = buildSections(offices, { selectedSlug: '', saved: {}, query: 'frontend' })
  assert.deepEqual(byName.map((x: Sec) => [x.slug, x.rows.map((r) => r.id)]), [['acme', ['a3']], ['marketing', ['m2']]], 'same name, both offices, each under its own')
  assert.deepEqual(byName.map((x: Sec) => x.total), [3, 2], 'the count stays the office\'s, not the match count')

  assert.deepEqual(buildSections(offices, { selectedSlug: '', saved: {}, query: 'tech lead' })[0].rows.map((r: { id: string }) => r.id), ['a1'], 'role')
  assert.deepEqual(buildSections(offices, { selectedSlug: '', saved: {}, query: 'nobody' }), [])
  assert.deepEqual(slugs(buildSections(offices, { selectedSlug: '', saved: {}, query: 'docs' })), ['docs'], 'an empty office is found by name')
})

test('agents in no office: every workspace no office character claimed', () => {
  const fleet = [{ path: '/w/acme/lead' }, { path: '/code/scratch' }, { path: '/w/acme/qa' }]
  assert.deepEqual(looseAgents(fleet, new Set(['/w/acme/lead', '/w/acme/qa'])), [{ path: '/code/scratch' }])
  assert.equal(looseAgents(fleet, new Set()).length, 3, 'not signed in: nothing is claimed')
})

test('the count beside an office name', () => {
  assert.equal(liveLabel(0, 0), 'empty')
  assert.equal(liveLabel(0, 4), 'none live')
  assert.equal(liveLabel(4, 5), '4/5 live')
  assert.equal(liveLabel(5, 5), '5 live')
})

test('office actions: one rule for the Classic card buttons and the Modern menu', async () => {
  const m = await importBundled('src/renderer/src/components/office/officeActions.ts')
  const base = { running: false, liveElsewhere: false, toStart: 0, online: 0, localTotal: 5, advanced: false, canRunAnyway: true }
  const of = (o: object) => m.officeActions({ ...base, ...o })
  assert.deepEqual(of({ toStart: 5 }), { stop: false, spawn: true, connectLabel: 'Connect all', runAnyway: false, openMap: false })
  assert.deepEqual(of({ running: true, online: 4, toStart: 1 }), { stop: true, spawn: true, connectLabel: 'Connect 1 more', runAnyway: false, openMap: false })
  assert.equal(of({ running: true, online: 5 }).spawn, false, 'nothing left to start')
  // Watch-only: online but not managed here, or another account's office.
  const elsewhere = of({ running: true, online: 2, toStart: 3, liveElsewhere: true })
  assert.deepEqual([elsewhere.stop, elsewhere.spawn], [false, false])
  const other = of({ running: true, online: 2, toStart: 3, otherAccount: 'bob' })
  assert.deepEqual([other.stop, other.spawn, other.runAnyway, other.openMap], [false, false, false, true], 'live: no "run it here anyway"')
  assert.equal(of({ toStart: 3, otherAccount: 'bob' }).runAnyway, true, 'another account, fully offline')
  assert.equal(of({ toStart: 3, otherAccount: 'bob', canRunAnyway: false }).runAnyway, false)
  assert.equal(of({ advanced: true }).openMap, true)
  // The card must go through the rule, not its own copy of the conditions.
  const card = read('src/renderer/src/components/office/OfficeCard.tsx')
  assert.match(card, /officeActions\(\{/)
  assert.doesNotMatch(card, /!liveElsewhere && !otherAccount/)
})

test('"Needs you" pins only what the user can unblock, never a provider outage', () => {
  const base = { online: true, needsAuth: false, working: false }
  const signIn = rowViewOf({ ...base, needsAuth: true })
  assert.deepEqual([signIn.pin, signIn.tone, signIn.status, signIn.preview], [true, 'attention', 'Needs you', 'Needs sign-in'])
  // Grok is down: amber on the cards, but it recovers by itself — not pinned.
  const outage = rowViewOf({ ...base, working: true, waitingFor: 'Grok', text: 'Build the table' })
  assert.deepEqual([outage.pin, outage.tone, outage.status], [false, 'waiting', 'Waiting for Grok'])
  assert.match(outage.preview, /by itself/)
  // A sign-in during an outage is still the user's to fix.
  assert.equal(rowViewOf({ ...base, needsAuth: true, waitingFor: 'Grok' }).pin, true)
  for (const c of [{ ...base, working: true, text: 'Build the table' }, base, { ...base, online: false }]) assert.equal(rowViewOf(c).pin, false)
  assert.deepEqual([rowViewOf({ ...base, working: true, text: 'Build the table' }).preview, rowViewOf({ ...base, role: 'Tech lead' }).preview, rowViewOf({ ...base, online: false }).status], ['Build the table', 'Tech lead', 'Offline'])
})

test('one wording for the start action in the header, the card and the sidebar menu', async () => {
  const m = await importBundled('src/renderer/src/components/office/spawnCount.ts')
  assert.equal(m.connectLabel(5, 5, 0), 'Connect all')
  assert.equal(m.connectLabel(1, 5, 4), 'Connect 1 more')
  assert.equal(m.connectLabel(3, 5, 0), 'Connect 3')
  const view = read('src/renderer/src/views/OfficeView.tsx')
  assert.equal((view.match(/connectLabel\(/g) ?? []).length, 2, 'the header button and the sidebar menu item')
  const card = read('src/renderer/src/components/office/OfficeCard.tsx')
  assert.match(card, /can\.connectLabel/, 'the card button uses the same label')
  assert.doesNotMatch(card + view, />\s*Spawn office|Spawn \$\{|'Spawning…'/, 'no second name ("Spawn office") for the same action')
})

test('folding is measured in the pane; the text length is only a pre-filter', () => {
  assert.equal(mayNeedFold('ignore it, but log a warning'), false)
  assert.equal(mayNeedFold(''), false)
  assert.equal(mayNeedFold(undefined), false)
  assert.equal(mayNeedFold('x'.repeat(299)), false)
  assert.equal(mayNeedFold('x'.repeat(300)), true)
  assert.equal(mayNeedFold(Array(6).fill('line').join('\n')), false, '6 lines')
  assert.equal(mayNeedFold(Array(7).fill('line').join('\n')), true, '7 lines')
  // "Show more" itself depends on a measurement, not on the length.
  const tab = read('src/renderer/src/components/agent/ChatTab.tsx')
  assert.match(tab, /setCut\(el\.scrollHeight > el\.clientHeight \+ 2\)/)
  assert.match(tab, /\{\(cut \|\| open\) && \(/)
})

test('a renamed character is shown by its current office name', async () => {
  // main: the presence poll carries the name…
  const idx = buildPresenceIndex([{ slug: 'project-liaison-7a7a9', id: 'a2', online: true, officeSlug: 'acme', name: ' Project Manager ' }])
  assert.equal(lookupPresence(idx, { agentId: 'a2' })?.name, 'Project Manager')
  assert.equal(buildPresenceIndex([{ slug: 's', id: 'x', online: true }]).get('id:x')?.name, undefined)
  // …and the renderer's one headline prefers it over the slug and the folder.
  const model = await importBundled('src/renderer/src/services/model.ts')
  const a = { path: '/w/acme/project-liaison-7a7a9', name: 'project-liaison-7a7a9', officeAgentSlug: 'project-liaison-7a7a9', running: true, activity: 'idle', tasks: { total: 0, remaining: 0, done: 0 } }
  assert.equal(model.agentHeadline(a), 'Project Liaison 7a7a9', 'office not connected: the old slug-derived name')
  assert.equal(model.agentHeadline({ ...a, officeAgentName: 'Project Manager' }), 'Project Manager')
  assert.equal(model.agentEqual({ ...a, officeAgentName: 'A' }, { ...a, officeAgentName: 'B' }), false, 'a rename re-renders the row')
})

test('main takes a folder\'s identity only through identityPresence (never a bare slug)', () => {
  // Behaviour: test/localMatch.test.mts (deleted office, renamed office). This pins
  // that every reader in main goes through it.
  const main = read('src/main/agentManager.ts')
  assert.doesNotMatch(main, /lookupPresence\(|matchPresence\(/, 'no direct weak lookup left in agentManager')
  assert.equal((main.match(/identityPresence\(this\._officeOnline/g) ?? []).length, 5, 'readState, operate rows, discovered loops, _officePresence, shared-folder leader guard')
  assert.match(main, /folderOffice: evidence\.folderOffice,\n\s+folderAgentId: evidence\.folderAgentId/)
})

test('every composer is wired to the one recipient decision (chatRoute — behaviour in localMatch.test)', () => {
  // No DOM renderer in this repo, so the render-and-send behaviour is covered by the
  // chatRoute / resolveOpen cases in localMatch.test.mts; this only pins the wiring.
  const chat = read('src/renderer/src/components/office/OfficeChat.tsx')
  assert.match(chat, /displayName=\{selected\.name\} expectAgentId=\{selected\.id\} expectOfficeSlug=\{selected\.officeSlug\}/)
  const tab = read('src/renderer/src/components/agent/ChatTab.tsx')
  assert.match(tab, /useOfficeMessages\(route\?\.ok \? route\.officeSlug : '', route\?\.ok \? route\.ref : ''/, 'the stream is the route\'s, not the folder\'s slug')
  const guard = tab.indexOf('if (!route?.ok) return')
  const send = tab.indexOf('await steer(targetId, text)')
  assert.ok(guard > 0 && send > guard, 'no route, no steer')
  assert.match(tab.slice(guard, send), /const targetId = route\.target/)
  // Agents view: opened as an office character → both composers carry the lock.
  const detail = read('src/renderer/src/components/agent/AgentDetail.tsx')
  assert.match(detail, /expectAgentId=\{openedAs\?\.agentId\}/)
  assert.match(detail, /if \(notThatCharacter\) return/)
  assert.match(detail, /disabled=\{notThatCharacter\}/)
  const agents = read('src/renderer/src/views/AgentsView.tsx')
  assert.match(agents, /resolveOpen\(list, d\)/)
  assert.doesNotMatch(agents, /list\.find\(bySlug\)/, 'no slug-only fallback')
  // Office view: folders, loops and "Open agent" all go through the office-aware match.
  const view = read('src/renderer/src/views/OfficeView.tsx')
  assert.doesNotMatch(view, /localByKey\.get\(|localLoopOwners\.(has|get)\(/)
  assert.match(view, /findLocal\(localByKey, a\)/)
  assert.match(view, /findLocal\(localLoopOwners, a\)/)
  assert.match(view, /actions\.openAgent\(\{ path, officeSlug: a\.officeSlug, agentSlug: a\.slug, agentId: a\.id/)
  // No folder here → a toast, and the view does not change.
  const open = view.slice(view.indexOf('const openAgentTab'), view.indexOf('actions.openAgent({ path, officeSlug'))
  assert.match(open, /if \(!path\) \{[\s\S]*actions\.toast\([\s\S]*return\n/)
})

test('slash-command chips are gone (none of the four had a handler)', () => {
  const tab = read('src/renderer/src/components/agent/ChatTab.tsx')
  assert.doesNotMatch(tab, /SLASH_COMMANDS/)
  assert.doesNotMatch(tab, /dv-chat__chip/)
  assert.doesNotMatch(read('src/renderer/src/components/agent/ChatTab.css'), /dv-chat__(chip|slash)/)
  assert.doesNotMatch(read('src/renderer/src/components/agent/AgentDetail.tsx'), /or \/ for commands/)
})

test('events: no date tooltip on the whole row', () => {
  const src = read('src/renderer/src/components/office/EventsPanel.tsx')
  const row = src.slice(src.indexOf('role="button"'), src.indexOf('className="ev-row"'))
  assert.doesNotMatch(row, /title=\{abs\}/)
  assert.match(src, /title=\{abs\}\s+className="ev-time"/, 'the exact time stays on the time cell')
})

test('Classic keeps its office rail; Modern renders the navigator into the sidebar instead', () => {
  const view = read('src/renderer/src/views/OfficeView.tsx')
  assert.match(view, /\{!modern && <div\n/, 'the rail is Classic-only')
  assert.match(view, /modern && sidebar\.el\s*\?\s*createPortal\(/)
  assert.match(view, /<ErrorBoundary label="The office list">/, 'a navigator crash stays in the sidebar')
  assert.match(view, /hideList=\{modern\}/)
  assert.match(view, /renderActions=\{modern \? /)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
