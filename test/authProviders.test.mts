/**
 * Public GET /api/auth/providers: origin rules, no credentials, strict shape, cache.
 */
import { createServer } from 'node:http'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'

const mod = await importBundled<typeof import('../src/main/authProviders.ts')>('src/main/authProviders.ts')
const {
  fetchAuthProviders,
  clearAuthProvidersCache,
  forgetAuthProviders,
  readBoundedText,
  AUTH_PROVIDERS_TIMEOUT_MS,
  AUTH_PROVIDERS_CACHE_MS,
  AUTH_PROVIDERS_MAX_BODY_BYTES
} = mod
const shared = await importBundled<typeof import('../src/shared/authProviders.ts')>('src/shared/authProviders.ts')

const OK = { success: true, data: { google: true, github: false, signup: true } }

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

test('a providers payload is the three booleans, and a bad shape is null', async () => {
  const cache = new Map()
  let hits = 0
  let init: RequestInit | undefined
  let requested = ''
  const fetchImpl = (async (url: string | URL, i?: RequestInit) => {
    hits++
    requested = String(url)
    init = i
    return jsonResponse(OK)
  }) as typeof fetch
  const got = await fetchAuthProviders('https://app.pixeloffice.org/some/page', { fetchImpl, cache })
  assert.deepEqual(got, { google: true, github: false, signup: true })
  assert.equal(requested, 'https://app.pixeloffice.org/api/auth/providers')
  assert.equal(init?.credentials, 'omit')
  assert.equal(init?.redirect, 'error')
  assert.equal(init?.method, 'GET')
  const headers = init?.headers as Record<string, string>
  assert.equal(headers.Cookie, undefined)
  assert.equal(headers.cookie, undefined)
  assert.equal(headers.Authorization, undefined)
  assert.equal(headers.authorization, undefined)
  assert.equal(hits, 1)

  const again = await fetchAuthProviders('https://app.pixeloffice.org/', { fetchImpl, cache })
  assert.deepEqual(again, got)
  assert.equal(hits, 1, 'same origin is cached')

  for (const body of [
    { success: false, data: OK.data },
    { success: true, data: { google: 'yes', github: false, signup: true } },
    { success: true, data: { google: true, github: false } },
    { google: true, github: false, signup: true },
    null,
    ['google'],
    { success: true, data: null }
  ]) {
    const miss = new Map()
    const r = await fetchAuthProviders('https://app.pixeloffice.org', {
      fetchImpl: (async () => jsonResponse(body)) as typeof fetch,
      cache: miss
    })
    assert.equal(r, null, JSON.stringify(body))
    const retry = await fetchAuthProviders('https://app.pixeloffice.org', {
      fetchImpl: (async () => jsonResponse(OK)) as typeof fetch,
      cache: miss
    })
    assert.deepEqual(retry, { google: true, github: false, signup: true }, 'a bad read is not cached')
  }

  const extra = await fetchAuthProviders('https://app.pixeloffice.org', {
    fetchImpl: (async () => jsonResponse({ success: true, data: { ...OK.data, apple: false } })) as typeof fetch,
    cache: new Map()
  })
  assert.deepEqual(extra, { google: true, github: false, signup: true })
})

test('http off loopback is not fetched, and a failure is not cached', async () => {
  let hits = 0
  const fetchImpl = (async () => {
    hits++
    return jsonResponse(OK)
  }) as typeof fetch
  assert.equal(await fetchAuthProviders('http://10.1.2.3', { fetchImpl, cache: new Map() }), null)
  assert.equal(await fetchAuthProviders('http://evil.example', { fetchImpl, cache: new Map() }), null)
  assert.equal(await fetchAuthProviders('javascript:alert(1)', { fetchImpl, cache: new Map() }), null)
  assert.equal(await fetchAuthProviders('', { fetchImpl, cache: new Map() }), null)
  assert.equal(hits, 0)

  const cache = new Map()
  let mode: 'fail' | 'ok' = 'fail'
  const flaky = (async () => {
    hits++
    if (mode === 'fail') return jsonResponse({ error: 'no' }, 500)
    return jsonResponse(OK)
  }) as typeof fetch
  assert.equal(await fetchAuthProviders('http://127.0.0.1:9/x', { fetchImpl: flaky, cache }), null)
  assert.equal(hits, 1)
  mode = 'ok'
  assert.deepEqual(await fetchAuthProviders('http://127.0.0.1:9', { fetchImpl: flaky, cache }), OK.data)
  assert.equal(hits, 2)
})

test('non-JSON and a slow server are null', async () => {
  const html = await fetchAuthProviders('https://app.pixeloffice.org', {
    fetchImpl: (async () => new Response('<html>nope</html>', { status: 200 })) as typeof fetch,
    cache: new Map()
  })
  assert.equal(html, null)

  const started = Date.now()
  const slow = await fetchAuthProviders('https://app.pixeloffice.org', {
    timeoutMs: 40,
    cache: new Map(),
    fetchImpl: ((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('hung')), 2000)
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      })
    })) as typeof fetch
  })
  assert.equal(slow, null)
  assert.ok(Date.now() - started < 1000)
})

test('a successful read expires after a few minutes', async () => {
  clearAuthProvidersCache()
  let now = 1_000_000
  let hits = 0
  const fetchImpl = (async () => {
    hits++
    return jsonResponse({ success: true, data: { google: false, github: true, signup: false } })
  }) as typeof fetch
  const first = await fetchAuthProviders('https://office.example', { fetchImpl, now: () => now })
  assert.deepEqual(first, { google: false, github: true, signup: false })
  const second = await fetchAuthProviders('https://office.example/a', { fetchImpl, now: () => now })
  assert.deepEqual(second, first)
  assert.equal(hits, 1)
  now += AUTH_PROVIDERS_CACHE_MS - 1
  const third = await fetchAuthProviders('https://office.example', { fetchImpl, now: () => now })
  assert.deepEqual(third, first)
  assert.equal(hits, 1, 'still inside the window one millisecond before it expires')
  now += 1
  const fourth = await fetchAuthProviders('https://office.example', { fetchImpl, now: () => now })
  assert.deepEqual(fourth, first)
  assert.equal(hits, 2)
  assert.equal(AUTH_PROVIDERS_TIMEOUT_MS, 5000)
  clearAuthProvidersCache()
})

test('a live loopback server is read with no cookie header', async () => {
  let sawCookie = false
  let sawAuth = false
  const issuer = createServer((req, res) => {
    if (req.headers.cookie) sawCookie = true
    if (req.headers.authorization) sawAuth = true
    if (req.url === '/api/auth/providers') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { google: true, github: true, signup: false } }))
      return
    }
    res.writeHead(404)
    res.end('nope')
  })
  await new Promise<void>((resolve) => issuer.listen(0, '127.0.0.1', () => resolve()))
  const addr = issuer.address()
  const port = addr && typeof addr === 'object' ? addr.port : 0
  try {
    const got = await fetchAuthProviders(`http://127.0.0.1:${port}/ignored`, { cache: new Map() })
    assert.deepEqual(got, { google: true, github: true, signup: false })
    assert.equal(sawCookie, false)
    assert.equal(sawAuth, false)
    const miss = await fetchAuthProviders(`http://127.0.0.1:${port}/nope`, {
      cache: new Map(),
      fetchImpl: undefined
    })
    // The real server 404s a different path only if we didn't force the path.
    // fetchAuthProviders always requests /api/auth/providers, so this hits the same route
    // and is a fresh cache. It must still succeed.
    assert.deepEqual(miss, { google: true, github: true, signup: false })
  } finally {
    await new Promise<void>((resolve) => issuer.close(() => resolve()))
  }
})

test('a redirect is not followed', async () => {
  let followed = false
  const issuer = createServer((req, res) => {
    const url = req.url ?? ''
    if (url.startsWith('/api/auth/providers')) {
      res.writeHead(302, { Location: '/secret' })
      res.end()
      return
    }
    followed = true
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(OK))
  })
  await new Promise<void>((resolve) => issuer.listen(0, '127.0.0.1', () => resolve()))
  const addr = issuer.address()
  const port = addr && typeof addr === 'object' ? addr.port : 0
  try {
    const got = await fetchAuthProviders(`http://127.0.0.1:${port}`, { cache: new Map() })
    assert.equal(got, null)
    assert.equal(followed, false)
  } finally {
    await new Promise<void>((resolve) => issuer.close(() => resolve()))
  }
})

test('an oversize providers reply stops at 4 KB while it streams', async () => {
  let written = 0
  const issuer = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    const chunk = Buffer.alloc(1024, 0x78)
    const timer = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(timer)
        return
      }
      res.write(chunk)
      written += chunk.length
      if (written >= 256 * 1024) {
        clearInterval(timer)
        res.end()
      }
    }, 5)
    const stop = (): void => { clearInterval(timer) }
    res.on('close', stop)
    res.on('error', stop)
  })
  await new Promise<void>((resolve) => issuer.listen(0, '127.0.0.1', () => resolve()))
  const addr = issuer.address()
  const port = addr && typeof addr === 'object' ? addr.port : 0
  try {
    const started = Date.now()
    const got = await fetchAuthProviders(`http://127.0.0.1:${port}`, { cache: new Map(), timeoutMs: 3000 })
    assert.equal(got, null)
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started}ms`)
    assert.ok(written < 64 * 1024, `streamed ${written} bytes before the cap`)
  } finally {
    await new Promise<void>((resolve) => issuer.close(() => resolve()))
  }
})

test('a declared Content-Length over 4 KB is refused before the body is read', async () => {
  let pulled = false
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled = true
      controller.enqueue(new Uint8Array(1024))
    }
  })
  const response = new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Content-Length': '20000' }
  })
  const text = await readBoundedText(response, AUTH_PROVIDERS_MAX_BODY_BYTES)
  assert.equal(text, null)
  assert.equal(pulled, false)
})

test('exactly 4 KB of providers JSON is accepted', async () => {
  const payload = JSON.stringify(OK)
  const pad = AUTH_PROVIDERS_MAX_BODY_BYTES - Buffer.byteLength(payload)
  assert.ok(pad >= 0)
  const exact = payload + ' '.repeat(pad)
  assert.equal(Buffer.byteLength(exact), AUTH_PROVIDERS_MAX_BODY_BYTES)
  const got = await fetchAuthProviders('https://office.example', {
    cache: new Map(),
    fetchImpl: (async () => new Response(exact, {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    })) as typeof fetch
  })
  assert.deepEqual(got, OK.data)
})

test('a fresh read replaces a cached providers answer', async () => {
  const cache = new Map()
  let google = true
  let hits = 0
  const fetchImpl = (async () => {
    hits++
    return jsonResponse({ success: true, data: { google, github: false, signup: true } })
  }) as typeof fetch
  const first = await fetchAuthProviders('https://office.example', { fetchImpl, cache })
  assert.equal(first?.google, true)
  google = false
  const cached = await fetchAuthProviders('https://office.example', { fetchImpl, cache })
  assert.equal(cached?.google, true)
  assert.equal(hits, 1)
  const fresh = await fetchAuthProviders('https://office.example', { fetchImpl, cache, fresh: true })
  assert.equal(fresh?.google, false)
  assert.equal(hits, 2)
  forgetAuthProviders('https://office.example/anywhere', cache)
  google = true
  const again = await fetchAuthProviders('https://office.example', { fetchImpl, cache })
  assert.equal(again?.google, true)
  assert.equal(hits, 3)
})

test('providers are fetched only for a real origin, on blur or after an idle pause', () => {
  const { providersFetchDelay, PROVIDERS_IDLE_MS, authProvidersOrigin } = shared
  assert.equal(PROVIDERS_IDLE_MS, 800)
  assert.equal(providersFetchDelay({
    browserOffered: true,
    typed: 'https://ap',
    server: 'https://ap',
    fieldFocused: true
  }), 800, 'a half-typed host waits until the field is idle')
  assert.equal(providersFetchDelay({
    browserOffered: true,
    typed: 'https://',
    server: 'https://',
    fieldFocused: false
  }), null, 'an unparsable address is not an origin')
  assert.equal(providersFetchDelay({
    browserOffered: true,
    typed: 'http://10.1.2.3',
    server: 'http://10.1.2.3',
    fieldFocused: false
  }), null)
  assert.equal(providersFetchDelay({
    browserOffered: false,
    typed: '',
    server: 'https://app.pixeloffice.org',
    fieldFocused: false
  }), null)
  assert.equal(providersFetchDelay({
    browserOffered: true,
    typed: '',
    server: 'https://app.pixeloffice.org',
    fieldFocused: false
  }), 0, 'a blurred valid origin fetches at once')
  assert.equal(providersFetchDelay({
    browserOffered: true,
    typed: 'https://app.pixeloffice.org',
    server: 'https://app.pixeloffice.org',
    fieldFocused: true
  }), 800)
  assert.equal(providersFetchDelay({
    browserOffered: true,
    typed: 'https://app.pixeloffice.org',
    server: 'https://app.pixeloffice.org',
    fieldFocused: false
  }), 0, 'leaving the field fetches at once')
  assert.equal(authProvidersOrigin('https://user:pass@app.pixeloffice.org'), null)
  assert.equal(authProvidersOrigin('http://127.0.0.1:8787/x'), 'http://127.0.0.1:8787')
  assert.equal(authProvidersOrigin('https://a'), 'https://a')
})

test('sign-in copy says sign-up is closed once and names the button that failed', () => {
  const {
    SIGNIN_SIGNUP_CLOSED,
    signInBrowserNote,
    signInProblemSlot,
    browserSignInRetry,
    socialProviderUnavailable
  } = shared
  assert.equal(SIGNIN_SIGNUP_CLOSED, 'Sign-up is closed on this server. Use an existing account.')
  const closedSocial = signInBrowserNote(true, true)
  const closedPlain = signInBrowserNote(true, false)
  assert.equal(closedSocial.includes('closed'), false)
  assert.equal(closedPlain.includes('closed'), false)
  assert.equal(closedSocial.includes('Or sign in on the office page'), false)
  assert.equal(signInBrowserNote(false, true).includes('Or sign in on the office page'), false)
  assert.match(signInBrowserNote(false, true), /create an account/)
  assert.equal(signInProblemSlot('google', { google: true, github: true }), 'google')
  assert.equal(signInProblemSlot('github', { google: true, github: true }), 'github')
  assert.equal(signInProblemSlot('google', { google: false, github: true }), 'browser')
  assert.equal(signInProblemSlot('browser', { google: true, github: false }), 'browser')
  assert.equal(signInProblemSlot('email', { google: true, github: true }), 'email')
  assert.equal(browserSignInRetry('google', 'account'), 'Try Continue with Google again.')
  assert.equal(browserSignInRetry('github', 'account'), 'Try Continue with GitHub again.')
  assert.equal(browserSignInRetry(undefined, 'account'), 'Try Sign in with your browser again.')
  assert.equal(browserSignInRetry(undefined, 'memory'), 'Try Connect in browser again.')
  assert.match(socialProviderUnavailable('google'), /Google sign-in is not available/)
  assert.match(socialProviderUnavailable('google'), /Sign in with your browser/)
  assert.match(socialProviderUnavailable('github'), /GitHub sign-in is not available/)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
