/**
 * "Provider is down" (e.g. a Grok 503 outage, CLI ≥1.10.3): the hook-line parse,
 * staleness, recovery, the office adapter, aggregation per provider family, the
 * banner / pill wording, and how a waiting agent reads in the card / table / fleet
 * (never Failed, Working or Idle). Run: `npm test`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  providerWaitFromHooks, officeAgentProviderWait, aggregateOutages, outageBannerText, outagePillText,
  clockHHMM, waitingLabel, PROVIDER_WAIT_STALE_MS, type ProviderWait
} from '../src/shared/providerOutage.ts'
import { characterStatus } from '../src/renderer/src/components/office/agentTableModel.ts'
import {
  stateLabelForAgent, needsUserAttention, statusVariant, rowMeta, attentionSummary, type AgentState
} from '../src/renderer/src/services/model.ts'
import { importBundled, testDir } from './_bundle.mts'

const NOW = Date.parse('2026-12-18T16:50:00Z')
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString()
const SINCE = iso(13 * 60_000)
const line = (o: Record<string, unknown>): string => JSON.stringify(o)
const down = (msAgo: number, extra: Record<string, unknown> = {}): string => line({
  hook_event_name: 'provider_unavailable', event_type: 'provider_unavailable', provider: 'grok-acp',
  providerFamily: 'grok', providerLabel: 'Grok', since: SINCE, nextTryAt: iso(msAgo - 40_000), nextTryInSec: 40,
  attempt: 3, message: 'HTTP 503 Service Unavailable', title: 'Waiting for Grok to recover', cwd: '/w', tool_name: '',
  timestamp: iso(msAgo), ...extra
})
const recovered = (msAgo: number): string => line({
  hook_event_name: 'provider_recovered', event_type: 'provider_recovered', provider: 'grok-acp', providerFamily: 'grok',
  providerLabel: 'Grok', since: SINCE, recoveredAt: iso(msAgo), downForSec: 900, timestamp: iso(msAgo)
})
const tail = (...l: string[]): string => l.join('\n') + '\n'

test('parses a provider_unavailable line into a wait', () => {
  const w = providerWaitFromHooks(tail(line({ hook_event_name: 'UserPromptSubmit', timestamp: iso(70_000) }), down(60_000)), NOW)
  assert.ok(w)
  assert.equal(w.family, 'grok')
  assert.equal(w.label, 'Grok')
  assert.equal(w.provider, 'grok-acp')
  assert.equal(w.since, SINCE)
  assert.equal(w.attempt, 3)
  assert.equal(w.message, 'HTTP 503 Service Unavailable')
  assert.equal(w.seenAt, NOW - 60_000)
  assert.equal(waitingLabel(w), 'Waiting for Grok')
})

test('label/family fall back to the provider id', () => {
  const w = providerWaitFromHooks(tail(line({ hook_event_name: 'provider_unavailable', provider: 'grok-cli', timestamp: iso(1000) })), NOW)
  assert.equal(w?.family, 'grok')
  assert.equal(w?.label, 'Grok')
})

test('retry noise after the outage line neither sets nor clears it', () => {
  const t = tail(down(120_000),
    line({ hook_event_name: 'UserPromptSubmit', timestamp: iso(60_000) }),
    line({ hook_event_name: 'StopFailure', event_type: 'stop_failure', timestamp: iso(50_000) }),
    line({ hook_event_name: 'SessionStatus', timestamp: iso(10_000) }),
    line({ hook_event_name: 'PreToolUse', tool_name: 'mcp__pixel-office__get_tasks', timestamp: iso(5_000) }))
  assert.equal(providerWaitFromHooks(t, NOW)?.label, 'Grok')
})

test('cleared by provider_recovered, task_start, tool activity and agent output', () => {
  assert.equal(providerWaitFromHooks(tail(down(120_000), recovered(30_000)), NOW), null)
  assert.equal(providerWaitFromHooks(tail(down(120_000), line({ event_type: 'task_start', timestamp: iso(20_000) })), NOW), null)
  assert.equal(providerWaitFromHooks(tail(down(120_000), line({ hook_event_name: 'PostToolUse', tool_name: 'Edit', timestamp: iso(20_000) })), NOW), null)
  assert.equal(providerWaitFromHooks(tail(down(120_000), line({ event_type: 'tool_start', timestamp: iso(20_000) })), NOW), null)
  assert.equal(providerWaitFromHooks(tail(down(120_000), line({ event_type: 'agent_message', timestamp: iso(20_000) })), NOW), null)
  // …and a newer outage after a recovery is a wait again
  assert.ok(providerWaitFromHooks(tail(down(600_000), recovered(300_000), down(10_000)), NOW))
})

test('a re-auth / rate-limit pause after it takes over (no wait)', () => {
  assert.equal(providerWaitFromHooks(tail(down(120_000), line({ hook_event_name: 'reauth_required', timestamp: iso(1000) })), NOW), null)
  assert.equal(providerWaitFromHooks(tail(down(120_000), line({ hook_event_name: 'rate_limit', timestamp: iso(1000) })), NOW), null)
})

test('stale after ~10 min with no heartbeat; a heartbeat keeps it alive', () => {
  assert.equal(PROVIDER_WAIT_STALE_MS, 10 * 60_000)
  assert.ok(providerWaitFromHooks(tail(down(9 * 60_000)), NOW))
  assert.equal(providerWaitFromHooks(tail(down(11 * 60_000)), NOW), null)
  // outage started 13 min ago but the CLI re-announced 4 min ago → still waiting
  assert.ok(providerWaitFromHooks(tail(down(12 * 60_000), down(4 * 60_000)), NOW))
  // a line with no timestamp can't prove it is current
  assert.equal(providerWaitFromHooks(tail(line({ hook_event_name: 'provider_unavailable', provider: 'grok' })), NOW), null)
})

test('lines from before the running loop started are ignored', () => {
  assert.equal(providerWaitFromHooks(tail(down(120_000)), NOW, NOW - 60_000), null)
  assert.ok(providerWaitFromHooks(tail(down(30_000)), NOW, NOW - 60_000))
})

test('garbage lines are skipped', () => {
  assert.ok(providerWaitFromHooks('not json\n' + down(1000) + '\n{broken\n', NOW))
  assert.equal(providerWaitFromHooks('', NOW), null)
})

test('office adapter: pixel-office providerOutage (final names)', () => {
  const w = officeAgentProviderWait({ id: 7, attention: 'provider-down', providerOutage: { provider: 'grok', providerId: 'grok-acp', label: 'Grok', since: SINCE, nextTryAt: iso(-40_000), attempt: 5, message: 'HTTP 503' } }, NOW)
  assert.deepEqual(w && [w.family, w.label, w.provider, w.since, w.attempt, w.message], ['grok', 'Grok', 'grok-acp', SINCE, 5, 'HTTP 503'])
  assert.equal(officeAgentProviderWait({ id: 7, attention: null, providerOutage: null, status: 'working' }, NOW), null)
  assert.equal(officeAgentProviderWait({ providerOutage: { providerId: 'grok-cli' } }, NOW)?.label, 'Grok')
})

test('office adapter: the known shapes map, others are null', () => {
  const w = officeAgentProviderWait({ id: 7, providerWait: { provider: 'grok-acp', providerLabel: 'Grok', since: SINCE, updatedAt: iso(60_000) } }, NOW)
  assert.equal(w?.label, 'Grok')
  assert.equal(w?.since, SINCE)
  assert.equal(officeAgentProviderWait({ provider_unavailable: { provider_family: 'grok', down_since: SINCE } }, NOW)?.family, 'grok')
  assert.equal(officeAgentProviderWait({ status: 'provider_unavailable', provider: 'grok' }, NOW)?.label, 'Grok')
  assert.equal(officeAgentProviderWait({ providerWait: { provider: 'grok', updatedAt: iso(11 * 60_000) } }, NOW), null, 'stale')
  assert.equal(officeAgentProviderWait({ providerWait: { provider: 'grok', active: false } }, NOW), null)
  assert.equal(officeAgentProviderWait({ status: 'working', provider: 'grok' }, NOW), null)
  assert.equal(officeAgentProviderWait(null, NOW), null)
})

const wait = (family: string, label: string, since?: string): ProviderWait => ({ family, label, since, seenAt: NOW })

test('aggregation: one outage per family, earliest since, each agent once', () => {
  const out = aggregateOutages([
    { key: 'a', wait: wait('grok', 'Grok', iso(5 * 60_000)) },
    { key: 'b', wait: wait('grok', 'Grok', SINCE) },
    { key: 'b', wait: wait('grok', 'Grok', iso(60_000)) }, // same agent from the office too
    { key: 'c', wait: wait('grok', 'Grok') },
    { key: 'd', wait: wait('grok', 'Grok', iso(1000)) },
    { key: 'e', wait: null },
    { key: 'f', wait: wait('claude', 'Claude', iso(1000)) }
  ])
  assert.equal(out.length, 2)
  assert.deepEqual(out[0], { family: 'grok', label: 'Grok', since: SINCE, waiting: 4 })
  assert.equal(out[1].family, 'claude')
  assert.equal(out[1].waiting, 1)
  assert.deepEqual(aggregateOutages([]), [])
})

test('banner and pill text', () => {
  const at = clockHHMM(SINCE)
  assert.match(at, /^\d\d:\d\d$/)
  assert.equal(outageBannerText({ family: 'grok', label: 'Grok', since: SINCE, waiting: 4 }),
    `⚠ Grok is unavailable since ${at} — 4 agents are waiting and will continue automatically`)
  assert.equal(outageBannerText({ family: 'grok', label: 'Grok', since: SINCE, waiting: 1 }),
    `⚠ Grok is unavailable since ${at} — 1 agent is waiting and will continue automatically`)
  assert.equal(outageBannerText({ family: 'grok', label: 'Grok', waiting: 2 }),
    '⚠ Grok is unavailable — 2 agents are waiting and will continue automatically')
  assert.equal(outagePillText({ family: 'grok', label: 'Grok', since: SINCE, waiting: 4 }), '⚠ Grok down · 4 waiting')
})

test('office banner renders one line per down provider, nothing when none', async () => {
  const ui = await importBundled('test/_office.entry.tsx')
  const html = ui.outageBanner([{ family: 'grok', label: 'Grok', since: SINCE, waiting: 4 }])
  assert.match(html, /role="status"/)
  assert.match(html, /Grok is unavailable since \d\d:\d\d — 4 agents are waiting and will continue automatically/)
  assert.equal(ui.outageBanner([]), '')
  // card + table read "Waiting for Grok", not Failed / Working / Idle
  const agent = { office: 'Team', officeSlug: 'team', id: '1', name: 'Dev', slug: 'dev', online: true, status: 'working', provider: 'grok' }
  const card = ui.card(agent, { waitingFor: 'Grok', waitingDetail: 'Grok is unavailable since 16:37' })
  assert.match(card, /Waiting for Grok/)
  assert.match(card, /Grok is down · continues automatically/)
  assert.doesNotMatch(card, />(Failed|Working|Idle)</)
  const row = ui.table(agent, { waitingFor: 'Grok' })
  assert.match(row, /Waiting for Grok/)
  assert.doesNotMatch(row, />(Failed|Working|Idle)</)
})

test('character status: Waiting for Grok beats working/idle/offline, not a sign-in', () => {
  const s = characterStatus({ online: true, needsYou: false, needsAuth: false, working: true, waitingFor: 'Grok' })
  assert.deepEqual([s.key, s.label, s.variant], ['waiting', 'Waiting for Grok', 'warn'])
  assert.equal(characterStatus({ online: false, needsYou: false, needsAuth: false, working: false, waitingFor: 'Grok' }).label, 'Waiting for Grok')
  assert.equal(characterStatus({ online: true, needsYou: true, needsAuth: true, working: false, waitingFor: 'Grok' }).key, 'sign-in')
  assert.equal(characterStatus({ online: true, needsYou: false, needsAuth: false, working: false }).label, 'Idle')
})

const agentState = (over: Partial<AgentState> = {}): AgentState => ({
  path: '/w/dev', name: 'dev', provider: 'grok-acp', running: true, activity: 'provider-wait',
  tasks: { total: 3, remaining: 2, done: 1 }, providerWait: wait('grok', 'Grok', SINCE), ...over
})

test('Agents / Fleet: a waiting agent reads "Waiting for Grok", amber, not "needs you"', () => {
  const a = agentState()
  assert.equal(stateLabelForAgent(a), 'Waiting for Grok')
  assert.equal(statusVariant(a.activity), 'warn')
  assert.equal(needsUserAttention(a), false)
  assert.match(rowMeta(a).text, /^Grok down since \d\d:\d\d · continues automatically$/)
  assert.match(attentionSummary(a) ?? '', /waiting for Grok.*continues automatically/)
  // no wait payload → named after its own provider
  assert.equal(stateLabelForAgent(agentState({ providerWait: undefined })), 'Waiting for Grok')
})

test('fleet outages: local + office, one count per agent, local verdict wins', async () => {
  const { fleetOutages, characterProviderWait } = await importBundled('src/renderer/src/services/providerOutageView.ts')
  const local = [
    agentState({ path: '/w/a', officeAgentId: '1', officeSlug: 'team', officeAgentSlug: 'a' }),
    agentState({ path: '/w/b', activity: 'working', providerWait: undefined, officeAgentId: '2', officeSlug: 'team', officeAgentSlug: 'b' })
  ]
  const off = (id: string, slug: string, w?: ProviderWait) => ({ office: 'Team', officeSlug: 'team', id, slug, name: slug, online: true, providerWait: w })
  const office = [
    off('1', 'a', wait('grok', 'Grok', SINCE)), // same agent as local /w/a
    off('2', 'b', wait('grok', 'Grok', SINCE)), // local says working → lagging office ignored
    off('3', 'c', wait('grok', 'Grok', iso(60 * 60_000))), // remote-only character
    off('4', 'd')
  ]
  const out = fleetOutages(local, office)
  assert.equal(out.length, 1)
  assert.equal(out[0].waiting, 2)
  assert.equal(out[0].since, iso(60 * 60_000))
  // the per-character verdict used by cards/table/banner
  assert.equal(characterProviderWait(office[1], { activity: 'working' }), undefined)
  assert.equal(characterProviderWait(office[2], { activity: 'stopped' })?.label, 'Grok')
  assert.equal(characterProviderWait({}, { activity: 'provider-wait', providerWait: wait('grok', 'Grok') })?.label, 'Grok')
})

test('AgentManager.readState: hook lines drive provider-wait for a live loop and clear on recovery / stop', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const dir = testDir('provider-wait-')
  mkdirSync(join(dir, '.autodev'))
  const file = join(dir, '.autodev', 'hooks-events.jsonl')
  const now = Date.now()
  const at = (msAgo: number): string => new Date(now - msAgo).toISOString()
  writeFileSync(file, line({ hook_event_name: 'StopFailure', timestamp: at(70_000) }) + '\n' +
    line({ hook_event_name: 'provider_unavailable', provider: 'grok-acp', providerFamily: 'grok', providerLabel: 'Grok', since: at(60_000), timestamp: at(60_000) }) + '\n')
  const m = new AgentManager()
  ;(m as any)._procs.set(dir, {})
  try {
    const s = m.readState(dir)
    assert.equal(s.activity, 'provider-wait')
    assert.equal(s.providerWait?.label, 'Grok')
    assert.match(s.error ?? '', /Grok is unavailable since \d\d:\d\d — continues automatically/)
    appendFileSync(file, line({ hook_event_name: 'provider_recovered', provider: 'grok-acp', timestamp: at(1000) }) + '\n')
    const r = m.readState(dir)
    assert.notEqual(r.activity, 'provider-wait')
    assert.equal(r.providerWait, undefined)
    // stopped loop: never waiting, even with a fresh outage line
    appendFileSync(file, line({ hook_event_name: 'provider_unavailable', provider: 'grok-acp', timestamp: at(500) }) + '\n')
    assert.equal(m.readState(dir).activity, 'provider-wait')
    ;(m as any)._procs.delete(dir)
    const stopped = m.readState(dir)
    assert.equal(stopped.activity, 'stopped')
    assert.equal(stopped.providerWait, undefined)
  } finally { (m as any)._procs.delete(dir); m.disposeAll?.() }
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
