/**
 * Product analytics that used to run as gtag.js inside the renderer.
 *
 * The old page loaded https://www.googletagmanager.com/gtag/js and called
 * gtag('config', 'G-9FM278KSV0'), which sends one `page_view` for
 * app://autodev/ ("AutoDev App") on every window. That script shared the
 * renderer world with window.api. The hit is now a main-process POST to the
 * same GA4 collect endpoint. There is no product-analytics opt-out in
 * settings; `optOut` exists so a future switch (and the tests) can skip the
 * hit. Provider telemetry flags are a different system and are not read here.
 *
 * No API secret: this is the public gtag collect URL, not the Measurement
 * Protocol. The client id is a random uuid stored in userData, not a user id.
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'

export const MEASUREMENT_ID = 'G-9FM278KSV0'
export const PAGE_LOCATION = 'app://autodev/'
export const PAGE_TITLE = 'AutoDev App'
export const COLLECT_HOST = 'www.google-analytics.com'
export const COLLECT_PATH = '/g/collect'

const CLIENT_FILE = 'analytics-client-id'
const CID_RE = /^[0-9a-f-]{16,64}$/i

export function productAnalyticsAllowed(optOut: boolean): boolean {
  return optOut !== true
}

/** Query string for one page_view. `now` is milliseconds since epoch. */
export function buildPageViewQuery(opts: { cid: string; now?: number }): string {
  const now = opts.now ?? Date.now()
  const params = new URLSearchParams({
    v: '2',
    tid: MEASUREMENT_ID,
    cid: opts.cid,
    en: 'page_view',
    dl: PAGE_LOCATION,
    dt: PAGE_TITLE,
    _s: '1',
    // The launch hit is a new session (fresh sid, same as gtag's first page_view).
    _ss: '1',
    seg: '1',
    sct: '1',
    sid: String(Math.floor(now / 1000))
  })
  return params.toString()
}

/** Headers for the collect POST. A browser-like User-Agent keeps OS/device reports. */
export function analyticsHeaders(userAgent?: string): Record<string, string> {
  const headers: Record<string, string> = { 'content-length': '0' }
  const ua = typeof userAgent === 'string' ? userAgent.trim() : ''
  if (ua) headers['user-agent'] = ua
  return headers
}

function loadClientId(userDataDir: string): string {
  const file = join(userDataDir, CLIENT_FILE)
  try {
    const existing = readFileSync(file, 'utf8').trim()
    if (CID_RE.test(existing)) return existing
  } catch { /* first launch, or unreadable — mint a new id */ }
  const id = randomUUID()
  try {
    mkdirSync(userDataDir, { recursive: true })
    writeFileSync(file, `${id}\n`, { mode: 0o600 })
    try { chmodSync(file, 0o600) } catch { /* Windows */ }
  } catch { /* still send; the id just won't be stable */ }
  return id
}

export type PageViewResult = 'sent' | 'skipped' | 'failed'
export type AnalyticsPost = (url: URL, init: { headers: Record<string, string> }) => Promise<void>

function defaultPost(url: URL, headers: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        method: 'POST',
        protocol: url.protocol,
        hostname: url.hostname,
        path: `${url.pathname}${url.search}`,
        headers,
        timeout: 5000
      },
      (res) => {
        res.resume()
        const code = res.statusCode ?? 0
        if (code >= 200 && code < 400) resolve()
        else reject(new Error(`analytics status ${code}`))
      }
    )
    req.on('error', reject)
    req.on('timeout', () => {
      req.destroy()
      reject(new Error('analytics timeout'))
    })
    req.end()
  })
}

/**
 * Fire the launch page_view. Never throws: a network failure must not affect
 * startup. Returns whether the hit was sent, skipped (opt-out), or failed.
 */
export async function sendProductPageView(opts: {
  userDataDir: string
  optOut?: boolean
  post?: AnalyticsPost
  now?: number
  /** `app.userAgentFallback` from the main process, or another explicit UA. */
  userAgent?: string
}): Promise<PageViewResult> {
  if (!productAnalyticsAllowed(opts.optOut === true)) return 'skipped'
  try {
    const cid = loadClientId(opts.userDataDir)
    const url = new URL(`https://${COLLECT_HOST}${COLLECT_PATH}?${buildPageViewQuery({ cid, now: opts.now })}`)
    const headers = analyticsHeaders(opts.userAgent)
    if (opts.post) await opts.post(url, { headers })
    else await defaultPost(url, headers)
    return 'sent'
  } catch {
    return 'failed'
  }
}
