/**
 * Why a terminal session ended. Shown in the pane and on the tab, always —
 * exit code plus the last output lines, with secrets removed.
 */

export interface SessionEnd {
  exitCode: number | null
  /** One line for the tab badge. */
  summary: string
  /** Banner written into the terminal (exit code, then the last lines). */
  detail: string
  /** The CLI (or grok) said the user must sign in to grok. */
  needsGrokSignIn: boolean
}

/**
 * The loop actually stopped for grok reauth. autodev-cli 1.10.24 prints this and
 * then exits 0 (the pause does not hold the event loop). These phrases are the
 * banner itself, not something a finished answer or a Claude pane would print.
 */
const HARD_SIGNOUT = /reauthentication required|authentication required\s*\(|pausing loop until re-auth|auth\.json missing|Failed\(\s*ManualLogin\s*\)|silent refresh (?:failed|error)/i
/**
 * grok's own logged-out strings. They count only when the process exited
 * non-zero. A clean exit, a Claude "not logged in" hint, and a grok login
 * transcript that succeeded do not ask for sign-in.
 */
const SOFT_SIGNOUT = /not signed in|grok login\b|--device[- ]?code\b|\bXAI_API_KEY\b|authenticate without a browser/i

const BEARER = /Bearer\s+\S+/gi
const SECRET_ASSIGN = /("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization|bearer)"\s*:\s*")([^"]*)(")/gi
const FLAG = /(^|[\s])(--?(?:key|token|api[-_]?key|secret|password|auth(?:orization)?|bearer)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi
const URL_USER = /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^@\s/]+)(@)/gi
const QUERY = /([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)=)[^&\s#]+/gi
const PREFIX = /\b(?:agt|pat|sk|xai|gh[pousr]|github_pat|msk)_[A-Za-z0-9_-]{6,}\b/g
/** Shapes the CLI's outbound redactor (core/redactSecrets) also removes. */
const VENDOR = /\bAIza[0-9A-Za-z_-]{25,}|\bxox[baprs]-[0-9A-Za-z-]{20,}|\bAKIA[0-9A-Z]{16}\b/g
const PEM = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g
/** Session cookies and OAuth codes / id tokens in a callback URL or a header. */
const COOKIE = /((?:laravel_session|XSRF-TOKEN)=)[^\s;,&]{8,}/gi
const OAUTH_QUERY = /([?&#](?:code|id_token|client_secret)=)[^&\s#]+/gi
const SK_HYPHEN = /\bsk-[A-Za-z0-9_-]{12,}\b/g
const XAI_HYPHEN = /\bxai-[A-Za-z0-9_-]{12,}\b/g
/** `XAI_API_KEY=…`, `api_key: …`, `token=…` — the value, not the label. */
const ASSIGN = /((?:XAI_API_KEY|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)["']?\s*[:=]\s*["']?)([^\s"'`,;]{6,})/gi
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g

/* eslint-disable no-control-regex */
const CSI = /\x1b\[[0-9;?:]*[ -/]*[@-~]/g
const OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g
const SINGLE = /\x1b[@-_]/g
/* eslint-enable no-control-regex */

/** Drop ANSI colour and cursor codes so a reason line is plain text. */
export function stripTerminal(s: string): string {
  return s.replace(OSC, '').replace(CSI, '').replace(SINGLE, '').replace(/\x1b/g, '')
}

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

const TAIL_LINES = 8
const LINE_MAX = 240

function lastLines(tail: string): string[] {
  return stripTerminal(tail)
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/g, '').trim())
    .filter((l) => l.length > 0)
    .slice(-TAIL_LINES)
    // Redact before the length cap. Cutting first can leave the start of a
    // token (the prefix no longer matches) in the banner.
    .map(redactSecrets)
    .map((l) => (l.length > LINE_MAX ? `${l.slice(0, LINE_MAX)}…` : l))
}

/**
 * Build the session-end banner from the PTY's exit code and the tail of its
 * output (stdout and stderr are one stream). Empty output still names the code.
 */
export function describeSessionEnd(exitCode: number | null, rawTail: string): SessionEnd {
  const lines = lastLines(rawTail || '')
  const joined = lines.join('\n')
  // Hard banner: the CLI logged the reauth pause (exit code is often 0).
  // Soft strings: grok's own logged-out text, and only when the process failed.
  const needsGrokSignIn = HARD_SIGNOUT.test(joined) || (exitCode !== 0 && exitCode != null && SOFT_SIGNOUT.test(joined))
  const codeLabel = exitCode == null ? '?' : String(exitCode)
  let summary: string
  if (needsGrokSignIn) summary = 'grok needs sign-in'
  else if (exitCode === 75) summary = 'already running in this folder (exit 75)'
  else if (lines.length > 0) summary = `exit ${codeLabel} — ${lines[lines.length - 1]}`
  else summary = `exit ${codeLabel} — no output`
  const head = needsGrokSignIn
    ? `session ended — grok needs sign-in (exit ${codeLabel})`
    : `session ended — exit ${codeLabel}`
  const detail = [head, ...lines].join('\n')
  return { exitCode, summary, detail, needsGrokSignIn }
}
