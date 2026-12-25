// Team-leader WIRING, end to end with fakes:
//   • PixelOfficeClient.setOfficeLeader against a fake pixel-office (request
//     shape, 403/422/404, old server), offices() missing-vs-null leaderAgentId, and
//     the leaderAt hand-off through _sweep → listAgentsDetailed (a slow sweep
//     started before a change can't put the old ★ back);
//   • officeService.setLeader against a fake window.api (optimistic, stale poll,
//     rollback, double failure, withLeader mirror, onLeaderChanged).
// The modules are bundled with esbuild (test/_bundle.mts) because they import
// `electron` / React / extension-less paths. Run: `npm test`
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { importBundled } from './_bundle.mts'

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))

// ── fake pixel-office ───────────────────────────────────────────────────────────

type Patch = { body: any; xsrf: unknown }
const srv = {
  leader: 'a' as string | null,
  withLeader: true as boolean | null,
  patchStatus: 200,
  oldServer: false,
  noLeaderField: false,
  patches: [] as Patch[],
  /** When set, the NEXT roster GET answers with the roster as of request time,
   *  but only once this promise resolves (a slow sweep). */
  hold: null as Promise<void> | null
}
const AGENTS = [{ id: 'a', slug: 'ada', name: 'Ada' }, { id: 'b', slug: 'bob', name: 'Bob' }, { id: 'c', slug: 'cy', name: 'Cy' }]

const server = http.createServer((req, res) => {
  const send = (status: number, body: unknown): void => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', async () => {
    const p = new URL(req.url ?? '/', 'http://x').pathname
    if (req.method === 'GET' && p === '/api/offices') {
      const o: Record<string, unknown> = { slug: 'team', id: 1, name: 'Team', role: 'owner', withLeader: srv.withLeader }
      if (!srv.noLeaderField) o.leaderAgentId = srv.leader
      return send(200, { success: true, data: { offices: [o] } })
    }
    if (req.method === 'GET' && p === '/api/offices/team/agents') {
      const rows = AGENTS.map((a) => ({ ...a, isLeader: a.id === srv.leader, isConnected: false }))
      const hold = srv.hold
      srv.hold = null
      if (hold) await hold
      return send(200, { success: true, data: rows })
    }
    if (req.method === 'PATCH' && p === '/api/offices/team') {
      const body = JSON.parse(raw || '{}')
      srv.patches.push({ body, xsrf: req.headers['x-xsrf-token'] })
      if (srv.patchStatus !== 200) return send(srv.patchStatus, { success: false, error: 'nope' })
      if (srv.oldServer) return send(200, { success: true, data: { office: { slug: 'team', name: 'Team' } } })
      const changed = srv.leader !== body.leaderAgentId
      srv.leader = body.leaderAgentId
      if (typeof body.withLeader === 'boolean') srv.withLeader = body.withLeader
      return send(200, { success: true, data: { office: { slug: 'team', leaderAgentId: srv.leader, withLeader: srv.withLeader }, leaderChanged: changed, leaderApplied: true } })
    }
    send(404, { message: 'Not Found' })
  })
})
let BASE = ''
before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  BASE = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(() => { server.close() })
function resetServer(over: Partial<typeof srv> = {}): void {
  Object.assign(srv, { leader: 'a', withLeader: true, patchStatus: 200, oldServer: false, noLeaderField: false, patches: [], hold: null }, over)
}

async function client(): Promise<any> {
  const { PixelOfficeClient } = await importBundled('src/main/pixelOffice.ts')
  const c = new PixelOfficeClient()
  ;(c as any).base = BASE
  ;(c as any)._authed = true
  return c
}
const leaderOf = (agents: Array<{ id: string; isLeader?: boolean }>): string | null => agents.find((a) => a.isLeader)?.id ?? null

// ── main: PixelOfficeClient ─────────────────────────────────────────────────────

test('PixelOfficeClient.setOfficeLeader: PATCH body, success, clear, 403, 422, 404, old server', async () => {
  const c = await client()
  resetServer()
  let r = await c.setOfficeLeader('team', 'b')
  assert.deepEqual(r, { ok: true, leaderAgentId: 'b', changed: true, lostRace: false, withLeader: true })
  assert.deepEqual(srv.patches[0].body, { leaderAgentId: 'b', withLeader: true })
  assert.equal(typeof srv.patches[0].xsrf, 'string') // CSRF header always sent

  r = await c.setOfficeLeader('team', null)
  assert.deepEqual(srv.patches[1].body, { leaderAgentId: null, withLeader: false })
  assert.equal(r.withLeader, false)
  assert.equal(srv.withLeader, false)

  for (const [status, re] of [[403, /Only the office owner/], [422, /isn’t in this office any more/], [404, /gone, or you no longer have access/]] as const) {
    resetServer({ patchStatus: status })
    r = await c.setOfficeLeader('team', 'b')
    assert.match(r.error, re)
    assert.equal(r.status, status)
  }
  resetServer({ oldServer: true })
  r = await c.setOfficeLeader('team', 'b')
  assert.equal(r.unsupported, true)
  assert.ok(!('ok' in r))
})

test('PixelOfficeClient.offices(): leaderAgentId missing (old server) ≠ null (no leader)', async () => {
  const c = await client()
  resetServer({ leader: null })
  let [o] = await c.offices()
  assert.equal(o.leaderAgentId, null)
  assert.equal(o.leaderSupported, true)
  assert.equal(o.role, 'owner')
  resetServer({ noLeaderField: true })
  ;(c as any)._afterWrite()
  ;[o] = await c.offices()
  assert.equal(o.leaderSupported, false)
})

test('listAgentsDetailed: a sweep started BEFORE a change lands late and still shows the new leader', async () => {
  const c = await client()
  resetServer({ leader: 'a' })
  let release!: () => void
  srv.hold = new Promise<void>((r) => { release = r })
  const s1 = c.listAgentsDetailed({ maxAgeMs: 0 }) // roster answer = 'a', held
  await tick(50)
  const r = await c.setOfficeLeader('team', 'b')
  assert.equal(r.ok, true)
  const s2 = await c.listAgentsDetailed({ maxAgeMs: 0 }) // a fresh sweep: 'b'
  assert.equal(leaderOf(s2.agents), 'b')
  release()
  const late = await s1
  assert.equal(typeof late.leaderAt, 'number')
  assert.equal(leaderOf(late.agents), 'b', 'the old sweep must not put the old ★ back')
  // A later fresh sweep is believed again (e.g. a change made in the web).
  srv.leader = 'c'
  const s3 = await c.listAgentsDetailed({ maxAgeMs: 0 })
  assert.equal(leaderOf(s3.agents), 'c')
})

test('listAgentsDetailed: while the PATCH is in flight, sweeps show the requested leader', async () => {
  const c = await client()
  resetServer({ leader: 'a' })
  // Hold the PATCH by holding nothing: instead start the change and sweep before awaiting it.
  const pending = c.setOfficeLeader('team', 'c')
  const s = await c.listAgentsDetailed({ maxAgeMs: 0 })
  // Either the PATCH already landed (server says c) or the pin shows c — never a.
  assert.equal(leaderOf(s.agents), 'c')
  await pending
})

// ── renderer: officeService.setLeader ───────────────────────────────────────────

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void }
function deferred<T>(): Deferred<T> { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r }); return { promise, resolve } }

const fake = {
  leader: 'a' as string | null,
  withLeader: true as boolean | null,
  replies: [] as Array<Deferred<any>>,
  calls: [] as Array<[string, string | null]>
}
function rows(): any[] {
  return AGENTS.map((a) => ({ ...a, office: 'Team', officeSlug: 'team', online: false, isLeader: a.id === fake.leader }))
}
;(globalThis as any).window = {
  addEventListener() {}, removeEventListener() {},
  api: {
    getSettings: async () => ({}),
    officeStatus: async () => ({ connected: false }),
    officeAutoConnect: async () => false,
    officeAgents: async () => rows(),
    officeOffices: async () => [{ slug: 'team', id: 1, name: 'Team', role: 'owner', withLeader: fake.withLeader, leaderSupported: true }],
    officeSetLeader: (slug: string, id: string | null) => {
      fake.calls.push([slug, id])
      const d = deferred<any>()
      fake.replies.push(d)
      return d.promise
    }
  }
}
let svc: any
async function service(): Promise<any> {
  svc ??= await importBundled('src/renderer/src/services/officeService.ts')
  return svc
}
const shown = (s: any): string | null => leaderOf(s.getOfficeAgents('team'))
const ok = (id: string | null, withLeader: boolean | null = id !== null): any => ({ ok: true, leaderAgentId: id, changed: true, lostRace: false, withLeader })

test('officeService.setLeader: optimistic, survives a stale poll, takes the reply, mirrors withLeader', async () => {
  const s = await service()
  fake.leader = 'a'; fake.withLeader = true; fake.replies = []; fake.calls = []
  await s.refresh()
  assert.equal(shown(s), 'a')
  const heard: string[] = []
  const off = s.onLeaderChanged((slug: string) => heard.push(slug))

  const p = s.setLeader('team', 'b')
  assert.equal(shown(s), 'b', 'optimistic')
  assert.equal(s.getOfficeAgents('team')[0].id, 'b', 'leader-first at once (Room default recipient = agents[0])')
  assert.deepEqual(fake.calls, [['team', 'b']])
  await s.refresh() // a poll while the PATCH is in flight — the server still says a
  assert.equal(shown(s), 'b')
  fake.leader = 'b'
  fake.replies[0].resolve(ok('b'))
  const r = await p
  assert.equal(r.ok, true)
  assert.equal(shown(s), 'b')
  assert.deepEqual(heard, ['team'])

  // Clearing mirrors withLeader:false into the office group right away.
  const q = s.setLeader('team', null)
  assert.equal(shown(s), null)
  fake.leader = null; fake.withLeader = false
  fake.replies[1].resolve(ok(null, false))
  await q
  assert.equal(s.getOffices().find((g: any) => g.slug === 'team').withLeader, false)
  off()
})

test('officeService.setLeader: an error rolls back; two failures roll back to the SERVER leader', async () => {
  const s = await service()
  fake.leader = 'a'; fake.withLeader = true; fake.replies = []; fake.calls = []
  await s.refresh()
  await tick(20)
  assert.equal(shown(s), 'a')

  const p1 = s.setLeader('team', 'b')
  const p2 = s.setLeader('team', 'c')
  assert.equal(shown(s), 'c')
  fake.replies[0].resolve({ error: 'Only the office owner can change the team leader.', status: 403 })
  await p1
  assert.equal(shown(s), 'c', 'the newer change is still pending')
  fake.replies[1].resolve({ error: 'Only the office owner can change the team leader.', status: 403 })
  const r = await p2
  assert.ok('error' in r)
  assert.equal(shown(s), 'a', 'back to what the server has — not b')
  await tick(20) // the reconcile poll after an error
  assert.equal(shown(s), 'a')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
