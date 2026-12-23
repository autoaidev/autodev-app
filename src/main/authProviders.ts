/**
 * Fetch `GET <server>/api/auth/providers` for the sign-in card.
 *
 * Same origin rule as sign-in (https, or http on loopback). No cookies, no
 * bearer, no credentials. A 5s cap. Any failure, non-JSON body, or unexpected
 * shape is `null` — the card then keeps the browser sign-in it already had.
 * A successful read is cached per origin for a few minutes so typing in the
 * server field does not refetch.
 */
import { issuerOrigin } from './oauthPkce'
import { parseAuthProvidersBody, type AuthProviders } from '../shared/authProviders'

/** Bound for one providers request. The card must not wait on a dead host. */
export const AUTH_PROVIDERS_TIMEOUT_MS = 5_000
/** How long a successful read is reused for the same origin. */
export const AUTH_PROVIDERS_CACHE_MS = 3 * 60 * 1000
/** A providers payload larger than this is not the public endpoint. */
const MAX_BODY_CHARS = 4096

type CacheEntry = { at: number; value: AuthProviders }
const memoryCache = new Map<string, CacheEntry>()

export function clearAuthProvidersCache(): void {
  memoryCache.clear()
}

export interface FetchAuthProvidersOptions {
  fetchImpl?: typeof fetch
  now?: () => number
  timeoutMs?: number
  cacheMs?: number
  /** Test seam. Production uses one cache for the process. */
  cache?: Map<string, CacheEntry>
}

export async function fetchAuthProviders(
  server: string,
  opts: FetchAuthProvidersOptions = {}
): Promise<AuthProviders | null> {
  const origin = issuerOrigin(server)
  if (!origin) return null
  const cache = opts.cache ?? memoryCache
  const now = opts.now ?? Date.now
  const cacheMs = opts.cacheMs ?? AUTH_PROVIDERS_CACHE_MS
  const hit = cache.get(origin)
  if (hit && now() - hit.at < cacheMs) return hit.value
  if (hit) cache.delete(origin)

  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : AUTH_PROVIDERS_TIMEOUT_MS
  const fetchImpl = opts.fetchImpl ?? fetch
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()
  try {
    const response = await fetchImpl(`${origin}/api/auth/providers`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      // Public endpoint. Never attach the office cookie jar or a bearer.
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: ctrl.signal
    })
    if (!response.ok) return null
    const text = await response.text()
    if (!text || text.length > MAX_BODY_CHARS) return null
    let body: unknown
    try { body = JSON.parse(text) } catch { return null }
    const parsed = parseAuthProvidersBody(body)
    if (!parsed) return null
    cache.set(origin, { at: now(), value: parsed })
    return parsed
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
