/**
 * OAuth 2.0 authorization-code + PKCE (S256) for the AutoDev desktop app.
 *
 * Shared contract (public client, no secret):
 *   client_id `autodev-desktop`
 *   redirect: `autodev://connect` OR `http://127.0.0.1:<port>/callback` (exact)
 *   GET  {issuer}/oauth/authorize?response_type=code&client_id=autodev-desktop
 *        &redirect_uri&state&code_challenge&code_challenge_method=S256
 *        &scope=account|memory
 *   POST {issuer}/oauth/token  (JSON or form)
 *        grant_type=authorization_code, code, code_verifier, redirect_uri, client_id
 *
 * Scope `account` (Pixel Office, manages whole offices) returns a personal API
 * token (`pat_…`, the same kind POST /api/auth/tokens creates), named on the
 * server "AutoDev desktop on <device name>".
 * Scope `memory` (SyntheticMem) returns a bearer the app wires as the MCP key,
 * plus `agent: { id, name }` and `mcp_url`. The desktop client_id is
 * `autodev-desktop` on both servers; each server labels that client
 * ("AutoDev desktop" on Pixel Office).
 *
 * This module is pure (no Electron) so the contract can be tested on its own.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { isSocialVia, type SocialVia } from '../shared/authProviders'
import { isSecureBaseUrl, safeWsUrl } from './officeSanitize'

export const DESKTOP_CLIENT_ID = 'autodev-desktop'
export const DESKTOP_PROTOCOL_REDIRECT = 'autodev://connect'
export const CODE_CHALLENGE_METHOD = 'S256'

export type DesktopScope = 'account' | 'memory'

/** RFC 7636 unreserved set. A 32-byte base64url verifier is 43 characters. */
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/

export function generateCodeVerifier(random: Buffer = randomBytes(32)): string {
  const verifier = random.toString('base64url')
  if (!VERIFIER_RE.test(verifier)) throw new Error('PKCE verifier was not a url-safe string.')
  return verifier
}

/** BASE64URL(SHA256(verifier)), no padding. RFC 7636 §4.2 S256. */
export function codeChallengeS256(verifier: string): string {
  if (!VERIFIER_RE.test(verifier)) throw new Error('PKCE verifier must be 43–128 url-safe characters.')
  return createHash('sha256').update(verifier).digest('base64url')
}

export function generateState(random: Buffer = randomBytes(32)): string {
  const state = random.toString('base64url')
  if (state.length < 22) throw new Error('OAuth state was too short.')
  return state
}

/** Constant-time string compare. Different lengths are not equal (no early secret leak). */
export function safeEqualString(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length) {
    // Still touch a compare so the length check is not the only branch on a secret.
    timingSafeEqual(ba, ba)
    return false
  }
  return timingSafeEqual(ba, bb)
}

/**
 * Desktop redirect allow-list. Exact match, nothing else:
 *   autodev://connect
 *   http://127.0.0.1:<port>/callback   (RFC 8252 loopback; any port; no userinfo,
 *   query, hash, or extra path — `localhost` and `::1` are NOT on the list)
 */
export function isAllowedDesktopRedirect(uri: string): boolean {
  if (uri === DESKTOP_PROTOCOL_REDIRECT) return true
  // `new URL` drops the default HTTP port, so spell :80 out before parsing.
  if (uri === 'http://127.0.0.1:80/callback') return true
  let u: URL
  try { u = new URL(uri) } catch { return false }
  if (u.protocol !== 'http:') return false
  if (u.hostname !== '127.0.0.1') return false
  if (!u.port || !/^[1-9]\d{0,4}$/.test(u.port)) return false
  const port = Number(u.port)
  if (port < 1 || port > 65535) return false
  if (u.pathname !== '/callback') return false
  if (u.username || u.password || u.search || u.hash) return false
  // Reconstruct so a parser-normalised form can't sneak a different string through.
  return uri === `http://127.0.0.1:${port}/callback`
}

export function loopbackRedirect(port: number): string {
  const uri = `http://127.0.0.1:${port}/callback`
  if (!isAllowedDesktopRedirect(uri)) throw new Error('Refusing a redirect URI that is not on the desktop allow-list.')
  return uri
}

/**
 * A URL the system browser may open for sign-in. https, or http only when the
 * host is exactly 127.0.0.1 (not localhost, not ::1). No userinfo. Social
 * sign-in opens `{origin}/auth/google|github/redirect` and has to pass this too.
 */
export function isBrowserSignInUrl(url: string): boolean {
  let u: URL
  try { u = new URL(url) } catch { return false }
  if (u.username || u.password) return false
  if (u.protocol === 'https:') return true
  return u.protocol === 'http:' && u.hostname === '127.0.0.1'
}

/** Origin of a server URL the user typed. https, or http only on loopback. */
export function issuerOrigin(input: string): string | null {
  const raw = String(input ?? '').trim()
  if (!raw) return null
  let u: URL
  try { u = new URL(raw) } catch { return null }
  if (u.username || u.password) return null
  if (!isSecureBaseUrl(u.origin)) return null
  return u.origin
}

/** Device name interpolated into the server-side token name. Printable, bounded. */
export function sanitizeDeviceName(raw: string): string {
  const s = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64)
  return s || 'this computer'
}

export function buildAuthorizeUrl(opts: {
  issuer: string
  redirectUri: string
  state: string
  codeChallenge: string
  scope: DesktopScope
  deviceName: string
}): string {
  const origin = issuerOrigin(opts.issuer)
  if (!origin) throw new Error('Server URL must use https:// (http is only allowed for localhost).')
  if (!isAllowedDesktopRedirect(opts.redirectUri)) throw new Error('Redirect URI is not allowed for the desktop app.')
  if (opts.scope !== 'account' && opts.scope !== 'memory') throw new Error('Scope must be account or memory.')
  if (!opts.state) throw new Error('OAuth state is missing.')
  if (!/^[A-Za-z0-9\-_]{43}$/.test(opts.codeChallenge)) throw new Error('PKCE challenge is malformed.')
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: DESKTOP_CLIENT_ID,
    redirect_uri: opts.redirectUri,
    state: opts.state,
    code_challenge: opts.codeChallenge,
    code_challenge_method: CODE_CHALLENGE_METHOD,
    scope: opts.scope,
    // The server names the minted token "AutoDev desktop on <device name>".
    // Unrecognized authorize parameters are ignored (RFC 6749 §3.1).
    device_name: sanitizeDeviceName(opts.deviceName)
  })
  return `${origin}/oauth/authorize?${q.toString()}`
}

/**
 * Pixel Office SafeNext cap. The social hop sends the browser back to
 * `/oauth/authorize?...` (pathname + search, not an absolute URL). Longer than
 * this and the server refuses the redirect.
 */
export const SOCIAL_NEXT_MAX_BYTES = 8192

/**
 * Same PKCE authorize URL, opened as a social sign-in.
 * `GET {origin}/auth/{google|github}/redirect?next=<pathname+search>`.
 * After the provider, the server redirects to that relative path — the existing
 * connect screen — and the loopback still receives the code.
 *
 * `via` is an allow-list. It is checked before it is placed in the path.
 */
export function buildSocialRedirectUrl(authorizeUrl: string, via: SocialVia): string {
  if (!isSocialVia(via)) throw new Error('That sign-in provider is not available.')
  let u: URL
  try { u = new URL(authorizeUrl) } catch { throw new Error('The sign-in link could not be built.') }
  if (u.username || u.password) throw new Error('Server URL must use https:// (http is only allowed for localhost).')
  const origin = issuerOrigin(u.origin)
  if (!origin || origin !== u.origin) throw new Error('Server URL must use https:// (http is only allowed for localhost).')
  if (u.pathname !== '/oauth/authorize') throw new Error('The sign-in link could not be built.')
  // Relative path only. SafeNext will not follow an absolute URL, and we will
  // not hand it one. Hash is not part of the authorize contract.
  const next = `${u.pathname}${u.search}`
  if (!next.startsWith('/oauth/authorize') || next.startsWith('//')) {
    throw new Error('The sign-in link could not be built.')
  }
  if (Buffer.byteLength(next) > SOCIAL_NEXT_MAX_BYTES) {
    throw new Error('The sign-in link is too long for this server.')
  }
  return `${origin}/auth/${via}/redirect?next=${encodeURIComponent(next)}`
}

/** Token-endpoint body. No client_secret. JSON or form — the caller picks the encoding. */
export function tokenRequestFields(opts: {
  code: string
  codeVerifier: string
  redirectUri: string
  deviceName: string
}): Record<string, string> {
  if (!isAllowedDesktopRedirect(opts.redirectUri)) throw new Error('Redirect URI is not allowed for the desktop app.')
  if (!VERIFIER_RE.test(opts.codeVerifier)) throw new Error('PKCE verifier is malformed.')
  if (!opts.code || /[\s\u0000]/.test(opts.code) || opts.code.length > 512) throw new Error('Authorization code is malformed.')
  return {
    grant_type: 'authorization_code',
    code: opts.code,
    code_verifier: opts.codeVerifier,
    redirect_uri: opts.redirectUri,
    client_id: DESKTOP_CLIENT_ID,
    device_name: sanitizeDeviceName(opts.deviceName)
  }
}

export interface AccountGrant {
  scope: 'account'
  access_token: string
  token_type: 'Bearer'
  user: { name: string }
  api_url: string
  ws_url: string
}

/** SyntheticMem's connected memory agent (`agent` on the token response). */
export interface MemoryAgent {
  id: string
  name: string
}

export interface MemoryGrant {
  scope: 'memory'
  access_token: string
  token_type: 'Bearer'
  /** Contract shape. Present when SyntheticMem names the memory agent. */
  agent?: MemoryAgent
  /** Older responses only. The UI shows `agent.name`, not this. */
  user?: { name: string }
  api_url?: string
  mcp_url?: string
}

const PAT_RE = /^pat_[A-Za-z0-9._-]{8,}$/

function bearerType(v: unknown): v is 'Bearer' {
  return typeof v === 'string' && v.toLowerCase() === 'bearer'
}

function userName(body: Record<string, unknown>): string | undefined {
  const user = body.user
  if (!user || typeof user !== 'object') return undefined
  const name = (user as { name?: unknown }).name
  if (typeof name !== 'string') return undefined
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120)
  return cleaned || undefined
}

/** `agent: { id, name }` from a SyntheticMem token response. Id may be numeric. */
function memoryAgentOf(body: Record<string, unknown>): MemoryAgent | undefined {
  const agent = body.agent
  if (!agent || typeof agent !== 'object') return undefined
  const idRaw = (agent as { id?: unknown }).id
  const nameRaw = (agent as { name?: unknown }).name
  const id = typeof idRaw === 'string' || typeof idRaw === 'number'
    ? String(idRaw).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80)
    : ''
  const name = typeof nameRaw === 'string'
    ? nameRaw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
    : ''
  if (!id || !name) return undefined
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)) return undefined
  return { id, name }
}

/** Base the desktop client calls (`${base}/api/...`). api_url's origin. */
export function officeBaseFromApiUrl(apiUrl: string): string | null {
  return issuerOrigin(apiUrl)
}

/**
 * Pixel Office scope=account. access_token is a personal API token (pat_…).
 * ws_url is kept only when it is a secure socket on the same host as api_url.
 */
export function parseAccountGrant(body: unknown): AccountGrant | { error: string } {
  if (!body || typeof body !== 'object') return { error: 'The office returned an empty sign-in response.' }
  const b = body as Record<string, unknown>
  if (typeof b.error === 'string' && b.error) return { error: oauthErrorMessage(b.error, b.error_description) }
  if (!bearerType(b.token_type)) return { error: 'The office did not return a Bearer token.' }
  if (typeof b.access_token !== 'string' || !PAT_RE.test(b.access_token)) {
    return { error: 'The office did not return a personal API token (pat_…).' }
  }
  const name = userName(b)
  if (name === undefined) return { error: 'The office did not return the signed-in user.' }
  if (typeof b.api_url !== 'string' || !officeBaseFromApiUrl(b.api_url)) {
    return { error: 'The office returned an API URL this app will not use.' }
  }
  const base = officeBaseFromApiUrl(b.api_url) as string
  const ws = typeof b.ws_url === 'string' ? safeWsUrl(b.ws_url, base, '') : ''
  return {
    scope: 'account',
    access_token: b.access_token,
    token_type: 'Bearer',
    user: { name },
    api_url: base,
    ws_url: ws
  }
}

/**
 * SyntheticMem scope=memory. The access token is the bearer the app wires onto
 * the remote MCP server. The contract names the memory agent as `agent: { id, name }`
 * and the endpoint as `mcp_url`. mcp_url / api_url are kept only when https
 * (or loopback http). A legacy `user` is still accepted and is not the label.
 */
export function parseMemoryGrant(body: unknown): MemoryGrant | { error: string } {
  if (!body || typeof body !== 'object') return { error: 'SyntheticMem returned an empty sign-in response.' }
  const b = body as Record<string, unknown>
  if (typeof b.error === 'string' && b.error) return { error: oauthErrorMessage(b.error, b.error_description) }
  if (!bearerType(b.token_type)) return { error: 'SyntheticMem did not return a Bearer token.' }
  const token = typeof b.access_token === 'string' ? b.access_token.trim() : ''
  if (!token || token.length > 512 || /[\s\u0000]/.test(token)) {
    return { error: 'SyntheticMem did not return a memory token.' }
  }
  const agent = memoryAgentOf(b)
  const name = userName(b)
  const api = typeof b.api_url === 'string' ? issuerOrigin(b.api_url) : null
  let mcp: string | undefined
  if (typeof b.mcp_url === 'string' && isSecureBaseUrl(b.mcp_url)) {
    try {
      const u = new URL(b.mcp_url)
      if (!u.username && !u.password) mcp = u.toString()
    } catch { /* drop */ }
  }
  return {
    scope: 'memory',
    access_token: token,
    token_type: 'Bearer',
    ...(agent ? { agent } : {}),
    ...(name !== undefined ? { user: { name } } : {}),
    ...(api ? { api_url: api } : {}),
    ...(mcp ? { mcp_url: mcp } : {})
  }
}

export function oauthErrorMessage(error: unknown, description?: unknown): string {
  const code = typeof error === 'string' ? error : ''
  const known: Record<string, string> = {
    access_denied: 'You cancelled the connection.',
    invalid_grant: 'That sign-in code was rejected or already used. Try Connect again.',
    invalid_client: 'This app is not registered for one-click connect.',
    invalid_request: 'The server rejected the sign-in request.',
    unauthorized_client: 'This app is not allowed to connect.',
    unsupported_grant_type: 'This server does not accept the authorization-code grant.',
    invalid_scope: 'This server does not offer that connection.',
    server_error: 'The server could not finish sign-in. Try again.',
    temporarily_unavailable: 'The server is busy. Try Connect again.'
  }
  if (known[code]) return known[code]
  const desc = typeof description === 'string' ? description.replace(/\s+/g, ' ').trim().slice(0, 180) : ''
  if (desc && !/pat_|agt_|msk_|bearer/i.test(desc)) return desc
  return 'Sign-in failed. Try Connect again.'
}

/** Headers for an office admin call. A personal token is Bearer-only: no cookie, no CSRF. */
export function officeAuthHeaders(opts: {
  pat: string
  cookie: string
  xsrf: string
  /** Attach the CSRF header on cookie-authenticated writes (POST/PATCH/DELETE). */
  write: boolean
  /** JSON body. DELETE has no body, so it must not send Content-Type. */
  json?: boolean
}): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (opts.json) headers['Content-Type'] = 'application/json'
  if (opts.pat) {
    headers.Authorization = `Bearer ${opts.pat}`
    return headers
  }
  if (opts.cookie) headers.Cookie = opts.cookie
  if (opts.write) headers['X-XSRF-TOKEN'] = opts.xsrf
  return headers
}
