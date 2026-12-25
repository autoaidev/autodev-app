// Main-process mapping for GET/PUT /api/account/cloud-agents.
// 404/405 → unsupported, 401 → re-auth once then signed-out, PUT error bodies.
// Run: `npm test`
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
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

const srv = {
  getStatus: 200,
  getBody: minutes as unknown,
  putStatus: 200,
  putBody: minutes as unknown,
  meStatus: 200,
  /** First N GETs of cloud-agents answer 401, then getStatus/getBody. */
  unauthorizedGets: 0,
  /** When set, /api/auth/me does not answer until the promise resolves. */
  meHold: null as Promise<void> | null,
  gets: 0,
  puts: [] as unknown[],
  me: 0
}

const server = http.createServer((req, res) => {
  const send = (status: number, body: unknown): void => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const p = new URL(req.url ?? '/', 'http://x').pathname
    if (req.method === 'GET' && p === '/api/auth/me') {
      srv.me++
      const body = srv.meStatus === 200
        ? { success: true, data: { user: { id: 1, email: 'a@b.c' } } }
        : { message: 'Unauthenticated.' }
      const hold = srv.meHold
      if (hold) { void hold.then(() => send(srv.meStatus, body)); return }
      return send(srv.meStatus, body)
    }
    if (req.method === 'GET' && p === '/api/account/cloud-agents') {
      srv.gets++
      if (srv.unauthorizedGets > 0) {
        srv.unauthorizedGets--
        return send(401, { message: 'Unauthenticated.' })
      }
      if (srv.getStatus === 204) return send(204, {})
      return send(srv.getStatus, srv.getBody)
    }
    if (req.method === 'PUT' && p === '/api/account/cloud-agents') {
      srv.puts.push(JSON.parse(raw || '{}'))
      return send(srv.putStatus, srv.putBody)
    }
    send(404, { message: 'nope' })
  })
})

let BASE = ''
before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  BASE = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(() => { server.close() })

function reset(over: Partial<typeof srv> = {}): void {
  Object.assign(srv, {
    getStatus: 200, getBody: minutes, putStatus: 200, putBody: minutes,
    meStatus: 200, unauthorizedGets: 0, meHold: null, gets: 0, puts: [], me: 0
  }, over)
}

async function client(authed = true): Promise<any> {
  const { PixelOfficeClient } = await importBundled('src/main/pixelOffice.ts')
  const c = new PixelOfficeClient()
  ;(c as any).base = BASE
  ;(c as any)._authed = authed
  return c
}

test('cloudAgents: minutes contract, 404/405 unsupported, junk is an error', async () => {
  const c = await client()
  reset()
  const ok = await c.cloudAgents()
  assert.equal(ok.state, 'ok')
  assert.equal(ok.account.credit.remaining_minutes, 80)
  assert.equal(ok.account.credit.plan, 'starter')
  assert.equal(ok.account.ephemeral.available, false)
  assert.equal(ok.account.ephemeral.reason, 'Turned off in settings')

  reset({ getBody: { ...minutes, credit: { currency: 'usd', monthly_cents: 500, used_cents: 0, remaining_cents: 500, period_end: '2026-01-01T00:00:00Z' } } })
  const cents = await c.cloudAgents()
  assert.equal(cents.state, 'ok')
  assert.equal(cents.account.credit, null)
  assert.equal(JSON.stringify(cents).includes('$'), false)

  for (const status of [404, 405]) {
    reset({ getStatus: status, getBody: { message: 'Not Found' } })
    const old = await c.cloudAgents()
    assert.equal(old.state, 'unsupported', String(status))
  }

  reset({ getBody: { remote: { available: true } } })
  const junk = await c.cloudAgents()
  assert.equal(junk.state, 'error')

  const signedOut = await (await client(false)).cloudAgents()
  assert.equal(signedOut.state, 'signed-out')
  assert.equal(srv.gets, 1, 'signed-out does not add a GET')
})

test('cloudAgents: a 401 re-authenticates once, then retries or signs out', async () => {
  const c = await client()
  ;(c as any)._pat = 'pat_test'
  reset({ unauthorizedGets: 1 })
  const healed = await c.cloudAgents()
  assert.equal(healed.state, 'ok')
  assert.equal(srv.gets, 2)
  assert.equal(srv.me, 1)
  assert.equal((c as any)._pat, 'pat_test')

  reset({ unauthorizedGets: 1, meStatus: 401 })
  const dead = await c.cloudAgents()
  assert.equal(dead.state, 'signed-out')
  assert.equal((c as any)._pat, '')
  assert.equal(srv.me, 1)
})

test('getJson: concurrent 401s share one /api/auth/me', async () => {
  let release!: () => void
  const hold = new Promise<void>((r) => { release = r })
  const c = await client()
  ;(c as any)._pat = 'pat_both'
  reset({ unauthorizedGets: 2, meHold: hold })
  const a = c.cloudAgents()
  const b = c.cloudAgents()
  try {
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const flight = (c as any)._reauthFlight as { waiters?: number } | null
      if (srv.gets >= 2 && srv.me >= 1 && flight && (flight.waiters ?? 0) >= 2) break
      await new Promise((r) => setImmediate(r))
    }
    assert.equal(srv.gets, 2, 'both GETs answered 401 before the retry')
    assert.equal(srv.me, 1, 'the second 401 joined the in-flight reauth')
    assert.equal((c as any)._reauthFlight?.waiters, 2)
    srv.unauthorizedGets = 0
  } finally {
    release()
  }
  const [ra, rb] = await Promise.all([a, b])
  assert.equal(ra.state, 'ok')
  assert.equal(rb.state, 'ok')
  assert.equal(srv.me, 1)
  assert.equal(srv.gets, 4, 'each caller retries its own GET after the shared reauth')
  assert.equal((c as any)._pat, 'pat_both')
})

test('setCloudAgents: both booleans, 404 note, server message, bad body, signed out', async () => {
  const c = await client()
  reset()
  const ok = await c.setCloudAgents({ remote_enabled: false, ephemeral_enabled: true })
  assert.equal(ok.ok, true)
  assert.equal(ok.account.credit.plan, 'starter')
  assert.deepEqual(srv.puts[0], { remote_enabled: false, ephemeral_enabled: true })

  reset({ putStatus: 404, putBody: {} })
  const missing = await c.setCloudAgents({ remote_enabled: true, ephemeral_enabled: true })
  assert.match(missing.error, /doesn't report cloud-agent settings yet/)

  reset({ putStatus: 422, putBody: { message: 'Pick a real value.' } })
  const refused = await c.setCloudAgents({ remote_enabled: true, ephemeral_enabled: false })
  assert.equal(refused.error, 'Pick a real value.')

  reset({ putStatus: 200, putBody: { nope: true } })
  const bad = await c.setCloudAgents({ remote_enabled: true, ephemeral_enabled: true })
  assert.match(bad.error, /unexpected cloud-agents response/)

  const signed = await (await client(false)).setCloudAgents({ remote_enabled: true, ephemeral_enabled: true })
  assert.match(signed.error, /Sign in/)

  const incomplete = await c.setCloudAgents({ remote_enabled: true } as { remote_enabled: boolean; ephemeral_enabled: boolean })
  assert.match(incomplete.error, /Both remote and ephemeral/)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
