// Office character card and bottom-panel tab: the ⋯ button, Operate pending, and Stop.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'

const g = globalThis as any
g.window ??= { api: {}, addEventListener() {}, removeEventListener() {} }
const ui = await importBundled('test/_office.entry.tsx')

const agent = (over: object = {}): any => ({
  office: 'Team', officeSlug: 'team', id: 'ceo', slug: 'ceo', name: 'Claude CEO',
  provider: 'claude', online: false, status: 'offline', ...over
})
const pty = { id: 'op-team-ceo', kind: 'pty' as const, name: 'Claude CEO · Team', agentId: 'ceo', cwd: '/code', command: 'claude' }
const log = { id: 'log-team-ceo', kind: 'log' as const, name: 'Claude CEO · Team', agentId: 'ceo', path: '/code' }
const session = { id: 'session-team-ceo', kind: 'session' as const, name: 'Claude CEO · Team', agentId: 'ceo', cwd: '/code' }

test('the ⋯ control is a button that announces the menu', () => {
  const html = ui.card(agent(), { onSettings: () => {} })
  assert.match(html, /<button[^>]*aria-haspopup="menu"/)
  assert.match(html, /aria-expanded="false"/)
  assert.match(html, /aria-label="More actions for Claude CEO"/)
})

test('Operate shows Connecting… and is disabled while the start is pending, and Stop is already there', () => {
  const html = ui.card(agent({ online: true, status: 'idle' }), { busy: true, onOperate: () => {}, onStop: () => {} })
  assert.match(html, /disabled=""/)
  assert.match(html, /Connecting…<\/button>/)
  assert.match(html, /aria-label="Stop Claude CEO"/)
  assert.match(html, /Stop<\/button>/)
})

test('a running, failing, or stuck card shows a labeled Stop; an idle card does not', () => {
  const stop = (html: string): void => {
    assert.match(html, /aria-label="Stop Claude CEO"/)
    assert.match(html, /Stop<\/button>/)
  }
  stop(ui.card(agent(), { running: true, onStop: () => {} }))
  stop(ui.card(agent(), { failed: true, onStop: () => {} }))
  stop(ui.card(agent(), { stuck: true, onStop: () => {} }))
  stop(ui.card(agent(), { activity: 'crashed', onStop: () => {} }))
  stop(ui.card(agent(), { activity: 'stalled', onStop: () => {} }))
  stop(ui.card(agent({ status: 'the run failed' }), { onStop: () => {} }))
  stop(ui.card(agent({ online: true, status: 'idle' }), { activity: 'working', onStop: () => {} }))
  const idle = ui.card(agent(), { onStop: () => {} })
  assert.doesNotMatch(idle, /aria-label="Stop /)
  assert.match(idle, /<\/svg> Connect<\/button>/)
})

test('Stop on a running card is the labeled one, and Stopping… stays disabled', () => {
  const running = ui.card(agent(), { running: true, onStop: () => {} })
  assert.equal(running.match(/aria-label="Stop Claude CEO"/g)?.length, 1)
  const stopping = ui.card(agent(), { running: true, stopping: true, onStop: () => {} })
  assert.match(stopping, /Stopping…/)
  assert.match(stopping, /aria-label="Stopping Claude CEO"/)
  assert.match(stopping, /disabled=""/)
})

test('a watch-only or cloud card does not grow a Stop for a loop this app cannot kill', () => {
  const elsewhere = ui.card(agent({ online: true, status: 'working' }), { liveElsewhere: true, activity: 'crashed', failed: true, onStop: () => {} })
  assert.doesNotMatch(elsewhere, /aria-label="Stop /)
  assert.match(elsewhere, /not managed here/)
  const cloud = ui.card(agent({ online: true, cloud: true, status: 'working' }), { activity: 'stalled', onStop: () => {} })
  assert.doesNotMatch(cloud, /aria-label="Stop /)
})

test('the agents table shows the same Stop and Connecting… states', () => {
  const row = (info: object): string => ui.table(agent({ online: true, status: 'idle' }), info)
  assert.match(row({ running: true }), /aria-label="Stop Claude CEO"/)
  assert.match(row({ failed: true }), /Stop<\/button>/)
  assert.match(row({ stuck: true }), /Stop<\/button>/)
  assert.match(row({ activity: 'working' }), /Stop<\/button>/)
  assert.match(row({ busy: true }), /Connecting…/)
  assert.match(row({ stopping: true, running: true }), /Stopping…/)
  assert.doesNotMatch(row({}), /aria-label="Stop /)
})

test('bottom-panel tabs: Stop on a live, failed, or loop tab; never on the user’s session; pending until stopped', () => {
  const live = ui.tabs([pty], pty.id)
  assert.match(live, /aria-label="Stop Claude CEO"/)
  assert.match(live, /Stop<\/button>/)
  assert.match(ui.tabs([log], log.id), /aria-label="Stop Claude CEO"/)
  const own = ui.tabs([session], session.id)
  assert.doesNotMatch(own, /aria-label="Stop /)
  const clean = ui.tabs([pty], pty.id, { endedIds: new Set([pty.id]), exitById: { [pty.id]: { reason: 'exit', exitCode: 0 } } })
  assert.doesNotMatch(clean, /aria-label="Stop /)
  const crashed = ui.tabs([pty], pty.id, { endedIds: new Set([pty.id]), exitById: { [pty.id]: { reason: 'crash', exitCode: 1 } } })
  assert.match(crashed, /aria-label="Stop Claude CEO"/)
  const auth = ui.tabs([pty], pty.id, { endedIds: new Set([pty.id]), exitById: { [pty.id]: { reason: 'needs-auth', exitCode: 1 } } })
  assert.doesNotMatch(auth, /aria-label="Stop /)
  const pending = ui.tabs([pty], pty.id, { stoppingIds: new Set(['ceo']) })
  assert.match(pending, /aria-label="Stopping Claude CEO"/)
  assert.match(pending, /disabled=""/)
  assert.match(pending, />Stopping…</)
})

test('a tab whose agent is gone closes instead of stopping; a log tab says Close', () => {
  const logGone = ui.tabs([log], log.id, { agentFor: () => undefined })
  assert.match(logGone, />Close</)
  assert.match(logGone, /aria-label="Close Claude CEO"/)
  assert.doesNotMatch(logGone, /aria-label="Stop Claude CEO"/)
  const logPending = ui.tabs([log], log.id, { agentFor: () => undefined, stoppingIds: new Set(['ceo']) })
  assert.match(logPending, /aria-label="Closing Claude CEO"/)
  assert.match(logPending, />Closing…</)
  const logFound = ui.tabs([log], log.id, { agentFor: () => ({ id: 'ceo' }) })
  assert.match(logFound, /aria-label="Stop Claude CEO"/)
  const ptyGone = ui.tabs([pty], pty.id, { agentFor: () => undefined })
  assert.match(ptyGone, /aria-label="Stop Claude CEO"/)
  assert.match(ptyGone, />Stop</)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
