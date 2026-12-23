/**
 * One-click desktop connect: PKCE → system browser → loopback redirect →
 * POST /oauth/token. No client secret. The browser opener is injected so tests
 * (and Electron) decide how the system browser is launched.
 */
import { browserSignInRetry, isSocialVia, socialProviderUnavailable } from '../shared/authProviders'
import { forgetAuthProviders } from './authProviders'
import {
  buildAuthorizeUrl,
  buildSocialRedirectUrl,
  codeChallengeS256,
  generateCodeVerifier,
  generateState,
  issuerOrigin,
  oauthErrorMessage,
  parseAccountGrant,
  parseMemoryGrant,
  sanitizeDeviceName,
  tokenRequestFields,
  type AccountGrant,
  type DesktopScope,
  type MemoryGrant
} from './oauthPkce'
import { startLoopback } from './oauthLoopback'

/** How long a browser sign-in may sit on the loopback before it is cancelled. */
export const OAUTH_BROWSER_TIMEOUT_MS = 5 * 60 * 1000
const DEFAULT_TIMEOUT_MS = OAUTH_BROWSER_TIMEOUT_MS

export interface OAuthFlowOptions {
  /** Pixel Office or SyntheticMem server URL (origin is used). */
  issuer: string
  scope: DesktopScope
  deviceName: string
  openBrowser: (url: string) => void | Promise<void>
  fetchImpl?: typeof fetch
  timeoutMs?: number
  /**
   * Pixel Office social sign-in. Same state, verifier, and loopback as a normal
   * connect; the browser opens `/auth/{via}/redirect?next=<authorize path>`
   * instead of `/oauth/authorize`. Allow-list is `google` | `github`. Anything
   * else is an error and the browser is not opened. Account scope only.
   */
  via?: unknown
}

let inflight = false
let inflightCancel: (() => void) | null = null

/**
 * True only when the social start URL is a 404. A redirect to the provider
 * (3xx, not followed), a page, or a probe that fails open all return false —
 * the browser still opens. Cookies are not sent and the body is not kept.
 */
async function socialRedirectMissing(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<boolean> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 5_000)
  if (typeof timer.unref === 'function') timer.unref()
  const onAbort = (): void => ctrl.abort()
  if (signal) {
    if (signal.aborted) ctrl.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: ctrl.signal
    })
    try { await res.body?.cancel() } catch { /* status is enough */ }
    return res.status === 404
  } catch {
    return false
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export function oauthInFlight(): boolean {
  return inflight
}

/** Close the loopback (finish 'cancelled') and abort a token POST still in flight. */
export function cancelDesktopOAuth(): boolean {
  const cancel = inflightCancel
  if (!cancel) return false
  cancel()
  return true
}

export async function runDesktopOAuth(
  opts: OAuthFlowOptions
): Promise<AccountGrant | MemoryGrant | { error: string }> {
  if (inflight) return { error: 'A browser sign-in is already open.' }
  const origin = issuerOrigin(opts.issuer)
  if (!origin) return { error: 'Server URL must use https:// (http is only allowed for localhost).' }
  // Checked before the loopback exists, so a bad provider cannot hold the
  // single-flight lock or leave a port open. Omitted `via` is the normal connect.
  if (opts.via !== undefined && (opts.scope !== 'account' || !isSocialVia(opts.via))) {
    return { error: 'That sign-in provider is not available.' }
  }
  const via = isSocialVia(opts.via) ? opts.via : undefined
  const deviceName = sanitizeDeviceName(opts.deviceName)
  const fetchImpl = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS

  inflight = true
  let closeWait: (() => void) | null = null
  let cancelled = false
  const tokenAbort = new AbortController()
  // The social-route probe has its own timer. Cancel must abort that too, or a
  // click on Cancel still opens the browser when the probe returns.
  let probeAbort: AbortController | null = null
  inflightCancel = () => {
    cancelled = true
    try { closeWait?.() } catch { /* not listening yet */ }
    tokenAbort.abort()
    try { probeAbort?.abort() } catch { /* probe not started */ }
  }
  try {
    const verifier = generateCodeVerifier()
    const challenge = codeChallengeS256(verifier)
    const state = generateState()
    const wait = await startLoopback(state, timeoutMs)
    closeWait = wait.close
    if (cancelled) return { error: 'The browser sign-in was cancelled.' }
    const authorizeUrl = buildAuthorizeUrl({
      issuer: origin,
      redirectUri: wait.redirectUri,
      state,
      codeChallenge: challenge,
      scope: opts.scope,
      deviceName
    })
    // Social sign-in is the same authorize URL, wrapped as `next`. The provider
    // sends the user back to it, so state, challenge, and the loopback redirect
    // do not change.
    let openUrl = authorizeUrl
    if (via) {
      try { openUrl = buildSocialRedirectUrl(authorizeUrl, via) }
      catch (e) { return { error: String((e as Error)?.message ?? e) } }
      // A cached "Google is on" answer can outlive the server turning it off.
      // The redirect is then a 404. Say so here, and do not open the browser
      // or leave the loopback waiting. Any other result (including a redirect
      // to the provider, or a probe that could not be completed) still opens.
      // Cancel aborts this probe and wins over the 404 message.
      probeAbort = new AbortController()
      const missing = await socialRedirectMissing(openUrl, fetchImpl, probeAbort.signal)
      probeAbort = null
      if (cancelled) return { error: 'The browser sign-in was cancelled.' }
      if (missing) {
        forgetAuthProviders(origin)
        return { error: socialProviderUnavailable(via) }
      }
    }
    if (cancelled) return { error: 'The browser sign-in was cancelled.' }
    const retry = browserSignInRetry(via, opts.scope)
    // Don't block the loopback timer on shell.openExternal. A hung opener used to
    // hold the single-flight lock until it returned.
    const opening = Promise.resolve()
      .then(() => opts.openBrowser(openUrl))
      .then(() => '')
      .catch(() => 'Could not open the browser for sign-in.')
    const winner = await Promise.race([
      wait.done.then((cb) => ({ source: 'cb' as const, cb })),
      opening.then((openError) => ({ source: 'open' as const, openError }))
    ])
    if (winner.source === 'open' && winner.openError) return { error: winner.openError }
    const cb = winner.source === 'cb' ? winner.cb : await wait.done
    if (winner.source === 'cb') {
      const openError = await opening
      if (openError && (cb.error === 'timeout' || cb.error === 'cancelled')) return { error: openError }
    }
    closeWait = null
    if (cancelled || cb.error === 'cancelled') return { error: 'The browser sign-in was cancelled.' }
    if (cb.error === 'timeout') return { error: `The browser sign-in timed out. ${retry}` }
    if (cb.error) return { error: oauthErrorMessage(cb.error, cb.errorDescription) }
    if (!cb.code) return { error: 'The browser did not return a sign-in code.' }

    let fields: Record<string, string>
    try {
      fields = tokenRequestFields({
        code: cb.code,
        codeVerifier: verifier,
        redirectUri: wait.redirectUri,
        deviceName
      })
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) }
    }

    let response: Response
    const tokenTimer = setTimeout(() => tokenAbort.abort(), 30_000)
    if (typeof tokenTimer.unref === 'function') tokenTimer.unref()
    try {
      response = await fetchImpl(`${origin}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(fields),
        redirect: 'error',
        // The loopback wait has its own timer. This one only bounds a hung token endpoint
        // so a stuck POST cannot hold the single-flight lock forever.
        signal: tokenAbort.signal
      })
    } catch (e) {
      const name = (e as { name?: string })?.name
      if (cancelled) return { error: 'The browser sign-in was cancelled.' }
      if (name === 'TimeoutError' || name === 'AbortError') {
        return { error: `The server did not finish sign-in. ${retry}` }
      }
      return { error: 'Could not reach the server to finish sign-in.' }
    } finally {
      clearTimeout(tokenTimer)
    }
    if (response.status === 404 || response.status === 405) {
      return { error: 'This server has no one-click connect yet. Sign in with email, or update the server.' }
    }
    const body = await response.json().catch(() => null)
    if (!response.ok && body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string') {
      return { error: oauthErrorMessage((body as { error: string }).error, (body as { error_description?: unknown }).error_description) }
    }
    if (!response.ok) return { error: `Sign-in failed (${response.status}).` }
    const parsed = opts.scope === 'account' ? parseAccountGrant(body) : parseMemoryGrant(body)
    if ('error' in parsed) return parsed
    // The user typed this issuer. A token response that points api_url or mcp_url
    // at another host would send the new bearer there. Stay on the issuer.
    if (parsed.scope === 'account') {
      if (parsed.api_url !== origin) return { error: 'The office returned an API URL this app will not use.' }
      return parsed
    }
    if (parsed.api_url && parsed.api_url !== origin) delete parsed.api_url
    if (parsed.mcp_url) {
      try {
        if (new URL(parsed.mcp_url).origin !== origin) delete parsed.mcp_url
      } catch { delete parsed.mcp_url }
    }
    return parsed
  } catch (e) {
    return { error: String((e as Error)?.message ?? e) }
  } finally {
    try { closeWait?.() } catch { /* already closed */ }
    inflightCancel = null
    inflight = false
  }
}
