/**
 * Single sign-on replies the desktop app understands.
 *
 * Discover: GET /api/auth/sso/discover?email=… →
 *   { success, data: { sso, enforced?, idp_name?, label? } }
 *   `label` is the public button name (the server's default is
 *   "your organization's single sign-on"). `sso: false` means the server has
 *   the feature off. A failed or unreadable reply is not a "no" — callers keep
 *   the email-and-password form.
 *
 * Password login: 403 `error_code: sso_required` means that account cannot use
 * a password. The same Continue-with-SSO button as an enforced discover.
 *
 * API calls: 401 `sso_reauth` or `token_expired` means the saved sign-in must
 * be renewed in the browser. A 5xx or a body that is not JSON is transient and
 * must not be read as either of those codes.
 */

export const SSO_REQUIRED = 'sso_required'
export const SSO_REAUTH = 'sso_reauth'
export const TOKEN_EXPIRED = 'token_expired'

/** Shown when a saved sign-in has to be renewed in the browser. */
export const SSO_BROWSER_SIGN_IN = 'Session expired — sign in again in your browser.'

/**
 * The sign-in screen after that renewal. The thrown error stays
 * SSO_BROWSER_SIGN_IN (callers match it); this is the sentence the person sees.
 */
export const SSO_ORG_SIGN_IN = 'Your organization requires you to sign in again in the browser.'

export interface SsoDiscovery {
  /** The server said this email's organization uses single sign-on. */
  sso: boolean
  /** Password sign-in is not offered for this email. */
  enforced: boolean
  /** Provider name. Used on the button only when `label` is absent. */
  idpName: string | null
  /** Public button label from the server. Preferred over `idpName` when set. */
  label: string | null
  /**
   * The discover call failed, timed out, or returned a shape we don't trust.
   * The form then shows email and password, the same as before discover existed.
   */
  failed: boolean
}

export const SSO_DISCOVERY_FAILED: SsoDiscovery = {
  sso: false,
  enforced: false,
  idpName: null,
  label: null,
  failed: true
}

/** A provider name safe to put on a button. Anything odd becomes SSO. */
export function cleanIdpName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!s || s.length > 40 || /[<>]/.test(s)) return null
  return s
}

export function idpButtonName(raw: unknown): string {
  return cleanIdpName(raw) ?? 'SSO'
}

/**
 * A public label is allowed to be longer than a provider name. Pixel Office
 * accepts up to 100 characters (mb_strlen, so code points, not UTF-16 units).
 */
const PUBLIC_LABEL_MAX = 100

export function cleanPublicLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!s || [...s].length > PUBLIC_LABEL_MAX || /[<>]/.test(s)) return null
  return s
}

/** Continue-button name: the server's label, else the provider, else SSO. */
export function ssoContinueName(label: unknown, idpName: unknown): string {
  return cleanPublicLabel(label) ?? cleanIdpName(idpName) ?? 'SSO'
}

/**
 * Why the saved sign-in stopped working, from the 401 body. `sso` is the
 * organization's single sign-on session (sso_reauth). `token` is a personal
 * token that reached its expiry (token_expired), which is not an organization rule.
 */
export type SignInRenewal = 'sso' | 'token'

export function renewalOf(body: unknown): SignInRenewal | null {
  const code = errorCodeOf(body)
  if (code === SSO_REAUTH) return 'sso'
  if (code === TOKEN_EXPIRED) return 'token'
  return null
}

/**
 * Sign-in screen copy. Only an sso_reauth renewal uses the organization
 * sentence; every other expiry keeps the generic line. The renewal comes from
 * the main process (office status), not from an error string: after the first
 * 401 every other call says "Not connected", and the last one to land would win.
 */
export function signInWallMessage(renewal: unknown, generic: string): string {
  return renewal === 'sso' ? SSO_ORG_SIGN_IN : generic
}

export function errorCodeOf(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const code = (body as { error_code?: unknown }).error_code
  return typeof code === 'string' && code.length > 0 && code.length <= 64 ? code : null
}

function idpFrom(body: unknown): unknown {
  if (!body || typeof body !== 'object') return undefined
  const rec = body as { idp_name?: unknown; data?: unknown }
  if (typeof rec.idp_name === 'string') return rec.idp_name
  const data = rec.data
  if (data && typeof data === 'object' && typeof (data as { idp_name?: unknown }).idp_name === 'string') {
    return (data as { idp_name: string }).idp_name
  }
  return undefined
}

/** Parse a discover JSON body. Anything unexpected is a failure, not `sso: false`. */
export function parseSsoDiscoverBody(body: unknown): SsoDiscovery {
  if (!body || typeof body !== 'object') return SSO_DISCOVERY_FAILED
  const rec = body as { success?: unknown; data?: unknown }
  if (rec.success !== true || !rec.data || typeof rec.data !== 'object') return SSO_DISCOVERY_FAILED
  const data = rec.data as { sso?: unknown; enforced?: unknown; idp_name?: unknown; label?: unknown }
  if (typeof data.sso !== 'boolean') return SSO_DISCOVERY_FAILED
  if (!data.sso) return { sso: false, enforced: false, idpName: null, label: null, failed: false }
  return {
    sso: true,
    enforced: data.enforced === true,
    idpName: cleanIdpName(data.idp_name),
    label: cleanPublicLabel(data.label),
    failed: false
  }
}

/** Accept either a discover body or an already-normalized discovery. */
export function asSsoDiscovery(value: unknown): SsoDiscovery {
  if (!value || typeof value !== 'object') return SSO_DISCOVERY_FAILED
  const v = value as Partial<SsoDiscovery> & { success?: unknown; data?: unknown }
  if (v.success !== undefined || v.data !== undefined) return parseSsoDiscoverBody(value)
  if (typeof v.sso !== 'boolean' || typeof v.failed !== 'boolean') return SSO_DISCOVERY_FAILED
  if (v.failed || !v.sso) return { sso: false, enforced: false, idpName: null, label: null, failed: v.failed === true }
  return {
    sso: true,
    enforced: v.enforced === true,
    idpName: cleanIdpName(v.idpName),
    label: cleanPublicLabel(v.label),
    failed: false
  }
}

export interface PasswordLoginFailure {
  error: string
  errorCode?: typeof SSO_REQUIRED
  idpName?: string | null
}

/**
 * A password login that did not succeed. Only a 403 `sso_required` is the SSO
 * button. Any other status, including an unparseable body, stays a normal error.
 */
export function passwordLoginFailure(status: number, body: unknown, parsed: boolean): PasswordLoginFailure {
  if (!parsed || status !== 403 || errorCodeOf(body) !== SSO_REQUIRED) {
    const serverError = parsed && body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
      ? (body as { error: string }).error.trim()
      : ''
    return { error: serverError || `Login failed (${status})` }
  }
  const idpName = cleanIdpName(idpFrom(body))
  const serverError = typeof (body as { error?: unknown }).error === 'string'
    ? (body as { error: string }).error.trim()
    : ''
  const who = idpButtonName(idpName)
  return {
    error: serverError || `This account uses ${who}. Continue with ${who}.`,
    errorCode: SSO_REQUIRED,
    idpName
  }
}

/**
 * How an API reply bears on the saved sign-in.
 * `sso-renewal` — 401 sso_reauth / token_expired: clear the token, browser sign-in.
 * `transient` — 5xx, or a body that is not JSON: do not clear the token.
 * `other` — not one of those codes (a plain 401 still follows the existing path).
 */
export function isSsoRenewalBody(body: unknown): boolean {
  const code = errorCodeOf(body)
  return code === SSO_REAUTH || code === TOKEN_EXPIRED
}

export function classifyAuthReply(status: number, body: unknown, parsed: boolean): 'sso-renewal' | 'transient' | 'other' {
  if (status >= 500 && status <= 599) return 'transient'
  if (!parsed) return 'transient'
  if (status === 401 && isSsoRenewalBody(body)) return 'sso-renewal'
  return 'other'
}
