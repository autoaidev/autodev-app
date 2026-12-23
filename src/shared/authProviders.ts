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
