/**
 * Single sign-on for the desktop sign-in.
 *
 * Discover is a public GET. A failed or unreadable reply is not "no SSO".
 * Password login maps only 403 sso_required onto the Continue-with-SSO button.
 * 401 sso_reauth and token_expired clear a saved personal token and do not ask
 * /api/auth/me to refresh it. A 5xx or a body that is not JSON does not.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { importBundled } from './_bundle.mts'
import {
  asSsoDiscovery,
  classifyAuthReply,
  cleanIdpName,
  cleanPublicLabel,
  idpButtonName,
  parseSsoDiscoverBody,
  passwordLoginFailure,
  renewalOf,
  signInWallMessage,
  SSO_BROWSER_SIGN_IN,
  SSO_DISCOVERY_FAILED,
  SSO_ORG_SIGN_IN,
  ssoContinueName,
  SSO_REAUTH,
  SSO_REQUIRED,
  TOKEN_EXPIRED
} from '../src/shared/ssoAuth.ts'
import { discoverEmail, fetchSsoDiscovery } from '../src/main/ssoDiscover.ts'
import { buildAppSessionLogin, appSessionLogin } from '../src/main/remoteRunArgs.ts'

const OKTA = { success: true, data: { sso: true, enforced: true, idp_name: 'Okta' } }

test('discover body: sso on, sso off, and shapes we do not trust', () => {
  assert.deepEqual(parseSsoDiscoverBody(OKTA), { sso: true, enforced: true, idpName: 'Okta', label: null, failed: false })
  assert.deepEqual(parseSsoDiscoverBody({ success: true, data: { sso: true, idp_name: 'Azure AD' } }), {
    sso: true, enforced: false, idpName: 'Azure AD', label: null, failed: false
  })
  assert.deepEqual(parseSsoDiscoverBody({ success: true, data: { sso: false, enforced: true, idp_name: 'Okta' } }), {
    sso: false, enforced: false, idpName: null, label: null, failed: false
  })
  for (const body of [null, 'nope', [], { success: false, data: { sso: true } }, { success: true }, { success: true, data: {} }, { success: true, data: { sso: 'yes' } }]) {
    assert.deepEqual(parseSsoDiscoverBody(body), SSO_DISCOVERY_FAILED, JSON.stringify(body))
  }
  assert.equal(parseSsoDiscoverBody({ success: true, data: { sso: true, idp_name: '<script>' } }).idpName, null)
  assert.equal(parseSsoDiscoverBody({ success: true, data: { sso: true, idp_name: 'x'.repeat(41) } }).idpName, null)
  assert.equal(idpButtonName(null), 'SSO')
  assert.equal(idpButtonName('  Okta  '), 'Okta')
  assert.equal(cleanIdpName('bad\nname'), 'badname')
})

test('asSsoDiscovery accepts a raw body or a normalized result, and rejects neither', () => {
  assert.deepEqual(asSsoDiscovery(OKTA).idpName, 'Okta')
  assert.deepEqual(asSsoDiscovery({ sso: true, enforced: false, idpName: 'Okta', failed: false }), {
    sso: true, enforced: false, idpName: 'Okta', label: null, failed: false
  })
  assert.deepEqual(asSsoDiscovery({ sso: false, enforced: true, idpName: 'Okta', failed: false }), {
    sso: false, enforced: false, idpName: null, label: null, failed: false
  })
  assert.equal(asSsoDiscovery({ sso: false, failed: true }).failed, true)
  assert.deepEqual(asSsoDiscovery({ sso: true }), SSO_DISCOVERY_FAILED)
  assert.deepEqual(asSsoDiscovery(null), SSO_DISCOVERY_FAILED)
})

test('password login maps only a parsed 403 sso_required', () => {
  const mapped = passwordLoginFailure(403, { error_code: SSO_REQUIRED, error: 'Use your company login.', idp_name: 'Okta' }, true)
  assert.equal(mapped.errorCode, SSO_REQUIRED)
  assert.equal(mapped.idpName, 'Okta')
  assert.equal(mapped.error, 'Use your company login.')

  const named = passwordLoginFailure(403, { error_code: SSO_REQUIRED, data: { idp_name: 'Ping' } }, true)
  assert.equal(named.errorCode, SSO_REQUIRED)
  assert.equal(named.idpName, 'Ping')
  assert.match(named.error, /Continue with Ping/)

  const plain = passwordLoginFailure(403, { error_code: SSO_REQUIRED }, true)
  assert.equal(plain.idpName, null)
  assert.match(plain.error, /Continue with SSO/)

  const badPassword = passwordLoginFailure(403, { error: 'Wrong password.', error_code: 'invalid' }, true)
  assert.equal(badPassword.errorCode, undefined)
  assert.equal(badPassword.error, 'Wrong password.')

  for (const [status, body, parsed] of [
    [401, { error_code: SSO_REQUIRED }, true],
    [500, { error_code: SSO_REQUIRED }, true],
    [403, { error_code: SSO_REQUIRED }, false],
    [403, null, false],
    [422, { error_code: 'sso_reauth' }, true]
  ] as const) {
    const fail = passwordLoginFailure(status, body, parsed)
    assert.equal(fail.errorCode, undefined, `${status} ${parsed}`)
    assert.equal(fail.idpName, undefined)
  }
  assert.equal(passwordLoginFailure(403, '<html>', false).error, 'Login failed (403)')
})

test('classifyAuthReply: each renewal code, and transient replies', () => {
  assert.equal(classifyAuthReply(401, { error_code: SSO_REAUTH }, true), 'sso-renewal')
  assert.equal(classifyAuthReply(401, { error_code: TOKEN_EXPIRED }, true), 'sso-renewal')
  assert.equal(classifyAuthReply(401, { error_code: 'SSO_REAUTH' }, true), 'other')
  assert.equal(classifyAuthReply(401, { message: 'Unauthenticated.' }, true), 'other')
  assert.equal(classifyAuthReply(401, { error_code: SSO_REQUIRED }, true), 'other')
  assert.equal(classifyAuthReply(401, null, false), 'transient')
  assert.equal(classifyAuthReply(401, '<html>', false), 'transient')
  assert.equal(classifyAuthReply(500, { error_code: SSO_REAUTH }, true), 'transient')
  assert.equal(classifyAuthReply(503, { error_code: TOKEN_EXPIRED }, true), 'transient')
  assert.equal(classifyAuthReply(429, { error_code: SSO_REAUTH }, true), 'other')
  assert.equal(classifyAuthReply(403, { error_code: TOKEN_EXPIRED }, true), 'other')
})

test('discover label is the public button name and does not widen the provider cap', () => {
  const label = "your organization's single sign-on"
  const parsed = parseSsoDiscoverBody({ success: true, data: { sso: true, enforced: true, label } })
  assert.deepEqual(parsed, { sso: true, enforced: true, idpName: null, label, failed: false })
  assert.equal(ssoContinueName(parsed.label, parsed.idpName), label)
  assert.equal(ssoContinueName(null, 'Okta'), 'Okta')
  assert.equal(ssoContinueName(label, 'Okta'), label, 'the public label wins when both are present')
  assert.equal(ssoContinueName(null, null), 'SSO')
  assert.equal(ssoContinueName('<b>', 'Okta'), 'Okta')
  const long = 'L'.repeat(41)
  assert.equal(cleanPublicLabel(long), long, 'a public label may be longer than a provider name')
  assert.equal(cleanIdpName(long), null)
  // Pixel Office accepts 100 characters (mb_strlen): count code points.
  assert.equal(cleanPublicLabel('P'.repeat(100)), 'P'.repeat(100))
  assert.equal(cleanPublicLabel('é'.normalize('NFD').repeat(50)), 'é'.normalize('NFD').repeat(50))
  assert.equal(cleanPublicLabel('🔐'.repeat(100)), '🔐'.repeat(100), 'astral characters count once')
  assert.equal(cleanPublicLabel('P'.repeat(101)), null)
  assert.equal(cleanPublicLabel('bad\nlabel'), 'badlabel')
  assert.equal(parseSsoDiscoverBody({ success: true, data: { sso: true, idp_name: 'x'.repeat(41), label: long } }).label, long)
})

test('only an sso_reauth renewal uses the organization sentence on the sign-in screen', () => {
  const generic = 'Your office session expired — please sign in again.'
  assert.equal(SSO_ORG_SIGN_IN, 'Your organization requires you to sign in again in the browser.')
  assert.equal(renewalOf({ error_code: SSO_REAUTH }), 'sso')
  assert.equal(renewalOf({ error_code: TOKEN_EXPIRED }), 'token')
  assert.equal(renewalOf({ error: 'Unauthenticated.' }), null)
  assert.equal(signInWallMessage('sso', generic), SSO_ORG_SIGN_IN)
  assert.equal(signInWallMessage('token', generic), generic, 'a personal token expiry is not an organization rule')
  assert.equal(signInWallMessage(undefined, generic), generic)
  const svc = readFileSync(new URL('../src/renderer/src/services/officeService.ts', import.meta.url), 'utf8')
  // The reason comes from main's status, not from whichever error string lands last.
  assert.match(svc, /renewal = \(await api\(\)\.officeStatus\(\)\)\?\.renewal/)
  assert.match(svc, /signInWallMessage\(renewal, EXPIRED\)/)
  assert.match(svc, /again\?\.renewal === 'sso'/)
  assert.equal(SSO_BROWSER_SIGN_IN, 'Session expired — sign in again in your browser.')
})

test('discover address is trimmed and rejected when it is not an email', () => {
  assert.equal(discoverEmail('  ada@example.com '), 'ada@example.com')
  for (const bad of ['', '   ', 'not-an-email', '@example.com', 'ada@', 'ada @example.com', 'a'.repeat(250) + '@b.co']) {
    assert.equal(discoverEmail(bad), null, JSON.stringify(bad))
  }
})

test('discover GET sends no credentials and treats failure as failed, not sso:false', async () => {
  let requested = ''
  let init: RequestInit | undefined
  const fetchImpl = (async (url: string | URL, i?: RequestInit) => {
    requested = String(url)
    init = i
    return new Response(JSON.stringify(OKTA), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
  const hit = await fetchSsoDiscovery('https://office.example/base/', ' ada@example.com ', { fetchImpl })
  assert.equal(requested, 'https://office.example/api/auth/sso/discover?email=ada%40example.com')
  assert.equal(init?.method, 'GET')
  assert.equal(init?.credentials, 'omit')
  assert.equal(init?.redirect, 'error')
  assert.equal((init?.headers as { Accept?: string } | undefined)?.Accept, 'application/json')
  assert.equal(hit.sso, true)
  assert.equal(hit.enforced, true)
  assert.equal(hit.failed, false)

  let calls = 0
  const noCall = (async () => { calls++; return new Response('no') }) as typeof fetch
  assert.deepEqual(await fetchSsoDiscovery('http://10.1.2.3', 'ada@example.com', { fetchImpl: noCall }), SSO_DISCOVERY_FAILED)
  assert.deepEqual(await fetchSsoDiscovery('https://user:pw@office.example', 'ada@example.com', { fetchImpl: noCall }), SSO_DISCOVERY_FAILED)
  assert.deepEqual(await fetchSsoDiscovery('https://office.example', 'not-an-email', { fetchImpl: noCall }), SSO_DISCOVERY_FAILED)
  assert.equal(calls, 0)

  const failed = (async () => new Response('nope', { status: 500 })) as typeof fetch
  const down = await fetchSsoDiscovery('https://office.example', 'ada@example.com', { fetchImpl: failed })
  assert.equal(down.failed, true)
  assert.equal(down.sso, false)

  const html = (async () => new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })) as typeof fetch
  assert.equal((await fetchSsoDiscovery('https://office.example', 'ada@example.com', { fetchImpl: html })).failed, true)

  const huge = (async () => new Response('{}', { status: 200, headers: { 'Content-Length': '99999' } })) as typeof fetch
  assert.equal((await fetchSsoDiscovery('https://office.example', 'ada@example.com', { fetchImpl: huge })).failed, true)

  const hung = (async (_url: string | URL, i?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    i?.signal?.addEventListener('abort', () => {
      const err = new Error('aborted')
      err.name = 'AbortError'
      reject(err)
    })
  })) as typeof fetch
  // The discover timer does not keep the process alive. Hold the loop until it fires.
  const keep = setInterval(() => {}, 50)
  try {
    const timed = await fetchSsoDiscovery('https://office.example', 'ada@example.com', { fetchImpl: hung, timeoutMs: 30 })
    assert.equal(timed.failed, true)
  } finally {
    clearInterval(keep)
  }
})

function listen(server: ReturnType<typeof createServer>): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = addr && typeof addr === 'object' ? addr.port : 0
      resolve(`http://127.0.0.1:${port}`)
    })
  })
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

test('discover over HTTP reads sso:false as the feature being off', async () => {
  const seen: string[] = []
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    seen.push(`${req.method} ${url.pathname}?${url.searchParams.get('email')}`)
    assert.equal(req.headers.cookie, undefined)
    assert.equal(req.headers.authorization, undefined)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ success: true, data: { sso: false } }))
  })
  const base = await listen(server)
  try {
    const d = await fetchSsoDiscovery(base, 'ada@example.com')
    assert.deepEqual(d, { sso: false, enforced: false, idpName: null, label: null, failed: false })
    assert.deepEqual(seen, ['GET /api/auth/sso/discover?ada@example.com'])
  } finally {
    await closeServer(server)
  }
})

test("the app's saved sign-in is a stdin token, never an argument", () => {
  const token = 'pat_abcdefghijklmnop'
  const built = buildAppSessionLogin('/opt/autodev/bin/autodev.js', 'https://office.example/', token)
  assert.deepEqual(built.args, ['/opt/autodev/bin/autodev.js', 'login', '--url=https://office.example', '--token-stdin', '--json'])
  assert.equal(built.stdin, `${token}\n`)
  assert.equal(built.args.join(' ').includes(token), false)
  assert.throws(() => buildAppSessionLogin('/cli.js', 'https://office.example', '   '), /no saved sign-in/)
  assert.throws(() => buildAppSessionLogin('/cli.js', 'https://office.example', ''), /no saved sign-in/)
})

interface Office {
  base: string
  hits: Array<{ method: string; path: string }>
  close: () => Promise<void>
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}

async function office(on: (req: IncomingMessage, res: ServerResponse, path: string, raw: string) => void): Promise<Office> {
  const o: Office = { base: '', hits: [], close: async () => {} }
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const method = req.method ?? 'GET'
    o.hits.push({ method, path })
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => on(req, res, path, raw))
  })
  o.base = await listen(server)
  o.close = () => closeServer(server)
  return o
}

let Client: new () => {
  base: string
  _pat: string
  _authed: boolean
  _epoch: number
  _cfg: string
  savedPersonalToken: () => string
  login: (base: string, email: string, password: string) => Promise<{ ok?: true; error?: string; errorCode?: string; idpName?: string | null }>
  cloudAgents: () => Promise<{ state: string; message?: string }>
  setCloudAgents: (body: { remote_enabled: boolean; ephemeral_enabled: boolean }) => Promise<{ ok?: true; error?: string }>
  startExchange: (spec: { method: 'GET'; path: string }) => Promise<{ ok: boolean; status?: number; message?: string }>
}

describe('saved sign-in and SSO error codes', { concurrency: false }, () => {
  const servers: Office[] = []

  before(async () => {
    const m = await importBundled('src/main/pixelOffice.ts')
    Client = m.PixelOfficeClient
  })

  after(async () => {
    await Promise.all(servers.map((s) => s.close()))
  })

  function client(base: string, pat: string) {
    const c = new Client()
    try { unlinkSync(c._cfg) } catch { /* none */ }
    c.base = base
    c._pat = pat
    c._authed = true
    return c
  }

  test('savedPersonalToken is only a real pat_, and it stays off argv', () => {
    const c = new Client()
    c._pat = 'pat_abcdefghijklmnop'
    assert.equal(c.savedPersonalToken(), 'pat_abcdefghijklmnop')
    const built = buildAppSessionLogin('/cli.js', 'https://office.example', c.savedPersonalToken())
    assert.equal(built.args.includes('--token-stdin'), true)
    assert.equal(built.args.join(' ').includes('pat_abcdefghijklmnop'), false)
    c._pat = 'not-a-token'
    assert.equal(c.savedPersonalToken(), '')
    c._pat = ''
    assert.equal(c.savedPersonalToken(), '')
  })

  test('password login 403 sso_required is the SSO button; other failures are not', async () => {
    const cases: Array<{ status: number; body: unknown; raw?: string; code?: string; idp?: string | null }> = [
      { status: 403, body: { success: false, error_code: 'sso_required', error: 'Use Okta.', idp_name: 'Okta' }, code: 'sso_required', idp: 'Okta' },
      { status: 403, body: { success: false, error_code: 'sso_required', data: { idp_name: 'Azure AD' } }, code: 'sso_required', idp: 'Azure AD' },
      { status: 403, body: { success: false, error: 'Wrong password.' } },
      { status: 401, body: { error_code: 'sso_required', error: 'no' } },
      { status: 500, body: { error_code: 'sso_required' } },
      { status: 403, body: null, raw: '<html>sign in</html>' }
    ]
    for (const item of cases) {
      const o = await office((_req, res, path) => {
        if (path === '/api/csrf-token') return send(res, 200, {})
        if (path === '/api/auth/login') {
          if (item.raw != null) {
            res.writeHead(item.status, { 'Content-Type': 'text/html' })
            res.end(item.raw)
            return
          }
          return send(res, item.status, item.body)
        }
        send(res, 404, {})
      })
      servers.push(o)
      const c = client(o.base, '')
      c._authed = false
      const r = await c.login(o.base, 'ada@example.com', 'secret')
      assert.equal(r.ok, undefined, JSON.stringify(item))
      assert.equal(r.errorCode, item.code, JSON.stringify(item))
      if (item.idp !== undefined) assert.equal(r.idpName, item.idp)
      if (item.code) assert.match(r.error ?? '', /Okta|Azure AD|SSO/)
      else assert.equal(r.errorCode, undefined)
      assert.equal(c._authed, false)
      assert.equal(o.hits.some((h) => h.path === '/api/auth/me'), false)
    }
  })

  async function authed(getStatus: number, getBody: unknown, me?: { status: number; body?: unknown; raw?: string }): Promise<{ view: { state: string; message?: string }; c: ReturnType<typeof client>; o: Office }> {
    const o = await office((_req, res, path) => {
      if (path === '/api/account/cloud-agents') return send(res, getStatus, getBody)
      if (path === '/api/auth/me') {
        const plan = me ?? { status: 200, body: { success: true, data: { user: { id: 1 } } } }
        if (plan.raw != null) {
          res.writeHead(plan.status, { 'Content-Type': 'text/html' })
          res.end(plan.raw)
          return
        }
        return send(res, plan.status, plan.body ?? { message: 'nope' })
      }
      send(res, 404, {})
    })
    servers.push(o)
    const c = client(o.base, 'pat_abcdefghijklmnop')
    writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_abcdefghijklmnop' }), { mode: 0o600 })
    const view = await c.cloudAgents()
    return { view, c, o }
  }

  test('401 sso_reauth clears the saved token and does not call /me', async () => {
    const { view, c, o } = await authed(401, { error_code: 'sso_reauth' })
    assert.equal(view.state, 'signed-out')
    assert.equal(c._pat, '')
    assert.equal(c._authed, false)
    assert.equal(existsSync(c._cfg), false)
    assert.equal(o.hits.filter((h) => h.path === '/api/auth/me').length, 0)
    assert.equal(o.hits.filter((h) => h.path === '/api/account/cloud-agents').length, 1)
  })

  test('401 token_expired clears the saved token and does not call /me', async () => {
    const { view, c, o } = await authed(401, { error_code: 'token_expired', error: 'Token expired.' })
    assert.equal(view.state, 'signed-out')
    assert.equal(c._pat, '')
    assert.equal(existsSync(c._cfg), false)
    assert.equal(o.hits.some((h) => h.path === '/api/auth/me'), false)
  })

  test('a 5xx that mentions those codes keeps the token', async () => {
    for (const code of ['sso_reauth', 'token_expired'] as const) {
      const { view, c, o } = await authed(503, { error_code: code })
      assert.equal(view.state, 'error', code)
      assert.match(view.message ?? '', /503/)
      assert.doesNotMatch(view.message ?? '', /Session expired/)
      assert.equal(c._pat, 'pat_abcdefghijklmnop')
      assert.equal(c._authed, true)
      assert.equal(existsSync(c._cfg), true)
      assert.equal(o.hits.some((h) => h.path === '/api/auth/me'), false, code)
    }
  })

  test('an unparseable 401 plus a transient /me keeps the token', async () => {
    const o = await office((_req, res, path) => {
      if (path === '/api/account/cloud-agents') {
        res.writeHead(401, { 'Content-Type': 'text/html' })
        res.end('<html>sign in</html>')
        return
      }
      if (path === '/api/auth/me') {
        res.writeHead(503, { 'Content-Type': 'text/html' })
        res.end('<html>down</html>')
        return
      }
      send(res, 404, {})
    })
    servers.push(o)
    const c = client(o.base, 'pat_abcdefghijklmnop')
    writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_abcdefghijklmnop' }), { mode: 0o600 })
    const view = await c.cloudAgents()
    assert.equal(view.state, 'error')
    assert.match(view.message ?? '', /try again/)
    assert.doesNotMatch(view.message ?? '', new RegExp(SSO_BROWSER_SIGN_IN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.equal(c._pat, 'pat_abcdefghijklmnop')
    assert.equal(c._authed, true)
    assert.equal(existsSync(c._cfg), true)
    assert.equal(o.hits.filter((h) => h.path === '/api/auth/me').length, 1)
  })

  test('a 401 that arrives after a newer sign-in does not clear that sign-in', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let headers = false
    const o = await office((_req, res, path) => {
      if (path !== '/api/account/cloud-agents') return send(res, 404, {})
      res.writeHead(401, { 'Content-Type': 'application/json' })
      headers = true
      void gate.then(() => res.end(JSON.stringify({ error_code: 'sso_reauth' })))
    })
    servers.push(o)
    const c = client(o.base, 'pat_oldtoken1234')
    writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_oldtoken1234' }), { mode: 0o600 })
    const pending = c.cloudAgents()
    const deadline = Date.now() + 4000
    while (!headers && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
    assert.equal(headers, true)
    c._epoch += 1
    c._pat = 'pat_newtoken1234'
    c._authed = true
    writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_newtoken1234' }), { mode: 0o600 })
    release()
    const view = await pending
    assert.equal(view.state, 'signed-out')
    assert.equal(c._pat, 'pat_newtoken1234')
    assert.equal(c._authed, true)
    assert.equal(readFileSync(c._cfg, 'utf8').includes('pat_newtoken1234'), true)
    assert.equal(o.hits.some((h) => h.path === '/api/auth/me'), false)
  })

  test('a write 401 sso_reauth or token_expired clears the token and is not retried', async () => {
    for (const code of ['sso_reauth', 'token_expired'] as const) {
      const o = await office((_req, res, path) => {
        if (path === '/api/account/cloud-agents') return send(res, 401, { error_code: code })
        if (path === '/api/auth/me') return send(res, 200, { success: true, data: { user: { id: 1 } } })
        send(res, 404, {})
      })
      servers.push(o)
      const c = client(o.base, 'pat_abcdefghijklmnop')
      writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_abcdefghijklmnop' }), { mode: 0o600 })
      const result = await c.setCloudAgents({ remote_enabled: true, ephemeral_enabled: false })
      assert.match(result.error ?? '', /sign in again in your browser/, code)
      assert.equal(c._pat, '', code)
      assert.equal(existsSync(c._cfg), false, code)
      assert.equal(o.hits.filter((h) => h.method === 'PUT').length, 1, code)
      assert.equal(o.hits.some((h) => h.path === '/api/auth/me'), false, code)
    }
  })

  test('a write 500 or an unparseable write 401 does not drop the token on its own', async () => {
    const five = await office((_req, res, path) => {
      if (path === '/api/account/cloud-agents') return send(res, 500, { error_code: 'token_expired' })
      send(res, 404, {})
    })
    servers.push(five)
    const c5 = client(five.base, 'pat_abcdefghijklmnop')
    writeFileSync(c5._cfg, JSON.stringify({ pat: 'pat_abcdefghijklmnop' }), { mode: 0o600 })
    const saved = await c5.setCloudAgents({ remote_enabled: true, ephemeral_enabled: true })
    assert.match(saved.error ?? '', /500/)
    assert.equal(c5._pat, 'pat_abcdefghijklmnop')
    assert.equal(existsSync(c5._cfg), true)
    assert.equal(five.hits.some((h) => h.path === '/api/auth/me'), false)

    const o = await office((_req, res, path) => {
      if (path === '/api/account/cloud-agents') {
        res.writeHead(401, { 'Content-Type': 'text/html' })
        res.end('<html>')
        return
      }
      if (path === '/api/auth/me') {
        res.writeHead(503, { 'Content-Type': 'text/html' })
        res.end('<html>')
        return
      }
      send(res, 404, {})
    })
    servers.push(o)
    const c = client(o.base, 'pat_abcdefghijklmnop')
    writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_abcdefghijklmnop' }), { mode: 0o600 })
    const result = await c.setCloudAgents({ remote_enabled: false, ephemeral_enabled: false })
    assert.match(result.error ?? '', /try again/)
    assert.equal(c._pat, 'pat_abcdefghijklmnop')
    assert.equal(c._authed, true)
    assert.equal(existsSync(c._cfg), true)
    assert.equal(o.hits.filter((h) => h.method === 'PUT').length, 1)
    assert.equal(o.hits.filter((h) => h.path === '/api/auth/me').length, 1)
  })

  test('a cookie session 401 sso_reauth signs out in memory and keeps the cookie file', async () => {
    const o = await office((_req, res, path) => {
      if (path === '/api/account/cloud-agents') return send(res, 401, { error_code: 'sso_reauth' })
      send(res, 404, {})
    })
    servers.push(o)
    const c = client(o.base, '')
    c._pat = ''
    const jar = (c as unknown as { jar: { load: (rows: Array<[string, string]>) => void; has: (name: string) => boolean } }).jar
    jar.load([['remember_web_xxx', 'tok']])
    writeFileSync(c._cfg, JSON.stringify({ base: o.base, cookies: [['remember_web_xxx', 'tok']] }), { mode: 0o600 })
    const view = await c.cloudAgents()
    assert.equal(view.state, 'signed-out')
    assert.equal(c._authed, false)
    assert.equal(c._pat, '')
    assert.equal(existsSync(c._cfg), true)
    assert.equal(jar.has('remember_web_xxx'), true)
    assert.equal(o.hits.some((h) => h.path === '/api/auth/me'), false)
  })

  test('status says why the saved sign-in was refused, only while signed out', async () => {
    for (const [code, want] of [['sso_reauth', 'sso'], ['token_expired', 'token']] as const) {
      const o = await office((_req, res, path) => {
        if (path === '/api/account/cloud-agents') return send(res, 401, { error_code: code })
        send(res, 404, {})
      })
      servers.push(o)
      const c = client(o.base, 'pat_abcdefghijklmnop')
      writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_abcdefghijklmnop' }), { mode: 0o600 })
      await c.cloudAgents()
      assert.equal(c.status().renewal, want, code)
      c.logout()
      assert.equal(c.status().renewal, undefined, 'sign-out forgets it')
    }
  })

  test('a launch-time 401 sso_reauth on /me is reported by status', async () => {
    const o = await office((_req, res, path) => {
      if (path === '/api/auth/me') return send(res, 401, { error_code: 'sso_reauth' })
      send(res, 404, {})
    })
    servers.push(o)
    const c = client(o.base, '')
    c._pat = ''
    c._authed = false
    writeFileSync(c._cfg, JSON.stringify({ baseUrl: o.base, email: 'a@b.test', cookies: [['remember_web_xxx', 'tok']] }), { mode: 0o600 })
    assert.equal(await c.autoConnect(), false)
    assert.equal(c.status().renewal, 'sso')
  })

  test('a 401 sso_reauth on the retry after /me still clears the saved token', async () => {
    let gets = 0
    const o = await office((_req, res, path) => {
      if (path === '/api/account/cloud-agents') {
        gets += 1
        return send(res, 401, gets === 1 ? { error: 'Unauthenticated' } : { error_code: 'sso_reauth' })
      }
      if (path === '/api/auth/me') return send(res, 200, { success: true, data: { user: { id: 1 } } })
      send(res, 404, {})
    })
    servers.push(o)
    const c = client(o.base, 'pat_abcdefghijklmnop')
    writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_abcdefghijklmnop' }), { mode: 0o600 })
    const view = await c.cloudAgents()
    assert.equal(view.state, 'signed-out')
    assert.equal(c._pat, '')
    assert.equal(existsSync(c._cfg), false)
    assert.equal(o.hits.filter((h) => h.path === '/api/auth/me').length, 1)
    assert.equal(o.hits.filter((h) => h.path === '/api/account/cloud-agents').length, 2)
  })

  test('a write 401 token_expired on the retry after /me clears the token and is not healed again', async () => {
    let puts = 0
    const o = await office((_req, res, path) => {
      if (path === '/api/account/cloud-agents') {
        puts += 1
        return send(res, 401, puts === 1 ? { error: 'Unauthenticated' } : { error_code: 'token_expired' })
      }
      if (path === '/api/auth/me') return send(res, 200, { success: true, data: { user: { id: 1 } } })
      send(res, 404, {})
    })
    servers.push(o)
    const c = client(o.base, 'pat_abcdefghijklmnop')
    writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_abcdefghijklmnop' }), { mode: 0o600 })
    const result = await c.setCloudAgents({ remote_enabled: true, ephemeral_enabled: false })
    assert.match(result.error ?? '', /sign in again in your browser/)
    assert.equal(c._pat, '')
    assert.equal(existsSync(c._cfg), false)
    assert.equal(o.hits.filter((h) => h.method === 'PUT').length, 2)
    assert.equal(o.hits.filter((h) => h.path === '/api/auth/me').length, 1)
  })

  test('start 401 sso_reauth or token_expired clears the token and skips /me', async () => {
    for (const code of ['sso_reauth', 'token_expired'] as const) {
      const o = await office((_req, res, path) => {
        if (path === '/api/start/presets') return send(res, 401, { error_code: code })
        if (path === '/api/auth/me') return send(res, 200, { success: true, data: { user: { id: 1 } } })
        send(res, 404, {})
      })
      servers.push(o)
      const c = client(o.base, 'pat_abcdefghijklmnop')
      writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_abcdefghijklmnop' }), { mode: 0o600 })
      const result = await c.startExchange({ method: 'GET', path: '/api/start/presets' })
      assert.equal(result.ok, false, code)
      assert.match(result.message ?? '', /sign in again in your browser/, code)
      assert.equal(c._pat, '', code)
      assert.equal(existsSync(c._cfg), false, code)
      assert.equal(o.hits.some((h) => h.path === '/api/auth/me'), false, code)
      assert.equal(o.hits.filter((h) => h.path === '/api/start/presets').length, 1, code)
    }
  })

  test('a start 401 token_expired after /me still clears the saved token', async () => {
    let n = 0
    const o = await office((_req, res, path) => {
      if (path === '/api/start/presets') {
        n += 1
        return send(res, 401, n === 1 ? { error: 'Unauthenticated' } : { error_code: 'token_expired' })
      }
      if (path === '/api/auth/me') return send(res, 200, { success: true, data: { user: { id: 1 } } })
      send(res, 404, {})
    })
    servers.push(o)
    const c = client(o.base, 'pat_abcdefghijklmnop')
    writeFileSync(c._cfg, JSON.stringify({ pat: 'pat_abcdefghijklmnop' }), { mode: 0o600 })
    const result = await c.startExchange({ method: 'GET', path: '/api/start/presets' })
    assert.equal(result.ok, false)
    assert.match(result.message ?? '', /sign in again in your browser/)
    assert.equal(c._pat, '')
    assert.equal(existsSync(c._cfg), false)
    assert.equal(o.hits.filter((h) => h.path === '/api/auth/me').length, 1)
    assert.equal(o.hits.filter((h) => h.path === '/api/start/presets').length, 2)
  })
})

test("the app's sign-in only goes to the office that issued it", () => {
  const token = ['pat', 'abcdefghijklmnop'].join('_')
  const session = { token, base: 'https://office.example', memoryOnly: false, connected: true }
  const ok = appSessionLogin('/cli.js', 'https://office.example/', session)
  assert.deepEqual(ok.args, ['/cli.js', 'login', '--url=https://office.example', '--token-stdin', '--json'])
  assert.equal(ok.stdin, `${token}\n`)
  assert.equal(ok.args.join(' ').includes(token), false)
  // The dialog's URL is renderer input: another host, or plain http, never gets the token.
  assert.throws(() => appSessionLogin('/cli.js', 'https://evil.example', session), /signed in to office\.example/)
  assert.throws(() => appSessionLogin('/cli.js', 'http://office.example', session), /signed in to office\.example/)
  assert.throws(() => appSessionLogin('/cli.js', 'https://office.example.evil.example', session), /signed in to/)
  assert.throws(() => appSessionLogin('/cli.js', 'not a url', session), /Pixel Office URL/)
  assert.throws(() => appSessionLogin('/cli.js', 'http://office.example', { ...session, base: 'http://office.example' }), /secure/)
  const local = appSessionLogin('/cli.js', 'http://127.0.0.1:8000', { ...session, base: 'http://127.0.0.1:8000' })
  assert.equal(local.args[2], '--url=http://127.0.0.1:8000')
  // A memory-only token is not handed to a CLI that writes it to disk.
  assert.throws(() => appSessionLogin('/cli.js', 'https://office.example', { ...session, memoryOnly: true }), /memory only/)
  // A password (cookie) session has no token to pass, and says so.
  assert.throws(() => appSessionLogin('/cli.js', 'https://office.example', { ...session, token: '' }), /email and password/)
  assert.throws(() => appSessionLogin('/cli.js', 'https://office.example', { ...session, token: '', connected: false }), /no saved sign-in/)
})
