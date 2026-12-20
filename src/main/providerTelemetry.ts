// Claude Code / opencode telemetry — app side of the CLI's core/providerTelemetry.ts
// (1.10.12), next to grokTrace.ts. `claudeTelemetry` / `opencodeTelemetry` in
// ~/.autodev/config.json (default false) are the one source of truth. The loop CLI
// covers what it starts; this covers the terminals the APP opens (Operate).

import { grokTraceEnv, getConfigFlag } from './grokTrace'

type Family = 'claude' | 'opencode'

/** Keep in step with TELEMETRY_OFF_ENV in autodev-cli src/core/providerTelemetry.ts,
 *  which says why DISABLE_TELEMETRY is left out (Remote Control). */
export const TELEMETRY_OFF_ENV: Record<Family, Record<string, string>> = {
  claude: {
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_FEEDBACK_COMMAND: '1',
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1'
  },
  opencode: { OPENCODE_DISABLE_SHARE: '1' }
}

const ON = /^(1|on|true|yes|enabled?)$/i
const OFF = /^(0|off|false|no|disabled?)$/i

/** Env to ADD for a terminal: the off switches the user has not exported themselves
 *  (even empty), plus the mark that tells an `autodev` run in it they are ours. PURE. */
export function telemetryOffEnv(family: Family, env: NodeJS.ProcessEnv, optedIn: boolean): Record<string, string> {
  const F = family.toUpperCase()
  const o = String(env[`AUTODEV_${F}_TELEMETRY`] ?? '').trim()
  if (ON.test(o) || (optedIn && !OFF.test(o))) return {}
  const mine = Object.entries(TELEMETRY_OFF_ENV[family]).filter(([k]) => env[k] === undefined)
  return mine.length ? { ...Object.fromEntries(mine), [`AUTODEV_${F}_TELEMETRY_INJECTED`]: mine.map(([k]) => k).join(',') } : {}
}

/** Everything to add to a terminal the app opens: claude, opencode and grok. */
export function providerTelemetryEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return {
    ...telemetryOffEnv('claude', env, getConfigFlag('claudeTelemetry')),
    ...telemetryOffEnv('opencode', env, getConfigFlag('opencodeTelemetry')),
    ...grokTraceEnv(env, getConfigFlag('grokTraceUpload'))
  }
}
