/**
 * Product page_view is built for the main process, and the renderer document
 * no longer loads Google Tag Manager or allows inline/third-party scripts.
 * Run: `npm test`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  COLLECT_HOST,
  COLLECT_PATH,
  MEASUREMENT_ID,
  PAGE_LOCATION,
  PAGE_TITLE,
  analyticsHeaders,
  buildPageViewQuery,
  productAnalyticsAllowed,
  sendProductPageView
} from '../src/main/productAnalytics.ts'

const htmlPath = fileURLToPath(new URL('../src/renderer/index.html', import.meta.url))

test('opt-out skips the hit and a send posts one page_view', async () => {
  assert.equal(productAnalyticsAllowed(true), false)
  assert.equal(productAnalyticsAllowed(false), true)

  const dir = mkdtempSync(join(tmpdir(), 'analytics-'))
  let calls = 0
  const skipped = await sendProductPageView({
    userDataDir: dir,
    optOut: true,
    post: async () => { calls++ }
  })
  assert.equal(skipped, 'skipped')
  assert.equal(calls, 0)

  const seen: URL[] = []
  const now = 1_700_000_000_000
  const sent = await sendProductPageView({
    userDataDir: dir,
    optOut: false,
    now,
    post: async (url) => { seen.push(url) }
  })
  assert.equal(sent, 'sent')
  assert.equal(seen.length, 1)
  const url = seen[0]
  assert.equal(url.host, COLLECT_HOST)
  assert.equal(url.pathname, COLLECT_PATH)
  assert.equal(url.searchParams.get('v'), '2')
  assert.equal(url.searchParams.get('tid'), MEASUREMENT_ID)
  assert.equal(url.searchParams.get('en'), 'page_view')
  assert.equal(url.searchParams.get('dl'), PAGE_LOCATION)
  assert.equal(url.searchParams.get('dt'), PAGE_TITLE)
  assert.equal(url.searchParams.get('sid'), String(Math.floor(now / 1000)))
  assert.equal(url.searchParams.get('_ss'), '1')
  const cid = url.searchParams.get('cid') ?? ''
  assert.match(cid, /^[0-9a-f-]{16,64}$/i)

  const again = await sendProductPageView({
    userDataDir: dir,
    now,
    post: async (url) => { seen.push(url) }
  })
  assert.equal(again, 'sent')
  assert.equal(seen[1].searchParams.get('cid'), cid)
  assert.equal(readFileSync(join(dir, 'analytics-client-id'), 'utf8').trim(), cid)

  const failed = await sendProductPageView({
    userDataDir: dir,
    post: async () => { throw new Error('offline') }
  })
  assert.equal(failed, 'failed')
})

test('the page_view query names the same page the old gtag config did', () => {
  const q = new URLSearchParams(buildPageViewQuery({ cid: '0123456789abcdef', now: 1_700_000_000_000 }))
  assert.equal(q.get('en'), 'page_view')
  assert.equal(q.get('dl'), 'app://autodev/')
  assert.equal(q.get('dt'), 'AutoDev App')
  assert.equal(q.get('tid'), 'G-9FM278KSV0')
  // gtag's first page_view of a session carries _ss=1. This launch hit is that hit.
  assert.equal(q.get('_ss'), '1')
})

test('the collect POST sends an explicit User-Agent for OS and device reports', async () => {
  const ua = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 AutoDev'
  const headers = analyticsHeaders(ua)
  assert.equal(headers['user-agent'], ua)
  assert.equal(headers['content-length'], '0')
  assert.equal(analyticsHeaders('   ')['user-agent'], undefined)
  assert.equal(analyticsHeaders(undefined)['user-agent'], undefined)

  const dir = mkdtempSync(join(tmpdir(), 'analytics-ua-'))
  let seen = ''
  const sent = await sendProductPageView({
    userDataDir: dir,
    userAgent: ua,
    post: async (_url, init) => { seen = init.headers['user-agent'] ?? '' }
  })
  assert.equal(sent, 'sent')
  assert.equal(seen, ua)
})

test('the renderer has no GTM and script-src is self only', () => {
  const html = readFileSync(htmlPath, 'utf8')
  assert.doesNotMatch(html, /googletagmanager|google-analytics|gtag|G-9FM278KSV0/i)
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i)
  const meta = /Content-Security-Policy" content="([^"]+)"/.exec(html)
  assert.ok(meta, 'CSP meta tag')
  const directives = new Map<string, string>()
  for (const part of meta[1].split(';')) {
    const bits = part.trim().split(/\s+/)
    directives.set(bits[0], bits.slice(1).join(' '))
  }
  assert.equal(directives.get('script-src'), "'self'")
  assert.doesNotMatch(directives.get('script-src') ?? '', /unsafe-inline|http/)
  assert.match(directives.get('style-src') ?? '', /unsafe-inline/)
  assert.equal(directives.get('default-src'), "'self'")
  assert.doesNotMatch(directives.get('connect-src') ?? '', /google/)
  assert.doesNotMatch(directives.get('img-src') ?? '', /google/)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
