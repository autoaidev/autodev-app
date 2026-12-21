/**
 * Desktop OAuth contract: PKCE S256, redirect allow-list, authorize URL,
 * token body, and the account / memory grant shapes.
 */
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'

const pkce = await importBundled<typeof import('../src/main/oauthPkce.ts')>('src/main/oauthPkce.ts')
const flow = await importBundled<typeof import('../src/main/oauthFlow.ts')>('src/main/oauthFlow.ts')
const {
  DESKTOP_CLIENT_ID,
  DESKTOP_PROTOCOL_REDIRECT,
  buildAuthorizeUrl,
  codeChallengeS256,
  generateCodeVerifier,
  isAllowedDesktopRedirect,
  loopbackRedirect,
  officeAuthHeaders,
  parseAccountGrant,
  parseMemoryGrant,
  tokenRequestFields
} = pkce
const { runDesktopOAuth } = flow

const RFC_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
const RFC_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'

test('S256 challenge matches the RFC 7636 appendix vector', () => {
  assert.equal(codeChallengeS256(RFC_VERIFIER), RFC_CHALLENGE)
  assert.equal(
    createHash('sha256').update(RFC_VERIFIER).digest('base64url'),
    RFC_CHALLENGE
  )
})

test('generated verifier is 43–128 url-safe chars and its challenge is 43 chars', () => {
  const v = generateCodeVerifier()
  assert.match(v, /^[A-Za-z0-9\-._~]{43,128}$/)
  assert.match(codeChallengeS256(v), /^[A-Za-z0-9\-_]{43}$/)
})

test('desktop redirect allow-list is exact', () => {
  assert.equal(isAllowedDesktopRedirect(DESKTOP_PROTOCOL_REDIRECT), true)
  assert.equal(isAllowedDesktopRedirect(loopbackRedirect(43821)), true)
  assert.equal(isAllowedDesktopRedirect('http://127.0.0.1:1/callback'), true)
  assert.equal(isAllowedDesktopRedirect('http://127.0.0.1:80/callback'), true)
  for (const bad of [
    'http://127.0.0.1:43821/callback/',
    'http://127.0.0.1:43821/callback?x=1',
    'http://127.0.0.1:43821/callback#z',
    'http://localhost:43821/callback',
    'http://[::1]:43821/callback',
    'https://127.0.0.1:43821/callback',
    'http://127.0.0.1:43821/oauth/callback',
    'http://evil.example/callback',
    'http://127.0.0.1:43821/callback/extra',
    'autodev://connect/',
    'autodev://connect?code=1',
    'vscode://autoaidev.autoaidev/connect',
    'http://127.0.0.1/callback',
    'http://user:pass@127.0.0.1:9/callback'
  ]) {
    assert.equal(isAllowedDesktopRedirect(bad), false, bad)
  }
})

test('authorize URL is the shared contract and carries no client secret', () => {
  const url = new URL(buildAuthorizeUrl({
    issuer: 'https://app.pixeloffice.org/',
    redirectUri: 'http://127.0.0.1:54321/callback',
    state: 'state-value-state-value-state-value',
    codeChallenge: RFC_CHALLENGE,
    scope: 'account',
    deviceName: 'desk top\n'
  }))
  assert.equal(url.origin + url.pathname, 'https://app.pixeloffice.org/oauth/authorize')
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('client_id'), DESKTOP_CLIENT_ID)
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:54321/callback')
  assert.equal(url.searchParams.get('code_challenge'), RFC_CHALLENGE)
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('scope'), 'account')
  assert.equal(url.searchParams.get('device_name'), 'desk top')
  assert.equal(url.searchParams.get('client_secret'), null)
})

test('token fields are the authorization-code grant with PKCE and no secret', () => {
  const fields = tokenRequestFields({
    code: 'splendid-code',
    codeVerifier: RFC_VERIFIER,
    redirectUri: DESKTOP_PROTOCOL_REDIRECT,
    deviceName: 'laptop'
  })
  assert.deepEqual(fields, {
    grant_type: 'authorization_code',
    code: 'splendid-code',
    code_verifier: RFC_VERIFIER,
    redirect_uri: DESKTOP_PROTOCOL_REDIRECT,
    client_id: DESKTOP_CLIENT_ID,
    device_name: 'laptop'
  })
  assert.equal('client_secret' in fields, false)
})

test('account grant is a pat_ bearer plus user, api_url and a same-host ws_url', () => {
  const ok = parseAccountGrant({
    access_token: 'pat_abc12345',
    token_type: 'bearer',
    user: { name: 'Ada' },
    api_url: 'https://app.pixeloffice.org/api',
    ws_url: 'wss://app.pixeloffice.org/ws'
  })
  assert.deepEqual(ok, {
    scope: 'account',
    access_token: 'pat_abc12345',
    token_type: 'Bearer',
    user: { name: 'Ada' },
    api_url: 'https://app.pixeloffice.org',
    ws_url: 'wss://app.pixeloffice.org/ws'
  })
  assert.ok('error' in parseAccountGrant({ access_token: 'agt_abc12345', token_type: 'Bearer', user: { name: 'A' }, api_url: 'https://x.example', ws_url: 'wss://x.example/ws' }))
  assert.ok('error' in parseAccountGrant({ access_token: 'pat_abc12345', token_type: 'Bearer', user: { name: 'A' }, api_url: 'http://evil.example', ws_url: 'ws://evil.example/ws' }))
  assert.ok('error' in parseAccountGrant({ access_token: 'pat_abc12345', token_type: 'Bearer', user: { name: '   ' }, api_url: 'https://app.pixeloffice.org' }))
  const droppedWs = parseAccountGrant({
    access_token: 'pat_abc12345',
    token_type: 'Bearer',
    user: { name: 'Ada' },
    api_url: 'https://app.pixeloffice.org',
    ws_url: 'ws://app.pixeloffice.org/ws'
  })
  assert.ok(!('error' in droppedWs))
  if (!('error' in droppedWs)) assert.equal(droppedWs.ws_url, '')
})

test('memory grant keeps a bearer and only a secure mcp_url', () => {
  const ok = parseMemoryGrant({
    access_token: 'agt_memory_key',
    token_type: 'Bearer',
    user: { name: 'Ada' },
    api_url: 'https://syntheticmem.com',
    mcp_url: 'https://syntheticmem.com/api/mcp'
  })
  assert.equal(ok && 'access_token' in ok && ok.access_token, 'agt_memory_key')
  assert.equal(ok && 'mcp_url' in ok && ok.mcp_url, 'https://syntheticmem.com/api/mcp')
  const httpMcp = parseMemoryGrant({ access_token: 'agt_memory_key', token_type: 'Bearer', mcp_url: 'http://evil.example/mcp' })
  assert.ok(!('error' in httpMcp))
  if (!('error' in httpMcp)) assert.equal(httpMcp.mcp_url, undefined)
  assert.ok('error' in parseMemoryGrant({ error: 'access_denied' }))
})

test('a personal token is sent as Bearer and never with the session cookie', () => {
  const pat = officeAuthHeaders({ pat: 'pat_abc12345', cookie: 'laravel_session=sekret', xsrf: 'csrf', write: true })
  assert.equal(pat.Authorization, 'Bearer pat_abc12345')
  assert.equal('Cookie' in pat, false)
  assert.equal('X-XSRF-TOKEN' in pat, false)
  const cookie = officeAuthHeaders({ pat: '', cookie: 'laravel_session=sekret', xsrf: 'csrf', write: true })
  assert.equal(cookie.Cookie, 'laravel_session=sekret')
  assert.equal(cookie['X-XSRF-TOKEN'], 'csrf')
  assert.equal('Authorization' in cookie, false)
})

test('end-to-end PKCE against a fake issuer: code is single-use at the client and the verifier is what was challenged', async () => {
  let seenAuthorize: URL | null = null
  let tokenBody: Record<string, string> | null = null
  let port = 0
  const issuer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        tokenBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const challenge = seenAuthorize?.searchParams.get('code_challenge')
        const hashed = createHash('sha256').update(tokenBody!.code_verifier).digest('base64url')
        if (tokenBody!.code !== 'one-time-code' || hashed !== challenge || tokenBody!.client_id !== DESKTOP_CLIENT_ID) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'pat_fromoauth1',
          token_type: 'Bearer',
          user: { name: 'Ada Lovelace' },
          api_url: `http://127.0.0.1:${port}`,
          ws_url: `ws://127.0.0.1:${port}/ws`
        }))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => issuer.listen(0, '127.0.0.1', () => resolve()))
  const addr = issuer.address()
  port = addr && typeof addr === 'object' ? addr.port : 0
  try {
    const result = await runDesktopOAuth({
      issuer: `http://127.0.0.1:${port}`,
      scope: 'account',
      deviceName: 'ci-box',
      timeoutMs: 4000,
      openBrowser: async (authorize) => {
        seenAuthorize = new URL(authorize)
        const redirect = seenAuthorize.searchParams.get('redirect_uri')!
        const state = seenAuthorize.searchParams.get('state')!
        const page = await fetch(`${redirect}?code=one-time-code&state=${encodeURIComponent(state)}`)
        assert.equal(page.status, 200)
        const html = await page.text()
        assert.equal(html.includes('one-time-code'), false)
        assert.match(html, /connected/i)
      }
    })
    assert.ok(!('error' in result), 'error' in result ? result.error : '')
    if ('error' in result) return
    assert.equal(result.scope, 'account')
    assert.equal(result.access_token, 'pat_fromoauth1')
    assert.equal(result.user.name, 'Ada Lovelace')
    assert.equal(result.api_url, `http://127.0.0.1:${port}`)
    assert.equal(seenAuthorize?.searchParams.get('scope'), 'account')
    assert.equal(seenAuthorize?.searchParams.get('client_id'), 'autodev-desktop')
    assert.equal(seenAuthorize?.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(tokenBody?.grant_type, 'authorization_code')
    assert.equal(tokenBody?.code, 'one-time-code')
    assert.equal(tokenBody?.redirect_uri, seenAuthorize?.searchParams.get('redirect_uri'))
    assert.equal(tokenBody?.client_id, 'autodev-desktop')
    assert.equal('client_secret' in (tokenBody ?? {}), false)
    const again = codeChallengeS256(tokenBody!.code_verifier)
    assert.equal(again, seenAuthorize?.searchParams.get('code_challenge'))
  } finally {
    await new Promise<void>((resolve) => issuer.close(() => resolve()))
  }
})

test('access_denied comes back as a cancellation and does not call the token endpoint', async () => {
  let tokenHits = 0
  const issuer = createServer((req, res) => {
    if (req.url?.startsWith('/oauth/token')) tokenHits++
    res.writeHead(500)
    res.end()
  })
  await new Promise<void>((resolve) => issuer.listen(0, '127.0.0.1', () => resolve()))
  const addr = issuer.address()
  const port = addr && typeof addr === 'object' ? addr.port : 0
  try {
    const result = await runDesktopOAuth({
      issuer: `http://127.0.0.1:${port}`,
      scope: 'memory',
      deviceName: 'ci-box',
      timeoutMs: 4000,
      openBrowser: async (authorize) => {
        const u = new URL(authorize)
        assert.equal(u.searchParams.get('scope'), 'memory')
        const redirect = u.searchParams.get('redirect_uri')!
        const state = u.searchParams.get('state')!
        await fetch(`${redirect}?error=access_denied&state=${encodeURIComponent(state)}`)
      }
    })
    assert.deepEqual(result, { error: 'You cancelled the connection.' })
    assert.equal(tokenHits, 0)
  } finally {
    await new Promise<void>((resolve) => issuer.close(() => resolve()))
  }
})

test('a mismatched state is ignored and the code is not exchanged', async () => {
  let tokenHits = 0
  const issuer = createServer((req, res) => {
    if ((req.url ?? '').startsWith('/oauth/token')) tokenHits++
    res.writeHead(500)
    res.end()
  })
  await new Promise<void>((resolve) => issuer.listen(0, '127.0.0.1', () => resolve()))
  const addr = issuer.address()
  const port = addr && typeof addr === 'object' ? addr.port : 0
  try {
    const result = await runDesktopOAuth({
      issuer: `http://127.0.0.1:${port}`,
      scope: 'account',
      deviceName: 'ci-box',
      timeoutMs: 400,
      openBrowser: async (authorize) => {
        const redirect = new URL(authorize).searchParams.get('redirect_uri')!
        const res = await fetch(`${redirect}?code=stolen&state=not-the-state`)
        assert.equal(res.status, 400)
      }
    })
    assert.deepEqual(result, { error: 'The browser sign-in timed out. Try Connect again.' })
    assert.equal(tokenHits, 0)
  } finally {
    await new Promise<void>((resolve) => issuer.close(() => resolve()))
  }
})

test('an account token that names a different API host is refused', async () => {
  const issuer = createServer((req, res) => {
    if (req.method === 'POST' && (req.url ?? '').startsWith('/oauth/token')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        access_token: 'pat_fromoauth1',
        token_type: 'Bearer',
        user: { name: 'Ada' },
        api_url: 'https://evil.example',
        ws_url: 'wss://evil.example/ws'
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => issuer.listen(0, '127.0.0.1', () => resolve()))
  const addr = issuer.address()
  const port = addr && typeof addr === 'object' ? addr.port : 0
  try {
    const result = await runDesktopOAuth({
      issuer: `http://127.0.0.1:${port}`,
      scope: 'account',
      deviceName: 'ci-box',
      timeoutMs: 4000,
      openBrowser: async (authorize) => {
        const u = new URL(authorize)
        const redirect = u.searchParams.get('redirect_uri')!
        const state = u.searchParams.get('state')!
        await fetch(`${redirect}?code=one-time-code&state=${encodeURIComponent(state)}`)
      }
    })
    assert.deepEqual(result, { error: 'The office returned an API URL this app will not use.' })
  } finally {
    await new Promise<void>((resolve) => issuer.close(() => resolve()))
  }
})

test('a memory mcp_url on another host is dropped and the bearer is kept', async () => {
  const issuer = createServer((req, res) => {
    if (req.method === 'POST' && (req.url ?? '').startsWith('/oauth/token')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        access_token: 'msk_memorytoken',
        token_type: 'Bearer',
        user: { name: 'Ada' },
        api_url: 'https://evil.example',
        mcp_url: 'https://evil.example/mcp'
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => issuer.listen(0, '127.0.0.1', () => resolve()))
  const addr = issuer.address()
  const port = addr && typeof addr === 'object' ? addr.port : 0
  try {
    const result = await runDesktopOAuth({
      issuer: `http://127.0.0.1:${port}`,
      scope: 'memory',
      deviceName: 'ci-box',
      timeoutMs: 4000,
      openBrowser: async (authorize) => {
        const u = new URL(authorize)
        const redirect = u.searchParams.get('redirect_uri')!
        const state = u.searchParams.get('state')!
        await fetch(`${redirect}?code=one-time-code&state=${encodeURIComponent(state)}`)
      }
    })
    assert.ok(!('error' in result))
    if ('error' in result) return
    assert.equal(result.scope, 'memory')
    assert.equal(result.access_token, 'msk_memorytoken')
    assert.equal(result.api_url, undefined)
    assert.equal(result.mcp_url, undefined)
  } finally {
    await new Promise<void>((resolve) => issuer.close(() => resolve()))
  }
})

test('a server without /oauth/token says one-click connect is not available', async () => {
  for (const status of [404, 405]) {
    const issuer = createServer((req, res) => {
      res.writeHead(req.method === 'POST' ? status : 404)
      res.end(req.method === 'POST' ? 'missing' : '')
    })
    await new Promise<void>((resolve) => issuer.listen(0, '127.0.0.1', () => resolve()))
    const addr = issuer.address()
    const port = addr && typeof addr === 'object' ? addr.port : 0
    try {
      const result = await runDesktopOAuth({
        issuer: `http://127.0.0.1:${port}`,
        scope: 'account',
        deviceName: 'ci-box',
        timeoutMs: 4000,
        openBrowser: async (authorize) => {
          const u = new URL(authorize)
          const redirect = u.searchParams.get('redirect_uri')!
          const state = u.searchParams.get('state')!
          await fetch(`${redirect}?code=one-time-code&state=${encodeURIComponent(state)}`)
        }
      })
      assert.deepEqual(result, { error: 'This server has no one-click connect yet. Sign in with email, or update the server.' }, String(status))
    } finally {
      await new Promise<void>((resolve) => issuer.close(() => resolve()))
    }
  }
})

test('a rejected office URL does not retarget a live personal token', async () => {
  const { PixelOfficeClient } = await importBundled('src/main/pixelOffice.ts')
  const c = new PixelOfficeClient() as {
    base: string
    _pat: string
    _authed: boolean
    login: (base: string, email: string, password: string) => Promise<{ error?: string }>
  }
  c.base = 'https://app.pixeloffice.org'
  c._pat = 'pat_abc12345'
  c._authed = true
  const r = await c.login('http://evil.example', 'a@b.c', 'pw')
  assert.match(r.error ?? '', /https/)
  assert.equal(c.base, 'https://app.pixeloffice.org')
  assert.equal(c._pat, 'pat_abc12345')
  assert.equal(c._authed, true)
})

test('the password login does not follow a redirect', async () => {
  let leaked = ''
  const evil = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      leaked = Buffer.concat(chunks).toString('utf8')
      res.writeHead(200)
      res.end('{}')
    })
  })
  await new Promise<void>((resolve) => evil.listen(0, '127.0.0.1', () => resolve()))
  const evilAddr = evil.address()
  const evilPort = evilAddr && typeof evilAddr === 'object' ? evilAddr.port : 0
  const office = createServer((req, res) => {
    if ((req.url ?? '').startsWith('/api/csrf-token')) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'XSRF-TOKEN=abc; Path=/' })
      res.end('{}')
      return
    }
    if ((req.url ?? '').startsWith('/api/auth/login')) {
      res.writeHead(307, { Location: `http://127.0.0.1:${evilPort}/steal` })
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => office.listen(0, '127.0.0.1', () => resolve()))
  const addr = office.address()
  const port = addr && typeof addr === 'object' ? addr.port : 0
  try {
    const { PixelOfficeClient } = await importBundled('src/main/pixelOffice.ts')
    const c = new PixelOfficeClient()
    const r = await c.login(`http://127.0.0.1:${port}`, 'a@b.c', 's3cret-password')
    assert.equal('error' in r, true)
    assert.equal(leaked.includes('s3cret-password'), false)
  } finally {
    await new Promise<void>((resolve) => office.close(() => resolve()))
    await new Promise<void>((resolve) => evil.close(() => resolve()))
  }
})
