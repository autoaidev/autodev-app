/**
 * Startup check for hook commands that point at an app binary.
 *
 * When the bundled CLI can run `hooks doctor --fix`, that command repairs each
 * known workspace that actually has a bad AutoDev entry. An older CLI is
 * report-only: the app names the files and does not rewrite them. User hook
 * entries are never edited here.
 *
 * Support comes from the CLI version (the copy staged at build time, and
 * `autodev --version`) or from `autodev hooks doctor --json` when the CLI
 * prints that probe. Help text is not consulted.
 *
 * A CLI that still writes hooks when no Node is available is repaired only
 * after its own install step has finished (it printed the install result, or
 * the process exited). There is no delay.
 *
 * Electron-free.
 */
import { existsSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { writeFileAtomic } from './mcpJsonEdit'
import { compareVersions } from './updateFlow'
import {
  HOOK_REPAIR_UNAVAILABLE_NOTICE,
  NO_NODE_HOOK_NOTICE,
  findUnsafeHookCommands,
  scrubUnsafeHookText
} from './hookRuntime'

/**
 * First published CLI that ships `hooks doctor --fix`.
 * autodev-cli 1.10.29 (and every earlier release) has `hooks prune` only.
 */
export const HOOKS_DOCTOR_MIN_VERSION = '1.10.30'

/** Settings files the CLI writes AutoDev hook commands into. */
export const HOOK_SETTINGS_FILES = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.github/copilot/settings.json',
  '.github/copilot/settings.local.json',
  '.autodev/claude-settings.json'
]

/**
 * Lines the CLI prints only after `installHooks` has returned.
 * `autodev start` logs the scaffold line after the install call; `init` and
 * `connect` log the installed / skipped lines themselves.
 */
export const CLI_INSTALL_DONE_MARKERS = [
  'Installed agent hooks',
  'Agent hooks already installed',
  'Hooks install skipped',
  'Hooks not installed',
  'hooks installed for the AutoDev loop',
  'hooks installed (Claude + Copilot)',
  'hooks install skipped',
  'No TODO.md found — created a starter'
] as const

export function hookSettingPaths(dir: string, exists: (p: string) => boolean = existsSync): string[] {
  return HOOK_SETTINGS_FILES.map((rel) => join(dir, rel)).filter((file) => exists(file))
}

function readText(file: string): string | null {
  try { return readFileSync(file, 'utf8') } catch { return null }
}

/** How many AutoDev hook entries in `dir` run something other than node. */
export function countUnsafeHooks(dir: string, execPath: string, platform: NodeJS.Platform = process.platform): number {
  let n = 0
  for (const file of hookSettingPaths(dir)) {
    const text = readText(file)
    if (text === null) continue
    n += findUnsafeHookCommands(text, execPath, platform).length
  }
  return n
}

/**
 * Drop unsafe AutoDev hook entries only when this run created them
 * (`before` was 0 and the files now contain some). Existing bad commands are
 * left for `hooks doctor --fix` or the startup report.
 * Returns how many entries were removed. User entries are kept.
 */
export function scrubFreshUnsafeHooks(dir: string, before: number, execPath: string, platform: NodeJS.Platform = process.platform): number {
  if (before > 0) return 0
  if (countUnsafeHooks(dir, execPath, platform) === 0) return 0
  let removed = 0
  for (const file of hookSettingPaths(dir)) {
    const text = readText(file)
    if (text === null) continue
    const next = scrubUnsafeHookText(text, execPath, platform)
    if ('error' in next || next.removed === 0) continue
    try {
      writeFileAtomic(file, next.text)
      removed += next.removed
    } catch { /* leave the file; the report still names it */ }
  }
  return removed
}

/** First x.y.z (optional prerelease) in `autodev --version` or a package version. A leading `v` is allowed. */
export function parseAutodevVersion(text: string | null | undefined): string | null {
  if (!text) return null
  const m = String(text).match(/(?:^|[^A-Za-z0-9])v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i)
  return m ? m[1] : null
}

/** True when `version` is {@link HOOKS_DOCTOR_MIN_VERSION} or newer. */
export function versionHasHooksDoctor(version: string | null | undefined): boolean {
  const v = parseAutodevVersion(version ?? '')
  if (!v) return false
  return compareVersions(v, HOOKS_DOCTOR_MIN_VERSION) >= 0
}

/** Unknown, new enough, or a prerelease of the first doctor release. Older releases are not probed. */
export function versionMightOfferHooksDoctor(version: string | null): boolean {
  if (!version) return true
  if (versionHasHooksDoctor(version)) return true
  return version.startsWith(`${HOOKS_DOCTOR_MIN_VERSION}-`)
}

/**
 * `autodev hooks doctor --json` capability.
 * `supportsFix` (top level or under `doctor`) is explicit. A bare top-level
 * `fix` is NOT read: a doctor report printed as JSON would naturally carry
 * `"fix": false` for "this run did not fix", which must not turn repair off
 * on a CLI that has `--fix`. `{ "command": "hooks doctor" }` or
 * `{ "doctor": true }` means the CLI offers the doctor (and `--fix`, unless
 * `doctor.fix` is false). Any other object is not a probe answer.
 * No released CLI prints this yet (1.10.30 answers `unknown option '--json'`),
 * so today the version decides.
 */
export function hooksDoctorJsonSupportsFix(payload: unknown): boolean | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const o = payload as Record<string, unknown>
  if (typeof o.supportsFix === 'boolean') return o.supportsFix
  const doctor = o.doctor
  if (doctor && typeof doctor === 'object' && !Array.isArray(doctor)) {
    const d = doctor as Record<string, unknown>
    if (typeof d.fix === 'boolean') return d.fix
    if (d.available === true && d.fix !== false) return true
  }
  if (doctor === true) return true
  if (o.command === 'hooks doctor' || o.name === 'hooks doctor') return true
  return null
}

/**
 * Whether this CLI may rewrite hooks.
 * A JSON probe answer wins. Otherwise the version `autodev --version` printed
 * wins, and the build-time package version is the fallback when `--version`
 * did not parse. Help text is ignored, even when it contains `--fix`.
 */
export function decideHooksDoctorMode(input: {
  bundledVersion?: string | null
  versionText?: string | null
  doctorJson?: unknown | null
}): 'fix' | 'report' {
  if (input.doctorJson != null) {
    const fromJson = hooksDoctorJsonSupportsFix(input.doctorJson)
    if (fromJson !== null) return fromJson ? 'fix' : 'report'
  }
  const reported = parseAutodevVersion(input.versionText ?? '')
  const version = reported ?? parseAutodevVersion(input.bundledVersion ?? '')
  if (version && versionHasHooksDoctor(version)) return 'fix'
  return 'report'
}

/** Version field of the CLI package that ships `bin/autodev.js` (written at build time). */
export function bundledCliVersionFromEntry(cliJs: string | null | undefined, read: (p: string) => string = (p) => readFileSync(p, 'utf8')): string | null {
  if (!cliJs) return null
  try {
    const pkg = JSON.parse(read(join(dirname(dirname(cliJs)), 'package.json'))) as { version?: unknown }
    return typeof pkg.version === 'string' ? parseAutodevVersion(pkg.version) : null
  } catch {
    return null
  }
}

export function parseFirstJson(text: string): unknown | undefined {
  const start = text.indexOf('{')
  if (start < 0) return undefined
  const slice = text.slice(start)
  try { return JSON.parse(slice) } catch { /* trailing log lines */ }
  const end = text.lastIndexOf('}')
  if (end <= start) return undefined
  try { return JSON.parse(text.slice(start, end + 1)) } catch { return undefined }
}

export interface CliTextResult { stdout: string; stderr: string; code: number }

const UNKNOWN_DOCTOR = /unknown command|unknown option/i

/**
 * Ask the CLI what it can do. An older version skips the JSON probe (that
 * command is not there). A version at or above the floor, or an unreadable
 * version, runs `hooks doctor --json` and trusts that document when it is one.
 */
export async function probeHooksDoctorSupport(
  run: (args: string[]) => Promise<CliTextResult>,
  bundledVersion: string | null
): Promise<'fix' | 'report'> {
  let versionText = ''
  try {
    const v = await run(['--version'])
    versionText = `${v.stdout}\n${v.stderr}`
  } catch { versionText = '' }
  const reported = parseAutodevVersion(versionText)
  const version = reported ?? parseAutodevVersion(bundledVersion ?? '')
  let doctorJson: unknown | null = null
  if (versionMightOfferHooksDoctor(version)) {
    try {
      const r = await run(['hooks', 'doctor', '--json'])
      const text = `${r.stdout}\n${r.stderr}`
      if (!UNKNOWN_DOCTOR.test(text)) {
        const parsed = parseFirstJson(r.stdout) ?? parseFirstJson(text)
        if (parsed !== undefined) doctorJson = parsed
      }
    } catch { /* version still decides */ }
  }
  return decideHooksDoctorMode({ bundledVersion, versionText, doctorJson })
}

let cachedMode: Promise<'fix' | 'report'> | null = null

/** One probe per process. A failed probe is not remembered. */
export function cachedHooksDoctorMode(load: () => Promise<'fix' | 'report'>): Promise<'fix' | 'report'> {
  if (!cachedMode) {
    const p = load()
    cachedMode = p
    p.catch(() => { if (cachedMode === p) cachedMode = null })
  }
  return cachedMode
}

export function resetHooksDoctorSupportCache(): void {
  cachedMode = null
}

/** True when `text` includes a line the CLI prints after hook install returns. */
export function cliOutputMarksInstallDone(text: string): boolean {
  return CLI_INSTALL_DONE_MARKERS.some((m) => text.includes(m))
}

/**
 * Resolves when the CLI has finished its install step: a chunk contains an
 * install-done marker, or `onExit` runs. No timer. `subscribe` returns an
 * unsubscribe. Chunks are buffered so a marker split across reads still matches.
 */
export function whenInstallOutput(
  subscribe: (onChunk: (text: string) => void, onExit: () => void) => () => void
): Promise<void> {
  return new Promise((resolve) => {
    let buf = ''
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      try { unsub() } catch { /* already gone */ }
      resolve()
    }
    const unsub = subscribe((text) => {
      buf = (buf + text).slice(-8000)
      if (cliOutputMarksInstallDone(buf)) finish()
    }, finish)
  })
}

export interface AfterInstallRepairOptions {
  dir: string
  execPath: string
  platform?: NodeJS.Platform
  /** Unsafe AutoDev entries counted before this CLI process was spawned. */
  before: number
  /** Resolves after the CLI's install step, not after a delay. */
  installed: Promise<void>
  mode: () => Promise<'fix' | 'report'>
  /** `hooks doctor --fix` for one workspace. Called only when that folder has a bad entry. */
  fix: (dir: string) => Promise<CliTextResult>
  notify: (message: string) => void
}

/**
 * After the CLI finishes installing hooks, repair a folder that has a bad
 * AutoDev entry when this CLI can. Otherwise, if this start is what wrote the
 * entry, report it and leave every hook file unchanged.
 */
export async function repairHooksAfterCliInstall(opts: AfterInstallRepairOptions): Promise<void> {
  const modePromise = opts.mode()
  try { await opts.installed } catch { return }
  const platform = opts.platform ?? process.platform
  let after = 0
  try { after = countUnsafeHooks(opts.dir, opts.execPath, platform) } catch { return }
  if (after === 0) return
  let mode: 'fix' | 'report' = 'report'
  try { mode = await modePromise } catch { mode = 'report' }
  if (mode === 'fix') {
    try {
      const r = await opts.fix(opts.dir)
      if (UNKNOWN_DOCTOR.test(`${r.stdout}\n${r.stderr}`)) opts.notify(HOOK_REPAIR_UNAVAILABLE_NOTICE)
    } catch { /* leave the files */ }
    return
  }
  if (opts.before === 0) opts.notify(HOOK_REPAIR_UNAVAILABLE_NOTICE)
}

export interface HookAuditOptions {
  dirs: string[]
  execPath: string
  platform?: NodeJS.Platform
  /** Set by the caller when it already probed. Otherwise version + JSON below decide. */
  mode?: 'fix' | 'report'
  bundledVersion?: string | null
  /** stdout+stderr of `autodev --version`. */
  versionText?: string | null
  /** Parsed `autodev hooks doctor --json`, or null when the CLI did not offer it. */
  doctorJson?: unknown | null
  /** Run `hooks doctor --fix` in one workspace. Only a folder with a bad entry is passed. */
  fix: (dir: string) => Promise<CliTextResult>
  notify: (message: string) => void
}

export interface HookAuditResult {
  mode: 'fix' | 'report'
  /** Workspaces whose hook files contain an unsafe AutoDev command and were not rewritten. */
  reported: string[]
  /** Workspaces passed to `hooks doctor --fix`. */
  fixed: string[]
  notice: string | null
}

function workspacesWithUnsafeHooks(dirs: string[], execPath: string, platform: NodeJS.Platform): string[] {
  const out: string[] = []
  for (const dir of dirs) {
    if (countUnsafeHooks(dir, execPath, platform) > 0) out.push(dir)
  }
  return out
}

/**
 * On app start: repair known workspaces that have a bad AutoDev entry when the
 * CLI can, otherwise report them. Does not rewrite hook files itself, and
 * never calls `--fix` for a folder whose hooks are fine.
 */
export async function auditHookWorkspaces(opts: HookAuditOptions): Promise<HookAuditResult> {
  const platform = opts.platform ?? process.platform
  const canFix = (opts.mode ?? decideHooksDoctorMode(opts)) === 'fix'
  const bad = workspacesWithUnsafeHooks(opts.dirs, opts.execPath, platform)
  if (!bad.length) return { mode: canFix ? 'fix' : 'report', reported: [], fixed: [], notice: null }
  if (canFix) {
    const fixed: string[] = []
    for (const dir of bad) {
      let r: CliTextResult
      try { r = await opts.fix(dir) } catch { continue }
      if (UNKNOWN_DOCTOR.test(`${r.stdout}\n${r.stderr}`)) {
        opts.notify(HOOK_REPAIR_UNAVAILABLE_NOTICE)
        return {
          mode: 'report',
          reported: bad.filter((d) => !fixed.includes(d)),
          fixed,
          notice: HOOK_REPAIR_UNAVAILABLE_NOTICE
        }
      }
      fixed.push(dir)
    }
    return { mode: 'fix', reported: [], fixed, notice: null }
  }
  opts.notify(HOOK_REPAIR_UNAVAILABLE_NOTICE)
  return { mode: 'report', reported: bad, fixed: [], notice: HOOK_REPAIR_UNAVAILABLE_NOTICE }
}

export { NO_NODE_HOOK_NOTICE }
