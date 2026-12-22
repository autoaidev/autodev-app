// Session epoch on writes, and token re-auth that must not drop a saved token
// on a transient /me. Run: `npm test`
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { importBundled } from './_bundle.mts'

const minutes = {
  remote: { available: true, enabled: true, reason: null },
  ephemeral: { available: false, enabled: false, reason: 'Turned off in settings' },
  credit: {
    unit: 'minutes', included_minutes: 120, used_minutes: 40, remaining_minutes: 80,
    plan: 'starter', period_end: '2026-01-01T00:00:00Z'
  },
  saas_mode: true
}

type MePlan = { status: number; user: boolean | null; destroy?: boolean }

interface Office {
  base: string
  hits: Array<{ method: string; path: string }>
  get401s: number
  /** Writes that answer with failWriteStatus before a normal 200. */
  failWrites: number
  failWriteStatus: number
  /** When set, write responses wait. Read at the moment the request arrives. */
  writeHold: Promise<void> | null
  mePlans: MePlan[]
  meGates: Array<Promise<void>>
  meSeen: number
  close: () => Promise<void>
}

function listen(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
}

function closeOf(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()))
}

function meBody(plan: MePlan): unknown {
  if (plan.user === true) return { success: true, data: { user: { id: 1, email: 'a@b.c' } } }
  if (plan.user === null) return { success: true, data: { user: null } }
  return { message: 'nope' }
}

async function office(): Promise<Office> {
  const o: Office = {
    base: '',
    hits: [],
    get401s: 0,
    failWrites: 0,
    failWriteStatus: 401,
    writeHold: null,
    mePlans: [],
    meGates: [],
    meSeen: 0,
    close: async () => {}
  }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname
      const method = req.method ?? 'GET'
      o.hits.push({ method, path })
      const send = (status: number, body: unknown): void => {
        if (res.writableEnded || res.destroyed) return
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (method === 'GET' && path === '/api/auth/me') {
        const i = o.meSeen++
        const plan = o.mePlans[i] ?? { status: 200, user: true }
        const gate = o.meGates[i] ?? Promise.resolve()
        void gate.then(() => {
          if (plan.destroy) { req.socket.destroy(); return }
          send(plan.status, meBody(plan))
        })
        return
      }
      if (method === 'GET' && path === '/api/account/cloud-agents') {
        if (o.get401s > 0) { o.get401s--; return send(401, { message: 'Unauthenticated.' }) }
        return send(200, minutes)
      }
      if (method === 'PUT' || method === 'PATCH' || method === 'DELETE' || method === 'POST') {
        void raw
        const respond = (): void => {
          if (o.failWrites > 0) {
            o.failWrites--
            return send(o.failWriteStatus, { message: 'Unauthenticated.' })
          }
          send(200, minutes)
        }
        const hold = o.writeHold
        if (hold) { void hold.then(respond); return }
        return respond()
      }
      send(404, { message: 'nope' })
    })
  })
  await listen(server)
  o.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  o.close = () => closeOf(server)
  return o
}

function gate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void
  const promise = new Promise<void>((r) => { release = r })
  return { promise, release }
}

async function waitFor(pred: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setImmediate(r))
  }
  assert.fail(`timed out waiting for ${what}`)
}

let Client: new () => any

describe('pixel office session epoch and token re-auth', { concurrency: false }, () => {
  const servers: Office[] = []

  before(async () => {
    const m = await importBundled('src/main/pixelOffice.ts')
    Client = m.PixelOfficeClient
  })

  after(async () => {
    await Promise.all(servers.map((s) => s.close()))
  })

  async function pair(): Promise<{ a: Office; b: Office }> {
    const a = await office()
    const b = await office()
    servers.push(a, b)
    return { a, b }
  }

  function client(base: string, pat: string): any {
    const c = new Client()
    c.base = base
    c._authed = true
    c._pat = pat
    try { unlinkSync(c._cfg) } catch { /* no saved token yet */ }
    return c
  }

  function switchTo(c: any, base: string, pat: string): void {
    c._epoch++
    c.base = base
    c._pat = pat
    c._authed = true
  }

  test('GET re-auth is single-flight per epoch; an older flight cannot clear the new one', async () => {
    // Locks the two guards in reauth(): join only a flight from this epoch, and
    // a finishing flight may clear itself only. Removing either fails this test.
    const a = await office()
    servers.push(a)
    const g0 = gate()
    const g1 = gate()
    a.meGates = [g0.promise, g1.promise]
    a.mePlans = [{ status: 401, user: false }, { status: 200, user: true }]
    a.get401s = 8
    const c = client(a.base, 'pat_a')
    const epochA = c._epoch
    const first = c.cloudAgents()
    await waitFor(() => a.meSeen >= 1 && c._reauthFlight?.epoch === epochA && c._reauthFlight?.waiters >= 1, 'first reauth')
    const flightA = c._reauthFlight
    switchTo(c, a.base, 'pat_b')
    const second = c.cloudAgents()
    await waitFor(() => a.meSeen >= 2 && c._reauthFlight !== flightA && c._reauthFlight?.epoch === c._epoch, 'second epoch flight')
    const flightB = c._reauthFlight
    assert.equal(a.meSeen, 2, 'a newer epoch must not join the in-flight reauth')
    g0.release()
    const stale = await first
    assert.equal(stale.state, 'signed-out')
    assert.equal(c._reauthFlight, flightB, 'the older flight must not drop the newer reauth')
    assert.ok(c._pat === 'pat_b' && c._authed === true, 'the old /me rejection cleared the new session')
    const third = c.cloudAgents()
    await waitFor(() => flightB.waiters >= 2, 'third caller joins the current flight')
    assert.equal(a.meSeen, 2, 'the current flight is still the one to join')
    a.get401s = 0
    g1.release()
    const [healed, also] = await Promise.all([second, third])
    assert.equal(healed.state, 'ok')
    assert.equal(also.state, 'ok')
    assert.equal(a.meSeen, 2)
    assert.ok(c._pat === 'pat_b' && c.isConnected() === true, 'healed session lost its token')
  })

  test('concurrent callers that all fail share one /me and all sign out', async () => {
    const a = await office()
    servers.push(a)
    const g = gate()
    a.meGates = [g.promise]
    a.mePlans = [{ status: 401, user: false }]
    a.get401s = 2
    const c = client(a.base, 'pat_both')
    writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_both' }), { mode: 0o600 })
    const one = c.cloudAgents()
    const two = c.cloudAgents()
    await waitFor(() => a.hits.filter((h) => h.path === '/api/account/cloud-agents').length >= 2 && a.meSeen >= 1 && c._reauthFlight?.waiters >= 2, 'both callers joined')
    assert.equal(a.meSeen, 1)
    g.release()
    const [ra, rb] = await Promise.all([one, two])
    assert.equal(ra.state, 'signed-out')
    assert.equal(rb.state, 'signed-out')
    assert.equal(a.meSeen, 1, 'one rejection serves every waiter')
    assert.equal(a.hits.filter((h) => h.path === '/api/account/cloud-agents').length, 2, 'a failed reauth does not retry the GETs')
    assert.equal(c._pat, '')
    assert.equal(c._authed, false)
    assert.equal(existsSync(c._cfg), false)
  })

  test('a write 401 after a session switch is not resent and does not clear the new session', async () => {
    const cases: Array<{ method: string; run: (c: any) => Promise<unknown> }> = [
      { method: 'PUT', run: (c) => c.sendHealed('PUT', '/api/account/cloud-agents', { remote_enabled: false, ephemeral_enabled: true }) },
      { method: 'POST', run: (c) => c.sendHealed('POST', '/api/offices/x/cloud-teammates', { name: 'n' }) },
      { method: 'PATCH', run: (c) => c.patchJson('/api/agents/1', { name: 'n' }) },
      { method: 'DELETE', run: (c) => c.deleteJson('/api/agents/1') }
    ]
    for (const item of cases) {
      const { a, b } = await pair()
      const held = gate()
      a.writeHold = held.promise
      a.failWrites = 5
      a.failWriteStatus = 401
      // B rejects every /me, so a mistaken retry that re-auths B would drop B's token.
      b.mePlans = [{ status: 401, user: false }, { status: 401, user: false }]
      b.failWrites = 5
      const c = client(a.base, 'pat_a')
      const pending = item.run(c)
      await waitFor(() => a.hits.some((h) => h.method === item.method), `${item.method} sent`)
      switchTo(c, b.base, 'pat_b')
      held.release()
      await assert.rejects(pending, /Session expired — reconnect\./)
      assert.equal(a.hits.filter((h) => h.method === item.method).length, 1, `${item.method} was resent`)
      assert.equal(b.hits.length, 0, `${item.method} reached the new server`)
      assert.ok(c._pat === 'pat_b' && c._authed === true && c.base === b.base, `${item.method} cleared the new session`)
    }
  })

  test('setCloudAgents reports the old PUT as signed-out and leaves the new session', async () => {
    const { a, b } = await pair()
    const held = gate()
    a.writeHold = held.promise
    a.failWrites = 5
    a.failWriteStatus = 401
    b.mePlans = [{ status: 401, user: false }]
    b.failWrites = 5
    const c = client(a.base, 'pat_a')
    const pending = c.setCloudAgents({ remote_enabled: false, ephemeral_enabled: true })
    await waitFor(() => a.hits.some((h) => h.method === 'PUT'), 'PUT sent')
    switchTo(c, b.base, 'pat_b')
    held.release()
    const result = await pending
    assert.equal(result.ok, undefined)
    assert.match(result.error, /Session expired — reconnect\./)
    assert.equal(b.hits.length, 0)
    assert.equal(a.hits.filter((h) => h.method === 'PUT').length, 1)
    assert.ok(c.isConnected() === true && c._pat === 'pat_b', 'new session was cleared')
  })

  test('a stale 419 is not retried against the new server', async () => {
    const { a, b } = await pair()
    const held = gate()
    a.writeHold = held.promise
    a.failWrites = 5
    a.failWriteStatus = 419
    const c = client(a.base, '')
    c._pat = ''
    const pending = c.sendHealed('POST', '/api/offices', { name: 'n' })
    await waitFor(() => a.hits.some((h) => h.method === 'POST'), 'POST sent')
    switchTo(c, b.base, 'pat_b')
    held.release()
    await assert.rejects(pending, /Session expired — reconnect\./)
    assert.equal(a.hits.filter((h) => h.path === '/api/csrf-token').length, 0)
    assert.equal(b.hits.length, 0)
    assert.ok(c._pat === 'pat_b' && c._authed === true, '419 cleared the new session')
  })

  test('a 401 write still re-auths once and retries while the session is current', async () => {
    const a = await office()
    servers.push(a)
    a.failWrites = 1
    a.mePlans = [{ status: 200, user: true }]
    const c = client(a.base, 'pat_a')
    const result = await c.setCloudAgents({ remote_enabled: true, ephemeral_enabled: false })
    assert.equal(result.ok, true)
    assert.equal(a.hits.filter((h) => h.method === 'PUT').length, 2)
    assert.equal(a.meSeen, 1)
    assert.ok(c._pat === 'pat_a' && c._authed === true, 'a healed write dropped the token')
  })

  test('/me 5xx, 429 and network errors keep the saved token; 401, 403 and a revoked token do not', async () => {
    const keep: MePlan[] = [
      { status: 500, user: false },
      { status: 502, user: false },
      { status: 429, user: false },
      { status: 503, user: false },
      { status: 500, user: false, destroy: true }
    ]
    for (const plan of keep) {
      const a = await office()
      servers.push(a)
      a.get401s = 1
      // A dropped socket is retried by fetchRetry (3 tries). Every try must fail.
      a.mePlans = plan.destroy ? [plan, plan, plan, plan] : [plan]
      const c = client(a.base, 'pat_keep')
      writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_keep' }), { mode: 0o600 })
      const view = await c.cloudAgents()
      assert.equal(view.state, 'error', `status ${plan.status} destroy=${!!plan.destroy}`)
      assert.match(view.message, /try again/)
      assert.doesNotMatch(view.message, /Session expired/)
      assert.ok(c._pat === 'pat_keep' && c._authed === true, `status ${plan.status} cleared the session`)
      assert.equal(existsSync(c._cfg), true, `status ${plan.status} deleted the saved token`)
      assert.equal(a.meSeen, plan.destroy ? 3 : 1)
      assert.equal(a.hits.filter((h) => h.path === '/api/account/cloud-agents').length, 1, 'transient /me must not retry the GET')
    }

    const drop: MePlan[] = [
      { status: 401, user: false },
      { status: 403, user: false },
      { status: 200, user: null }
    ]
    for (const plan of drop) {
      const a = await office()
      servers.push(a)
      a.get401s = 1
      a.mePlans = [plan]
      const c = client(a.base, 'pat_drop')
      writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_drop' }), { mode: 0o600 })
      const view = await c.cloudAgents()
      assert.equal(view.state, 'signed-out', `status ${plan.status}`)
      assert.equal(c._pat, '')
      assert.equal(c._authed, false)
      assert.equal(existsSync(c._cfg), false, `status ${plan.status} kept a rejected token`)
    }
  })

  test('a write whose re-auth hits 500 or 429 keeps the token and does not retry', async () => {
    for (const status of [500, 429]) {
      const a = await office()
      servers.push(a)
      a.failWrites = 1
      a.mePlans = [{ status, user: false }]
      const c = client(a.base, 'pat_keep')
      writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_keep' }), { mode: 0o600 })
      const result = await c.setCloudAgents({ remote_enabled: true, ephemeral_enabled: true })
      assert.match(result.error, /try again/)
      assert.equal(a.hits.filter((h) => h.method === 'PUT').length, 1, `PUT retried after /me ${status}`)
      assert.equal(a.meSeen, 1)
      assert.ok(c._pat === 'pat_keep' && c.isConnected() === true, `/me ${status} cleared the session`)
      assert.equal(existsSync(c._cfg), true)
    }
  })

  test('concurrent callers that all hit a transient /me keep the token and share one probe', async () => {
    const a = await office()
    servers.push(a)
    const g = gate()
    a.meGates = [g.promise]
    a.mePlans = [{ status: 429, user: false }]
    a.get401s = 2
    const c = client(a.base, 'pat_both')
    writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_both' }), { mode: 0o600 })
    const one = c.cloudAgents()
    const two = c.cloudAgents()
    await waitFor(() => a.meSeen >= 1 && c._reauthFlight?.waiters >= 2, 'both joined the 429 reauth')
    assert.equal(a.meSeen, 1)
    g.release()
    const [ra, rb] = await Promise.all([one, two])
    assert.equal(ra.state, 'error')
    assert.equal(rb.state, 'error')
    assert.match(ra.message, /try again/)
    assert.match(rb.message, /try again/)
    assert.equal(a.meSeen, 1)
    assert.ok(c._pat === 'pat_both' && c._authed === true, 'shared transient failure cleared the token')
    assert.equal(existsSync(c._cfg), true)
  })
})
