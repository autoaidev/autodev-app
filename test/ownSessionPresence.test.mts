// Is the user's own session really there? (src/main/ownSessionPresence.ts)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OwnSessionPresence, OwnSessionReporter, applyOwnSession, RECENT_MS, REPORT_EVERY_MS } from '../src/main/ownSessionPresence.ts'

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
  const v = await look()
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
  await look(61_000)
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

test('other characters’ rows pass through untouched', () => {
  assert.equal(applyOwnSession(row, null), row)
})

// ── telling the office ──
function reporter(view: any) {
  const sent: any[] = []
  const s = { now: 1e12, view, answer: 'ok' as any }
  const r = new OwnSessionReporter({ refs: () => [{ officeSlug: 't', agentId: 'ceo', folder: '/code' }], view: () => s.view, now: () => s.now, send: async (id, body) => { sent.push([id, body]); if (s.answer instanceof Error) throw s.answer; return s.answer } })
  return { r, s, sent }
}
const v = (o: object = {}): any => ({ folder: '/code', setUp: true, running: true, here: false, certain: true, busy: false, ...o })

test('reports while it can see the session, says once when it ends, then nothing', async () => {
  const { r, s, sent } = reporter(v())
  await r.tick(); await r.tick()
  assert.equal(sent.length, 1, 'not on every tick')
  s.now += REPORT_EVERY_MS; await r.tick()
  s.view = v({ busy: true }); await r.tick()
  assert.deepEqual(sent.at(-1), ['ceo', { running: true, busy: true }])
  s.view = v({ running: false }); await r.tick()
  assert.deepEqual(sent.at(-1), ['ceo', { running: false, busy: false }])
  const n = sent.length
  s.now += 1e6; await r.tick(); await r.tick()
  assert.equal(sent.length, n)
})

test('never reports what it can’t see: uncertain, or a character not set up for it', async () => {
  for (const view of [v({ certain: false }), v({ setUp: false }), null]) {
    const { r, sent } = reporter(view)
    await r.tick()
    assert.deepEqual(sent, [])
  }
})

test('quitting ends it; an older office server is left alone; errors back off', async () => {
  const a = reporter(v())
  await a.r.tick(); a.r.stop()
  assert.deepEqual(a.sent.at(-1), ['ceo', { running: false, busy: false }])
  for (const answer of ['unsupported', new Error('500')]) {
    const b = reporter(v()); b.s.answer = answer
    await b.r.tick(); b.s.now += 30_000; await b.r.tick()
    assert.equal(b.sent.length, 1)
  }
})
