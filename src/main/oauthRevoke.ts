/**
 * RFC 7009 revocation for the desktop public client.
 * Pixel Office and SyntheticMem accept a form or JSON body: token + client_id.
 * HTTP 200 means the token is revoked or was already unknown. 404/405 means
 * this server has no revoke route yet.
 */
import { DESKTOP_CLIENT_ID, issuerOrigin } from './oauthPkce'

export async function revokeOAuthToken(
  issuer: string,
  token: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: true } | { error: string }> {
  const origin = issuerOrigin(issuer)
  if (!origin) return { error: 'Server URL must use https:// (http is only allowed for localhost).' }
  const secret = String(token ?? '')
  if (!secret || secret.length > 512 || /[\s\u0000]/.test(secret)) return { error: 'Refusing to revoke a malformed token.' }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 15_000)
  if (typeof timer.unref === 'function') timer.unref()
  try {
    const response = await fetchImpl(`${origin}/oauth/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ token: secret, client_id: DESKTOP_CLIENT_ID }),
      redirect: 'error',
      signal: ac.signal
    })
    if (response.status === 404 || response.status === 405) return { error: 'This server has no token revoke yet.' }
    if (!response.ok) return { error: `The server did not revoke the token (${response.status}).` }
    return { ok: true }
  } catch (e) {
    const name = (e as { name?: string })?.name
    if (name === 'TimeoutError' || name === 'AbortError') return { error: 'The server did not answer the revoke request.' }
    return { error: 'Could not reach the server to revoke the token.' }
  } finally {
    clearTimeout(timer)
  }
}
