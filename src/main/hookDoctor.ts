/**
 * Startup check for hook commands that point at an app binary.
 *
 * When the bundled CLI knows `hooks doctor --fix`, that command repairs each
 * known workspace. Until it does, the app only reports the bad commands.
 * A fresh install the CLI just wrote with no Node available is removed here
 * so the broken command does not stay on disk — that is the skip path, not
 * the startup repair.
 *
 * Electron-free.
 */
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { writeFileAtomic } from './mcpJsonEdit'
import {
  HOOK_REPAIR_UNAVAILABLE_NOTICE,
  NO_NODE_HOOK_NOTICE,
  cliSupportsHooksDoctor,
  findUnsafeHookCommands,
  hooksDoctorSupportsFix,
  scrubUnsafeHookText
} from './hookRuntime'

/** Settings files the CLI writes AutoDev hook commands into. */
export const HOOK_SETTINGS_FILES = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.github/copilot/settings.json',
  '.github/copilot/settings.local.json',
  '.autodev/claude-settings.json'
]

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
 * Returns how many entries were removed.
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

/**
 * After a CLI start that had no real node, remove hook commands that start
 * created. `before` is the unsafe count taken before the process was spawned.
 * Existing bad commands (`before` > 0) are left for the startup report.
 */
export function scheduleFreshHookScrub(
  dir: string,
  execPath: string,
  onRemoved: (removed: number) => void,
  before = countUnsafeHooks(dir, execPath),
  delayMs = 2000
): void {
  const timer = setTimeout(() => {
    let removed = 0
    try { removed = scrubFreshUnsafeHooks(dir, before, execPath) } catch { removed = 0 }
    if (removed > 0) onRemoved(removed)
  }, delayMs)
  timer.unref?.()
}

export interface HookAuditOptions {
  dirs: string[]
  execPath: string
  platform?: NodeJS.Platform
  /** stdout+stderr of `autodev hooks --help`. */
  help: () => Promise<string>
  /** Run `hooks doctor --fix` in one workspace. Called only after the capability check. */
  fix: (dir: string) => Promise<{ code: number; stdout: string; stderr: string }>
  notify: (message: string) => void
}

export interface HookAuditResult {
  mode: 'fix' | 'report'
  /** Workspaces whose hook files contain an unsafe AutoDev command. */
  reported: string[]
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
 * On app start: repair known workspaces when the CLI can, otherwise report.
 * Does not rewrite hook files itself.
 */
export async function auditHookWorkspaces(opts: HookAuditOptions): Promise<HookAuditResult> {
  const platform = opts.platform ?? process.platform
  let help = ''
  try { help = await opts.help() } catch { help = '' }
  const canFix = cliSupportsHooksDoctor(help) && hooksDoctorSupportsFix(help)
  if (canFix) {
    let fellBack = false
    // One CLI process per workspace that actually has a bad command — not one per
    // known folder on every app start.
    for (const dir of workspacesWithUnsafeHooks(opts.dirs, opts.execPath, platform)) {
      let r: { code: number; stdout: string; stderr: string }
      try { r = await opts.fix(dir) } catch { continue }
      const text = `${r.stdout}\n${r.stderr}`
      if (/unknown command|unknown option/i.test(text)) { fellBack = true; break }
    }
    if (!fellBack) return { mode: 'fix', reported: [], notice: null }
  }
  const reported = workspacesWithUnsafeHooks(opts.dirs, opts.execPath, platform)
  if (!reported.length) return { mode: 'report', reported: [], notice: null }
  opts.notify(HOOK_REPAIR_UNAVAILABLE_NOTICE)
  return { mode: 'report', reported, notice: HOOK_REPAIR_UNAVAILABLE_NOTICE }
}

export { NO_NODE_HOOK_NOTICE }
