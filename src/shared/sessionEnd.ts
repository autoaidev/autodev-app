/**
 * Why a terminal session ended. Shown in the pane and on the card, always —
 * a human reason, an action, the exit code, and the last output lines,
 * with secrets removed.
 */

import { redactSecrets } from './redactSecrets'
import { EXIT_ROOT_BUSY, ROOT_BUSY_MESSAGE } from './loopExit'

export { redactSecrets } from './redactSecrets'

export type SessionEndReason = 'needs-auth' | 'node' | 'lock' | 'crash' | 'exit'
export type SessionEndAction = 'sign-in' | 'install-node' | 'restart' | 'open-logs'
export type SessionEndProvider = 'grok' | 'claude' | 'opencode' | 'copilot' | 'other'

export const NODE_DOWNLOAD_URL = 'https://nodejs.org/en/download'

export interface SessionEnd {
  exitCode: number | null
  /** One line for the tab badge. */
  summary: string
  /** Banner written into the terminal (exit code, then the last lines). */
  detail: string
  /** The CLI (or grok) said the user must sign in to grok. Other providers stay false. */
  needsGrokSignIn: boolean
  /** What the pane and the card branch on. `exit` is a clean end (no overlay). */
  reason: SessionEndReason
  /** Set only for `needs-auth`. Never assumed to be grok. */
  provider: SessionEndProvider | null
  /** The sentence the pane and the card show. */
  message: string
  actions: SessionEndAction[]
  /** The PTY never started. A loop stopped to make room can be brought back. */
  launchFailed?: boolean
}

/**
 * What the pane and the card show. A launch that never started drops the
 * generic Restart action: that button connects again and clears Restart
 * previous, which is the only way back to the loop that was stopped.
 */
export function presentSessionEnd(end: SessionEnd): SessionEnd {
  if (!end.launchFailed || !end.actions.includes('restart')) return end
  return { ...end, actions: end.actions.filter((a) => a !== 'restart') }
}

/**
 * The loop actually stopped for reauth. autodev-cli 1.10.24 prints this and
 * then exits 0 (the pause does not hold the event loop). These phrases are the
 * banner itself, not something a finished answer would print.
 */
const HARD_SIGNOUT = /reauthentication required|authentication required\s*\(|pausing loop until re-auth|auth\.json missing|Failed\(\s*ManualLogin\s*\)|silent refresh (?:failed|error)/i
/**
 * grok's own logged-out strings. They count only when the process exited
 * non-zero. A clean exit and a grok login transcript that succeeded do not
 * ask for sign-in.
 */
const SOFT_SIGNOUT = /not signed in|grok login\b|--device[- ]?code\b|\bXAI_API_KEY\b|authenticate without a browser/i

const NODE_PROBLEM = /ERR_REQUIRE_ESM|Node\.js 22\.12|needs Node\.js 22|Node binary was not found|Install Node\.js 22\.12|AutoDev needs Node\.js 22\.12/i

const NAMED_AUTH = /authentication required\s*\(\s*([^)]+?)\s*\)/i
const CLAUDE_AUTH = /not logged in\s*[·•.\-|]?\s*please run \/login|please run \/login/i

/* eslint-disable no-control-regex */
const CSI = /\x1b\[[0-9;?:]*[ -/]*[@-~]/g
const OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g
const SINGLE = /\x1b[@-_]/g
/* eslint-enable no-control-regex */

/** Drop ANSI colour and cursor codes so a reason line is plain text. */
export function stripTerminal(s: string): string {
  return s.replace(OSC, '').replace(CSI, '').replace(SINGLE, '').replace(/\x1b/g, '')
}

const TAIL_LINES = 8
const LINE_MAX = 240

/**
 * Card overlay for a reason. A clean exit stays a plain Offline card.
 * needs-auth and a real failure (node, lock, crash) do not.
 */
export function paneEndKind(reason: SessionEndReason | null | undefined): 'needs-auth' | 'error' | null {
  if (reason === 'needs-auth') return 'needs-auth'
  if (reason === 'node' || reason === 'lock' || reason === 'crash') return 'error'
  return null
}

function providerFamily(raw: string): SessionEndProvider {
  const n = raw.toLowerCase()
  if (n.includes('grok')) return 'grok'
  if (n.includes('claude')) return 'claude'
  if (n.includes('opencode') || n.includes('open-code')) return 'opencode'
  if (n.includes('copilot')) return 'copilot'
  return 'other'
}

function namedIn(text: string, who: 'opencode' | 'copilot' | 'claude' | 'grok'): boolean {
  if (who === 'opencode') return /opencode|open-code/i.test(text)
  if (who === 'copilot') return /copilot/i.test(text)
  if (who === 'claude') return /claude/i.test(text)
  return /grok|XAI_API_KEY|auth\.json|device[- ]?code/i.test(text)
}

/** A sign-in phrase that is not, by itself, the CLI's reauth banner. */
function looseAuth(text: string): boolean {
  return /auth login|not (?:logged|signed) in|sign in|authenticate|\/login/i.test(text)
}

function detectAuth(exitCode: number | null, text: string): SessionEndProvider | null {
  const named = NAMED_AUTH.exec(text)
  if (named) return providerFamily(named[1])
  const failed = exitCode !== 0 && exitCode != null
  const hard = HARD_SIGNOUT.test(text)
  // "please run /login" and "not signed in" in a clean transcript are not a
  // failure. They count when the process actually failed, or when the CLI
  // printed its reauth banner (that one exits 0).
  const counts = failed || hard
  if (counts && namedIn(text, 'opencode') && (hard || looseAuth(text))) return 'opencode'
  if (counts && namedIn(text, 'copilot') && (hard || looseAuth(text))) return 'copilot'
  if (counts && (CLAUDE_AUTH.test(text) || (namedIn(text, 'claude') && (hard || looseAuth(text))))) return 'claude'
  if (hard) return 'grok'
  if (failed && SOFT_SIGNOUT.test(text)) {
    if (namedIn(text, 'claude')) return 'claude'
    if (namedIn(text, 'opencode')) return 'opencode'
    if (namedIn(text, 'copilot')) return 'copilot'
    if (namedIn(text, 'grok')) return 'grok'
    // No provider in the text. Do not call every sign-in "grok".
    return 'other'
  }
  return null
}

function authCopy(provider: SessionEndProvider): { summary: string; message: string } {
  switch (provider) {
    case 'grok':
      return {
        summary: 'grok needs sign-in',
        message: 'Grok needs sign-in. Run `grok login`, then connect again.'
      }
    case 'claude':
      return {
        summary: 'Claude needs sign-in',
        message: 'Claude needs sign-in. Run `claude`, then connect again.'
      }
    case 'opencode':
      return {
        summary: 'OpenCode needs sign-in',
        message: 'OpenCode needs sign-in. Run `opencode auth login`, then connect again.'
      }
    case 'copilot':
      return {
        summary: 'GitHub Copilot needs sign-in',
        message: 'GitHub Copilot needs sign-in. Run `copilot`, then connect again.'
      }
    default:
      return {
        summary: 'Needs sign-in',
        message: 'This agent needs sign-in. Sign in with its own command, then connect again.'
      }
  }
}

interface PreparedTail {
  /** Full redacted text, used to classify (a reason can sit above the last lines). */
  full: string
  lines: string[]
}

function prepareTail(rawTail: string): PreparedTail {
  // Redact the whole tail before splitting. A PEM body spans lines; doing it
  // per line leaves the key material in the banner.
  const full = redactSecrets(stripTerminal(rawTail || ''))
  const lines = full
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/g, '').trim())
    .filter((l) => l.length > 0)
    .slice(-TAIL_LINES)
    .map((l) => (l.length > LINE_MAX ? `${l.slice(0, LINE_MAX)}…` : l))
  return { full, lines }
}

/**
 * Build the session-end banner from the PTY's exit code and the tail of its
 * output (stdout and stderr are one stream). Empty output still names the code.
 */
/** The CLI's own "signed in again" lines. A reauth banner above one is history. */
const RESUMED = /resuming (?:the )?(?:paused )?loop|resuming loop automatically/gi

/** Only what the loop printed after it last resumed. */
function sinceLastResume(text: string): string {
  let at = -1
  for (const m of text.matchAll(RESUMED)) at = (m.index ?? 0) + m[0].length
  return at < 0 ? text : text.slice(at)
}

export function describeSessionEnd(exitCode: number | null, rawTail: string): SessionEnd {
  const { full, lines } = prepareTail(rawTail)
  const codeLabel = exitCode == null ? '?' : String(exitCode)
  // A loop that paused for sign-in, got it, and resumed (CLI #15 keeps the same
  // process alive) must not end as "needs sign-in" when it later crashes or stops.
  const provider = detectAuth(exitCode, sinceLastResume(full))
  let reason: SessionEndReason
  let summary: string
  let message: string
  let actions: SessionEndAction[]
  let who: SessionEndProvider | null = null

  // Exit 75 is the lock, even if an earlier line mentioned Node or sign-in.
  // A clean exit (0) that only mentions the Node requirement is not a failure.
  if (exitCode === EXIT_ROOT_BUSY) {
    reason = 'lock'
    summary = 'already running in this folder (exit 75)'
    message = ROOT_BUSY_MESSAGE
    actions = ['restart']
  } else if (exitCode !== 0 && NODE_PROBLEM.test(full)) {
    reason = 'node'
    summary = 'Install Node 22.12+'
    message = `Install Node.js 22.12 or newer (${NODE_DOWNLOAD_URL}), or use the Node shipped with AutoDev.`
    actions = ['install-node', 'restart']
  } else if (provider) {
    const copy = authCopy(provider)
    reason = 'needs-auth'
    who = provider
    summary = copy.summary
    message = copy.message
    actions = ['sign-in']
  } else if (exitCode === 0) {
    reason = 'exit'
    summary = lines.length > 0 ? `exit ${codeLabel} — ${lines[lines.length - 1]}` : `exit ${codeLabel} — no output`
    message = summary
    actions = []
  } else {
    reason = 'crash'
    summary = lines.length > 0 ? `exit ${codeLabel} — ${lines[lines.length - 1]}` : `exit ${codeLabel} — no output`
    // First line carries the code and the last line, so a one-line card still
    // shows both. The rest of the tail follows for the tooltip and the pane.
    message = lines.length > 0
      ? [`Exit ${codeLabel} — ${lines[lines.length - 1]}`, ...lines].join('\n')
      : `Exit ${codeLabel}. No output.`
    actions = ['open-logs', 'restart']
  }

  const head = reason === 'needs-auth'
    ? `session ended — ${summary} (exit ${codeLabel})`
    : `session ended — exit ${codeLabel}`
  const detail = [head, ...lines].join('\n')
  return {
    exitCode,
    summary,
    detail,
    needsGrokSignIn: reason === 'needs-auth' && who === 'grok',
    reason,
    provider: who,
    message,
    actions
  }
}
