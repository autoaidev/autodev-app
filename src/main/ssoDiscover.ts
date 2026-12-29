/**
 * GET {origin}/api/auth/sso/discover?email=… before the password form.
 *
 * Public and unauthenticated: no cookie, no bearer. A 5s cap. Any failure,
 * non-JSON body, or unexpected shape is a failed discovery — the sign-in card
 * then keeps email and password. `sso: false` (the feature is off) is a
 * successful answer, not a failure.
 */
import { readBoundedText } from './authProviders'
import { issuerOrigin } from './oauthPkce'
import { asSsoDiscovery, parseSsoDiscoverBody, SSO_DISCOVERY_FAILED, type SsoDiscovery } from '../shared/ssoAuth'

export const SSO_DISCOVER_TIMEOUT_MS = 5_000
export const SSO_DISCOVER_MAX_BODY_BYTES = 4096

export interface FetchSsoDiscoveryOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/** An address we will put on the discover query. Blank and malformed stay local. */
export function discoverEmail(raw: unknown): string | null {
  const s = String(raw ?? '').trim()
  if (!s || s.length > 254 || /[\s\u0000-\u001f\u007f]/.test(s)) return null
  if (!s.includes('@') || s.startsWith('@') || s.endsWith('@')) return null
  return s
}

export async function fetchSsoDiscovery(
  server: string,
  email: string,
  opts: FetchSsoDiscoveryOptions = {}
): Promise<SsoDiscovery> {
  const origin = issuerOrigin(server)
  const addr = discoverEmail(email)
  if (!origin || !addr) return SSO_DISCOVERY_FAILED
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : SSO_DISCOVER_TIMEOUT_MS
  const fetchImpl = opts.fetchImpl ?? fetch
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()
  try {
    const response = await fetchImpl(`${origin}/api/auth/sso/discover?email=${encodeURIComponent(addr)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: ctrl.signal
    })
    if (!response.ok) return SSO_DISCOVERY_FAILED
    const text = await readBoundedText(response, SSO_DISCOVER_MAX_BODY_BYTES)
    if (!text) return SSO_DISCOVERY_FAILED
    let body: unknown
    try { body = JSON.parse(text) } catch { return SSO_DISCOVERY_FAILED }
    return parseSsoDiscoverBody(body)
  } catch {
    return SSO_DISCOVERY_FAILED
  } finally {
    clearTimeout(timer)
  }
}

export { asSsoDiscovery }
