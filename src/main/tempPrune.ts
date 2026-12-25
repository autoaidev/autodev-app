/**
 * Stale AutoDev temp folders and the app's own updater cache.
 *
 * The desktop app and its tests leave directories in os.tmpdir() (remote-run
 * task folders, crashed test fixtures, Chromium profiles from a test that
 * never exited). This module deletes only what we can prove is ours:
 *
 *   - the name matches a known AutoDev prefix, and the suffix looks like a
 *     temp we created (mkdtemp / pid / timestamp / hex), never a short or
 *     generic name;
 *   - it is a direct child of the temp root (no path walk upward);
 *   - lstat says it is not a symlink — symlinks are skipped, never followed;
 *   - on platforms with a uid, the inode is owned by the current user;
 *   - nothing inside has been written in the last 24h;
 *   - on Linux it is not the cwd of a live process and no live process has
 *     a file inside it open (/proc). If /proc cannot be read, nothing is
 *     deleted. Other platforms use age only.
 *
 * Electron-free so `node --test` can drive it against a fake temp root.
 */
import { promises as fsp } from 'fs'
import * as nodePath from 'path'
import { homedir, tmpdir } from 'os'
import type { Dirent, Stats } from 'fs'

export const STALE_MS = 24 * 60 * 60 * 1000

/**
 * Prefixes the app, its scripts, or its test suite actually create under
 * os.tmpdir(). A name must match one of these AND a temp-shaped suffix
 * (`isOwnedTempName`) before it can be removed. Prefixes shorter than 12
 * characters are ignored: `hosted-`, `logfile-`, `diskusage-` and similar
 * test names also belong to other tools, and a 6-letter mkdtemp tail would
 * make `hosted-server` look like ours. `durable-steer` and `grok-trust` are
 * included because crashed runs have been seen to leave those folders behind.
 */
export const APP_TEMP_PREFIXES: readonly string[] = [
  'autodev-remote-task-',
  'autodev-exclude-',
  'autodev-mcp-spec-',
  'autodev-app-test-',
  'autodev-app-mcpdoctor-',
  'autodev-launcher-',
  'grok-trust-app-',
  'grok-trust-',
  'grok-trace-',
  'durable-steer-',
  'durable-steer',
  'mcp-secret-export-',
  'mcp-secret-fail-',
  'mcp-secret-ok-',
  'mcp-secret-symlink-',
  'folder-session-',
  'att-tracked-',
  'logoutpending-',
  'conn-switch-',
  'session-wake-',
  'folder-dialog-bind-',
  'auto-deliver-',
  'remote-run-args-',
  'cozempic-clean-',
  'runner-defaults-',
  'critic-app16-',
  'critic-app17-',
  'charfolders-',
  'sessfp-empty-',
  'sm-tracked-all-',
  'sm-noignore-',
  'own-session-op-',
  'own-session-',
  'clishim-run-',
  'appimage-name-',
  'appimage-state-',
  'appimage-userlink-',
  'wiring-userdata-',
  'wiring-pending-',
  'wiring-appimage-',
  'portable-res-',
  'mount_AutoDev-',
  'mount_Other-',
  'other-appimage-',
  'home with space-',
  'prov-telemetry-',
  'provider-wait-',
  'unseen-locked-',
  'au-versioned-'
]

/** electron-builder's default updater cache directory name for this app. */
export const UPDATER_CACHE_DIR_NAME = 'autodev-app-updater'

const UNKNOWN_CLI = /unknown command|unrecognized command|is not a command|no such command|not a valid command|did you mean|command not found|unknown argument|unknown option/i

/** Prefixes shorter than this are too easy to confuse with someone else's temp names. */
const MIN_PREFIX = 12

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B'
  if (n < 1024) return `${Math.round(n)} B`
  const units = ['KB', 'MB', 'GB', 'TB', 'PB']
  let v = n / 1024
  let u = 0
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++ }
  const s = v < 10 ? v.toFixed(1).replace(/\.0$/, '') : String(Math.round(v))
  return `${s} ${units[u]}`
}

/** One line for the main-process log. Always includes the count and the size. */
export function pruneLogLine(removed: number, bytes: number): string {
  return `[temp-prune] removed ${removed} item(s), ${formatBytes(bytes)}`
}

/** What the Settings button shows after a cleanup. */
export function freedLabel(bytes: number): string {
  return `Freed ${formatBytes(bytes)}`
}

export function usablePrefixes(prefixes: readonly string[]): string[] {
  const out: string[] = []
  for (const p of prefixes) {
    if (typeof p !== 'string') continue
    const s = p.trim()
    if (s.length < MIN_PREFIX) continue
    if (/[/\\\0]/.test(s)) continue
    out.push(s)
  }
  return out
}

/**
 * True when `name` is one of our temp names: a known prefix plus a suffix we
 * generate (mkdtemp's random tail, a decimal port/timestamp, or pid-time).
 * The exact name `durable-steer` is allowed because that pile has no suffix.
 */
export function isOwnedTempName(name: string, prefixes: readonly string[] = APP_TEMP_PREFIXES): boolean {
  if (!name || name === '.' || name === '..') return false
  if (name === 'durable-steer') return true
  const list = usablePrefixes(prefixes).sort((a, b) => b.length - a.length)
  for (const p of list) {
    if (!name.startsWith(p)) continue
    const rest = name.slice(p.length)
    if (/^[A-Za-z0-9]{6,}$/.test(rest)) return true
    if (/^[0-9]+$/.test(rest)) return true
    if (/^[0-9]+-[0-9]+$/.test(rest)) return true
  }
  return false
}

export function updaterCacheDir(opts: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; home: string }): string {
  const name = UPDATER_CACHE_DIR_NAME
  if (opts.platform === 'win32') {
    const base = opts.env.LOCALAPPDATA || nodePath.join(opts.home, 'AppData', 'Local')
    return nodePath.join(base, name)
  }
  if (opts.platform === 'darwin') return nodePath.join(opts.home, 'Library', 'Caches', name)
  const base = opts.env.XDG_CACHE_HOME || nodePath.join(opts.home, '.cache')
  return nodePath.join(base, name)
}

/**
 * Refuse a cache root that is `/`, a home directory, too shallow, or not the
 * updater cache this app creates. Callers cannot point cleanup at `~/.cache/npm`.
 */
export function cacheRootAllowed(p: string, home: string): boolean {
  const r = nodePath.resolve(p)
  const h = nodePath.resolve(home)
  if (r === nodePath.parse(r).root) return false
  if (r === h) return false
  if (nodePath.basename(r) !== UPDATER_CACHE_DIR_NAME) return false
  const parts = r.split(/[/\\]/).filter(Boolean)
  return parts.length >= 3
}

/** Refuse a temp root that is `/`, the home directory, or an ancestor of home (TMPDIR=/ or TMPDIR=$HOME). */
export function tmpRootAllowed(p: string, home: string): boolean {
  const r = nodePath.resolve(p)
  const h = nodePath.resolve(home)
  if (r === nodePath.parse(r).root) return false
  if (r === h || h.startsWith(r + nodePath.sep)) return false
  return true
}

/** electron-updater's `pending/update-info.json` names the downloaded installer. Keep both. */
async function pendingUpdateKeep(dir: string): Promise<Set<string>> {
  const keep = new Set<string>()
  try {
    const info = JSON.parse(await fsp.readFile(nodePath.join(dir, 'update-info.json'), 'utf8'))
    if (info && typeof info.fileName === 'string' && info.fileName && !/[/\\]/.test(info.fileName)) {
      keep.add(nodePath.join(dir, 'update-info.json'))
      keep.add(nodePath.join(dir, info.fileName))
    }
  } catch { /* no pending update */ }
  return keep
}

/** Bytes of stale, non-symlink files under a cache dir (what pruneCacheChildren could remove). */
async function staleCacheBytes(dir: string, o: Resolved): Promise<number> {
  let ents: Dirent[]
  try { ents = await fsp.readdir(dir, { withFileTypes: true }) } catch { return 0 }
  const keep = await pendingUpdateKeep(dir)
  let n = 0
  for (const e of ents) {
    const full = nodePath.join(dir, e.name)
    if (keep.has(full)) continue
    let st: Stats
    try { st = await fsp.lstat(full) } catch { continue }
    if (st.isSymbolicLink() || !owned(st, o.uid)) continue
    if (st.isDirectory()) { n += await staleCacheBytes(full, o); continue }
    if (o.now - st.mtimeMs > o.staleMs) n += st.size
  }
  return n
}

/** /proc reports real paths. A temp root that is itself a symlink must be resolved before the comparison. */
export async function inUseTargets(full: string, followParents: boolean): Promise<string[]> {
  const out = [stripTrail(full)]
  if (!followParents) return out
  try {
    const real = stripTrail(await fsp.realpath(full))
    if (real && real !== out[0]) out.push(real)
  } catch { /* gone, or not a real path */ }
  return out
}

export function anyPathInUse(targets: readonly string[], live: readonly string[]): boolean {
  return targets.some((t) => pathInUse(t, live))
}

export interface PruneOptions {
  /** Directory whose direct children are considered. Defaults to os.tmpdir(). */
  tmpRoot?: string
  /** Updater/download caches the app itself created. Missing dirs are skipped. */
  cacheRoots?: string[]
  now?: number
  staleMs?: number
  /** null = do not check uid (Windows, where the temp dir is already per-user). */
  uid?: number | null
  platform?: NodeJS.Platform
  prefixes?: readonly string[]
  /**
   * Linux in-use scan root. Defaults to `/proc`. Pass a missing path to simulate
   * an unreadable proc (nothing is deleted). Ignored when platform is not linux.
   */
  procRoot?: string
  /** Home, used only to reject a cache root that is the home directory itself. */
  home?: string
}

export interface SpaceReport {
  bytes: number
  tempBytes: number
  cacheBytes: number
  entries: number
}

export interface PruneResult {
  removed: number
  bytes: number
  skippedFresh: number
  skippedInUse: number
  skippedOther: number
  /** Linux, and /proc could not be listed — nothing was deleted. */
  procUnreadable: boolean
}

export interface LivePaths {
  ok: boolean
  paths: string[]
}

/** Drop /proc special targets. Strip the kernel's " (deleted)" suffix. */
export function normalizeLivePath(p: string): string | null {
  if (!p) return null
  let s = p.trim()
  if (s.endsWith(' (deleted)')) s = s.slice(0, -' (deleted)'.length)
  if (!s || s.startsWith('pipe:') || s.startsWith('socket:') || s.startsWith('anon_inode:')) return null
  if (!s.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(s)) return null
  return s
}

export function pathInUse(target: string, live: readonly string[]): boolean {
  const t = stripTrail(target)
  const sep = t.includes('\\') ? '\\' : '/'
  for (const raw of live) {
    const p = stripTrail(raw)
    if (!p) continue
    if (p === t || p.startsWith(t + sep)) return true
  }
  return false
}

function stripTrail(p: string): string {
  let s = p
  while (s.length > 1 && /[\\/]$/.test(s) && !/^[A-Za-z]:[\\/]$/.test(s)) s = s.slice(0, -1)
  return s
}

async function readlinkSafe(p: string): Promise<string | null> {
  try { return normalizeLivePath(await fsp.readlink(p)) } catch { return null }
}

/** cwd + open fds of every numeric pid. null = the proc root itself could not be listed. */
export async function readLivePaths(procRoot: string): Promise<LivePaths> {
  let ents: Dirent[]
  try { ents = await fsp.readdir(procRoot, { withFileTypes: true }) } catch { return { ok: false, paths: [] } }
  const pids = ents.filter((e) => /^\d+$/.test(e.name)).map((e) => e.name)
  const paths: string[] = []
  const queue = pids.slice()
  const workers = Array.from({ length: Math.min(32, Math.max(1, queue.length)) }, async () => {
    for (;;) {
      const pid = queue.pop()
      if (pid === undefined) return
      const cwd = await readlinkSafe(nodePath.join(procRoot, pid, 'cwd'))
      if (cwd) paths.push(cwd)
      let fds: string[] = []
      try { fds = await fsp.readdir(nodePath.join(procRoot, pid, 'fd')) } catch { continue }
      for (const fd of fds) {
        const t = await readlinkSafe(nodePath.join(procRoot, pid, 'fd', fd))
        if (t) paths.push(t)
      }
    }
  })
  await Promise.all(workers)
  return { ok: true, paths }
}

function owned(st: Stats, uid: number | null): boolean {
  if (uid == null) return true
  return st.uid === uid
}

async function treeInfo(p: string, st: Stats): Promise<{ bytes: number; newest: number }> {
  if (st.isSymbolicLink()) return { bytes: st.size, newest: st.mtimeMs }
  if (!st.isDirectory()) return { bytes: st.size, newest: st.mtimeMs }
  let bytes = 0
  let newest = st.mtimeMs
  let ents: Dirent[]
  try { ents = await fsp.readdir(p, { withFileTypes: true }) } catch { return { bytes, newest } }
  for (const e of ents) {
    const child = nodePath.join(p, e.name)
    let cst: Stats
    try { cst = await fsp.lstat(child) } catch { continue }
    if (cst.isSymbolicLink()) {
      bytes += cst.size
      if (cst.mtimeMs > newest) newest = cst.mtimeMs
      continue
    }
    const sub = await treeInfo(child, cst)
    bytes += sub.bytes
    if (sub.newest > newest) newest = sub.newest
  }
  return { bytes, newest }
}

function directChild(root: string, full: string): boolean {
  return nodePath.resolve(nodePath.dirname(full)) === nodePath.resolve(root)
}

interface Resolved {
  tmpRoot: string
  cacheRoots: string[]
  now: number
  staleMs: number
  uid: number | null
  platform: NodeJS.Platform
  prefixes: string[]
  procRoot: string | null
  home: string
}

function resolveOpts(opts: PruneOptions): Resolved {
  const platform = opts.platform ?? process.platform
  const uid = opts.uid === undefined ? (typeof process.getuid === 'function' ? process.getuid() : null) : opts.uid
  return {
    tmpRoot: opts.tmpRoot ?? tmpdir(),
    cacheRoots: opts.cacheRoots ?? [],
    now: opts.now ?? Date.now(),
    staleMs: opts.staleMs ?? STALE_MS,
    uid,
    platform,
    prefixes: usablePrefixes(opts.prefixes ?? APP_TEMP_PREFIXES),
    procRoot: platform === 'linux' ? (opts.procRoot ?? '/proc') : null,
    home: opts.home ?? homedir()
  }
}

async function liveFor(opts: Resolved): Promise<LivePaths> {
  if (opts.platform !== 'linux' || !opts.procRoot) return { ok: true, paths: [] }
  return readLivePaths(opts.procRoot)
}

export async function measureTempSpace(opts: PruneOptions = {}): Promise<SpaceReport> {
  const o = resolveOpts(opts)
  let tempBytes = 0
  let entries = 0
  let ents: Dirent[] = []
  if (tmpRootAllowed(o.tmpRoot, o.home)) {
    try { ents = await fsp.readdir(o.tmpRoot, { withFileTypes: true }) } catch { ents = [] }
  }
  for (const e of ents) {
    if (e.isSymbolicLink()) continue
    if (!isOwnedTempName(e.name, o.prefixes)) continue
    const full = nodePath.join(o.tmpRoot, e.name)
    if (!directChild(o.tmpRoot, full)) continue
    let st: Stats
    try { st = await fsp.lstat(full) } catch { continue }
    if (st.isSymbolicLink()) continue
    if (!owned(st, o.uid)) continue
    const info = await treeInfo(full, st)
    // Only what Clean up could remove: fresh folders are never deleted.
    if (o.now - info.newest <= o.staleMs) continue
    tempBytes += info.bytes
    entries++
  }
  let cacheBytes = 0
  for (const root of o.cacheRoots) {
    if (!cacheRootAllowed(root, o.home)) continue
    let st: Stats
    try { st = await fsp.lstat(root) } catch { continue }
    if (st.isSymbolicLink() || !st.isDirectory()) continue
    if (!owned(st, o.uid)) continue
    const stale = await staleCacheBytes(root, o)
    if (stale > 0) { cacheBytes += stale; entries++ }
  }
  return { bytes: tempBytes + cacheBytes, tempBytes, cacheBytes, entries }
}

export async function pruneStaleTemps(opts: PruneOptions = {}): Promise<PruneResult> {
  const o = resolveOpts(opts)
  const result: PruneResult = { removed: 0, bytes: 0, skippedFresh: 0, skippedInUse: 0, skippedOther: 0, procUnreadable: false }
  // Walk /proc only once a stale candidate exists. On a box with ~2k processes
  // the walk is ~4 s of fs work; most launches have nothing to delete.
  let livePromise: Promise<LivePaths> | null = null
  const live: LiveGetter = async () => {
    const l = await (livePromise ??= liveFor(o))
    if (o.platform === 'linux' && !l.ok) { result.procUnreadable = true; return null }
    return l.paths
  }
  let ents: Dirent[] = []
  if (tmpRootAllowed(o.tmpRoot, o.home)) {
    try { ents = await fsp.readdir(o.tmpRoot, { withFileTypes: true }) } catch { ents = [] }
  }
  for (const e of ents) {
    if (e.isSymbolicLink()) { result.skippedOther++; continue }
    if (!isOwnedTempName(e.name, o.prefixes)) continue
    const full = nodePath.join(o.tmpRoot, e.name)
    if (!directChild(o.tmpRoot, full)) { result.skippedOther++; continue }
    await removeIfStale(full, o, live, result, true)
  }
  for (const root of o.cacheRoots) {
    if (!cacheRootAllowed(root, o.home)) { result.skippedOther++; continue }
    let st: Stats
    try { st = await fsp.lstat(root) } catch { continue }
    if (st.isSymbolicLink() || !st.isDirectory()) { result.skippedOther++; continue }
    if (!owned(st, o.uid)) { result.skippedOther++; continue }
    await pruneCacheChildren(root, o, live, result)
  }
  return result
}

/** Delete stale files inside a cache. The cache directory itself stays. */
type LiveGetter = () => Promise<string[] | null>

async function pruneCacheChildren(dir: string, o: Resolved, live: LiveGetter, result: PruneResult): Promise<void> {
  let ents: Dirent[]
  try { ents = await fsp.readdir(dir, { withFileTypes: true }) } catch { return }
  const keep = await pendingUpdateKeep(dir)
  for (const e of ents) {
    const full = nodePath.join(dir, e.name)
    if (keep.has(full)) { result.skippedInUse++; continue }
    if (!directChild(dir, full) && nodePath.resolve(nodePath.dirname(full)) !== nodePath.resolve(dir)) continue
    let st: Stats
    try { st = await fsp.lstat(full) } catch { continue }
    if (st.isSymbolicLink()) { result.skippedOther++; continue }
    if (!owned(st, o.uid)) { result.skippedOther++; continue }
    if (st.isDirectory()) {
      await pruneCacheChildren(full, o, live, result)
      // Drop the directory only when it is empty and itself stale.
      let left: string[] = []
      try { left = await fsp.readdir(full) } catch { continue }
      if (left.length === 0 && o.now - st.mtimeMs > o.staleMs) {
        const paths = await live()
        if (paths && !anyPathInUse(await inUseTargets(full, true), paths)) {
          try { await fsp.rmdir(full) } catch { /* not empty anymore, or busy */ }
        }
      }
      continue
    }
    await removeIfStale(full, o, live, result, false)
  }
}

async function removeIfStale(full: string, o: Resolved, live: LiveGetter, result: PruneResult, wholeTree: boolean): Promise<boolean> {
  let st: Stats
  try { st = await fsp.lstat(full) } catch { return false }
  if (st.isSymbolicLink()) { result.skippedOther++; return false }
  if (!owned(st, o.uid)) { result.skippedOther++; return false }
  const info = wholeTree ? await treeInfo(full, st) : { bytes: st.size, newest: st.mtimeMs }
  if (o.now - info.newest <= o.staleMs) { result.skippedFresh++; return false }
  const paths = await live()
  if (paths == null) { result.skippedOther++; return false }
  if (anyPathInUse(await inUseTargets(full, true), paths)) { result.skippedInUse++; return false }
  try {
    await fsp.rm(full, { recursive: true, force: true })
  } catch {
    result.skippedInUse++
    return false
  }
  result.removed++
  result.bytes += info.bytes
  return true
}

export interface CliRunResult { stdout: string; stderr: string; code: number }
export type RunCli = (args: string[]) => Promise<CliRunResult>

/**
 * Whether `autodev cleanup` exists. Unknown-command errors skip it. A help
 * listing that names the command, or a cleanup invocation that is not an
 * "unknown command" failure, counts as present.
 */
export function cliCleanupKnown(stdout: string, stderr: string, code: number): boolean {
  const text = `${stdout}\n${stderr}`
  if (/CLI not found|autodev CLI not found|ENOENT/i.test(text) && !/\bcleanup\b/i.test(text)) return false
  if (code !== 0 && UNKNOWN_CLI.test(text)) return false
  return true
}

/** Collapse whitespace so two help dumps can be compared. */
export function sameCliText(a: string, b: string): boolean {
  const norm = (s: string): string => s.replace(/\s+/g, ' ').trim()
  const x = norm(a)
  const y = norm(b)
  return x.length > 0 && x === y
}

/** Pull a byte count out of a CLI's cleanup output, if it printed one. */
export function parseFreedBytes(text: string): number {
  const json = text.match(/"freedBytes"\s*:\s*(\d+)/)
  if (json) return Number(json[1])
  const m = text.match(/freed[^0-9\n]{0,24}(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)\b/i)
  if (!m) return 0
  const n = Number(m[1])
  const unit = m[2].toUpperCase()
  const mul = unit === 'TB' ? 1024 ** 4 : unit === 'GB' ? 1024 ** 3 : unit === 'MB' ? 1024 ** 2 : unit === 'KB' ? 1024 : 1
  return Math.round(n * mul)
}

export interface CliCleanupOutcome { status: 'skipped' | 'ran' | 'failed'; bytes: number }

/** Run `autodev cleanup` when the bundled CLI has that command. Never throws. */
export async function runCliCleanup(run: RunCli): Promise<CliCleanupOutcome> {
  let help: CliRunResult
  try { help = await run(['help']) } catch { return { status: 'skipped', bytes: 0 } }
  const helpText = `${help.stdout}\n${help.stderr}`
  // A command line in help, not the word "cleanup" buried in a sentence.
  const listed = /(^|\n)\s*cleanup(\s|$)/im.test(helpText)
  if (!listed) {
    // `help` on an old CLI may not list subcommands. Probe the command itself.
    let probe: CliRunResult
    try { probe = await run(['cleanup', '--help']) } catch { return { status: 'skipped', bytes: 0 } }
    const probeText = `${probe.stdout}\n${probe.stderr}`
    if (!cliCleanupKnown(probe.stdout, probe.stderr, probe.code)) return { status: 'skipped', bytes: 0 }
    // An old CLI prints the top-level help and exits 0 for an unknown subcommand.
    if (sameCliText(helpText, probeText) || !/\bcleanup\b/i.test(probeText)) return { status: 'skipped', bytes: 0 }
    // `--help` ran the real command on some CLIs (it cleaned). Count that.
    if (probe.code === 0 && /freed/i.test(probeText)) {
      return { status: 'ran', bytes: parseFreedBytes(probeText) }
    }
  }
  let ran: CliRunResult
  try { ran = await run(['cleanup']) } catch { return { status: 'failed', bytes: 0 } }
  const ranText = `${ran.stdout}\n${ran.stderr}`
  if (!cliCleanupKnown(ran.stdout, ran.stderr, ran.code)) return { status: 'skipped', bytes: 0 }
  if (sameCliText(helpText, ranText) && !/freed/i.test(ranText)) return { status: 'skipped', bytes: 0 }
  if (ran.code !== 0) return { status: 'failed', bytes: 0 }
  return { status: 'ran', bytes: parseFreedBytes(ranText) }
}

export interface TempRuntime {
  tmpRoot?: string
  home?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  uid?: number | null
  now?: number
  /** Extra cache dirs the app created. The updater cache is always considered. */
  cacheRoots?: string[]
  log?: (line: string) => void
  runCli?: RunCli
  procRoot?: string
  staleMs?: number
}

function runtimeOptions(rt: TempRuntime, includeCaches: boolean): PruneOptions {
  const platform = rt.platform ?? process.platform
  const env = rt.env ?? process.env
  const home = rt.home ?? homedir()
  const updater = updaterCacheDir({ platform, env, home })
  // Startup only touches os.tmpdir(). Settings also counts the updater cache
  // the app itself creates (electron-builder's `<cache>/autodev-app-updater`).
  const cacheRoots = includeCaches ? [...new Set([...(rt.cacheRoots ?? []), updater])] : []
  return {
    tmpRoot: rt.tmpRoot ?? tmpdir(),
    cacheRoots,
    now: rt.now,
    staleMs: rt.staleMs,
    uid: rt.uid,
    platform,
    procRoot: rt.procRoot,
    home
  }
}

/** Deferred startup: delete stale temp folders and log one line. No CLI. */
export async function startupTempPrune(rt: TempRuntime = {}): Promise<void> {
  const log = rt.log ?? ((line: string) => console.log(line))
  try {
    const r = await pruneStaleTemps(runtimeOptions(rt, false))
    const line = pruneLogLine(r.removed, r.bytes)
    log(r.procUnreadable ? `${line}; /proc unreadable, nothing deleted` : line)
  } catch (e) {
    console.warn('[temp-prune] failed:', String((e as Error)?.message ?? e))
  }
}

export async function measureForSettings(rt: TempRuntime = {}): Promise<SpaceReport> {
  return measureTempSpace(runtimeOptions(rt, true))
}

export interface CleanupReport {
  bytes: number
  label: string
  /** skipped = this CLI has no `cleanup` command (or there is no CLI). */
  cli: 'skipped' | 'ran' | 'failed'
}

/** Settings → Clean up. The renderer confirms before this is called. */
export async function cleanupForSettings(rt: TempRuntime = {}): Promise<CleanupReport> {
  const local = await pruneStaleTemps(runtimeOptions(rt, true))
  let extra = 0
  let cli: CleanupReport['cli'] = 'skipped'
  if (rt.runCli) {
    const c = await runCliCleanup(rt.runCli)
    cli = c.status
    extra = c.bytes
  }
  const bytes = local.bytes + extra
  return { bytes, label: freedLabel(bytes), cli }
}
