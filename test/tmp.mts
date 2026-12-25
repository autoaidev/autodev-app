/**
 * Shared temp cleanup for the app's tests.
 *
 * `trackTemp` / `makeTemp` / `testDir` remember every directory this process
 * created. `installTempCleanup()` (call it at the bottom of a test file) removes
 * them in an after-hook, after the file's own after-hooks have run. A
 * beforeExit/exit sweep covers a file that forgot the hook.
 *
 * Chromium and Playwright profile folders created in the temp dir during this
 * process are removed too (not followed if they are symlinks; skipped when a
 * live process still has them open). Other AutoDev prefixes are NOT swept
 * globally — test files run in parallel and share the temp dir, so only paths
 * this process tracked are removed.
 */
import { lstatSync, mkdtempSync, readdirSync, readlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { normalizeLivePath, pathInUse } from '../src/main/tempPrune.ts'

/** Profile folders Chromium / Playwright / Puppeteer drop in the temp dir. */
export const BROWSER_PROFILE_PREFIXES = [
  '.org.chromium.Chromium.',
  '.com.google.Chrome.',
  'playwright-artifacts-',
  'playwright_chromiumdev_profile-',
  'playwright-',
  'puppeteer_dev_chrome_profile-',
  'puppeteer_dev_firefox_profile-',
  'chromium-'
]

const tracked = new Set<string>()
const started = Date.now()
let armed = false
/** Browser-profile names already in the temp dir when this process started. */
const profilesAtStart = new Set<string>()

function snapshotProfiles(): void {
  let names: string[] = []
  try { names = readdirSync(tmpdir()) } catch { return }
  for (const name of names) if (isBrowserProfile(name)) profilesAtStart.add(name)
}

function isBrowserProfile(name: string): boolean {
  return BROWSER_PROFILE_PREFIXES.some((p) => name.startsWith(p) && name.length > p.length)
}

export function trackTemp(dir: string): string {
  tracked.add(dir)
  armProcessCleanup()
  return dir
}

/** mkdtemp + track. Removed by the file's after-hook. */
export function makeTemp(prefix: string): string {
  const name = prefix.endsWith('-') ? prefix : `${prefix}-`
  return trackTemp(mkdtempSync(join(tmpdir(), name)))
}

export function armProcessCleanup(): void {
  if (armed) return
  armed = true
  snapshotProfiles()
  const run = (): void => { try { cleanupTemps() } catch { /* keep going */ } }
  process.on('beforeExit', run)
  process.on('exit', run)
}

/** File-level after-hook. Call once, after the file's other top-level after() calls. */
export function installTempCleanup(): void {
  armProcessCleanup()
  try { after(() => { try { cleanupTemps() } catch { /* already gone */ } }) } catch { /* outside the test runner */ }
}

export function cleanupTemps(): void {
  for (const d of [...tracked]) {
    tracked.delete(d)
    removeTree(d)
  }
  sweepBrowserProfiles()
}

function removeTree(p: string): void {
  try {
    if (lstatSync(p).isSymbolicLink()) return
    rmSync(p, { recursive: true, force: true })
  } catch { /* already gone */ }
}

function livePathsSync(): string[] {
  if (process.platform !== 'linux') return []
  let pids: string[]
  try { pids = readdirSync('/proc').filter((n) => /^\d+$/.test(n)) } catch { return [] }
  const out: string[] = []
  for (const pid of pids) {
    try {
      const cwd = normalizeLivePath(readlinkSync(join('/proc', pid, 'cwd')))
      if (cwd) out.push(cwd)
    } catch { /* gone, or not ours to read */ }
    let fds: string[] = []
    try { fds = readdirSync(join('/proc', pid, 'fd')) } catch { continue }
    for (const fd of fds) {
      try {
        const t = normalizeLivePath(readlinkSync(join('/proc', pid, 'fd', fd)))
        if (t) out.push(t)
      } catch { /* closed */ }
    }
  }
  return out
}

function sweepBrowserProfiles(): void {
  let names: string[] = []
  try { names = readdirSync(tmpdir()) } catch { return }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  const victims: string[] = []
  for (const name of names) {
    if (!isBrowserProfile(name) || profilesAtStart.has(name)) continue
    const full = join(tmpdir(), name)
    let st
    try { st = lstatSync(full) } catch { continue }
    if (st.isSymbolicLink()) continue
    if (uid != null && st.uid !== uid) continue
    const born = st.birthtimeMs
    if (!(born > 0 && born >= started - 2000)) continue
    victims.push(full)
  }
  if (victims.length === 0) return
  const live = livePathsSync()
  for (const full of victims) {
    if (pathInUse(full, live)) continue
    removeTree(full)
  }
}
