/**
 * One secret redactor for session-end banners and the on-disk main log.
 *
 * Same shapes the CLI's core/redactSecrets.ts removes, plus the shorter
 * minimums this app already tested (`agt_` / `pat_` of 8+, Bearer of 12+).
 * The placeholder is `[redacted]` (the app's), not the CLI's `sk-REDACTED`.
 * PEM blocks are removed across lines: the pattern runs on the whole string.
 */

const BEARER = /Bearer\s+\S+/gi
const SECRET_ASSIGN = /("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization|bearer)"\s*:\s*")([^"]*)(")/gi
const FLAG = /(^|[\s])(--?(?:key|token|api[-_]?key|secret|password|auth(?:orization)?|bearer)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi
const URL_USER = /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^@\s/]+)(@)/gi
const QUERY = /([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)=)[^&\s#]+/gi
const PREFIX = /\b(?:agt|pat|sk|xai|gh[pousr]|github_pat|msk)_[A-Za-z0-9_-]{6,}\b/g
/** Vendor tokens the CLI's outbound redactor also removes. */
const VENDOR = /\bAIza[0-9A-Za-z_-]{25,}|\bxox[baprs]-[0-9A-Za-z-]{20,}|\bAKIA[0-9A-Z]{16}\b|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/g
/** Whole key, including a body that spans lines, through END or the end of the text. */
const PEM = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g
const COOKIE = /((?:laravel_session|XSRF-TOKEN)=)[^\s;,&]{8,}/gi
const OAUTH_QUERY = /([?&#](?:code|id_token|client_secret)=)[^&\s#]+/gi
const SK_HYPHEN = /\bsk-[A-Za-z0-9_-]{12,}\b/g
const XAI_HYPHEN = /\bxai-[A-Za-z0-9_-]{12,}\b/g
const ASSIGN = /((?:XAI_API_KEY|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)["']?\s*[:=]\s*["']?)([^\s"'`,;]{6,})/gi
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g

/** Replace credentials with `[redacted]`. Paths and ordinary prose stay. */
export function redactSecrets(text: string): string {
  if (!text) return text
  return text
    .replace(PEM, '[redacted private key]')
    .replace(BEARER, 'Bearer [redacted]')
    .replace(SECRET_ASSIGN, '$1[redacted]$3')
    .replace(ASSIGN, '$1[redacted]')
    .replace(FLAG, (_all, lead: string, flag: string) => `${lead}${flag}[redacted]`)
    .replace(URL_USER, '$1[redacted]$3')
    .replace(QUERY, '$1[redacted]')
    .replace(OAUTH_QUERY, '$1[redacted]')
    .replace(COOKIE, '$1[redacted]')
    .replace(VENDOR, '[redacted]')
    .replace(JWT, '[redacted]')
    .replace(SK_HYPHEN, '[redacted]')
    .replace(XAI_HYPHEN, '[redacted]')
    .replace(PREFIX, '[redacted]')
}
