// Modern skin, pass 2: the sidebar's office navigator, the office-action rule it
// shares with the Classic office card, long-message folding, the renamed-character
// headline, and the removed slash-command chips.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { importBundled } from './_bundle.mts'
import { buildSections, defaultOpen, looseAgents, liveLabel } from '../src/renderer/src/components/modern/navModel.ts'
import { isLongMessage } from '../src/renderer/src/components/modern/chatModel.ts'
import { buildPresenceIndex, lookupPresence } from '../src/main/officePresenceIndex.ts'

const read = (rel: string): string => readFileSync(new URL('../' + rel, import.meta.url), 'utf8')

const ch = (id: string, name: string, role?: string) => ({ id, name, slug: name.toLowerCase().replace(/\s+/g, '-'), role })
const offices = [
  { slug: 'acme', name: 'Acme App', onlineCount: 2, agents: [ch('a1', 'Lead Engineer', 'Tech lead'), ch('a2', 'Project Manager'), ch('a3', 'Frontend Dev')] },
  { slug: 'marketing', name: 'Marketing site', onlineCount: 0, agents: [ch('m1', 'Creative Director'), ch('m2', 'Frontend Dev')] },
  { slug: 'docs', name: 'Docs portal', onlineCount: 0, agents: [] }
]
const slugs = (s: Array<{ slug: string }>): string[] => s.map((x) => x.slug)

test('navigator: every office is a section; live and selected ones start open', () => {
  const s = buildSections(offices, { selectedSlug: 'docs', saved: {}, query: '' })
  assert.deepEqual(slugs(s), ['acme', 'marketing', 'docs'], 'the given order is kept')
  assert.deepEqual(s.map((x) => x.open), [true, false, true], 'live office, quiet office, selected office')
  assert.deepEqual(s.map((x) => [x.live, x.total]), [[2, 3], [0, 2], [0, 0]])
  assert.equal(defaultOpen({ slug: 'x', onlineCount: 0 }, 'y'), false)
})

test('navigator: the user\'s fold choice wins over the default, both ways', () => {
  const s = buildSections(offices, { selectedSlug: '', saved: { acme: false, marketing: true }, query: '' })
  assert.deepEqual(s.map((x) => x.open), [false, true, false])
})

test('navigator search: office name keeps its whole team; else only matching characters', () => {
  const byOffice = buildSections(offices, { selectedSlug: '', saved: { acme: false }, query: ' acme ' })
  assert.deepEqual(slugs(byOffice), ['acme'])
  assert.equal(byOffice[0].rows.length, 3)
  assert.equal(byOffice[0].open, true, 'a match is shown open even if the user folded it')

  const byName = buildSections(offices, { selectedSlug: '', saved: {}, query: 'frontend' })
  assert.deepEqual(byName.map((x) => [x.slug, x.rows.map((r) => r.id)]), [['acme', ['a3']], ['marketing', ['m2']]], 'same name, both offices, each under its own')
  assert.deepEqual(byName.map((x) => x.total), [3, 2], 'the count stays the office\'s, not the match count')

  assert.deepEqual(buildSections(offices, { selectedSlug: '', saved: {}, query: 'tech lead' })[0].rows.map((r) => r.id), ['a1'], 'role')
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
  assert.equal(liveLabel(4, 5), '4 of 5 live')
  assert.equal(liveLabel(5, 5), '5 live')
})

test('office actions: one rule for the Classic card buttons and the Modern menu', async () => {
  const m = await importBundled('src/renderer/src/components/office/officeActions.ts')
  const base = { running: false, liveElsewhere: false, toStart: 0, online: 0, localTotal: 5, advanced: false, canRunAnyway: true }
  const of = (o: object) => m.officeActions({ ...base, ...o })
  assert.deepEqual(of({ toStart: 5 }), { stop: false, spawn: true, spawnLabel: 'Spawn office', runAnyway: false, openMap: false })
  assert.deepEqual(of({ running: true, online: 4, toStart: 1 }), { stop: true, spawn: true, spawnLabel: 'Spawn 1 more', runAnyway: false, openMap: false })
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

test('long messages fold; ordinary ones never do', () => {
  assert.equal(isLongMessage('ignore it, but log a warning'), false)
  assert.equal(isLongMessage(''), false)
  assert.equal(isLongMessage(undefined), false)
  assert.equal(isLongMessage('x'.repeat(900)), false)
  assert.equal(isLongMessage('x'.repeat(901)), true)
  assert.equal(isLongMessage(Array(14).fill('line').join('\n')), false, '14 lines')
  assert.equal(isLongMessage(Array(15).fill('line').join('\n')), true, '15 lines')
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

test('the chat composer names the shown character and sends to it or to nobody', () => {
  const chat = read('src/renderer/src/components/office/OfficeChat.tsx')
  assert.match(chat, /<ChatTab key=\{localPath\} agentPath=\{localPath\} displayName=\{selected\.name\} expectAgentId=\{selected\.id\} \/>/)
  const tab = read('src/renderer/src/components/agent/ChatTab.tsx')
  // The guard sits before the steer call.
  const guard = tab.indexOf('if (expectAgentId && String(targetId) !== String(expectAgentId))')
  const send = tab.indexOf('await steer(targetId, text)')
  assert.ok(guard > 0 && send > guard, 'the recipient check runs before steer()')
  // And the Office view resolves a character's folder through the office-aware match only.
  const view = read('src/renderer/src/views/OfficeView.tsx')
  assert.doesNotMatch(view, /localByKey\.get\(/)
  assert.match(view, /findLocal\(localByKey, a\)/)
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
  assert.match(view, /hideList=\{modern\}/)
  assert.match(view, /renderActions=\{modern \? /)
})
