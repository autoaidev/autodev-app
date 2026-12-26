// Office agents table — status language, the sort cycle, sorting rules, folder
// labels and the persisted Cards | Table | Chat choice.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  characterStatus, nextSort, ariaSort, sortAgentRows, folderLabel, parseViewMode, VIEW_MODES
} from '../src/renderer/src/components/office/agentTableModel.ts'

type R = { name: string; provider: string; rank: number; leader?: boolean }
const get = { name: (r: R) => r.name, provider: (r: R) => r.provider, statusRank: (r: R) => r.rank }
const names = (rs: R[]) => rs.map((r) => r.name)

// Default (leader-first) order as OfficeView hands it over.
const rows: R[] = [
  { name: 'Maya', provider: 'Claude claude', rank: 2, leader: true },
  { name: 'bob', provider: 'Grok grok-cli', rank: 1 },
  { name: 'Ada', provider: 'Claude claude', rank: 3 },
  { name: 'Cleo', provider: '', rank: 0 },
  { name: 'agent 10', provider: 'OpenCode opencode', rank: 3 },
  { name: 'agent 9', provider: 'OpenCode opencode', rank: 3 }
]

test('status: offline beats everything, then sign-in / needs you, working, live', () => {
  assert.equal(characterStatus({ online: false, needsYou: true, needsAuth: true, working: true }).label, 'Offline')
  assert.equal(characterStatus({ online: true, needsYou: true, needsAuth: true, working: false }).label, 'Needs you')
  assert.equal(characterStatus({ online: true, needsYou: true, needsAuth: false, working: false }).label, 'Needs you')
  assert.equal(characterStatus({ online: true, needsYou: false, needsAuth: false, working: true }).label, 'Working')
  const live = characterStatus({ online: true, needsYou: false, needsAuth: false, working: false })
  assert.deepEqual([live.label, live.variant], ['Idle', 'good'])
  const ranks = [
    characterStatus({ online: true, needsYou: true, needsAuth: false, working: false }).rank,
    characterStatus({ online: true, needsYou: false, needsAuth: false, working: true }).rank,
    live.rank,
    characterStatus({ online: false, needsYou: false, needsAuth: false, working: false }).rank
  ]
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b))
})

test('a pane that just ended wins over Offline; a clean end does not', () => {
  const offline = { online: false, needsYou: true, needsAuth: true, working: true }
  assert.equal(characterStatus(offline).label, 'Offline')
  assert.equal(characterStatus({ ...offline, paneEnd: null }).label, 'Offline')
  const auth = characterStatus({ ...offline, paneEnd: 'needs-auth' })
  assert.equal(auth.label, 'Needs you')
  assert.equal(auth.key, 'needs-you')
  const err = characterStatus({ online: false, needsYou: false, needsAuth: false, working: false, waitingFor: 'Grok', paneEnd: 'error' })
  assert.equal(err.label, 'Error')
  assert.equal(err.key, 'error')
  assert.equal(err.variant, 'warn')
})

test('header clicks cycle ascending → descending → default; a new column starts ascending', () => {
  let s = nextSort(null, 'name')
  assert.deepEqual(s, { key: 'name', dir: 'asc' })
  assert.equal(ariaSort(s, 'name'), 'ascending')
  assert.equal(ariaSort(s, 'status'), 'none')
  s = nextSort(s, 'name')
  assert.equal(ariaSort(s, 'name'), 'descending')
  assert.equal(nextSort(s, 'name'), null)
  assert.deepEqual(nextSort(s, 'status'), { key: 'status', dir: 'asc' })
  assert.equal(ariaSort(null, 'name'), 'none')
})

test('no sort keeps the incoming leader-first order (and copies)', () => {
  const out = sortAgentRows(rows, null, get)
  assert.deepEqual(names(out), names(rows))
  assert.notEqual(out, rows)
})

test('name sort is case-insensitive and numeric-aware; the leader is sorted like anyone', () => {
  assert.deepEqual(names(sortAgentRows(rows, { key: 'name', dir: 'asc' }, get)), ['Ada', 'agent 9', 'agent 10', 'bob', 'Cleo', 'Maya'])
  assert.deepEqual(names(sortAgentRows(rows, { key: 'name', dir: 'desc' }, get)), ['Maya', 'Cleo', 'bob', 'agent 10', 'agent 9', 'Ada'])
})

test('provider sort groups by provider, names break ties, a missing provider is always last', () => {
  assert.deepEqual(names(sortAgentRows(rows, { key: 'provider', dir: 'asc' }, get)), ['Ada', 'Maya', 'bob', 'agent 9', 'agent 10', 'Cleo'])
  const desc = names(sortAgentRows(rows, { key: 'provider', dir: 'desc' }, get))
  assert.deepEqual(desc.slice(0, 2), ['agent 9', 'agent 10'])
  assert.equal(desc.at(-1), 'Cleo')
})

test('status sort: most urgent first ascending, names break ties', () => {
  assert.deepEqual(names(sortAgentRows(rows, { key: 'status', dir: 'asc' }, get)), ['Cleo', 'bob', 'Maya', 'Ada', 'agent 9', 'agent 10'])
  assert.deepEqual(names(sortAgentRows(rows, { key: 'status', dir: 'desc' }, get)).slice(0, 3), ['Ada', 'agent 9', 'agent 10'])
})

test('folder labels: home becomes ~, long paths keep their last two folders', () => {
  assert.equal(folderLabel('/home/peter/AutoDev/atlas/ada'), '…/atlas/ada')
  assert.equal(folderLabel('/home/peter/code/site'), '~/code/site')
  assert.equal(folderLabel('/Users/sam/site'), '~/site')
  assert.equal(folderLabel('C:\\Users\\Sam\\AutoDev\\x\\y'), '…\\x\\y')
  assert.equal(folderLabel('C:\\Users\\Sam\\x'), '~\\x')
  assert.equal(folderLabel('/srv/projects/app'), '/srv/projects/app')
  assert.equal(folderLabel('/tmp/claude-1002/scratch/h/home/projects/website-redesign'), '…/projects/website-redesign')
  assert.equal(folderLabel('/home/peterx'), '~')
  assert.equal(folderLabel('/homework/a'), '/homework/a')
  assert.equal(folderLabel(''), '')
})

test('stored layout: cards / table / chat; anything else falls back to cards', () => {
  assert.deepEqual([...VIEW_MODES], ['cards', 'table', 'chat'])
  assert.equal(parseViewMode('table'), 'table')
  assert.equal(parseViewMode('chat'), 'chat')
  assert.equal(parseViewMode('cards'), 'cards')
  for (const junk of [null, undefined, '', 'grid', 'TABLE', 42]) assert.equal(parseViewMode(junk), 'cards')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
