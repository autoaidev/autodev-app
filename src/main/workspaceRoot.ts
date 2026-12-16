/**
 * THE single resolver for where office agent workspaces live on disk.
 *
 * Historically every office workspace was hardcoded to
 * `~/.autodev-app/offices/<office-slug>/<agent-slug>`. Users with a full system
 * drive can now pick a custom "workspace folder" (e.g. `D:\AutoDev`). Unset =
 * today's default, so nothing changes for existing users.
 *
 * Model:
 *  - `current` root = the custom root, else the default. NEW offices go here.
 *  - `legacy` roots = older roots that still hold offices (the user picked "only
 *    use the new folder for new agents", or a move left some offices behind).
 *  - Resolution is STICKY: an office that already exists under ANY known root
 *    keeps resolving there (current root checked first).
 *
 * OWNERSHIP (data safety): a custom root must be EMPTY when picked (or already
 * carry our `.autodev-workspace-root` marker), and inside any non-default root only
 * a subfolder carrying an `.autodev-office` marker counts as an office — so a root
 * like `~/code` can never make the app move/delete the user's own folders. Every
 * office folder is created through `ensureOfficeDir`, which writes that marker.
 * The default root keeps its historic rule (any non-empty non-dot subfolder).
 *
 * Electron-free (pure + fs/os/child_process) so it is unit-testable under
 * `node --test`. NOTE: tested modules must not value-import siblings (Node's ESM
 * loader can't resolve extensionless `./x` → `x.ts`), hence the local `segOf`
 * mirror of officeSanitize.safeSeg (parity is unit-tested).
 */
import * as nodePath from 'path'
import { homedir } from 'os'
import { execFile } from 'child_process'
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, lstatSync,
  unlinkSync, writeFileSync, chmodSync, realpathSync, accessSync, constants as fsConstants, promises as fsp
} from 'fs'

/** The `path` flavour helpers operate on (`path.win32` / `path.posix`). Injectable
 *  so tests can exercise Windows drive-letter semantics on a Linux host. */
export type PathMod = typeof nodePath.posix

const HOST_PATH: PathMod = nodePath as unknown as PathMod

/** Marker file that makes a folder an AutoDev workspace root (written by setRoot). */
export const ROOT_MARKER = '.autodev-workspace-root'
/** Marker file that makes a subfolder of a (non-default) root an AutoDev office. */
export const OFFICE_MARKER = '.autodev-office'
/** `.<slug>.autodev-moving` — an in-flight / interrupted move's temp copy. */
export const MOVE_TEMP_RE = /^\.[A-Za-z0-9._-]{1,64}\.autodev-moving$/
/** `.<slug>.autodev-old` — a moved office's source, renamed aside before deletion. */
export const MOVE_OLD_RE = /^\.[A-Za-z0-9._-]{1,64}\.autodev-old$/
/** OS clutter that doesn't make a folder "non-empty". */
const OS_JUNK = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', 'ehthumbs.db', '.localized', '.spotlight-v100', '.trashes', '.fseventsd', '.directory'])

/** Mirror of officeSanitize.safeSeg (kept in sync; parity asserted in tests). */
function segOf(s: unknown): string {
  return String(s ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .replace(/^\.+/, '')
    .slice(0, 64) || 'x'
}

// ── module state ─────────────────────────────────────────────────────────────
let _custom: string | null = null
let _legacy: string[] = []
let _defaultOverride: string | null = null
let _extraSensitive: string[] = []
let _everUsed: string[] = []

/**
 * Push the persisted settings in. `custom` null/empty = default root. `legacy` =
 * older roots still holding offices. `sensitiveDirs` = extra never-a-root folders
 * (the Electron userData dir). `defaultRoot` overrides the built-in default (tests).
 * Persisted roots are RE-VALIDATED here: a corrupted app-settings.json naming `/`,
 * a drive root, the home dir or a settings folder is dropped, so it can never widen
 * what the app treats as office folders.
 */
export function configureWorkspaceRoots(cfg: { custom?: string | null; legacy?: string[]; defaultRoot?: string | null; sensitiveDirs?: string[]; everUsed?: string[] }): void {
  if ('defaultRoot' in cfg) _defaultOverride = cfg.defaultRoot ? nodePath.resolve(cfg.defaultRoot) : null
  if (Array.isArray(cfg.sensitiveDirs)) _extraSensitive = cfg.sensitiveDirs.filter((x) => typeof x === 'string' && nodePath.isAbsolute(x)).map((x) => nodePath.resolve(x))
  const safe = (x: unknown): string | null => {
    if (typeof x !== 'string' || !x.trim()) return null
    const p = stripLongPrefix(x.trim())
    if (!nodePath.isAbsolute(p)) return null
    const r = nodePath.resolve(p)
    if (samePath(r, DEFAULT_WORKSPACE_ROOT())) return r
    return unsafeRootReason(r, { home: homedir(), sensitive: sensitiveDirs() }) ? null : r
  }
  _custom = safe(cfg.custom)
  _legacy = []
  for (const x of Array.isArray(cfg.legacy) ? cfg.legacy : []) {
    const r = safe(x)
    if (r && !_legacy.some((y) => samePath(y, r))) _legacy.push(r)
  }
  if (Array.isArray(cfg.everUsed)) {
    _everUsed = []
    for (const x of cfg.everUsed) {
      const r = safe(x)
      if (r && !_everUsed.some((y) => samePath(y, r))) _everUsed.push(r)
    }
  }
  // Warm the availability cache so the first sync lookup never stats a dead share.
  primeRootAvailability()
}

/**
 * Every root that may hold move leftovers / journals: the configured roots plus
 * any root ever used (a root that dropped off the legacy list can still hold a
 * `.X.autodev-moving` copy with office keys). Used for CLEANUP only — never for
 * resolution.
 */
export function cleanupWorkspaceRoots(): string[] {
  const out = allConfiguredRoots()
  for (const r of _everUsed) if (!out.some((o) => samePath(o, r))) out.push(r)
  return out
}

/** The built-in default root: `~/.autodev-app/offices`. */
export function DEFAULT_WORKSPACE_ROOT(): string {
  return _defaultOverride ?? nodePath.join(homedir(), '.autodev-app', 'offices')
}

/** Folders that may never be (or contain, or be inside) a workspace root. */
export function sensitiveDirs(): string[] {
  const h = homedir()
  const out = ['.autodev', '.claude', '.grok', '.config', '.ssh', '.gnupg'].map((d) => nodePath.join(h, d))
  for (const v of [process.env['APPDATA'], process.env['LOCALAPPDATA']]) if (v && nodePath.isAbsolute(v)) out.push(v)
  return [...out, ..._extraSensitive]
}

/** The user-chosen root, or null when unset (= default). */
export function getCustomWorkspaceRoot(): string | null { return _custom }

/** Legacy roots as configured (may include roots that no longer exist). */
export function getLegacyWorkspaceRoots(): string[] { return [..._legacy] }

/** The effective root NEW offices are created under (custom, else default). */
export function getWorkspaceRoot(): string { return _custom ?? DEFAULT_WORKSPACE_ROOT() }

/** True when no custom root is configured (or it equals the default). */
export function isDefaultWorkspaceRoot(): boolean {
  return _custom === null || samePath(_custom, DEFAULT_WORKSPACE_ROOT())
}

function isDefaultRoot(root: string): boolean { return samePath(root, DEFAULT_WORKSPACE_ROOT()) }

// ── root availability (never hang the main process on a dead network drive) ──
const AVAIL_TTL_MS = 5000
const _avail = new Map<string, { ok: boolean; at: number; probe: Promise<boolean> | null; hung: boolean }>()

/** Kick an async existence probe for `root` (one at a time per root). A probe that
 *  doesn't answer within `timeoutMs` marks the root unavailable ("hung") and no
 *  further probe is stacked until it finally settles. */
function refreshAvailability(root: string, timeoutMs = 1500): Promise<boolean> {
  const k = pathKey(root)
  const cur = _avail.get(k)
  if (cur?.probe) return cur.hung ? Promise.resolve(false) : cur.probe
  // Until the first probe answers, a root is optimistically available (callers'
  // fs reads fail soft); a hung probe flips it to unavailable below.
  const entry = { ok: cur?.ok ?? true, at: cur?.at ?? 0, probe: null as Promise<boolean> | null, hung: false }
  _avail.set(k, entry)
  const settled = fsp.stat(root).then((s) => s.isDirectory(), () => false).then((ok) => {
    _avail.set(k, { ok, at: Date.now(), probe: null, hung: false })
    return ok
  })
  entry.probe = new Promise<boolean>((res) => {
    const t = setTimeout(() => {
      const e = _avail.get(k)
      if (e && e.probe) { e.hung = true; e.ok = false; e.at = Date.now() }
      res(false)
    }, timeoutMs)
    t.unref?.()
    settled.then((ok) => { clearTimeout(t); res(ok) })
  })
  return entry.probe
}

/** The cached verdict for `root` without touching the disk: true/false, or null
 *  while unknown / still probing. */
export function cachedRootAvailability(root: string): boolean | null {
  const c = _avail.get(pathKey(root))
  if (!c) return null
  if (c.probe && !c.hung) return null
  return c.ok
}

/** We just created / verified `root` ourselves — record it as available now (a
 *  stale "missing" verdict must never hide a root we know exists). */
export function markRootAvailable(root: string): void {
  const k = pathKey(root)
  const cur = _avail.get(k)
  if (cur?.probe && !cur.hung) return // a live probe will answer with the truth
  _avail.set(k, { ok: true, at: Date.now(), probe: null, hung: false })
}

/** Kick background probes for every configured + cleanup root so the cache is
 *  warm before the first sync lookup (startup and every configuration change). */
export function primeRootAvailability(): void {
  for (const r of cleanupWorkspaceRoots()) {
    const c = _avail.get(pathKey(r))
    if (c?.probe) continue
    void refreshAvailability(r)
  }
}

/**
 * Fresh async probe of every configured root, ignoring cached verdicts (but never
 * stacking onto a hung probe). For USER-FACING reads (root info, check root) —
 * polled paths use the cache.
 */
export async function probeRootsFresh(): Promise<void> {
  await Promise.all(allConfiguredRoots().map((r) => {
    const k = pathKey(r)
    const c = _avail.get(k)
    if (c?.probe) return c.hung ? Promise.resolve(false) : c.probe
    _avail.delete(k)
    return refreshAvailability(r)
  }))
}

/** Async, cached (~5s) "is this root reachable?" — for polled code paths. */
export async function rootAvailable(root: string): Promise<boolean> {
  const c = _avail.get(pathKey(root))
  if (c && !c.probe && Date.now() - c.at < AVAIL_TTL_MS) return c.ok
  return refreshAvailability(root)
}

/** Sync existence that honours a recent "unavailable" verdict instead of
 *  touching a known-dead drive again. */
function existsCached(root: string): boolean {
  const c = _avail.get(pathKey(root))
  if (!c) {
    // Unknown: treat as available-but-unprobed (callers' fs reads fail soft) and
    // probe in the background — never a blocking stat of a maybe-dead drive here.
    void refreshAvailability(root)
    return true
  }
  if (!c.probe && Date.now() - c.at >= AVAIL_TTL_MS) void refreshAvailability(root)
  return c.ok
}

/**
 * Every root an office may live under, in resolution priority: current first,
 * then legacy roots, then the default — deduped. The current root is always
 * included (it is where new offices are created even before it exists); legacy and
 * default roots only when they exist on disk.
 */
export function knownWorkspaceRoots(): string[] {
  const out: string[] = [getWorkspaceRoot()]
  for (const r of [..._legacy, DEFAULT_WORKSPACE_ROOT()]) {
    if (out.some((o) => samePath(o, r))) continue
    if (existsCached(r)) out.push(r)
  }
  return out
}

/** Every root we might care about for safety checks (nesting guard), existing or not. */
export function allConfiguredRoots(): string[] {
  const out: string[] = []
  for (const r of [getWorkspaceRoot(), ..._legacy, DEFAULT_WORKSPACE_ROOT()]) {
    if (!out.some((o) => samePath(o, r))) out.push(r)
  }
  return out
}

// ── pure path helpers (injectable path flavour) ──────────────────────────────
function isWin(P: PathMod): boolean { return P.sep === '\\' }

/** A platform-appropriate example workspace folder for hints. */
export function exampleRootHint(P: PathMod = HOST_PATH): string {
  return isWin(P) ? 'D:\\AutoDev' : '~/AutoDev'
}

/** Drop a Windows long-path prefix (`\\?\C:\x` → `C:\x`, `\\?\UNC\s\x` → `\\s\x`). */
export function stripLongPrefix(p: string): string {
  if (p.startsWith('\\\\?\\UNC\\')) return '\\\\' + p.slice(8)
  if (p.startsWith('\\\\?\\') || p.startsWith('//?/')) return p.slice(4)
  return p
}

/** Normalized comparison key: resolved, long-path prefix + trailing separators
 *  stripped (except a filesystem root), lower-cased on Windows. */
export function pathKey(p: string, P: PathMod = HOST_PATH): string {
  let r = P.resolve(stripLongPrefix(p))
  const root = P.parse(r).root
  while (r.length > root.length && (r.endsWith('/') || r.endsWith('\\'))) r = r.slice(0, -1)
  return isWin(P) ? r.toLowerCase() : r
}

/** Same location (case-insensitive on Windows). */
export function samePath(a: string, b: string, P: PathMod = HOST_PATH): boolean {
  return pathKey(a, P) === pathKey(b, P)
}

/** `child` is STRICTLY inside `parent` (not equal). */
export function isInside(child: string, parent: string, P: PathMod = HOST_PATH): boolean {
  const c = pathKey(child, P)
  const p = pathKey(parent, P)
  if (c === p) return false
  const prefix = p.endsWith(P.sep) ? p : p + P.sep
  return c.startsWith(prefix)
}

/** `child` equals `parent` or lives under it. */
export function isSameOrInside(child: string, parent: string, P: PathMod = HOST_PATH): boolean {
  return samePath(child, parent, P) || isInside(child, parent, P)
}

/** Re-base `p` from `from` onto `to` when it is `from` or lives under it (case-
 *  insensitive on Windows); null otherwise. */
export function rebasePath(p: string, from: string, to: string, P: PathMod = HOST_PATH): string | null {
  if (!isSameOrInside(p, from, P)) return null
  const rel = P.relative(P.resolve(stripLongPrefix(from)), P.resolve(stripLongPrefix(p)))
  return rel ? P.join(to, rel) : to
}

/** A filesystem / drive root (`/`, `D:\`, `\\server\share\`). */
export function isFilesystemRoot(p: string, P: PathMod = HOST_PATH): boolean {
  const r = P.resolve(stripLongPrefix(p))
  const root = P.parse(r).root
  return pathKey(r, P) === pathKey(root, P)
}

/**
 * Why `p` can never be a workspace root (null = fine): a filesystem/drive root, the
 * home dir or any ancestor of it, or a settings folder (`~/.claude`, `~/.autodev`,
 * userData, …) — equal to, inside, or containing one.
 */
export function unsafeRootReason(p: string, ctx: { home: string; sensitive: string[] }, P: PathMod = HOST_PATH): { error: string; hint?: string } | null {
  const norm = P.resolve(stripLongPrefix(p))
  if (isFilesystemRoot(norm, P)) {
    const root = P.parse(norm).root
    return {
      error: `${root} is the top of a drive — pick a folder inside it instead.`,
      hint: isWin(P) ? `Pick a subfolder like ${P.join(root, 'AutoDev')}` : `Pick a subfolder like ${P.join(root, 'autodev')}`
    }
  }
  if (ctx.home && samePath(norm, ctx.home, P)) {
    return { error: 'Your home folder itself can’t be the workspace folder.', hint: `Pick a subfolder like ${P.join(ctx.home, 'AutoDev')}` }
  }
  if (ctx.home && isInside(ctx.home, norm, P)) {
    return { error: 'That folder contains your home folder.', hint: `Pick a subfolder like ${P.join(ctx.home, 'AutoDev')}` }
  }
  for (const s of ctx.sensitive) {
    if (!s) continue
    if (isSameOrInside(norm, s, P) || isInside(s, norm, P)) {
      return { error: `That folder overlaps an app settings folder (${s}).`, hint: `Pick a separate folder, e.g. ${exampleRootHint(P)}.` }
    }
  }
  return null
}

/**
 * The PURE validation rules for a candidate root (no fs access): absolute, not
 * unsafe (see unsafeRootReason), no nesting with any known root in EITHER direction
 * (equality is fine), and not overlapping a registered agent workspace that lives
 * outside the known roots (the user's own project folders).
 */
export function checkRootRules(
  candidate: string,
  ctx: { knownRoots: string[]; home: string; sensitive?: string[]; workspaces?: string[] },
  P: PathMod = HOST_PATH
): { ok: true; path: string } | { ok: false; error: string; hint?: string } {
  const raw = stripLongPrefix(String(candidate ?? '').trim())
  if (!raw) return { ok: false, error: 'Pick a folder.' }
  if (!P.isAbsolute(raw)) {
    return { ok: false, error: 'The workspace folder must be an absolute path.', hint: isWin(P) ? 'For example D:\\AutoDev' : 'For example /data/autodev' }
  }
  const norm = P.resolve(raw)
  const unsafe = unsafeRootReason(norm, { home: ctx.home, sensitive: ctx.sensitive ?? [] }, P)
  if (unsafe) return { ok: false, ...unsafe }
  for (const r of ctx.knownRoots) {
    if (!r) continue
    if (isInside(norm, r, P)) {
      return { ok: false, error: `That folder is inside an existing workspace folder (${r}).`, hint: 'Pick a folder outside it — workspace folders can’t be nested.' }
    }
    if (isInside(r, norm, P)) {
      return { ok: false, error: `That folder contains an existing workspace folder (${r}).`, hint: 'Pick a folder that doesn’t contain it — workspace folders can’t be nested.' }
    }
  }
  for (const w of ctx.workspaces ?? []) {
    if (!w || ctx.knownRoots.some((r) => r && isSameOrInside(w, r, P))) continue // office agents live in roots
    if (isSameOrInside(norm, w, P) || isInside(w, norm, P)) {
      return { ok: false, error: `That folder overlaps an agent workspace (${w}).`, hint: `Pick an empty folder of its own, e.g. ${exampleRootHint(P)}.` }
    }
  }
  return { ok: true, path: norm }
}

/**
 * Why `p` can't be a folder an office character works in (null = fine) — the PURE
 * rules for "Work in an existing folder": absolute; not a drive root, the home
 * folder or one containing it, or an app settings folder (`unsafeRootReason`); and
 * not inside / containing an AutoDev workspace folder (those hold AutoDev's own
 * character folders, which it may move or delete).
 */
export function attachFolderReason(
  p: string,
  ctx: { home: string; sensitive: string[]; knownRoots: string[] },
  P: PathMod = HOST_PATH
): { error: string; hint?: string } | null {
  const raw = stripLongPrefix(String(p ?? '').trim())
  if (!raw) return { error: 'Pick a folder.' }
  if (!P.isAbsolute(raw)) return { error: 'Pick a full folder path.', hint: isWin(P) ? 'For example D:\\code\\my-app' : 'For example ~/code/my-app' }
  const norm = P.resolve(raw)
  if (ctx.home && samePath(norm, ctx.home, P)) {
    return { error: 'That’s your whole home folder.', hint: 'Pick a project folder inside it.' }
  }
  const unsafe = unsafeRootReason(norm, { home: ctx.home, sensitive: ctx.sensitive }, P)
  if (unsafe) return { error: unsafe.error, hint: 'Pick a project folder instead.' }
  for (const r of ctx.knownRoots) {
    if (!r) continue
    if (isSameOrInside(norm, r, P)) {
      return { error: `That’s inside AutoDev’s own workspace folder (${r}).`, hint: 'Pick your project folder — or keep “New folder”.' }
    }
    if (isInside(r, norm, P)) {
      return { error: `That folder contains AutoDev’s workspace folder (${r}).`, hint: 'Pick a project folder inside it instead.' }
    }
  }
  return null
}

/**
 * Full check of a folder to attach a character to: the pure rules (on the path AND
 * its real path, so a symlink can't smuggle in `/` or the home folder), it must
 * exist, be a directory and be writable. Read-only — nothing is created or written.
 */
export function validateAttachFolder(
  p: string,
  ctx: { home?: string; sensitive?: string[]; knownRoots?: string[] } = {}
): { ok: true; path: string } | { ok: false; error: string; hint?: string } {
  const roots = ctx.knownRoots ?? allConfiguredRoots()
  // Compare against the roots' REAL paths too, so a symlinked root (or a folder
  // reached through one) can't slip past the "not AutoDev's own folder" rule.
  const realRoots: string[] = []
  for (const r of roots) { try { const rr = realpathSync.native(r); if (!samePath(rr, r)) realRoots.push(rr) } catch { /* missing root */ } }
  const home = ctx.home ?? homedir()
  const c = { home, sensitive: ctx.sensitive ?? sensitiveDirs(), knownRoots: [...roots, ...realRoots] }
  const why = attachFolderReason(p, c)
  if (why) return { ok: false, ...why }
  const norm = nodePath.resolve(stripLongPrefix(String(p).trim()))
  let real = norm
  try {
    if (!statSync(norm).isDirectory()) return { ok: false, error: 'That’s a file, not a folder.' }
    real = realpathSync(norm)
  } catch {
    return { ok: false, error: 'That folder doesn’t exist.', hint: 'Pick a folder that exists.' }
  }
  if (!samePath(real, norm)) {
    const whyReal = attachFolderReason(real, c)
    if (whyReal) return { ok: false, ...whyReal }
  }
  try { accessSync(norm, fsConstants.W_OK) } catch {
    return { ok: false, error: 'You can’t write to that folder.', hint: 'Pick a folder you own.' }
  }
  return { ok: true, path: norm }
}

/** Entries of `dir` that aren't OS clutter. */
function visibleEntries(dir: string): string[] {
  try { return readdirSync(dir).filter((n) => !OS_JUNK.has(n.toLowerCase())) } catch { return [] }
}

/** An office has at least one agent folder (a non-dot subdirectory). The office
 *  marker and OS clutter never count as content. */
function hasAgentDir(dir: string): boolean {
  try { return readdirSync(dir, { withFileTypes: true }).some((e) => e.isDirectory() && !e.name.startsWith('.')) } catch { return false }
}

/**
 * Full validation of a candidate root: the pure rules + OWNERSHIP (the folder must
 * be empty, already carry our root marker, or be the default root) + ensure it
 * exists (mkdir -p) + a real writable probe. With `create:false` any directories
 * this call had to create are removed again, so a mere "check" leaves no trace.
 */
export function validateWorkspaceRoot(
  candidate: string,
  ctx: { currentRoot: string; knownRoots: string[]; home?: string; create?: boolean; sensitive?: string[]; workspaces?: string[]; defaultRoot?: string }
): { ok: true; path: string; willCreate: boolean; sameAsCurrent: boolean } | { ok: false; error: string; hint?: string } {
  const rules = checkRootRules(candidate, {
    knownRoots: [ctx.currentRoot, ...ctx.knownRoots],
    home: ctx.home ?? homedir(),
    sensitive: ctx.sensitive ?? sensitiveDirs(),
    workspaces: ctx.workspaces
  })
  if (!rules.ok) return rules
  const p = rules.path
  const sameAsCurrent = samePath(p, ctx.currentRoot)
  const def = ctx.defaultRoot ?? DEFAULT_WORKSPACE_ROOT()
  try {
    if (existsSync(p)) {
      const st = statSync(p)
      if (!st.isDirectory()) return { ok: false, error: 'That path is a file, not a folder.' }
      const ents = visibleEntries(p)
      if (ents.length > 0 && !ents.includes(ROOT_MARKER) && !samePath(p, def)) {
        return { ok: false, error: 'This folder already contains other files.', hint: `Pick an empty folder or make a new one, e.g. ${exampleRootHint()}.` }
      }
    }
  } catch { /* fall through to mkdir/probe errors */ }
  // Which ancestors are missing (deepest last) — so a check-only call can undo them.
  const missing: string[] = []
  let cur = p
  while (!existsSync(cur)) {
    missing.unshift(cur)
    const parent = nodePath.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  const willCreate = missing.length > 0
  try {
    if (willCreate) mkdirSync(p, { recursive: true })
  } catch (e) {
    return { ok: false, error: `Couldn’t create that folder — ${errMsg(e)}`, hint: 'Check the drive is connected and you have permission to write there.' }
  }
  const probe = nodePath.join(p, `.autodev-write-test-${process.pid}-${Date.now()}`)
  let writable = true
  let why = ''
  try { writeFileSync(probe, 'ok'); unlinkSync(probe) } catch (e) { writable = false; why = errMsg(e) }
  if (willCreate && ctx.create === false) {
    for (const d of [...missing].reverse()) { try { rmdirSync(d) } catch { break } }
  }
  if (!writable) {
    try { unlinkSync(probe) } catch { /* not there */ }
    return { ok: false, error: `That folder isn’t writable — ${why}`, hint: 'Pick a folder you own, or fix its permissions.' }
  }
  return { ok: true, path: p, willCreate, sameAsCurrent }
}

/** Stamp a root as ours (setRoot). The default root needs no marker. */
export function markWorkspaceRoot(root: string): void {
  markRootAvailable(root)
  if (isDefaultRoot(root)) return
  const f = nodePath.join(root, ROOT_MARKER)
  if (existsSync(f)) return
  writeFileSync(f, JSON.stringify({ createdBy: 'autodev-app', at: new Date().toISOString() }) + '\n')
}

function errMsg(e: unknown): string {
  const m = (e as { code?: string; message?: string })
  return m?.code ? `${m.code}` : String(m?.message ?? e)
}

// ── offices ──────────────────────────────────────────────────────────────────
function containedIn(dir: string, root: string): boolean {
  const r = nodePath.resolve(root)
  const d = nodePath.resolve(dir)
  return d !== r && d.startsWith(r.endsWith(nodePath.sep) ? r : r + nodePath.sep)
}

function hasOfficeMarker(dir: string): boolean {
  try { return lstatSync(nodePath.join(dir, OFFICE_MARKER)).isFile() } catch { return false }
}

/**
 * Is `dir` (a direct subfolder of `root`) an AutoDev office? It must be a non-dot
 * folder holding at least one agent folder (the marker / OS clutter / empty
 * leftovers never count), and outside the default root it must ALSO carry the
 * `.autodev-office` marker — a user's own folder never qualifies. Listing AND
 * sticky resolution use exactly this rule.
 */
export function isRecognizedOffice(root: string, dir: string): boolean {
  const name = nodePath.basename(dir)
  if (!name || name.startsWith('.')) return false
  try { if (!lstatSync(dir).isDirectory()) return false } catch { return false }
  if (!isDefaultRoot(root) && !hasOfficeMarker(dir)) return false
  return hasAgentDir(dir)
}

/**
 * The folder an office's agents live in. STICKY: an existing office under any
 * known root is returned (current root checked first; outside the default root only
 * a marked office counts); otherwise the office goes under the current root. Null
 * when the slug is empty or the result would escape its root. Pure lookup — use
 * `ensureOfficeDir` to create.
 */
export function resolveOfficeDir(officeSlug: string): string | null {
  const slug = String(officeSlug ?? '').trim()
  if (!slug) return null
  const seg = segOf(slug)
  for (const r of knownWorkspaceRoots()) {
    const d = nodePath.join(r, seg)
    if (!containedIn(d, r)) continue
    if (isRecognizedOffice(r, d)) return d
  }
  const root = getWorkspaceRoot()
  const d = nodePath.join(root, seg)
  return containedIn(d, root) ? d : null
}

/** The root an office dir resolves under (the one `resolveOfficeDir` picked). */
export function rootOfOfficeDir(dir: string): string { return nodePath.dirname(dir) }

/**
 * A character's scratch/loop workspace: `<officeDir>/<seg(agentSeg)>`, where the
 * caller passes `agentSlug || agentId`. Null on an empty/escaping identifier.
 */
export function resolveAgentDir(officeSlug: string, agentSeg: string): string | null {
  const office = resolveOfficeDir(officeSlug)
  if (!office) return null
  const d = nodePath.join(office, segOf(agentSeg))
  if (!containedIn(d, office)) return null
  return d
}

/** Write the office marker (idempotent). */
export function writeOfficeMarker(dir: string, slug?: string): void {
  const f = nodePath.join(dir, OFFICE_MARKER)
  if (existsSync(f)) return
  writeFileSync(f, JSON.stringify({ office: slug ?? nodePath.basename(dir), createdBy: 'autodev-app', at: new Date().toISOString() }) + '\n', { mode: 0o600 })
}

/** The human error for a custom root that isn't reachable right now. */
export function unavailableRootError(root: string): string {
  return `Your workspace folder ${root} isn’t available — is the drive connected? Change it in Settings → Workspace folder.`
}

/**
 * The ONE way an office folder is created. Resolves (sticky), refuses to create a
 * missing CUSTOM root (an unplugged drive must not silently fall back to the system
 * disk — only the default root is auto-created), refuses to adopt a non-empty
 * folder AutoDev didn't create, and stamps the `.autodev-office` marker.
 */
export function ensureOfficeDir(officeSlug: string): { ok: true; dir: string } | { error: string; hint?: string } {
  const dir = resolveOfficeDir(officeSlug)
  if (!dir) return { error: 'Invalid office identifier.' }
  const root = nodePath.dirname(dir)
  try {
    if (!existsSync(root)) {
      if (!isDefaultRoot(root)) return { error: unavailableRootError(root) }
      mkdirSync(root, { recursive: true, mode: 0o700 })
    }
    markRootAvailable(root)
    if (existsSync(dir)) {
      if (!statSync(dir).isDirectory()) return { error: `${dir} is a file, not a folder.` }
      if (!isDefaultRoot(root) && !hasOfficeMarker(dir) && visibleEntries(dir).length > 0) {
        return { error: `A folder named "${nodePath.basename(dir)}" already exists in ${root} but wasn’t created by AutoDev.`, hint: 'Rename or move that folder, then try again.' }
      }
    } else {
      mkdirSync(dir, { mode: 0o700 })
    }
    writeOfficeMarker(dir, String(officeSlug ?? '').trim())
    return { ok: true, dir }
  } catch (e) {
    return { error: `Couldn’t create the office folder ${dir} — ${errMsg(e)}` }
  }
}

/** ensureOfficeDir + the character's folder inside it. */
export function ensureAgentDir(officeSlug: string, agentSeg: string): { ok: true; dir: string } | { error: string; hint?: string } {
  const o = ensureOfficeDir(officeSlug)
  if (!('ok' in o)) return o
  const d = nodePath.join(o.dir, segOf(agentSeg))
  if (!containedIn(d, o.dir)) return { error: 'Invalid office/agent identifier.' }
  try { mkdirSync(d, { recursive: true, mode: 0o700 }) } catch (e) { return { error: `Couldn’t create ${d} — ${errMsg(e)}` } }
  return { ok: true, dir: d }
}

export interface LocalOffice { slug: string; root: string; dir: string }

/** Recognized office dirs directly under `root` (see isRecognizedOffice). */
export function listOfficesIn(root: string): LocalOffice[] {
  const out: LocalOffice[] = []
  try {
    if (!existsCached(root)) return out
    for (const d of readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue
      const dir = nodePath.join(root, d.name)
      if (isRecognizedOffice(root, dir)) out.push({ slug: d.name, root, dir })
    }
  } catch { /* unreadable root — nothing here */ }
  return out
}

function dedupeOffices(lists: LocalOffice[][]): LocalOffice[] {
  const out: LocalOffice[] = []
  const seen = new Set<string>()
  const key = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s)
  for (const l of lists) for (const o of l) {
    if (seen.has(key(o.slug))) continue
    seen.add(key(o.slug))
    out.push(o)
  }
  return out
}

/** Every office with an on-disk folder across all known roots, deduped by slug
 *  (the current root wins, mirroring resolveOfficeDir's priority). */
export function listLocalOffices(): LocalOffice[] {
  return dedupeOffices(knownWorkspaceRoots().map((r) => listOfficesIn(r)))
}

/**
 * Async twin of listLocalOffices for POLLED paths (the office rail): each root's
 * reachability is cached ~5s and probed with a timeout, and the directory read is
 * time-boxed, so an unplugged/unreachable network root never stalls the main process.
 */
export async function listLocalOfficesAsync(timeoutMs = 1500): Promise<LocalOffice[]> {
  const roots = allConfiguredRoots()
  const lists = await Promise.all(roots.map(async (r) => {
    if (!(await rootAvailable(r))) return []
    const ents = await Promise.race([
      fsp.readdir(r, { withFileTypes: true }).catch(() => null),
      new Promise<null>((res) => setTimeout(() => res(null), timeoutMs))
    ])
    if (!ents) return []
    const out: LocalOffice[] = []
    for (const d of ents) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue
      const dir = nodePath.join(r, d.name)
      if (isRecognizedOffice(r, dir)) out.push({ slug: d.name, root: r, dir })
    }
    return out
  }))
  return dedupeOffices(lists)
}

/** `p` is a known root or lives under one. */
export function isInsideKnownRoot(p: string): boolean {
  if (!p || !nodePath.isAbsolute(p)) return false
  return knownWorkspaceRoots().some((r) => isSameOrInside(p, r))
}

/** The nearest existing ancestor of `p` (or `p` itself), for dialogs + statfs. */
export function nearestExistingAncestor(p: string): string {
  let cur = nodePath.resolve(stripLongPrefix(p))
  for (;;) {
    if (existsSync(cur)) return cur
    const parent = nodePath.dirname(cur)
    if (parent === cur) return cur
    cur = parent
  }
}

/** `fs.promises.stat` that gives up after `ms` (a dead share must not hang us). */
function statWithin(p: string, ms: number): Promise<'yes' | 'no' | 'timeout'> {
  return new Promise((res) => {
    const t = setTimeout(() => res('timeout'), ms)
    t.unref?.()
    fsp.stat(p).then(() => { clearTimeout(t); res('yes') }, () => { clearTimeout(t); res('no') })
  })
}

/** Async, time-boxed nearestExistingAncestor: never sync-stats, and returns null
 *  when the path lives under a root the availability cache marks unavailable (or
 *  that doesn't answer in time). */
export async function nearestExistingAncestorAsync(p: string, ms = 1500): Promise<string | null> {
  const start = nodePath.resolve(stripLongPrefix(p))
  let cur = start
  const root = cleanupWorkspaceRoots().find((r) => isSameOrInside(start, r))
  // A root the cache / an async probe says is gone or unreachable: never stat
  // inside it — continue from its parent (an unplugged drive letter will time out
  // or fail there, and we return null).
  if (root && cachedRootAvailability(root) !== true && !(await rootAvailable(root))) cur = nodePath.dirname(nodePath.resolve(root))
  for (;;) {
    const r = await statWithin(cur, ms)
    if (r === 'yes') return cur
    if (r === 'timeout') return null
    const parent = nodePath.dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}

// ── free space ───────────────────────────────────────────────────────────────
export interface DiskSpace { free: number; total: number }

function execText(cmd: string, args: string[], ms = 4000): Promise<string | null> {
  return new Promise((res) => {
    try {
      execFile(cmd, args, { timeout: ms, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        res(err ? null : String(stdout ?? ''))
      })
    } catch { res(null) }
  })
}

/** Free/total bytes of the drive holding `p` (nearest existing ancestor). Uses
 *  fs.statfs; falls back to `df -Pk` (Linux/mac) or PowerShell/wmic (Windows).
 *  Null when nothing works. */
export async function diskSpace(p: string): Promise<DiskSpace | null> {
  // Never sync-stat: resolve the nearest existing folder asynchronously (time-boxed;
  // null for an unreachable share) and time-box statfs too.
  const target = await nearestExistingAncestorAsync(p)
  if (!target) return null
  try {
    const statfs = (fsp as unknown as { statfs?: (p: string) => Promise<{ bavail: number | bigint; bsize: number | bigint; blocks: number | bigint }> }).statfs
    if (typeof statfs === 'function') {
      const s = await Promise.race([
        statfs(target),
        new Promise<never>((_r, rej) => { const t = setTimeout(() => rej(new Error('timeout')), 3000); t.unref?.() })
      ])
      const free = Number(s.bavail) * Number(s.bsize)
      const total = Number(s.blocks) * Number(s.bsize)
      if (Number.isFinite(free) && Number.isFinite(total) && total > 0) return { free, total }
    }
  } catch { /* fall through */ }
  if (process.platform === 'win32') {
    const drive = nodePath.parse(target).root.replace(/[\\/]+$/, '').replace(/:$/, '')
    if (/^[A-Za-z]$/.test(drive)) {
      const ps = await execText('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$d=Get-PSDrive -Name ${drive}; "$($d.Free) $($d.Used)"`])
      const m = ps?.trim().match(/^(\d+)\s+(\d+)$/)
      if (m) return { free: Number(m[1]), total: Number(m[1]) + Number(m[2]) }
      const w = await execText('wmic', ['logicaldisk', 'where', `DeviceID='${drive}:'`, 'get', 'FreeSpace,Size', '/value'])
      const f = w?.match(/FreeSpace=(\d+)/)
      const t = w?.match(/Size=(\d+)/)
      if (f && t) return { free: Number(f[1]), total: Number(t[1]) }
    }
    return null
  }
  const out = await execText('df', ['-Pk', target])
  const line = out?.trim().split('\n').slice(1).pop()
  const cols = line?.trim().split(/\s+/)
  if (cols && cols.length >= 4) {
    const total = Number(cols[1]) * 1024
    const free = Number(cols[3]) * 1024
    if (Number.isFinite(total) && Number.isFinite(free)) return { free, total }
  }
  return null
}

// ── CLI mirror (~/.autodev/config.json) ──────────────────────────────────────
/** The CLI's user config file (holds its login token — never log its contents). */
export function cliUserConfigPath(): string { return nodePath.join(homedir(), '.autodev', 'config.json') }

/**
 * Mirror the custom root (`workspaceRoot`) and the legacy roots
 * (`workspaceLegacyRoots`) into the CLI user config so a terminal `autodev office
 * <slug>` resolves offices exactly like the app. Merge-write (every other key —
 * incl. the login token — is preserved), owner-only 0600, atomic tmp+rename; keys
 * are REMOVED when unset/empty. No-op when already right; never touches a file it
 * can't parse (that would clobber the user's login).
 */
export function mirrorCliWorkspaceRoots(roots: { custom: string | null; legacy: string[] }, file: string = cliUserConfigPath()): boolean {
  try {
    const custom = roots.custom || null
    const legacy = (roots.legacy ?? []).filter((x) => typeof x === 'string' && x)
    let obj: Record<string, unknown> = {}
    if (existsSync(file)) {
      let parsed: unknown
      try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { return false }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
      obj = parsed as Record<string, unknown>
    } else if (!custom && legacy.length === 0) {
      return true // nothing to remove
    }
    const curRoot = typeof obj.workspaceRoot === 'string' ? obj.workspaceRoot : null
    const curLegacy = Array.isArray(obj.workspaceLegacyRoots) ? obj.workspaceLegacyRoots : []
    if (curRoot === custom && JSON.stringify(curLegacy) === JSON.stringify(legacy)) return true
    if (custom) obj.workspaceRoot = custom
    else delete obj.workspaceRoot
    if (legacy.length) obj.workspaceLegacyRoots = legacy
    else delete obj.workspaceLegacyRoots
    mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.autodev-app-${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch { /* best effort */ }
    renameSync(tmp, file)
    return true
  } catch { return false }
}

// ── logout ───────────────────────────────────────────────────────────────────
/**
 * What logout may touch (it strips live office API keys):
 *  - `purge` (rm -rf): office dirs under the DEFAULT root (historic behavior), and
 *    `.<slug>.autodev-moving` / `.<slug>.autodev-old` move leftovers sitting
 *    DIRECTLY in any root ever used (cleanupWorkspaceRoots);
 *  - `deprovision` (strip keys only, never delete): every agent dir of a recognized
 *    (marked) office in any OTHER root — a custom root's files are never removed.
 * A root itself is never listed.
 */
export function logoutPlan(): { purge: string[]; deprovision: string[] } {
  const purge: string[] = []
  const deprovision: string[] = []
  const known = knownWorkspaceRoots()
  for (const r of cleanupWorkspaceRoots()) {
    let ents
    try { if (!existsCached(r)) continue; ents = readdirSync(r, { withFileTypes: true }) } catch { continue }
    const def = isDefaultRoot(r)
    const isKnown = known.some((k) => samePath(k, r))
    for (const e of ents) {
      if (!e.isDirectory()) continue
      const d = nodePath.join(r, e.name)
      if (MOVE_TEMP_RE.test(e.name) || MOVE_OLD_RE.test(e.name)) { purge.push(d); continue }
      if (!isKnown) continue // a dropped root: only its move leftovers are touched
      if (e.name.startsWith('.')) continue
      if (def) { purge.push(d); continue }
      if (!hasOfficeMarker(d)) continue
      try {
        for (const a of readdirSync(d, { withFileTypes: true })) {
          if (a.isDirectory() && !a.name.startsWith('.')) deprovision.push(nodePath.join(d, a.name))
        }
      } catch { /* unreadable office */ }
    }
  }
  return { purge, deprovision }
}

/** Move leftovers (`.X.autodev-moving` / `.X.autodev-old`) sitting DIRECTLY in
 *  `root` — the exact names only, never anything else. */
export function moveLeftoversIn(root: string): string[] {
  const out: string[] = []
  try {
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (e.isDirectory() && (MOVE_TEMP_RE.test(e.name) || MOVE_OLD_RE.test(e.name))) out.push(nodePath.join(root, e.name))
    }
  } catch { /* unreadable / missing */ }
  return out
}

/**
 * After "Remove office" deleted its agent folders: remove the office folder itself
 * when nothing but the marker / OS clutter is left, so it stops showing as "On this
 * machine". Only a direct, non-dot child of a known root; never anything with
 * content. Returns true when removed.
 */
export function removeOfficeDirIfEmpty(dir: string): boolean {
  const name = nodePath.basename(dir)
  if (!name || name.startsWith('.')) return false
  const root = nodePath.dirname(dir)
  if (!knownWorkspaceRoots().some((r) => samePath(r, root))) return false
  try {
    if (!lstatSync(dir).isDirectory()) return false
    const rest = readdirSync(dir).filter((n) => n !== OFFICE_MARKER && !OS_JUNK.has(n.toLowerCase()))
    if (rest.length) return false
    for (const n of readdirSync(dir)) unlinkSync(nodePath.join(dir, n)) // marker + clutter files only
    rmdirSync(dir)
    return true
  } catch { return false }
}
