/**
 * Turn an office request failure into a sentence a person can act on.
 *
 * What reaches the renderer is the main process's own wording wrapped by Electron's
 * IPC layer, for example:
 *
 *   Error invoking remote method 'office:agents': Error: /api/offices → 500
 *
 * None of that helps the person looking at it: the channel name and the endpoint are
 * internals, and the number needs translating. This strips the wrapper and says what
 * a failed status means. A message that is already a sentence (a network hint from
 * main/netError, a workspace-folder problem) is returned as it is, minus the wrapper.
 */
const IPC_WRAPPER = /^Error invoking remote method '[^']*':\s*/
const ERROR_PREFIX = /^(?:Error:\s*)+/
/** main's `${path} → ${status}` (pixelOffice.ts), with an optional trailing detail. */
const ENDPOINT_STATUS = /^\/\S*\s*(?:→|->)\s*(\d{3})\b/

export function friendlyOfficeError(raw: string | null | undefined): string {
  const text = String(raw ?? '').replace(IPC_WRAPPER, '').replace(ERROR_PREFIX, '').trim()
  if (!text) return 'Something went wrong. Try again.'
  const m = text.match(ENDPOINT_STATUS)
  if (!m) return text
  const status = Number(m[1])
  // A redirect or other non-error status where an answer was expected: usually the
  // sign-in ended on the way. Never show the bare endpoint.
  if (status < 400) return `Pixel Office gave an unexpected answer (status ${status}). Try again; if it keeps happening, reconnect.`
  if (status >= 500) return `Pixel Office had a problem on its side (error ${status}). Try again in a moment.`
  if (status === 429) return 'Pixel Office is getting too many requests from this account. Wait a minute, then try again.'
  if (status === 404) return 'Pixel Office could not find that. It may have been deleted. Try again to refresh the list.'
  if (status === 403) return 'This account is not allowed to do that in Pixel Office. Ask the office owner for access, or reconnect with another account.'
  if (status === 401) return 'Your Pixel Office sign-in has expired. Reconnect to sign in again.'
  return `Pixel Office could not do that (error ${status}).`
}
