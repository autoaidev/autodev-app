/**
 * Public Pixel Office sign-in providers (`GET /api/auth/providers`).
 *
 * The wire body is `{ success: true, data: { google, github, signup } }` with
 * real booleans. Anything else — an error envelope, a stringly "true", a missing
 * field — is not a provider list. Pure, so the main process and the renderer
 * agree on the shape without a network call.
 */

export type SocialVia = 'google' | 'github'

export interface AuthProviders {
  google: boolean
  github: boolean
  signup: boolean
}

/** Allow-list. Anything else is not a social sign-in this app will open. */
export function isSocialVia(v: unknown): v is SocialVia {
  return v === 'google' || v === 'github'
}

/** The parsed `{ google, github, signup }` object, not the wire envelope. */
export function isAuthProviders(v: unknown): v is AuthProviders {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const o = v as Record<string, unknown>
  return typeof o.google === 'boolean' && typeof o.github === 'boolean' && typeof o.signup === 'boolean'
}

/**
 * Accept only the public providers payload. Extra keys are ignored so a server
 * that adds a provider later still tells us about Google and GitHub. A wrong
 * type, a missing flag, or `success !== true` is a non-result.
 */
export function parseAuthProvidersBody(body: unknown): AuthProviders | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const b = body as Record<string, unknown>
  if (b.success !== true) return null
  if (!isAuthProviders(b.data)) return null
  return { google: b.data.google, github: b.data.github, signup: b.data.signup }
}

/** How long a focused server field must sit still before the card asks what it offers. */
export const PROVIDERS_IDLE_MS = 800

function loopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1'
}

/**
 * Origin the sign-in card may ask about. https, or http only on loopback.
 * No userinfo. A half-typed string that is not an origin is null — the same
 * rule the main process uses before it fetches.
 */
export function authProvidersOrigin(input: string): string | null {
  const raw = String(input ?? '').trim()
  if (!raw) return null
  let u: URL
  try { u = new URL(raw) } catch { return null }
  if (u.username || u.password) return null
  if (u.protocol === 'https:') return u.origin
  if (u.protocol === 'http:' && loopbackHost(u.hostname)) return u.origin
  return null
}

/**
 * When to fetch providers. Null means do not fetch.
 * A value is fetched only when it is a valid http(s) origin AND the field is
 * blurred (delay 0) or has been idle (delay {@link PROVIDERS_IDLE_MS}).
 * `typed` is what the field holds; empty means the default server in `server`.
 */
export function providersFetchDelay(opts: {
  browserOffered: boolean
  typed: string
  server: string
  fieldFocused: boolean
}): number | null {
  if (!opts.browserOffered) return null
  if (!authProvidersOrigin(opts.server)) return null
  const typed = opts.typed.trim()
  if (typed && !authProvidersOrigin(typed)) return null
  return opts.fieldFocused ? PROVIDERS_IDLE_MS : 0
}

/** The one place the card says sign-up is closed. */
export const SIGNIN_SIGNUP_CLOSED = 'Sign-up is closed on this server. Use an existing account.'

/**
 * The line under the browser button. It explains that button. It does not
 * repeat the closed-sign-up sentence, and it does not read as a third option.
 */
export function signInBrowserNote(signupClosed: boolean, showSocial: boolean): string {
  if (showSocial) {
    return signupClosed
      ? 'Opens the sign-in page in your browser. The app never sees your password.'
      : 'Opens the Pixel Office sign-in page, where you can also create an account. The app never sees your password.'
  }
  return signupClosed
    ? 'The app never sees your password.'
    : 'Sign in or create a free account. The app never sees your password.'
}

/** Which control a sign-in failure belongs under. A hidden social button falls back to the browser button. */
export function signInProblemSlot(
  action: 'browser' | 'google' | 'github' | 'email',
  show: { google: boolean; github: boolean }
): 'google' | 'github' | 'browser' | 'email' {
  if (action === 'google' && show.google) return 'google'
  if (action === 'github' && show.github) return 'github'
  if (action === 'email') return 'email'
  return 'browser'
}

/** The sentence after a browser sign-in gives up. Names the button that was pressed. */
export function browserSignInRetry(via: SocialVia | undefined, scope: 'account' | 'memory'): string {
  if (via === 'google') return 'Try Continue with Google again.'
  if (via === 'github') return 'Try Continue with GitHub again.'
  if (scope === 'memory') return 'Try Connect in browser again.'
  return 'Try Sign in with your browser again.'
}

/** Shown when `/auth/{google|github}/redirect` is a 404 — the button's server route is gone. */
export function socialProviderUnavailable(via: SocialVia): string {
  const name = via === 'google' ? 'Google' : 'GitHub'
  return `${name} sign-in is not available on this server. Use Sign in with your browser.`
}
