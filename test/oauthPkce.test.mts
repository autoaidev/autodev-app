/**
 * Desktop OAuth contract: PKCE S256, redirect allow-list, authorize URL,
 * token body, and the account / memory grant shapes.
 */
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'

const pkce = await importBundled<typeof import('../src/main/oauthPkce.ts')>('src/main/oauthPkce.ts')
const flow = await importBundled<typeof import('../src/main/oauthFlow.ts')>('src/main/oauthFlow.ts')
const {
  DESKTOP_CLIENT_ID,
  DESKTOP_PROTOCOL_REDIRECT,
  buildAuthorizeUrl,
  buildSocialRedirectUrl,
  codeChallengeS256,
  generateCodeVerifier,
  isAllowedDesktopRedirect,
  isBrowserSignInUrl,
  loopbackRedirect,
  SOCIAL_NEXT_MAX_BYTES,
  officeAuthHeaders,
  parseAccountGrant,
  parseMemoryGrant,
  tokenRequestFields
} = pkce
const { runDesktopOAuth, cancelDesktopOAuth, oauthInFlight, OAUTH_BROWSER_TIMEOUT_MS } = flow
const revokeMod = await importBundled<typeof import('../src/main/oauthRevoke.ts')>('src/main/oauthRevoke.ts')
const memMod = await importBundled<typeof import('../src/main/syntheticMemConnect.ts')>('src/main/syntheticMemConnect.ts')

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

test('social redirect wraps the same authorize URL and allow-lists the provider', () => {
  const authorize = buildAuthorizeUrl({
    issuer: 'https://app.pixeloffice.org/',
    redirectUri: 'http://127.0.0.1:54321/callback',
    state: 'state-value-state-value-state-value',
    codeChallenge: RFC_CHALLENGE,
    scope: 'account',
    deviceName: 'desk'
  })
  const authorizeUrl = new URL(authorize)
  const next = authorizeUrl.pathname + authorizeUrl.search
  for (const via of ['google', 'github'] as const) {
    const social = new URL(buildSocialRedirectUrl(authorize, via))
    assert.equal(social.origin, 'https://app.pixeloffice.org')
    assert.equal(social.pathname, `/auth/${via}/redirect`)
    assert.deepEqual([...social.searchParams.keys()], ['next'])
    assert.equal(social.searchParams.get('next'), next)
    assert.equal(social.href.includes('code_verifier'), false)
    assert.equal(isBrowserSignInUrl(social.href), true)
    const inner = new URL(social.searchParams.get('next')!, social.origin)
    assert.equal(inner.searchParams.get('state'), 'state-value-state-value-state-value')
    assert.equal(inner.searchParams.get('code_challenge'), RFC_CHALLENGE)
    assert.equal(inner.searchParams.get('redirect_uri'), 'http://127.0.0.1:54321/callback')
    assert.equal(inner.searchParams.get('client_id'), DESKTOP_CLIENT_ID)
  }
  const loop = buildSocialRedirectUrl('http://127.0.0.1:8787/oauth/authorize?a=1', 'github')
  assert.equal(new URL(loop).origin, 'http://127.0.0.1:8787')
  assert.equal(new URL(loop).pathname, '/auth/github/redirect')
  assert.equal(isBrowserSignInUrl(loop), true)
  for (const bad of ['facebook', 'Google', 'google ', '', 'google/../../evil', '../google']) {
    assert.throws(() => buildSocialRedirectUrl(authorize, bad as 'google'), /not available/)
  }
  assert.throws(() => buildSocialRedirectUrl('https://user:pass@app.pixeloffice.org/oauth/authorize?a=1', 'google'))
  assert.throws(() => buildSocialRedirectUrl('http://evil.example/oauth/authorize?a=1', 'google'))
  assert.throws(() => buildSocialRedirectUrl('https://app.pixeloffice.org/login', 'google'))
  assert.throws(() => buildSocialRedirectUrl('https://app.pixeloffice.org/oauth/authorize/extra?a=1', 'google'))
  const prefix = '/oauth/authorize?'
  const exact = `https://app.pixeloffice.org${prefix}${'a'.repeat(SOCIAL_NEXT_MAX_BYTES - prefix.length)}`
  assert.equal(prefix.length + (SOCIAL_NEXT_MAX_BYTES - prefix.length), SOCIAL_NEXT_MAX_BYTES)
  assert.doesNotThrow(() => buildSocialRedirectUrl(exact, 'google'))
  assert.throws(() => buildSocialRedirectUrl(exact + 'b', 'google'), /too long/)
})

test('the browser sign-in guard is https, or http only on 127.0.0.1', () => {
  assert.equal(isBrowserSignInUrl('https://app.pixeloffice.org/auth/google/redirect?next=%2Foauth%2Fauthorize'), true)
  assert.equal(isBrowserSignInUrl('http://127.0.0.1:54321/auth/github/redirect?next=%2F'), true)
  assert.equal(isBrowserSignInUrl('http://127.0.0.1/oauth/authorize'), true)
  for (const bad of [
    'http://localhost:54321/auth/google/redirect',
    'http://[::1]:54321/auth/google/redirect',
    'http://evil.example/auth/google/redirect',
    'http://127.0.0.1.evil.example/auth/google/redirect',
    'https://user:pass@app.pixeloffice.org/auth/google/redirect',
    'file:///etc/passwd',
    'autodev://connect',
    'not a url'
  ]) {
    assert.equal(isBrowserSignInUrl(bad), false, bad)
  }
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

test('memory grant reads agent id and name and only a secure mcp_url', () => {
  const ok = parseMemoryGrant({
    access_token: 'agt_memory_key',
    token_type: 'Bearer',
    agent: { id: 42, name: 'Ada' },
    user: { name: 'Not the label' },
    api_url: 'https://syntheticmem.com',
    mcp_url: 'https://syntheticmem.com/api/mcp'
  })
  assert.equal(ok && 'access_token' in ok && ok.access_token, 'agt_memory_key')
  assert.equal(ok && 'mcp_url' in ok && ok.mcp_url, 'https://syntheticmem.com/api/mcp')
  if ('error' in ok) assert.fail(ok.error)
  else assert.deepEqual(ok.agent, { id: '42', name: 'Ada' })
  const unnamed = parseMemoryGrant({ access_token: 'agt_memory_key', token_type: 'Bearer', agent: { id: 'x', name: '   ' } })
  if ('error' in unnamed) assert.fail('a missing agent name is not a failed grant')
  else assert.equal(unnamed.agent, undefined)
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
        assert.match(html, /Return to AutoDev to finish connecting/)
        assert.equal(/is connected/i.test(html), false)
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

test('google sign-in opens the social redirect and still finishes on the loopback', async () => {
  let seen: URL | null = null
  let tokenBody: Record<string, string> | null = null
  let port = 0
  const issuer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/auth/google/redirect') {
      res.writeHead(302, { Location: 'https://accounts.google.com/o/oauth2/v2/auth' })
      res.end()
      return
    }
    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        tokenBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const challenge = seen?.searchParams.get('code_challenge')
        const hashed = createHash('sha256').update(tokenBody!.code_verifier).digest('base64url')
        if (tokenBody!.code !== 'one-time-code' || hashed !== challenge || tokenBody!.client_id !== DESKTOP_CLIENT_ID) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'pat_fromgoogle1',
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
      via: 'google',
      openBrowser: async (opened) => {
        const social = new URL(opened)
        assert.equal(social.origin, `http://127.0.0.1:${port}`)
        assert.equal(social.pathname, '/auth/google/redirect')
        assert.equal(isBrowserSignInUrl(opened), true)
        const next = social.searchParams.get('next')
        assert.ok(next?.startsWith('/oauth/authorize?'))
        seen = new URL(next!, social.origin)
        assert.equal(seen.searchParams.get('client_id'), 'autodev-desktop')
        assert.equal(seen.searchParams.get('scope'), 'account')
        assert.equal(opened.includes('code_verifier'), false)
        const redirect = seen.searchParams.get('redirect_uri')!
        const state = seen.searchParams.get('state')!
        const page = await fetch(`${redirect}?code=one-time-code&state=${encodeURIComponent(state)}`)
        assert.equal(page.status, 200)
      }
    })
    assert.ok(!('error' in result), 'error' in result ? result.error : '')
    if ('error' in result) return
    assert.equal(result.access_token, 'pat_fromgoogle1')
    assert.equal(tokenBody?.code, 'one-time-code')
    const again = codeChallengeS256(tokenBody!.code_verifier)
    assert.equal(again, seen?.searchParams.get('code_challenge'))
    assert.equal(oauthInFlight(), false)
  } finally {
    await new Promise<void>((resolve) => issuer.close(() => resolve()))
  }
})

test('a 404 from the provider redirect does not open the browser', async () => {
  for (const via of ['google', 'github'] as const) {
    let opened = false
    const issuer = createServer((_req, res) => {
      res.writeHead(404)
      res.end('missing')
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
        via,
        openBrowser: () => { opened = true }
      })
      assert.equal(opened, false, via)
      const name = via === 'google' ? 'Google' : 'GitHub'
      assert.deepEqual(result, {
        error: `${name} sign-in is not available on this server. Use Sign in with your browser.`
      })
      assert.equal(oauthInFlight(), false)
    } finally {
      await new Promise<void>((resolve) => issuer.close(() => resolve()))
    }
  }
})

test('cancel during the provider check does not open the browser', async () => {
  let opened = false
  const issuer = createServer((_req, res) => {
    const timer = setTimeout(() => {
      try { res.writeHead(404); res.end('missing') } catch { /* client already gone */ }
    }, 8_000)
    res.on('close', () => clearTimeout(timer))
  })
  await new Promise<void>((resolve) => issuer.listen(0, '127.0.0.1', () => resolve()))
  const addr = issuer.address()
  const port = addr && typeof addr === 'object' ? addr.port : 0
  const started = Date.now()
  try {
    const pending = runDesktopOAuth({
      issuer: `http://127.0.0.1:${port}`,
      scope: 'account',
      deviceName: 'ci-box',
      timeoutMs: 4000,
      via: 'google',
      openBrowser: () => { opened = true }
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(cancelDesktopOAuth(), true)
    const result = await pending
    assert.equal(opened, false)
    assert.deepEqual(result, { error: 'The browser sign-in was cancelled.' })
    assert.ok(Date.now() - started < 2000, `cancel took ${Date.now() - started}ms`)
    assert.equal(oauthInFlight(), false)
  } finally {
    await new Promise<void>((resolve) => issuer.close(() => resolve()))
  }
})

test('a google sign-in that times out names Continue with Google', async () => {
  const issuer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/auth/google/redirect') {
      res.writeHead(302, { Location: 'https://accounts.google.com/o/oauth2/v2/auth' })
      res.end()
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
      timeoutMs: 250,
      via: 'google',
      openBrowser: () => { /* the user never comes back */ }
    })
    assert.deepEqual(result, { error: 'The browser sign-in timed out. Try Continue with Google again.' })
    assert.equal(oauthInFlight(), false)
  } finally {
    await new Promise<void>((resolve) => issuer.close(() => resolve()))
  }
})

test('a provider that is not google or github is refused before the browser opens', async () => {
  for (const via of ['facebook', 'Google', 'google ', '', 'google/../../x']) {
    let opened = false
    const result = await runDesktopOAuth({
      issuer: 'https://app.pixeloffice.org',
      scope: 'account',
      deviceName: 'ci-box',
      via,
      openBrowser: () => { opened = true }
    })
    assert.equal(opened, false, via)
    assert.deepEqual(result, { error: 'That sign-in provider is not available.' })
    assert.equal(oauthInFlight(), false)
  }
  const memory = await runDesktopOAuth({
    issuer: 'https://syntheticmem.com',
    scope: 'memory',
    deviceName: 'ci-box',
    via: 'google',
    openBrowser: () => { throw new Error('browser should not open') }
  })
  assert.deepEqual(memory, { error: 'That sign-in provider is not available.' })
  assert.equal(oauthInFlight(), false)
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
    assert.deepEqual(result, { error: 'The browser sign-in timed out. Try Sign in with your browser again.' })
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
        agent: { id: 'mem-1', name: 'Ada' },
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
    assert.deepEqual(result.agent, { id: 'mem-1', name: 'Ada' })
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

function listen(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve(addr && typeof addr === 'object' ? addr.port : 0)
    })
  })
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

/** Drive the loopback the way the system browser would, then stop. */
async function finishBrowser(authorize: string, query: string): Promise<void> {
  const u = new URL(authorize)
  const redirect = u.searchParams.get('redirect_uri')!
  const state = u.searchParams.get('state')!
  const joiner = query.includes('?') ? '&' : '?'
  await fetch(`${redirect}${query}${joiner}state=${encodeURIComponent(state)}`)
}

test('a browser sign-in waits at most five minutes and cancel does not start another', async () => {
  assert.equal(OAUTH_BROWSER_TIMEOUT_MS, 5 * 60 * 1000)
  let opened = 0
  const resultP = runDesktopOAuth({
    issuer: 'http://127.0.0.1:9',
    scope: 'account',
    deviceName: 'ci-box',
    timeoutMs: 4000,
    openBrowser: () => { opened++ }
  })
  assert.equal(oauthInFlight(), true)
  const second = await runDesktopOAuth({
    issuer: 'http://127.0.0.1:9',
    scope: 'account',
    deviceName: 'ci-box',
    openBrowser: () => { opened++ }
  })
  assert.deepEqual(second, { error: 'A browser sign-in is already open.' })
  assert.equal(opened <= 1, true)
  assert.equal(cancelDesktopOAuth(), true)
  assert.deepEqual(await resultP, { error: 'The browser sign-in was cancelled.' })
  assert.equal(oauthInFlight(), false)
  assert.equal(cancelDesktopOAuth(), false)
})

test('cancelling during the token POST is a cancellation, not a hung sign-in', async () => {
  let tokenHits = 0
  const issuer = createServer((req, res) => {
    if (req.method === 'POST' && (req.url ?? '').startsWith('/oauth/token')) {
      tokenHits++
      return // hang until the client aborts
    }
    res.writeHead(404)
    res.end()
  })
  const port = await listen(issuer)
  try {
    const resultP = runDesktopOAuth({
      issuer: `http://127.0.0.1:${port}`,
      scope: 'account',
      deviceName: 'ci-box',
      timeoutMs: 4000,
      openBrowser: (authorize) => finishBrowser(authorize, '?code=one-time-code')
    })
    await new Promise<void>((resolve, reject) => {
      issuer.on('request', (req) => {
        if (req.method === 'POST' && (req.url ?? '').startsWith('/oauth/token')) resolve()
      })
      setTimeout(() => reject(new Error('token endpoint was not called')), 4000)
    })
    assert.equal(cancelDesktopOAuth(), true)
    assert.deepEqual(await resultP, { error: 'The browser sign-in was cancelled.' })
    assert.equal(tokenHits, 1)
  } finally {
    await closeServer(issuer)
  }
})

test('revoke posts the token and the desktop client id, and unknown tokens still succeed', async () => {
  const { revokeOAuthToken } = revokeMod
  assert.deepEqual(await revokeOAuthToken('http://evil.example', 'pat_fromoauth1'), {
    error: 'Server URL must use https:// (http is only allowed for localhost).'
  })
  assert.deepEqual(await revokeOAuthToken('https://syntheticmem.com', 'pat bad'), {
    error: 'Refusing to revoke a malformed token.'
  })
  let body: unknown = null
  const issuer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (url.pathname === '/oauth/revoke' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{}')
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  const port = await listen(issuer)
  try {
    const ok = await revokeOAuthToken(`http://127.0.0.1:${port}`, 'pat_fromoauth1')
    assert.deepEqual(ok, { ok: true })
    assert.deepEqual(body, { token: 'pat_fromoauth1', client_id: 'autodev-desktop' })
  } finally {
    await closeServer(issuer)
  }
  const missing = createServer((req, res) => {
    res.writeHead(req.method === 'POST' ? 404 : 405)
    res.end()
  })
  const missingPort = await listen(missing)
  try {
    const r = await revokeOAuthToken(`http://127.0.0.1:${missingPort}`, 'agt_memorykey1')
    assert.deepEqual(r, { error: 'This server has no token revoke yet.' })
  } finally {
    await closeServer(missing)
  }
})

test('a personal token is not written in plaintext when the keychain cannot seal it', async () => {
  const { PixelOfficeClient, PAT_MEMORY_ONLY_NOTICE } = await importBundled<typeof import('../src/main/pixelOffice.ts')>('src/main/pixelOffice.ts')
  let revokeBody: unknown = null
  const issuer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/api/auth/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { user: { email: 'ada@example.com', name: 'Ada Lovelace' } } }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/oauth/revoke') {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        revokeBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{}')
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  const port = await listen(issuer)
  const origin = `http://127.0.0.1:${port}`
  try {
    const c = new PixelOfficeClient() as {
      _cfg: string
      _pat: string
      _patMemoryOnly: boolean
      adoptAccountToken: (g: { scope: 'account'; access_token: string; token_type: 'Bearer'; user: { name: string }; api_url: string; ws_url: string }) => Promise<{ ok: true; notice?: string } | { error: string }>
      revokePersonalToken: () => Promise<string | null>
      status: () => { notice?: string; connected: boolean }
      autoConnect: () => Promise<boolean>
    }
    const adopted = await c.adoptAccountToken({
      scope: 'account',
      access_token: 'pat_fromoauth1',
      token_type: 'Bearer',
      user: { name: 'Ada Lovelace' },
      api_url: origin,
      ws_url: `ws://127.0.0.1:${port}/ws`
    })
    assert.deepEqual(adopted, { ok: true, user: { email: 'ada@example.com', name: 'Ada Lovelace' }, notice: PAT_MEMORY_ONLY_NOTICE })
    assert.equal(c._pat, 'pat_fromoauth1')
    assert.equal(c._patMemoryOnly, true)
    assert.equal(existsSync(c._cfg), false)
    assert.equal(c.status().notice, PAT_MEMORY_ONLY_NOTICE)
    assert.equal(await c.revokePersonalToken(), null)
    assert.deepEqual(revokeBody, { token: 'pat_fromoauth1', client_id: DESKTOP_CLIENT_ID })

    // A legacy plaintext pat_ is loaded once, then deleted. It is not re-sealed
    // when this machine has no keychain.
    writeFileSync(c._cfg, JSON.stringify({
      baseUrl: origin,
      email: 'ada@example.com',
      pat: 'pat_legacypat1',
      userName: 'Ada',
      cookies: []
    }), { mode: 0o600 })
    c._pat = ''
    c._patMemoryOnly = false
    assert.equal(await c.autoConnect(), true)
    assert.equal(c._pat, 'pat_legacypat1')
    assert.equal(c._patMemoryOnly, true)
    assert.equal(existsSync(c._cfg), false)
    const disk = existsSync(c._cfg) ? readFileSync(c._cfg, 'utf8') : ''
    assert.equal(disk.includes('pat_legacypat1'), false)
  } finally {
    await closeServer(issuer)
  }
})

test('a personal token is not connected when /api/auth/me has no user', async () => {
  const { PixelOfficeClient, authMeHasUser } = await importBundled<typeof import('../src/main/pixelOffice.ts')>('src/main/pixelOffice.ts')
  assert.equal(authMeHasUser({ success: true, data: { user: null } }), false)
  assert.equal(authMeHasUser({ success: true, data: {} }), false)
  assert.equal(authMeHasUser({ success: true }), false)
  assert.equal(authMeHasUser(null), false)
  assert.equal(authMeHasUser({ success: true, data: { user: { email: 'ada@example.com' } } }), true)
  assert.equal(authMeHasUser({ success: true, user: null }), false)
  assert.equal(authMeHasUser({ success: true, user: { email: 'ada@example.com' } }), true)

  const issuer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/api/auth/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { user: null } }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  const port = await listen(issuer)
  const origin = `http://127.0.0.1:${port}`
  try {
    const c = new PixelOfficeClient() as {
      _cfg: string
      _pat: string
      _authed: boolean
      base: string
      adoptAccountToken: (g: { scope: 'account'; access_token: string; token_type: 'Bearer'; user: { name: string }; api_url: string; ws_url: string }) => Promise<{ ok: true } | { error: string }>
      autoConnect: () => Promise<boolean>
      reauth: () => Promise<boolean>
      status: () => { connected: boolean }
    }
    const adopted = await c.adoptAccountToken({
      scope: 'account',
      access_token: 'pat_revoked01',
      token_type: 'Bearer',
      user: { name: 'Ada' },
      api_url: origin,
      ws_url: `ws://127.0.0.1:${port}/ws`
    })
    assert.equal('error' in adopted, true)
    if ('error' in adopted) assert.equal(adopted.error.includes('pat_revoked01'), false)
    assert.equal(c._pat, '')
    assert.equal(c._authed, false)
    assert.equal(c.status().connected, false)
    assert.equal(existsSync(c._cfg), false)

    writeFileSync(c._cfg, JSON.stringify({
      baseUrl: origin,
      email: 'ada@example.com',
      pat: 'pat_revoked01',
      cookies: []
    }), { mode: 0o600 })
    assert.equal(await c.autoConnect(), false)
    assert.equal(c._pat, '')
    assert.equal(c._authed, false)
    assert.equal(c.status().connected, false)
    assert.equal(existsSync(c._cfg), false)

    writeFileSync(c._cfg, JSON.stringify({
      baseUrl: origin,
      email: 'ada@example.com',
      pat: 'pat_revoked01',
      cookies: []
    }), { mode: 0o600 })
    c._pat = 'pat_revoked01'
    c.base = origin
    c._authed = true
    assert.equal(await c.reauth(), false)
    assert.equal(c._pat, '')
    assert.equal(c._authed, false)
    assert.equal(c.status().connected, false)
    assert.equal(existsSync(c._cfg), false)
  } finally {
    await closeServer(issuer)
  }
})

test('sign-out asks the office to revoke before the local personal token is cleared', () => {
  const src = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  const handler = src.slice(src.indexOf("ipcMain.handle('office:logout'"))
  const revokeAt = handler.indexOf('office.revokePersonalToken')
  const logoutAt = handler.indexOf('office.logout(')
  assert.ok(revokeAt >= 0 && logoutAt > revokeAt)
  assert.match(handler, /Signed out here, but the server did not revoke the personal token/)
})

test('SyntheticMem connect stays in the main process and Remove revokes the memory key', async () => {
  const { connectSyntheticMem, removeSyntheticMem, peekMemoryGrant, memoryStoreLeaks } = memMod
  const TOKEN = 'agt_memorykey1'
  const order: string[] = []
  let revokeBody: unknown = null
  const issuer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        access_token: TOKEN,
        token_type: 'Bearer',
        agent: { id: 'mem-9', name: 'Ada' },
        mcp_url: `http://127.0.0.1:${port}/api/mcp`
      }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/oauth/revoke') {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        order.push('revoke')
        revokeBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{}')
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  let port = 0
  port = await listen(issuer)
  const agentPath = join(tmpdir(), `sm-oauth-${port}`)
  mkdirSync(agentPath, { recursive: true })
  try {
    const calls: Array<{ op: string; header?: string }> = []
    const connected = await connectSyntheticMem({
      issuer: `http://127.0.0.1:${port}`,
      agentPath,
      deviceName: 'ci-box',
      openBrowser: (authorize) => finishBrowser(authorize, '?code=one-time-code'),
      mcpCatalog: async () => ({ servers: [{ id: 'syntheticmem', server: { url: `http://127.0.0.1:${port}/api/mcp` } }] }),
      mcpApply: async (opts) => {
        calls.push({ op: opts.op, header: opts.server?.headers?.Authorization })
        if (opts.op === 'add' && opts.server) {
          writeFileSync(join(agentPath, '.mcp.json'), JSON.stringify({
            mcpServers: { syntheticmem: opts.server }
          }), { mode: 0o600 })
        }
        order.push(opts.op)
        return { ok: true as const, stdout: '' }
      }
    })
    assert.deepEqual(connected, { ok: true, agentName: 'Ada' })
    assert.equal('access_token' in connected, false)
    assert.equal(calls[0]?.header, `Bearer ${TOKEN}`)
    assert.equal(memoryStoreLeaks(TOKEN), false)
    const grant = peekMemoryGrant(agentPath)
    assert.equal(grant?.token, TOKEN)
    assert.equal(grant?.agentName, 'Ada')
    // Restart with no keychain: the store file has no bearer, so Remove reads .mcp.json.
    if (grant) grant.token = ''
    const removed = await removeSyntheticMem(agentPath, async (opts) => {
      order.push(opts.op)
      return { ok: true as const, stdout: '' }
    })
    assert.deepEqual(removed, { ok: true })
    assert.deepEqual(revokeBody, { token: TOKEN, client_id: 'autodev-desktop' })
    assert.deepEqual(order, ['add', 'revoke', 'remove'])
    assert.equal(peekMemoryGrant(agentPath), null)
    const mode = statSync(join(agentPath, '.mcp.json')).mode & 0o777
    assert.equal(mode, 0o600)
    const gi = readFileSync(join(agentPath, '.gitignore'), 'utf8')
    assert.equal(gi.includes(TOKEN), false)
    execFileSync('git', ['init'], { cwd: agentPath, stdio: 'ignore' })
    for (const rel of ['.mcp.json', 'opencode.json', '.vscode/mcp.json', '.grok/config.toml', '.autodev/copilot-mcp.json']) {
      execFileSync('git', ['check-ignore', '-q', '--', rel], { cwd: agentPath })
    }
  } finally {
    await closeServer(issuer)
    rmSync(agentPath, { recursive: true, force: true })
  }
})

test('a failed SyntheticMem install revokes the new key and does not keep the grant', async () => {
  const { connectSyntheticMem, peekMemoryGrant, memoryStoreLeaks } = memMod
  const TOKEN = 'agt_memorykey2'
  let revoked = ''
  const issuer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        access_token: TOKEN,
        token_type: 'Bearer',
        agent: { id: 7, name: 'Grace' },
        mcp_url: `http://127.0.0.1:${port}/api/mcp`
      }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/oauth/revoke') {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        revoked = String((JSON.parse(Buffer.concat(chunks).toString('utf8')) as { token?: string }).token ?? '')
        res.writeHead(500)
        res.end('nope')
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  let port = 0
  port = await listen(issuer)
  const agentPath = join(tmpdir(), `sm-fail-${port}`)
  mkdirSync(agentPath, { recursive: true })
  try {
    const connected = await connectSyntheticMem({
      issuer: `http://127.0.0.1:${port}`,
      agentPath,
      deviceName: 'ci-box',
      openBrowser: (authorize) => finishBrowser(authorize, '?code=one-time-code'),
      mcpCatalog: async () => ({ servers: [] }),
      mcpApply: async () => ({ ok: false as const, error: 'disk full' })
    })
    assert.deepEqual(connected, { error: 'disk full' })
    assert.equal(revoked, TOKEN)
    assert.equal(peekMemoryGrant(agentPath), null)
    assert.equal(memoryStoreLeaks(TOKEN), false)
  } finally {
    await closeServer(issuer)
    rmSync(agentPath, { recursive: true, force: true })
  }
})

test('a tracked .mcp.json is refused before a memory token is minted', async () => {
  const { connectSyntheticMem } = memMod
  const agentPath = join(tmpdir(), `sm-tracked-${Date.now()}`)
  mkdirSync(agentPath, { recursive: true })
  let opened = false
  try {
    writeFileSync(join(agentPath, '.mcp.json'), '{}\n')
    const git = (args: string[]) => execFileSync('git', args, { cwd: agentPath, stdio: 'ignore' })
    git(['init'])
    git(['add', '.mcp.json'])
    execFileSync('git', ['-c', 'user.email=dev@example.com', '-c', 'user.name=Dev', 'commit', '-m', 'track mcp'], { cwd: agentPath, stdio: 'ignore' })
    const r = await connectSyntheticMem({
      issuer: 'https://syntheticmem.com',
      agentPath,
      deviceName: 'ci-box',
      openBrowser: () => { opened = true },
      mcpCatalog: async () => ({ servers: [] }),
      mcpApply: async () => { throw new Error('mcp apply must not run') },
      fetchImpl: async () => { throw new Error('token endpoint must not be called') }
    })
    assert.equal(opened, false)
    assert.deepEqual(r, { error: '.mcp.json is tracked by git here. Untrack it before connecting SyntheticMem — the memory key cannot go in a tracked file.' })
  } finally {
    rmSync(agentPath, { recursive: true, force: true })
  }
})

test('every file mcp add writes the bearer into is refused when tracked, before a token is minted', async () => {
  const { connectSyntheticMem } = memMod
  const agentPath = join(tmpdir(), `sm-tracked-all-${Date.now()}`)
  mkdirSync(agentPath, { recursive: true })
  let opened = false
  try {
    const git = (args: string[]) => execFileSync('git', args, { cwd: agentPath, stdio: 'ignore' })
    git(['init'])
    for (const rel of ['opencode.json', '.vscode/mcp.json', '.grok/config.toml', '.autodev/copilot-mcp.json']) {
      mkdirSync(join(agentPath, rel, '..'), { recursive: true })
      writeFileSync(join(agentPath, rel), '{}\n')
    }
    git(['add', '-f', 'opencode.json', '.vscode/mcp.json', '.grok/config.toml', '.autodev/copilot-mcp.json'])
    execFileSync('git', ['-c', 'user.email=dev@example.com', '-c', 'user.name=Dev', 'commit', '-m', 'track bearer files'], { cwd: agentPath, stdio: 'ignore' })
    const r = await connectSyntheticMem({
      issuer: 'https://syntheticmem.com',
      agentPath,
      deviceName: 'ci-box',
      openBrowser: () => { opened = true },
      mcpCatalog: async () => ({ servers: [] }),
      mcpApply: async () => { throw new Error('mcp apply must not run') },
      fetchImpl: async () => { throw new Error('token endpoint must not be called') }
    })
    assert.equal(opened, false)
    assert.equal('error' in r, true)
    if ('error' in r) {
      for (const rel of ['opencode.json', '.vscode/mcp.json', '.grok/config.toml', '.autodev/copilot-mcp.json']) {
        assert.equal(r.error.includes(rel), true, rel)
      }
      assert.equal(r.error.includes('tracked by git'), true)
    }
  } finally {
    rmSync(agentPath, { recursive: true, force: true })
  }
})

test('SyntheticMem connect refuses when the MCP files cannot be gitignored', async () => {
  const { connectSyntheticMem } = memMod
  const agentPath = join(tmpdir(), `sm-noignore-${Date.now()}`)
  mkdirSync(agentPath, { recursive: true })
  mkdirSync(join(agentPath, '.gitignore'))
  let opened = false
  try {
    const r = await connectSyntheticMem({
      issuer: 'https://syntheticmem.com',
      agentPath,
      deviceName: 'ci-box',
      openBrowser: () => { opened = true },
      mcpCatalog: async () => ({ servers: [] }),
      mcpApply: async () => { throw new Error('mcp apply must not run') },
      fetchImpl: async () => { throw new Error('token endpoint must not be called') }
    })
    assert.equal(opened, false)
    assert.deepEqual(r, { error: 'Could not git-ignore the MCP config files SyntheticMem would write, so nothing was connected.' })
  } finally {
    rmSync(agentPath, { recursive: true, force: true })
  }
})

test('Remove still drops the local memory entry when revoke fails, and keeps it when the MCP remove fails', async () => {
  const { rememberMemoryGrant, removeSyntheticMem, peekMemoryGrant } = memMod
  const agentPath = join(tmpdir(), `sm-warn-${Date.now()}`)
  mkdirSync(agentPath, { recursive: true })
  const issuer = createServer((_req, res) => {
    res.writeHead(503)
    res.end()
  })
  const port = await listen(issuer)
  try {
    rememberMemoryGrant({
      agentPath,
      issuer: `http://127.0.0.1:${port}`,
      token: 'agt_memorykey3',
      agentId: 'a',
      agentName: 'Ada',
      mcpUrl: `http://127.0.0.1:${port}/api/mcp`
    })
    const kept = await removeSyntheticMem(agentPath, async () => ({ ok: false as const, error: 'busy' }))
    assert.deepEqual(kept, { error: 'busy' })
    assert.ok(peekMemoryGrant(agentPath))
    const dropped = await removeSyntheticMem(agentPath, async () => ({ ok: true as const, stdout: '' }))
    assert.equal(dropped.ok, true)
    if (dropped.ok) assert.match(dropped.warning ?? '', /did not confirm the key was revoked/)
    assert.equal(peekMemoryGrant(agentPath), null)
  } finally {
    await closeServer(issuer)
    rmSync(agentPath, { recursive: true, force: true })
  }
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
