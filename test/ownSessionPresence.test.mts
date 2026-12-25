// Is the user's own session really there? (src/main/ownSessionPresence.ts)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RESTART_GAP_MS as GAP } from '../src/main/ownSessionStart.ts'
import { RESTART_GAP_MS, RETRY_MS, REJECTED_MS, OwnSessionPresence, OwnSessionReporter, applyOwnSession, RECENT_MS, REPORT_EVERY_MS } from '../src/main/ownSessionPresence.ts'

function rig(over: Record<string, any> = {}) {
  const s = { now: 1e12, procs: [] as any, alive: new Set<number>(), conv: {} as any, here: undefined as number | undefined, scans: 0, refs: [{ officeSlug: 'Team', agentId: 'ceo', folder: '/code' }], ...over }
  const p = new OwnSessionPresence({
    attached: () => s.refs,
    processes: async () => { s.scans++; if (s.procs instanceof Error) throw s.procs; return s.procs },
    stillIn: async (pid) => s.alive.has(pid),
    conversation: async () => s.conv,
    sameFolder: (a, b) => a === b,
    startedHere: () => s.here,
    now: () => s.now
  })
  const look = async (ms = 20_000) => { s.now += ms; await p.refresh(); return p.view('team', 'ceo')! }
  return { s, p, look }
}
const row = { id: 'ceo', online: false, status: 'idle' }

test('online for as long as the session runs in the folder, however long ago it called the office', async () => {
  const { s, look } = rig({ procs: [{ pid: 7, cwd: '/code', startedAt: 1, place: 'VS Code' }], alive: new Set([7]), conv: { id: 'a', lastMessageAt: 1e12 - 20 * 3600_000, inTurn: false } })
  const v = await look()
  assert.deepEqual([v.running, v.busy, v.place], [true, false, 'VS Code'])
  const r = applyOwnSession({ ...row }, v)
  assert.equal(r.online, true); assert.equal(r.status, 'idle')
  assert.equal(r.ownSession?.lastMessageAt, s.conv.lastMessageAt)
  // the known process is looked at, not the whole machine again
  const scans = s.scans
  await look(); await look()
  assert.equal(s.scans, scans)
})

test('offline when none runs, even inside the office’s 45 seconds', async () => {
  const { s, look } = rig({ procs: [{ pid: 7, cwd: '/code' }], alive: new Set([7]) })
  assert.equal((await look()).running, true)
  s.alive.clear(); s.procs = [{ pid: 9, cwd: '/elsewhere' }]
  const v = await look(RESTART_GAP_MS + 1)
  assert.equal(v.running, false)
  const r = applyOwnSession({ ...row, online: true, status: 'working' }, v)
  assert.deepEqual([r.online, r.status, r.ownSession?.running], [false, 'offline', false])
})

test('the conversation going on in a new process changes nothing', async () => {
  const { s, look } = rig({ procs: [{ pid: 7, cwd: '/code' }], alive: new Set([7]), conv: { id: 'a', inTurn: false, lastMessageAt: 1e12 } })
  assert.equal((await look()).running, true)
  s.alive = new Set([8]); s.procs = [{ pid: 8, cwd: '/code' }]
  assert.equal((await look()).running, true)
})

test('busy comes from the conversation, not from a turn an earlier process left open', async () => {
  const { s, look } = rig({ alive: new Set([7]), procs: [{ pid: 7, cwd: '/code', startedAt: 1e12 }], conv: { id: 'a', inTurn: true, lastMessageAt: 1e12 + 5000 } })
  const v = await look()
  assert.equal(v.busy, true)
  const r = applyOwnSession({ ...row }, v)
  assert.equal(r.status, 'working')
  assert.equal(r.ownSession?.lastMessageAt, undefined, 'a busy session doesn’t change the row on every message')
  s.conv = { id: 'a', inTurn: true, lastMessageAt: 1e12 - 60_000 }
  assert.equal((await look()).busy, false)
})

test('what the session told the office (“waiting”) stays while fresh', async () => {
  const { look } = rig({ procs: [{ pid: 7, cwd: '/code' }], alive: new Set([7]), conv: { inTurn: false, lastMessageAt: 5 } })
  const v = await look()
  assert.equal(applyOwnSession({ ...row, online: true, status: 'waiting' }, v).status, 'waiting')
  assert.equal(applyOwnSession({ ...row, online: false, status: 'waiting' }, v).status, 'idle')
})

test('a terminal of this app counts as online; a second session next to it is told apart', async () => {
  const { s, look } = rig({ here: 5 })
  let v = await look()
  assert.deepEqual([v.here, v.running], [true, false])
  assert.deepEqual([applyOwnSession({ ...row }, v).online, applyOwnSession({ ...row }, v).ownSession?.running], [true, false])
  s.procs = [{ pid: 7, cwd: '/code', place: 'VS Code' }]; s.alive = new Set([7])
  v = await look()
  assert.deepEqual([v.here, v.running, v.place], [true, true, 'VS Code'])
})

test('without process information: a recent message, or the office’s word', async () => {
  const { s, look } = rig({ procs: null, conv: { lastMessageAt: 1e12 } })
  let v = await look()
  assert.deepEqual([v.certain, v.running], [false, true])
  v = await look(RECENT_MS)
  assert.equal(v.running, false)
  assert.equal(applyOwnSession({ ...row, online: true }, v).online, true)
  assert.equal(applyOwnSession({ ...row }, v).online, false)
  assert.ok(s.scans > 0)
})

test('a session in the default folder of a character not set up for it is pointed out, not taken for the character', async () => {
  const { s, p, look } = rig({ refs: [], procs: [{ pid: 7, cwd: '/offices/dev' }], alive: new Set([7]) })
  p.consider('team', [{ officeSlug: 'team', agentId: 'dev', folder: '/offices/dev' }, { officeSlug: 'team', agentId: 'qa', folder: '/offices/qa' }])
  await look()
  const r = applyOwnSession({ ...row, id: 'dev' }, p.view('team', 'dev'))
  assert.equal(r.online, false)
  assert.deepEqual(r.ownSession, { folder: '/offices/dev', running: true, setUp: false })
  assert.equal(p.view('team', 'qa'), null)
  s.alive.clear(); s.procs = []
  await look(RESTART_GAP_MS + 1)
  assert.equal(p.view('team', 'dev'), null)
})

test('a look that failed is not “no session”', async () => {
  const { s, p, look } = rig({ procs: new Error('timed out') })
  assert.equal(p.view('team', 'ceo')?.certain, false, 'before the first look')
  let v = await look()
  assert.equal(v.certain, false)
  assert.equal(applyOwnSession({ ...row, online: true }, v).online, true, 'the office’s word counts until then')
  s.procs = [{ pid: 7, cwd: '/code' }]; s.alive = new Set([7])
  v = await look(1000)
  assert.deepEqual([v.certain, v.running], [true, true], 'tried again at once')
  s.procs = new Error('timed out')
  assert.equal((await look(10 * 60_000)).running, true, 'the process it knows is still there')
})

test('VS Code restarting: held through the gap, then let go', async () => {
  assert.equal(RESTART_GAP_MS, GAP, 'Connect waits exactly as long')
  const { s, p, look } = rig({ procs: [{ pid: 7, cwd: '/code', place: 'VS Code' }], alive: new Set([7]), conv: { inTurn: true, lastMessageAt: 1e12 + 20_000 } })
  assert.equal((await look()).busy, true)
  s.alive.clear(); s.procs = []
  let v = await look(30_000)
  assert.deepEqual([v.running, v.busy, v.place], [true, false, 'VS Code'])
  assert.equal(applyOwnSession({ ...row }, v).online, true)
  assert.equal(p.lastSeen('/code'), s.now - 30_000)
  s.alive = new Set([8]); s.procs = [{ pid: 8, cwd: '/code' }]
  assert.equal((await look(20_000)).running, true, 'back')
  s.alive.clear(); s.procs = []
  await look(1000)
  v = await look(RESTART_GAP_MS)
  assert.equal(v.running, false)
  // our own terminal took over: the old one isn't a second copy
  s.procs = [{ pid: 9, cwd: '/code' }]; s.alive = new Set([9]); await look()
  s.procs = []; s.alive.clear(); s.here = s.now
  assert.deepEqual([(await look(1000)).here, p.view('team', 'ceo')!.running], [true, false])
})

test('a complete list without the session ends it, whatever the single look says (macOS)', async () => {
  const { s, look } = rig({ procs: [{ pid: 7, cwd: '/code' }], alive: new Set([7]) })
  await look()
  s.procs = [] // the number lives on as something else: stillIn keeps saying yes
  await look(6 * 60_000)
  assert.equal((await look(RESTART_GAP_MS + 1)).running, false)
})

test('other characters’ rows pass through untouched', () => {
  assert.equal(applyOwnSession(row, null), row)
})

// ── telling the office ──
const v = (o: object = {}): any => ({ folder: '/code', setUp: true, running: true, here: false, certain: true, busy: false, ...o })
function reporter(views: Record<string, any>, roster = (_id: string): boolean => true) {
  const s = { now: 1e12, views, answer: {} as any, sent: [] as any[][] }
  const r = new OwnSessionReporter({
    refs: () => Object.keys(s.views).map((agentId) => ({ officeSlug: 't', agentId, folder: '/' + agentId })),
    view: (_o, id) => s.views[id], onRoster: (_o, id) => roster(id), now: () => s.now,
    send: async (list) => { s.sent.push(list); if (s.answer instanceof Error) throw s.answer; return s.answer }
  })
  return { r, s }
}
const ids = (list: any[]): string[] => list.map((x) => `${x.agentId}:${x.running ? (x.busy ? 'busy' : 'on') : 'off'}`)

test('one request for all; repeats while running, says once when one ends', async () => {
  const { r, s } = reporter({ a: v(), b: v({ busy: true }) })
  await r.tick(); await r.tick()
  assert.deepEqual(s.sent.map(ids), [['a:on', 'b:busy']], 'one request, not on every tick')
  s.now += REPORT_EVERY_MS; await r.tick()
  s.views.b = v({ running: false }); await r.tick()
  assert.deepEqual(ids(s.sent.at(-1)!), ['a:on', 'b:off'])
  s.views.a = v({ running: false }); await r.tick()
  const n = s.sent.length
  s.now += 1e6; await r.tick(); await r.tick()
  assert.equal(s.sent.length, n)
})

test('an agent the office turns down doesn’t silence the others', async () => {
  for (const said of ['not-found', 'forbidden']) {
    const { r, s } = reporter({ gone: v(), fine: v() })
    s.answer = { gone: said, fine: 'ok' }
    await r.tick()
    for (let i = 0; i < 3; i++) { s.now += REPORT_EVERY_MS; await r.tick() }
    assert.deepEqual(s.sent.slice(1).map(ids), [['fine:on'], ['fine:on'], ['fine:on']])
    s.now += REJECTED_MS; await r.tick()
    assert.deepEqual(ids(s.sent.at(-1)!), ['gone:on', 'fine:on'], 'tried again later')
  }
})

test('a failed request, or an older office server, never pauses longer than the office remembers', async () => {
  assert.ok(REPORT_EVERY_MS + RETRY_MS < 45_000)
  for (const answer of ['unsupported', new Error('429')]) {
    const { r, s } = reporter({ a: v() })
    await r.tick()
    s.answer = answer; s.now += REPORT_EVERY_MS; await r.tick(); await r.tick()
    assert.equal(s.sent.length, 2, 'it does pause')
    s.answer = {}; s.now += RETRY_MS; await r.tick()
    assert.equal(s.sent.length, 3)
  }
})

test('never reports what it can’t see, isn’t set up, or isn’t on the roster', async () => {
  for (const view of [v({ certain: false }), v({ setUp: false }), null]) {
    const { r, s } = reporter({ a: view }); await r.tick()
    assert.deepEqual(s.sent, [])
  }
  const { r, s } = reporter({ a: v(), old: v() }, (id) => id !== 'old')
  await r.tick()
  assert.deepEqual(s.sent.map(ids), [['a:on']])
})

test('quitting ends it', async () => {
  const { r, s } = reporter({ a: v() })
  await r.tick(); r.stop()
  assert.deepEqual(ids(s.sent.at(-1)!), ['a:off'])
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
