/**
 * Fetch `GET <server>/api/auth/providers` for the sign-in card.
 *
 * Same origin rule as sign-in (https, or http on loopback). No cookies, no
 * bearer, no credentials. A 5s cap. Any failure, non-JSON body, or unexpected
 * shape is `null` — the card then keeps the browser sign-in it already had.
 * A successful read is cached per origin for a few minutes. The card bypasses
 * that cache when it opens and when the window focuses, so a server that turns
 * a provider off is not stuck on the old answer.
 *
 * The body is capped at 4 KB as it streams. A larger payload is abandoned;
 * it is not buffered and then rejected.
 */
import { issuerOrigin } from './oauthPkce'
import { parseAuthProvidersBody, type AuthProviders } from '../shared/authProviders'

/** Bound for one providers request. The card must not wait on a dead host. */
export const AUTH_PROVIDERS_TIMEOUT_MS = 5_000
/** How long a successful read is reused for the same origin. */
export const AUTH_PROVIDERS_CACHE_MS = 3 * 60 * 1000
/** A providers payload larger than this is not the public endpoint. */
export const AUTH_PROVIDERS_MAX_BODY_BYTES = 4096

type CacheEntry = { at: number; value: AuthProviders }
const memoryCache = new Map<string, CacheEntry>()

export function clearAuthProvidersCache(): void {
  memoryCache.clear()
}

/** Drop one origin so the next read cannot reuse a button the server no longer serves. */
export function forgetAuthProviders(serverOrOrigin: string, cache: Map<string, CacheEntry> = memoryCache): void {
  const origin = issuerOrigin(serverOrOrigin) ?? serverOrOrigin
  cache.delete(origin)
}

/**
 * Read at most `maxBytes` of a response. Stops the stream once the next chunk
 * would pass the cap, and refuses a declared Content-Length over the cap
 * before reading the body.
 */
export async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  const declared = response.headers.get('content-length')
  if (declared !== null && declared !== '') {
    const n = Number(declared)
    if (!Number.isFinite(n) || n < 0 || n > maxBytes) {
      try { await response.body?.cancel() } catch { /* already closed */ }
      return null
    }
  }
  const body = response.body
  if (!body) {
    let text = ''
    try { text = await response.text() } catch { return null }
    return text.length > maxBytes ? null : text || null
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      if (total + value.byteLength > maxBytes) {
        try { await reader.cancel() } catch { /* already closed */ }
        return null
      }
      chunks.push(value)
      total += value.byteLength
    }
  } catch {
    try { await reader.cancel() } catch { /* already closed */ }
    return null
  }
  if (total === 0) return null
  const buf = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    buf.set(chunk, offset)
    offset += chunk.byteLength
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(buf)
  if (!text || text.length > maxBytes) return null
  return text
}

export interface FetchAuthProvidersOptions {
  fetchImpl?: typeof fetch
  now?: () => number
  timeoutMs?: number
  cacheMs?: number
  /** Test seam. Production uses one cache for the process. */
  cache?: Map<string, CacheEntry>
  /** Skip the cached success and replace it. The card does this on open and on focus. */
  fresh?: boolean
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
  if (!opts.fresh) {
    const hit = cache.get(origin)
    if (hit && now() - hit.at < cacheMs) return hit.value
    if (hit) cache.delete(origin)
  }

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
    const text = await readBoundedText(response, AUTH_PROVIDERS_MAX_BODY_BYTES)
    if (!text) return null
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
