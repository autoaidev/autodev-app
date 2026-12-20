// grok session-trace upload — app side of the CLI's tracePolicy (autodev-cli
// src/providers/grok/tracePolicy.ts, 1.10.9). The CLI's ~/.autodev/config.json
// `grokTraceUpload` (default false) is the ONE source of truth, so the Settings
// toggle and `autodev config set grokTraceUpload … --user` always agree.
//
// The loop CLI applies the policy to every grok it starts. This module covers the
// grok processes the APP starts itself (Operate PTYs: `grok --continue`).

import { homedir } from 'os'
import * as nodePath from 'path'
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync } from 'fs'

export const GROK_TRACE_ENV = 'GROK_TELEMETRY_TRACE_UPLOAD'
const MARK = 'AUTODEV_GROK_TRACE_INJECTED'
const ON = /^(1|on|true|yes|enabled?)$/i
const OFF = /^(0|off|false|no|disabled?)$/i

function configFile(): string { return nodePath.join(homedir(), '.autodev', 'config.json') }

function readConfig(file: string): Record<string, unknown> | null {
  try {
    const o = JSON.parse(readFileSync(file, 'utf8'))
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : null
  } catch { return null }
}

/** The CLI's opt-in flags for what a provider may send (all default false). */
export type TelemetryFlag = 'grokTraceUpload' | 'claudeTelemetry' | 'opencodeTelemetry'

export function getConfigFlag(key: TelemetryFlag, file: string = configFile()): boolean {
  const v = readConfig(file)?.[key]
  return v === true || (typeof v === 'string' && ON.test(v))
}

/** Is sharing grok session traces with xAI turned on (config `grokTraceUpload`)? */
export const getGrokTraceUpload = (file?: string): boolean => getConfigFlag('grokTraceUpload', file)
export const setGrokTraceUpload = (on: boolean, file?: string): boolean => setConfigFlag('grokTraceUpload', on, file)

/** Write one flag into ~/.autodev/config.json (merge, 0600, atomic). */
export function setConfigFlag(key: TelemetryFlag, on: boolean, file: string = configFile()): boolean {
  try {
    let obj: Record<string, unknown> = {}
    if (existsSync(file)) {
      const parsed = readConfig(file)
      if (!parsed) return false // never clobber a file we can't parse (it holds the login token)
      obj = parsed
    }
    obj[key] = !!on
    mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.autodev-app-${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch { /* best effort */ }
    renameSync(tmp, file)
    return true
  } catch { return false }
}

/**
 * Env to ADD for a grok child the app spawns: `GROK_TELEMETRY_TRACE_UPLOAD=false`
 * unless the user opted in (config / AUTODEV_GROK_TRACE_UPLOAD=on) or exported
 * GROK_TELEMETRY_TRACE_UPLOAD themselves. PURE given its inputs.
 */
export function grokTraceEnv(env: NodeJS.ProcessEnv, optedIn: boolean): Record<string, string> {
  if (String(env[GROK_TRACE_ENV] ?? '').trim() && !env[MARK]) return {} // the user's own value
  const ad = String(env['AUTODEV_GROK_TRACE_UPLOAD'] ?? '').trim()
  const upload = ON.test(ad) ? true : OFF.test(ad) ? false : optedIn
  return upload ? {} : { [GROK_TRACE_ENV]: 'false', [MARK]: '1' }
}
