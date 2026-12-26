// Characters and the user's own agent session in the office view: which pane a click
// shows, what the button says in each state, and that looking at one starts nothing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { paneFor, tabAfterClose, existingSessionLabel, bulkStartable, secondCopyNote } from '../src/renderer/src/components/office/ownSession.ts'
import { characterWorking, workingText } from '../src/renderer/src/components/office/officeTypes.ts'
import { characterMenu } from '../src/renderer/src/components/office/characterMenu.ts'
import { setCharacterFolder, sessionOperateRefusal } from '../src/main/characterFolders.ts'
import { liveLoopActivity } from '../src/main/hookActivity.ts'
import { importBundled, testDir } from './_bundle.mts'

const g = globalThis as any
g.window ??= { api: {}, addEventListener() {}, removeEventListener() {} }
const ui = await importBundled('test/_office.entry.tsx')

const terms = [
  { id: 'log-o-lead', kind: 'log', agentId: 'lead' },
  { id: 'op-o-dev', kind: 'pty', agentId: 'dev' },
  { id: 'log-o-dev', kind: 'log', agentId: 'dev' },
  { id: 'session-o-ceo', kind: 'session', agentId: 'ceo' }
]

test('a character with no tab never gets another character’s console', () => {
  assert.equal(paneFor(terms, 'log-o-lead', 'offline-one'), null)
  assert.equal(paneFor(terms, 'log-o-lead', 'ceo')?.id, 'session-o-ceo')
  assert.equal(paneFor(terms, 'log-o-lead', 'lead')?.id, 'log-o-lead')
  assert.equal(paneFor(terms, 'log-o-dev', 'dev')?.id, 'log-o-dev', 'the active one of several')
  assert.equal(paneFor(terms, 'log-o-lead', 'dev')?.id, 'op-o-dev', 'else the live terminal')
})

test('closing a tab goes to a neighbour', () => {
  assert.equal(tabAfterClose(terms, 'op-o-dev')?.id, 'log-o-dev')
  assert.equal(tabAfterClose(terms, 'session-o-ceo')?.id, 'log-o-dev')
  assert.equal(tabAfterClose(terms, 'log-o-lead')?.id, 'op-o-dev')
  assert.equal(tabAfterClose(terms.slice(0, 1), 'log-o-lead'), null)
})

const agent = (over: object = {}): any => ({ office: 'Team', officeSlug: 'team', id: 'ceo', slug: 'ceo', name: 'Claude CEO', provider: 'claude', online: false, status: 'offline', ...over })
const own = (over: object = {}): any => ({ folder: '/code', running: false, setUp: true, ...over })
const running = agent({ online: true, status: 'idle', ownSession: own({ running: true, place: 'VS Code' }) })

test('session running → “Connect to existing session”, whole, in Cards, Table and Chat', () => {
  for (const html of [ui.card(running), ui.table(running), ui.panel(running)]) {
    assert.match(html, /[> ]Connect to existing session</)
    assert.match(html, /title="Connect to existing session"/)
  }
  assert.match(ui.card(running), /aria-label="Connect to existing session"/)
  assert.doesNotMatch(ui.card(running), /Connect &amp; operate|not managed here|>Operate</)
  assert.match(ui.card(running, { sessionOpen: true }), /Show existing session/)
  assert.match(ui.table(running, { sessionOpen: true }), /Show existing session/)
})

test('the user’s session in the folder of a character not set up for it: that first, a separate agent second', () => {
  const a = agent({ ownSession: own({ running: true, setUp: false }) })
  assert.match(ui.card(a), />Connect to existing session</)
  assert.match(ui.panel(a), /Start a separate agent/)
  assert.ok(characterMenu(false, { onStartSeparate: () => {} }).items.some((i: any) => i.label === 'Start a separate agent…'))
  assert.doesNotMatch(ui.panel(running), /separate agent/, 'never offered for a set-up one')
})

test('no session detected → a plain “Connect” and no word about VS Code or an existing session', () => {
  for (const a of [agent(), agent({ ownSession: own() }), agent({ ownSession: own({ lastMessageAt: Date.now() }) })]) {
    for (const html of [ui.card(a), ui.table(a), ui.pane(a), ui.tabs([{ id: 'session-team-ceo', kind: 'session', name: 'Claude CEO', agentId: 'ceo', cwd: '/code' }], 'session-team-ceo')]) {
      assert.doesNotMatch(html, /VS Code|terminal|existing session/i)
    }
    assert.match(ui.card(a), /<\/svg> Connect<\/button>/)
    assert.match(ui.table(a), /<\/svg> Connect<\/button>/)
  }
  assert.equal(existingSessionLabel(own(), false), null)
  assert.equal(existingSessionLabel(undefined, false), null)
})

test('the place is named only when detection knows it; the second-copy note only for a real second copy', () => {
  assert.match(ui.panel(running), /already running in VS Code/)
  assert.doesNotMatch(ui.panel(agent({ ownSession: own({ running: true }) })), /VS Code|terminal/)
  assert.equal(secondCopyNote(own({ here: true })), null)
  assert.equal(secondCopyNote(own({ running: true })), null)
  assert.match(secondCopyNote(own({ here: true, running: true, place: 'VS Code' })) ?? '', /open in this folder in VS Code/)
  assert.doesNotMatch(secondCopyNote(own({ here: true, running: true })) ?? '', /VS Code/)
})

test('why Connect showed the conversation read-only: “running in …” only while it is', () => {
  const open = { open: 'yes' as const, reason: 'This session is already running in VS Code.' }
  assert.match(ui.pane(running, open), /already running in VS Code/)
  assert.doesNotMatch(ui.pane(agent({ ownSession: own() }), open), /VS Code/)
  assert.match(ui.pane(agent({ ownSession: own() }), { open: 'unknown', reason: 'could not tell' }), /could not tell/)
})

test('Connect all / Spawn office never count or start a character with the user’s own session', () => {
  assert.equal(bulkStartable(agent()), true)
  assert.equal(bulkStartable(agent({ online: true })), false)
  assert.equal(bulkStartable(agent({ ownSession: own() })), false)
  assert.equal(bulkStartable(agent({ ownSession: own({ running: true, setUp: false }) })), false)
})

test('main refuses the ordinary operate for it (by id), and only it', async () => {
  const home = testDir('own-session-')
  const prev = process.env.HOME
  process.env.HOME = home
  try {
    const dir = join(home, 'code')
    mkdirSync(dir)
    setCharacterFolder('team', { id: '1', slug: 'ceo', name: 'Claude CEO' }, dir, { mode: 'session' })
    setCharacterFolder('team', { id: '2', slug: 'dev' }, dir, { mode: 'loop' })
    assert.match(sessionOperateRefusal('team', '1', 'ceo') ?? '', /Claude CEO is run by your own session/)
    assert.equal(sessionOperateRefusal('team', '2', 'dev'), null)
    const { PixelOfficeClient } = await importBundled('src/main/pixelOffice.ts')
    assert.match((await new PixelOfficeClient().operate('team', '1', 'ceo', 'claude')).error, /run by your own session/)
  } finally { process.env.HOME = prev }
})

test('Operate in a default folder: a new conversation when it is separate or in use, else the last one; a loop is refused', async () => {
  const home = testDir('own-session-op-')
  const prev = process.env.HOME
  const prevCli = process.env.AUTODEV_CLI_JS
  process.env.HOME = home
  // Loop operate resolves the bundled CLI before it can refuse a joined conversation.
  // The devDependency is enough; a sibling autodev-cli checkout is not required.
  process.env.AUTODEV_CLI_JS = join(process.cwd(), 'node_modules', 'autodev-cli', 'bin', 'autodev.js')
  try {
    const { PixelOfficeClient, LOOP_WOULD_JOIN } = await importBundled('src/main/pixelOffice.ts')
    const c = new PixelOfficeClient() as any
    c.base = 'http://127.0.0.1:1'; c._authed = true
    c.getJson = async () => ({ data: { apiKey: 'agt_x', slug: 'dev', roster: [] } })
    c.bindWorkspaceToOffice = async () => ({ ok: true })
    const asked: string[] = []
    const inUse = (v: string) => async (dir: string, p: string): Promise<string> => { asked.push(p); return v }
    const joins = (v: boolean) => async (dir: string, p: string): Promise<boolean> => { asked.push(p); return v }
    const bin = join(home, 'bin'); mkdirSync(bin)
    const { writeFileSync } = await import('node:fs')
    for (const b of ['claude', 'grok']) writeFileSync(join(bin, b), '#!/bin/sh\n', { mode: 0o755 })
    process.env.PATH = `${bin}:${process.env.PATH}`
    const cmd = async (provider: string, o: object): Promise<any> => c.operate('team', '9', 'dev', provider, o)
    assert.match((await cmd('claude', { conversationInUse: inUse('no') })).command, /^claude --continue /)
    assert.equal((await cmd('claude', { conversationInUse: inUse('no') })).note, undefined)
    const taken = await cmd('claude', { conversationInUse: inUse('yes') })
    assert.doesNotMatch(taken.command, /--continue/)
    assert.match(taken.note, /new conversation, because the last one is open/)
    // Windows can't say whose folder another grok works in: a new one, but never silently.
    const unsure = await cmd('grok-tui', { conversationInUse: inUse('unknown') })
    assert.doesNotMatch(unsure.command, /--continue/)
    assert.match(unsure.note, /couldn’t tell whether the last one is still open.*close your other sessions/)
    const apart = await cmd('claude', { separate: true, conversationInUse: inUse('yes') })
    assert.doesNotMatch(apart.command, /--continue/)
    assert.equal(apart.note, undefined, 'asked for')
    assert.doesNotMatch((await cmd('grok-tui', { separate: true })).command, /--continue/)
    assert.equal((await cmd('grok-acp', { loopWouldJoin: joins(true) })).error, LOOP_WOULD_JOIN)
    assert.ok((await cmd('grok-acp', { conversationInUse: inUse('unknown'), loopWouldJoin: joins(false) })).ok, 'nobody has its conversation: as always')
    // Attached to the user's folder: asked as well.
    const mine = join(home, 'mine'); mkdirSync(mine)
    setCharacterFolder('team', { id: '9', slug: 'dev' }, mine, { mode: 'loop' })
    assert.equal((await cmd('grok-acp', { loopWouldJoin: joins(true) })).error, LOOP_WOULD_JOIN)
    assert.equal(asked.at(-1), 'grok-acp')
  } finally {
    process.env.HOME = prev
    if (prevCli === undefined) delete process.env.AUTODEV_CLI_JS
    else process.env.AUTODEV_CLI_JS = prevCli
  }
})

async function registry(api: Record<string, unknown>): Promise<{ reg: any; calls: string[] }> {
  const calls: string[] = []
  g.window.api = new Proxy(api, { get: (t: any, k) => t[k] ?? ((...a: unknown[]) => { calls.push(`${String(k)}(${a.join(',')})`); return Promise.resolve({}) }) })
  const reg = await importBundled('src/renderer/src/services/termRegistry.ts')
  return { reg, calls }
}
const ceo = { id: 'ceo', slug: 'ceo', name: 'Claude CEO', office: 'Team', officeSlug: 'team', provider: 'claude', online: true }

test('showing an existing session starts, kills and keeps alive nothing', async () => {
  const { reg, calls } = await registry({})
  reg.openLogs('team', 'Team', [{ agentId: 'lead', name: 'Lead', path: '/l' }])
  const id = reg.openSession('team', ceo, '/code', { setUp: true })
  assert.equal(reg.openSession('team', ceo, '/code', { setUp: true }), id)
  assert.equal(reg.listForOffice('team').length, 2, 'one tab, no duplicate')
  assert.equal(reg.getActiveId(), id)
  reg.stopAll()
  assert.equal(reg.listForOffice('team').length, 2)
  reg.close('log-team-lead')
  assert.equal(reg.hasLiveTerms(), false)
  for (let i = 0; i < 4; i++) reg.reconcilePresence(new Set())
  reg.close(id)
  assert.deepEqual(calls, [], 'no PTY, no operate, no kill')
})

test('Connect opens one terminal, however often it is clicked, in place of the read-only view', async () => {
  let asked = 0
  const { reg } = await registry({ officeConnectOwnSession: async () => { asked++; await new Promise((r) => setTimeout(r, 10)); return { ok: true, cwd: '/code', command: 'claude --resume abc', provider: 'claude', resumed: true } } })
  reg.openSession('team', ceo, '/code', { setUp: true })
  const [a, b] = await Promise.all([reg.connectOwnSession('team', ceo), reg.connectOwnSession('team', ceo)])
  const c = await reg.connectOwnSession('team', ceo)
  assert.equal(asked, 1)
  assert.equal(a.id, b.id); assert.equal(c.id, a.id)
  assert.deepEqual(reg.listForOffice('team').map((t: any) => [t.kind, t.command, t.ownSession]), [['pty', 'claude --resume abc', true]])
})

test('a grok-acp Connect keeps the direct Node launch and the reason the session ended', async () => {
  const dir = 'C:\\Users\\Ada Lovelace\\offices\\social-post-app-laravel\\lead-9dc36'
  const launch = {
    file: 'C:\\Program Files\\nodejs\\node.exe',
    args: ['C:\\app\\autodev.js', 'start', dir, '-p', 'grok-acp'],
    env: { ELECTRON_RUN_AS_NODE: '1', AUTODEV_GROK_LEADER: '1' },
    unset: [] as string[]
  }
  const { reg } = await registry({
    officeOperate: async () => ({ ok: true, cwd: dir, command: 'set "ELECTRON_RUN_AS_NODE=1" && node', launch })
  })
  const agent = { id: 'lead-9dc36', slug: 'lead', name: 'Lead', office: 'Social', officeSlug: 'social-post-app-laravel', provider: 'grok-acp', online: false }
  const opened = await reg.operate('social-post-app-laravel', agent)
  assert.equal(opened.ok, true)
  const term = reg.getTerms().find((t: { agentId: string }) => t.agentId === 'lead-9dc36')
  assert.deepEqual(term.launch, launch)
  const end = { exitCode: 1, summary: 'grok needs sign-in', detail: 'session ended — grok needs sign-in (exit 1)\nNot signed in', needsGrokSignIn: true }
  reg.markEnded(opened.id, end)
  assert.equal(reg.getSnapshot().exitById[opened.id].summary, 'grok needs sign-in')
  reg.markEnded(opened.id)
  assert.equal(reg.getSnapshot().exitById[opened.id].needsGrokSignIn, true, 'a later bare mark keeps the reason')
  const again = await reg.operate('social-post-app-laravel', agent)
  assert.notEqual(again.id, opened.id)
  assert.equal(reg.getSnapshot().exitById[opened.id], undefined, 'reopening drops the old reason')
  assert.equal(reg.getSnapshot().endedIds.has(again.id), false)
})

test('“Start a separate agent” asks main for a separate one; an ordinary start doesn’t', async () => {
  const got: unknown[][] = []
  const { reg } = await registry({ officeOperate: async (...a: unknown[]) => { got.push(a); return { cwd: '/d', command: 'claude' } } })
  await reg.operate('team', { ...ceo, id: 'a' }, { separate: true })
  await reg.operate('team', { ...ceo, id: 'b' })
  assert.deepEqual(got.map((a) => a[5]), [true, false])
})

test('refused by main → no terminal', async () => {
  const { reg } = await registry({ officeConnectOwnSession: async () => ({ readOnly: true, open: 'yes', reason: 'already running' }) })
  assert.deepEqual(await reg.connectOwnSession('team', ceo), { readOnly: true, open: 'yes', reason: 'already running' })
  assert.deepEqual(reg.getTerms(), [])
})

test('TerminalTabs: a session tab is no terminal, and with no tab active every terminal stays mounted behind the overlay', () => {
  const log = { id: 'log-o-lead', kind: 'log', name: 'Lead · Team', agentId: 'lead', path: '/l' }
  const pty = { id: 'op-o-ceo', kind: 'pty', name: 'Claude CEO · Team', agentId: 'ceo', cwd: '/code', command: 'claude', ownSession: true }
  const view = { id: 'session-o-ceo', kind: 'session', name: 'Claude CEO · Team', agentId: 'ceo', cwd: '/code' }
  const session = ui.tabs([log, view], 'session-o-ceo', { sessionExists: () => true })
  assert.match(session, /existing session/)
  assert.match(session, /SESSION PANE \/code/)
  const none = ui.tabs([log, pty, view], '', { overlay: 'OFFLINE ONE' })
  assert.match(none, /OFFLINE ONE/)
  assert.doesNotMatch(none, /SESSION PANE/)
  assert.match(none, /Waiting for the loop/, 'the log pane')
  assert.match(none, /width:100%;height:100%/, 'the terminal pane (lazy fallback here)')
  assert.match(ui.tabs([pty], pty.id, { noteFor: () => 'TWO COPIES' }), /TWO COPIES/)
})

test('a cut message offers the rest', () => {
  assert.match(ui.longMessage(), /1,234 more characters/)
  assert.match(ui.longMessage(), />Show all</)
})

// ── WORKING badge / dots while the status says idle ──────────────────────────
const working = /WORKING|ad-thinking/
test('an idle loop that never ran a task is idle, not working', async () => {
  assert.equal(liveLoopActivity(null), 'idle')
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const dir = testDir('idle-loop-')
  mkdirSync(join(dir, '.autodev'))
  const m = new AgentManager()
  ;(m as any)._procs.set(dir, {}) // a live loop of ours, no hooks-events.jsonl yet
  try {
    const s = m.readState(dir)
    assert.equal(s.running, true)
    assert.equal(s.activity, 'idle')
    const a = agent({ online: true, status: 'idle' })
    assert.equal(characterWorking(a, s.activity), false)
    assert.doesNotMatch(ui.card(a, { working: characterWorking(a, s.activity) }), working)
    // the first prompt writes the file → working at once, whatever the server still says
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, '.autodev', 'hooks-events.jsonl'), JSON.stringify({ hook_event_name: 'UserPromptSubmit', timestamp: new Date().toISOString() }) + '\n')
    const now = m.readState(dir).activity
    assert.equal(now, 'working')
    assert.equal(characterWorking(a, now), true)
    const html = ui.card(a, { working: true, activityText: workingText(a.status, undefined) })
    assert.match(html, working)
    assert.doesNotMatch(html, />idle</, 'a lagging “idle” is never the text of a working card')
  } finally { (m as any)._procs.delete(dir); m.disposeAll?.() }
})

test('working text: a narration or the local task, never a bare state word', () => {
  assert.equal(workingText('idle'), undefined)
  assert.equal(workingText('idle', 'Fix the login'), 'Fix the login')
  assert.equal(workingText('working'), undefined)
  assert.equal(workingText('Reading the parser', 'Fix the login'), 'Reading the parser')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
