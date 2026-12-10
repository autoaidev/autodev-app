/**
 * Moving existing offices to a new workspace root — SAFELY.
 *
 * Per office (sequentially):
 *   1. STOP (injected: every tracked loop/operate session under the office, then
 *      wait for any process whose cwd is inside it to exit — a survivor means an
 *      untracked `autodev office` etc. still owns it → skip the office).
 *   2. Same device → one atomic `rename`. Otherwise COPY → VERIFY → SWAP → DELETE:
 *      copy into a hidden temp sibling `<newRoot>/.<slug>.autodev-moving`
 *      (symlinks recreated verbatim — never followed; file mode + mtime kept),
 *      re-scan the copy (file/symlink/dir counts + total bytes must match exactly),
 *      atomically rename temp → `<newRoot>/<slug>`, fix stored paths, then delete
 *      the source. Never a lossy cross-device rename.
 *   3. A journal `<newRoot>/.autodev-move.json` is written BEFORE every phase so a
 *      crash/quit mid-move is recoverable on next launch (`recoverInterruptedMove`):
 *      'copying' ⇒ delete the temp copy (source untouched); 'swapping' ⇒ whichever
 *      side of the atomic rename we're on; 'swapped' ⇒ finish (fixups + delete the
 *      source). Any failure before the swap ROLLS BACK (temp deleted, source intact).
 *      A failure deleting the source AFTER a verified swap is only a warning — the
 *      data is safe at the new place and wins resolution (current root first).
 *
 * Electron-free; every app-side effect (stop/start, registry remap, progress) is
 * injected so the whole flow is unit-testable on one device (`forceCopy`).
 */
import { hostname, userInfo } from 'os'
import { promises as fsp, existsSync, readFileSync, writeFileSync, renameSync, readdirSync, readlinkSync, realpathSync, lstatSync, rmSync, unlinkSync, chmodSync } from 'fs'
import * as nodePath from 'path'

// ── types (mirror src/preload/index.ts) ──────────────────────────────────────
export type WorkspaceMovePhase =
  | 'stopping' | 'scanning' | 'copying' | 'verifying' | 'fixing'
  | 'removing-source' | 'rolling-back' | 'restarting' | 'done' | 'error'
export interface WorkspaceMoveProgress {
  phase: WorkspaceMovePhase
  office?: string
  /** 1-based position of `office` in the move ("(officeIndex/officeCount)"). */
  officeIndex?: number
  officeCount?: number
  bytesDone?: number
  bytesTotal?: number
  filesDone?: number
  filesTotal?: number
  message?: string
}

export const JOURNAL_NAME = '.autodev-move.json'
export const tempNameFor = (slug: string): string => `.${slug}.autodev-moving`
/** The source is renamed aside to this (in its own root) right before deletion. */
export const oldNameFor = (slug: string): string => `.${slug}.autodev-old`
/** Mirror of workspaceRoot.OFFICE_MARKER (parity asserted in tests). */
export const OFFICE_MARKER = '.autodev-office'

/** This machine's identity for the journal (a synced/copied journal from another
 *  machine must never drive deletes here). */
export function machineId(): string {
  let user = ''
  try { user = userInfo().username } catch { /* */ }
  return `${hostname()}/${user}`
}

// ── small path helpers (host path flavour) ───────────────────────────────────
const WIN = process.platform === 'win32'
function stripLong(p: string): string {
  if (p.startsWith('\\\\?\\UNC\\')) return '\\\\' + p.slice(8)
  if (p.startsWith('\\\\?\\') || p.startsWith('//?/')) return p.slice(4)
  return p
}
function key(p: string): string { const r = nodePath.resolve(stripLong(p)); return WIN ? r.toLowerCase() : r }
function sameOrInside(child: string, parent: string): boolean {
  const c = key(child); const p = key(parent)
  return c === p || c.startsWith(p.endsWith(nodePath.sep) ? p : p + nodePath.sep)
}
/** Re-base `p` from `from` to `to` when it is `from` or lives under it; else null. */
export function remapPath(p: string, from: string, to: string): string | null {
  if (!sameOrInside(p, from)) return null
  const rel = nodePath.relative(nodePath.resolve(stripLong(from)), nodePath.resolve(stripLong(p)))
  return rel ? nodePath.join(to, rel) : to
}

// ── scan / copy ──────────────────────────────────────────────────────────────
export interface TreeScan { files: number; symlinks: number; dirs: number; bytes: number; specials: number }

/** Count a tree WITHOUT following symlinks. `bytes` = regular-file sizes (links
 *  are counted, not sized — an in-tree absolute link is legitimately re-targeted).
 *  Sockets/FIFOs/devices are runtime artifacts: counted as `specials`, not copied. */
export async function scanTree(root: string): Promise<TreeScan> {
  const out: TreeScan = { files: 0, symlinks: 0, dirs: 0, bytes: 0, specials: 0 }
  const stack = [root]
  while (stack.length) {
    const d = stack.pop() as string
    const ents = await fsp.readdir(d, { withFileTypes: true })
    for (const e of ents) {
      const p = nodePath.join(d, e.name)
      if (e.isSymbolicLink()) out.symlinks++
      else if (e.isDirectory()) { out.dirs++; stack.push(p) }
      else if (e.isFile()) { out.files++; out.bytes += (await fsp.lstat(p)).size }
      else out.specials++
    }
  }
  return out
}

export type SymlinkImpl = (target: string, path: string, type?: 'dir' | 'file' | 'junction') => Promise<void>
const defaultSymlink: SymlinkImpl = (t, p, type) => fsp.symlink(t, p, type)

interface CopyCtx {
  onBeforeCopyFile?: (src: string, dest: string) => void | Promise<void>
  tick: (bytes: number) => void
  /** Source office root and the FINAL destination root (not the temp) — absolute
   *  link targets inside the source are re-based onto the destination. */
  srcRoot: string
  finalRoot: string
  symlink: SymlinkImpl
}

/** Absolute link target inside the source office → the same spot in the
 *  destination; relative or outside targets are kept verbatim. */
export function rebaseLinkTarget(target: string, srcRoot: string, finalRoot: string): string {
  const t = stripLong(target)
  if (!nodePath.isAbsolute(t)) return target
  return remapPath(t, srcRoot, finalRoot) ?? target
}

function symlinkError(e: unknown, at: string): Error {
  const c = codeOf(e)
  if (c === 'EPERM' || c === 'EACCES') {
    const err = new Error(`Couldn't create a symbolic link at ${at} (${c})`) as Error & { code: string }
    err.code = 'ESYMLINKPERM'
    return err
  }
  return e as Error
}

async function recreateSymlink(src: string, dest: string, ctx: Pick<CopyCtx, 'srcRoot' | 'finalRoot' | 'symlink'>): Promise<void> {
  const raw = await fsp.readlink(src)
  const target = rebaseLinkTarget(raw, ctx.srcRoot, ctx.finalRoot)
  if (process.platform !== 'win32') {
    try { await ctx.symlink(target, dest) } catch (e) { throw symlinkError(e, dest) }
    return
  }
  // Windows needs a type: mirror what the link points at (best effort).
  let type: 'dir' | 'file' = 'file'
  try { if ((await fsp.stat(src)).isDirectory()) type = 'dir' } catch { /* dangling */ }
  try { await ctx.symlink(target, dest, type) } catch (e) {
    if (type === 'dir' && nodePath.isAbsolute(target)) {
      try { await ctx.symlink(target, dest, 'junction') } catch (e2) { throw symlinkError(e2, dest) }
    } else throw symlinkError(e, dest)
  }
}

/** After an in-place RENAME, re-point absolute links that still aim into the old
 *  location (they would dangle once the source path is gone). Never follows links. */
export type RenameImpl = (from: string, to: string) => Promise<void>
const defaultRename: RenameImpl = (a, b) => fsp.rename(a, b)

/** Remove a link itself (file link via unlink; a Windows dir link/junction via rmdir). */
async function removeLink(p: string): Promise<void> {
  try { await fsp.unlink(p) } catch (e) {
    if (codeOf(e) === 'EPERM' || codeOf(e) === 'EISDIR' || codeOf(e) === 'EACCES') await fsp.rmdir(p)
    else throw e
  }
}

export async function rebaseSymlinksIn(root: string, oldRoot: string, symlink: SymlinkImpl = defaultSymlink, rename: RenameImpl = defaultRename): Promise<number> {
  let n = 0
  const stack = [root]
  while (stack.length) {
    const d = stack.pop() as string
    let ents
    try { ents = await fsp.readdir(d, { withFileTypes: true }) } catch { continue }
    for (const e of ents) {
      const p = nodePath.join(d, e.name)
      if (e.isDirectory()) { stack.push(p); continue }
      if (!e.isSymbolicLink()) continue
      try {
        const raw = await fsp.readlink(p)
        const next = rebaseLinkTarget(raw, oldRoot, root)
        if (next === raw) continue
        let type: 'dir' | 'file' | 'junction' | undefined
        if (process.platform === 'win32') { try { type = (await fsp.stat(next)).isDirectory() ? 'junction' : 'file' } catch { type = 'file' } }
        // Create the new link beside it, then rename OVER the old one — never
        // delete first (a failure leaves the original link in place).
        const tmp = `${p}.autodev-relink-${process.pid}`
        try { await removeLink(tmp) } catch { /* none */ }
        await symlink(next, tmp, type)
        try {
          await rename(tmp, p)
        } catch (e) {
          const c = codeOf(e)
          // Windows can't rename over a directory link / junction (MoveFileEx won't
          // replace a dir): remove the old link, move the new one in, and if THAT
          // fails put the original link back.
          if (c !== 'EPERM' && c !== 'EACCES' && c !== 'EISDIR' && c !== 'ENOTEMPTY' && c !== 'EEXIST') {
            try { await removeLink(tmp) } catch { /* */ }
            throw e
          }
          await removeLink(p)
          try {
            await rename(tmp, p)
          } catch (e2) {
            let restored = false
            try { await symlink(raw, p, type); restored = true } catch { /* see below */ }
            // Only drop the new link if the original is back — otherwise the temp
            // link is the ONLY surviving link, so leave it for the user to rename.
            if (restored) { try { await removeLink(tmp) } catch { /* */ } }
            throw e2
          }
        }
        n++
      } catch { /* leave it */ }
    }
  }
  return n
}

async function copyTree(src: string, dest: string, ctx: CopyCtx): Promise<void> {
  const st = await fsp.lstat(src)
  // Create writable first (a read-only source dir must still receive its
  // children); the exact source mode is applied after the contents are copied.
  await fsp.mkdir(dest, { mode: 0o700 })
  for (const e of await fsp.readdir(src, { withFileTypes: true })) {
    const s = nodePath.join(src, e.name)
    const d = nodePath.join(dest, e.name)
    if (e.isSymbolicLink()) {
      await recreateSymlink(s, d, ctx)
      ctx.tick(0)
    } else if (e.isDirectory()) {
      await copyTree(s, d, ctx)
    } else if (e.isFile()) {
      if (ctx.onBeforeCopyFile) await ctx.onBeforeCopyFile(s, d)
      const fst = await fsp.lstat(s)
      await fsp.copyFile(s, d, 1 /* COPYFILE_EXCL */)
      try { await fsp.chmod(d, fst.mode & 0o7777) } catch { /* FS without modes */ }
      try { await fsp.utimes(d, fst.atime, fst.mtime) } catch { /* best effort */ }
      ctx.tick(fst.size)
    }
    // sockets / FIFOs / devices: runtime-only, never copied
  }
  try { await fsp.chmod(dest, st.mode & 0o7777) } catch { /* best effort */ }
  try { await fsp.utimes(dest, st.atime, st.mtime) } catch { /* best effort */ }
}

/** Make every directory in a tree owner-writable (never following symlinks), so a
 *  tree containing read-only dirs (e.g. a Go module cache, 0555) can be deleted. */
async function makeTreeWritable(root: string): Promise<void> {
  const stack = [root]
  while (stack.length) {
    const d = stack.pop() as string
    try {
      const st = await fsp.lstat(d)
      if (!st.isDirectory()) continue
      await fsp.chmod(d, (st.mode & 0o7777) | 0o700)
      for (const e of await fsp.readdir(d, { withFileTypes: true })) if (e.isDirectory()) stack.push(nodePath.join(d, e.name))
    } catch { /* keep going */ }
  }
}

/** rm -rf that also copes with read-only directories (chmod u+rwx, then retry). */
export async function forceRemove(p: string): Promise<void> {
  try { await fsp.rm(p, { recursive: true, force: true, maxRetries: 3 }); return } catch (e) {
    if (process.platform === 'win32' && codeOf(e) !== 'EACCES' && codeOf(e) !== 'EPERM') throw e
  }
  await makeTreeWritable(p)
  await fsp.rm(p, { recursive: true, force: true, maxRetries: 3 })
}

/** Sync twin of forceRemove (used by startup recovery). */
export function forceRemoveSync(p: string): void {
  try { rmSync(p, { recursive: true, force: true, maxRetries: 3 }); return } catch { /* fall through */ }
  const stack = [p]
  while (stack.length) {
    const d = stack.pop() as string
    try {
      const st = lstatSync(d)
      if (!st.isDirectory()) continue
      chmodSync(d, (st.mode & 0o7777) | 0o700)
      for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) stack.push(nodePath.join(d, e.name))
    } catch { /* keep going */ }
  }
  rmSync(p, { recursive: true, force: true, maxRetries: 3 })
}

// ── path fixups inside a moved office ────────────────────────────────────────
// Files the app / CLI write absolute workspace paths into (autodev-cli: hooksManager
// → .claude/settings.json + .github/copilot/settings.json hook commands,
// openCodeHooksManager → .opencode/plugins/autodev-hooks.ts, configManager →
// opencode.json + .vscode/mcp.json + .grok/config.toml, legacy .vscode/autodev.json).
const FIXUP_FILES = [
  '.mcp.json', 'opencode.json', 'opencode.jsonc', '.opencode.json',
  '.claude/settings.json', '.claude/settings.local.json', '.autodev/settings.json',
  '.github/copilot/settings.json', '.opencode/plugins/autodev-hooks.ts',
  '.vscode/mcp.json', '.vscode/settings.json', '.vscode/autodev.json'
]
const FIXUP_DIRS: Array<[string, RegExp]> = [['.autodev', /\.json$/i], ['.grok', /\.(json|toml)$/i]]
const STALE_RUNTIME = ['.autodev/leader.json', '.autodev/grok-leader.sock', '.autodev/mcp-operate.lock']
const FIXUP_MAX_BYTES = 1024 * 1024

function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

/** `file://` URI spelling of an absolute path (`/a b` → `file:///a%20b`,
 *  `C:\x` → `file:///C:/x`). */
function fileUri(p: string): string {
  const fwd = p.replace(/\\/g, '/')
  return 'file://' + (fwd.startsWith('/') ? '' : '/') + encodeURI(fwd)
}

/**
 * Replace every occurrence of `oldDir` with `newDir` in `text`, covering the
 * `file://` URI spelling, the raw spelling, the JSON/TOML-escaped one (doubled
 * backslashes) and the forward-slash one (Windows paths). Boundary-guarded on both
 * sides so `/x/offices/o` never rewrites `/x/offices/o2` or `/y/x/offices/o`.
 * Case-insensitive on Windows. Idempotent (old never occurs inside new — roots
 * can't nest).
 */
export function rewritePaths(text: string, oldDir: string, newDir: string, win = WIN): string {
  const pairs: Array<[string, string]> = [[fileUri(oldDir), fileUri(newDir)]]
  if (oldDir.includes('\\') || newDir.includes('\\')) {
    pairs.push([oldDir.replace(/\\/g, '\\\\'), newDir.replace(/\\/g, '\\\\')])
    pairs.push([oldDir.replace(/\\/g, '/'), newDir.replace(/\\/g, '/')])
  }
  pairs.push([oldDir, newDir])
  let out = text
  for (const [o, n] of pairs) {
    if (!o) continue
    const re = new RegExp(`(?<![A-Za-z0-9._\\\\/-])${escapeRe(o)}(?![A-Za-z0-9._%-])`, win ? 'gi' : 'g')
    out = out.replace(re, () => n)
  }
  return out
}

/** Atomic in-place text rewrite keeping the file mode (tmp + rename). */
function writeAtomic(file: string, text: string, mode: number): void {
  const tmp = `${file}.autodev-fix-${process.pid}.tmp`
  writeFileSync(tmp, text, { mode: mode & 0o7777 })
  try { chmodSync(tmp, mode & 0o7777) } catch { /* FS without modes */ }
  renameSync(tmp, file)
}

/**
 * Fix absolute paths stored inside a moved office (whitelisted small text config
 * files under the office dir and each agent dir) and drop stale runtime files
 * (leader pid file / socket / operate lock) that point at dead processes. Writes
 * are atomic. Idempotent + best-effort: never throws. Returns counts.
 */
export function fixupOfficePaths(oldOfficeDir: string, newOfficeDir: string, win = WIN): { rewritten: number; removed: number } {
  let rewritten = 0
  let removed = 0
  const bases = [newOfficeDir]
  try {
    for (const e of readdirSync(newOfficeDir, { withFileTypes: true })) {
      if (e.isDirectory()) bases.push(nodePath.join(newOfficeDir, e.name))
    }
  } catch { return { rewritten, removed } }
  for (const b of bases) {
    for (const rel of STALE_RUNTIME) {
      const p = nodePath.join(b, rel)
      try { lstatSync(p); unlinkSync(p); removed++ } catch { /* absent */ }
    }
    const files = FIXUP_FILES.map((f) => nodePath.join(b, f))
    for (const [sub, re] of FIXUP_DIRS) {
      try {
        for (const e of readdirSync(nodePath.join(b, sub), { withFileTypes: true })) {
          if (e.isFile() && re.test(e.name)) files.push(nodePath.join(b, sub, e.name))
        }
      } catch { /* no such dir */ }
    }
    for (const f of new Set(files)) {
      try {
        const st = lstatSync(f)
        if (!st.isFile() || st.size > FIXUP_MAX_BYTES) continue
        const before = readFileSync(f, 'utf8')
        const after = rewritePaths(before, oldOfficeDir, newOfficeDir, win)
        if (after !== before) { writeAtomic(f, after, st.mode); rewritten++ }
      } catch { /* absent / unreadable — skip */ }
    }
  }
  return { rewritten, removed }
}

/** Stamp a moved office with the office marker (idempotent; backfills offices
 *  coming from the default root, which historically had none). */
function markOffice(dir: string, slug: string): void {
  try {
    const f = nodePath.join(dir, OFFICE_MARKER)
    if (!existsSync(f)) writeFileSync(f, JSON.stringify({ office: slug, createdBy: 'autodev-app', at: new Date().toISOString() }) + '\n', { mode: 0o600 })
  } catch { /* best effort — the office still resolves via the journal-less sticky path */ }
}

// ── provider session dirs keyed by cwd ───────────────────────────────────────
/** Claude Code's ~/.claude/projects dir name for a cwd: every non-alphanumeric
 *  character becomes '-' (e.g. `/home/u/.x` → `-home-u--x`). */
export function claudeProjectKey(cwd: string): string { return cwd.replace(/[^A-Za-z0-9]/g, '-') }

/**
 * Best-effort move of per-cwd provider session stores so sessions still resume
 * after a move: Claude Code transcripts (`<claudeProjectsDir>/<key(cwd)>`) and grok
 * sessions (`<grokSessionsDir>/<encodeURIComponent(cwd)>`). Only when the old
 * store exists and the new one doesn't. Returns a note per store moved.
 */
export function migrateProviderSessions(oldAgentDir: string, newAgentDir: string, stores: { claudeProjectsDir?: string; grokSessionsDir?: string }): string[] {
  const notes: string[] = []
  const tryMove = (from: string, to: string, label: string): void => {
    try {
      if (!existsSync(from) || existsSync(to)) return
      renameSync(from, to)
      notes.push(`${label} sessions moved`)
    } catch { /* cross-device or locked — leave the old store */ }
  }
  if (stores.claudeProjectsDir) {
    tryMove(nodePath.join(stores.claudeProjectsDir, claudeProjectKey(oldAgentDir)), nodePath.join(stores.claudeProjectsDir, claudeProjectKey(newAgentDir)), 'Claude')
  }
  if (stores.grokSessionsDir) {
    tryMove(nodePath.join(stores.grokSessionsDir, encodeURIComponent(oldAgentDir)), nodePath.join(stores.grokSessionsDir, encodeURIComponent(newAgentDir)), 'grok')
  }
  return notes
}

// ── journal ──────────────────────────────────────────────────────────────────
export type JournalState = 'copying' | 'rolling-back' | 'swapping' | 'swapped' | 'removing-source' | 'done'
export interface JournalEntry { slug: string; from: string; src: string; temp: string; dest: string; method: 'rename' | 'copy'; state: JournalState; old?: string }
export interface MoveJournal { opId: string; to: string; machine?: string; startedAt: number; offices: JournalEntry[] }

function journalPath(root: string): string { return nodePath.join(root, JOURNAL_NAME) }

export function readJournal(root: string): MoveJournal | null {
  try {
    const j = JSON.parse(readFileSync(journalPath(root), 'utf8'))
    if (!j || typeof j !== 'object' || !Array.isArray(j.offices)) return null
    return j as MoveJournal
  } catch { return null }
}

function writeJournal(root: string, j: MoveJournal): void {
  const f = journalPath(root)
  if (j.offices.length === 0) { try { unlinkSync(f) } catch { /* gone */ } return }
  const tmp = `${f}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(j, null, 2), { mode: 0o600 })
  renameSync(tmp, f)
}

function journalUpsert(root: string, opId: string, entry: JournalEntry): void {
  const j = readJournal(root) ?? { opId, to: root, machine: machineId(), startedAt: Date.now(), offices: [] }
  j.machine = machineId()
  j.offices = j.offices.filter((e) => e.slug !== entry.slug)
  j.offices.push(entry)
  writeJournal(root, j)
}

function journalDrop(root: string, slug: string): void {
  const j = readJournal(root)
  if (!j) return
  j.offices = j.offices.filter((e) => e.slug !== slug)
  writeJournal(root, j)
}

function nonEmptyDir(p: string): boolean {
  try { return readdirSync(p).length > 0 } catch { return false }
}

export interface RecoveredMove { slug: string; from: string; to: string; action: 'rolled-back' | 'completed'; warning?: string }

/**
 * Is every path in a journal entry exactly what OUR move would have written for
 * `root`? (A hand-edited / synced / corrupted journal must never steer deletes.)
 */
export function journalEntryValid(e: JournalEntry, root: string, configuredRoots: string[], home: string): boolean {
  if (!e || typeof e.src !== 'string' || typeof e.dest !== 'string' || typeof e.temp !== 'string') return false
  if (!nodePath.isAbsolute(e.src) || !nodePath.isAbsolute(e.dest) || !nodePath.isAbsolute(e.temp)) return false
  if (e.method !== 'rename' && e.method !== 'copy') return false
  const name = nodePath.basename(e.dest)
  if (!name || name.startsWith('.') || name === '..') return false
  if (key(nodePath.dirname(e.dest)) !== key(root)) return false
  if (key(e.temp) !== key(nodePath.join(root, tempNameFor(name)))) return false
  if (nodePath.basename(e.src) !== name) return false
  const srcRoot = nodePath.dirname(e.src)
  const r = nodePath.resolve(srcRoot)
  if (nodePath.parse(r).root === r || r.length <= nodePath.parse(r).root.length) return false // fs root
  if (home && (key(r) === key(home) || sameOrInside(home, r))) return false
  if (!configuredRoots.some((c) => key(c) === key(srcRoot))) return false
  if (key(srcRoot) === key(root)) return false
  if (e.old !== undefined && (typeof e.old !== 'string' || key(e.old) !== key(nodePath.join(srcRoot, oldNameFor(name))))) return false
  return true
}

/** Rename the source aside (`.<slug>.autodev-old`, same folder ⇒ atomic) and then
 *  delete it. Windows refuses to rename a directory something has open, so a
 *  failure there means "in use" → keep the original untouched. Because listing and
 *  resolution skip dot-dirs, a half-deleted old copy can never resolve as the office. */
async function retireSource(src: string, old: string): Promise<string | undefined> {
  try {
    if (existsSync(old)) await forceRemove(old)
    await fsp.rename(src, old)
  } catch (e) {
    return `Moved, but the old copy at ${src} is still in use (${msgOf(e)}) — it was kept; delete it by hand once nothing uses it.`
  }
  try { await forceRemove(old) } catch (e) {
    return `Moved, but the old copy (now ${old}) couldn't be fully deleted (${msgOf(e)}) — it's safe to delete it by hand.`
  }
  return undefined
}

function ignoreJournal(root: string): void {
  try { renameSync(journalPath(root), journalPath(root) + '.ignored') } catch { /* */ }
}

/**
 * Resume/roll back a move interrupted by a crash or quit (call after the window is
 * up, for every configured root). The journal is only trusted when it was written
 * on THIS machine and every entry's paths are exactly what a move into `root`
 * produces (see journalEntryValid) — otherwise it's renamed to
 * `.autodev-move.json.ignored` and nothing is touched.
 *  'copying'  ⇒ delete the temp copy (source untouched)
 *  'swapping' ⇒ temp still there: roll back; else the swap happened: complete
 *  'swapped'  ⇒ complete: fix stored paths + delete the source — ONLY when the
 *               destination exists and is non-empty.
 * Async (deletes never block the main process). Returns what was done.
 */
export async function recoverInterruptedMove(root: string, opts: { configuredRoots: string[]; home: string; win?: boolean; machine?: string; isBusy?: (dir: string) => Promise<string | null> }): Promise<RecoveredMove[]> {
  if (!existsSync(journalPath(root))) return []
  const j = readJournal(root)
  if (!j) { ignoreJournal(root); return [] }
  const me = opts.machine ?? machineId()
  if (j.machine !== me || !j.offices.every((e) => journalEntryValid(e, root, opts.configuredRoots, opts.home))) {
    ignoreJournal(root)
    return []
  }
  const out: RecoveredMove[] = []
  for (const e of j.offices) {
    try {
      const rollBack = async (): Promise<void> => {
        try { await forceRemove(e.temp) } catch { /* */ }
        out.push({ slug: e.slug, from: e.src, to: e.dest, action: 'rolled-back' })
      }
      const complete = async (): Promise<void> => {
        if (!nonEmptyDir(e.dest)) { out.push({ slug: e.slug, from: e.src, to: e.dest, action: 'rolled-back', warning: 'destination missing — left the source in place' }); return }
        markOffice(e.dest, nodePath.basename(e.dest))
        try { await rebaseSymlinksIn(e.dest, e.src) } catch { /* best effort */ }
        fixupOfficePaths(e.src, e.dest, opts.win)
        let warning: string | undefined
        const old = e.old ?? nodePath.join(nodePath.dirname(e.src), oldNameFor(nodePath.basename(e.src)))
        if (e.method === 'copy' && existsSync(e.src)) {
          const busy = opts.isBusy ? await opts.isBusy(e.src).catch(() => 'busy check failed') : null
          if (busy) warning = `kept the old copy at ${e.src} because ${busy}`
          else warning = await retireSource(e.src, old)
        }
        if (existsSync(old)) { try { await forceRemove(old) } catch { warning = warning ?? `couldn't delete ${old}` } }
        out.push({ slug: e.slug, from: e.src, to: e.dest, action: 'completed', warning })
      }
      if (e.state === 'copying' || e.state === 'rolling-back') await rollBack()
      else if (e.state === 'swapping') {
        if (e.method === 'copy') { if (existsSync(e.temp)) await rollBack(); else await complete() }
        else if (existsSync(e.src)) out.push({ slug: e.slug, from: e.src, to: e.dest, action: 'rolled-back' })
        else await complete()
      } else if (e.state === 'swapped' || e.state === 'removing-source' || e.state === 'done') await complete()
    } catch { /* keep going with the other entries */ }
  }
  try { unlinkSync(journalPath(root)) } catch { /* */ }
  return out
}

// ── one office ───────────────────────────────────────────────────────────────
export interface MoveOfficeOpts {
  slug: string
  srcDir: string
  newRoot: string
  /** Take the copy→verify→swap→delete path even on one device (tests). */
  forceCopy?: boolean
  win?: boolean
  opId?: string
  onProgress?: (p: WorkspaceMoveProgress) => void
  /** Called before each file copy; throwing simulates a mid-copy failure. */
  onBeforeCopyFile?: (src: string, dest: string) => void | Promise<void>
  /** Called with the temp copy before verification (tests: tamper to force a mismatch). */
  onBeforeVerify?: (tempDir: string) => void | Promise<void>
  /** Free bytes at a path (null = unknown → don't block). */
  freeSpace?: (p: string) => Promise<number | null>
  /** Re-check right before the swap/rename: a non-null string = something started
   *  running in the office → abort (roll back) with that message. */
  beforeSwap?: () => Promise<string | null>
  /** Re-check right before deleting the source: non-null = keep the old copy (warning). */
  beforeDeleteSource?: () => Promise<string | null>
  /** Symlink creation (tests inject an EPERM). */
  symlink?: SymlinkImpl
}
export type MoveOfficeResult =
  | { ok: true; slug: string; from: string; to: string; method: 'rename' | 'copy' | 'none'; warning?: string }
  | { ok: false; slug: string; error: string; hint?: string; rolledBack: boolean }

function human(n: number): string {
  if (n < 1024) return `${n} B`
  const u = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024; let i = 0
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`
}

function codeOf(e: unknown): string { return String((e as { code?: string })?.code ?? '') }
function msgOf(e: unknown): string { return String((e as Error)?.message ?? e) }

function inUseHint(e: unknown): string | undefined {
  const c = codeOf(e)
  if (c === 'ESYMLINKPERM') return 'This office contains symbolic links and Windows didn’t allow creating them. Turn on Developer Mode (Settings → System → For developers) or run AutoDev as administrator, then try again — or pick a folder on the same drive.'
  if (c === 'EBUSY' || c === 'EPERM' || c === 'EACCES') return 'A file in this office is in use or protected. Close any program using it (editor, terminal, antivirus scan) and try again.'
  if (c === 'ENOSPC') return 'The destination drive is full. Free up space or pick another folder.'
  return undefined
}

/** Move ONE office dir into `newRoot` (see the file header for the guarantees). */
export async function moveOffice(o: MoveOfficeOpts): Promise<MoveOfficeResult> {
  const src = nodePath.resolve(o.srcDir)
  const newRoot = nodePath.resolve(o.newRoot)
  const name = nodePath.basename(src)
  const dest = nodePath.join(newRoot, name)
  const temp = nodePath.join(newRoot, tempNameFor(name))
  const opId = o.opId ?? `${Date.now()}-${process.pid}`
  const from = nodePath.dirname(src)
  const symlink = o.symlink ?? defaultSymlink
  const emit = (p: Omit<WorkspaceMoveProgress, 'office'>): void => { try { o.onProgress?.({ office: o.slug, ...p }) } catch { /* */ } }
  if (key(src) === key(dest)) return { ok: true, slug: o.slug, from: src, to: dest, method: 'none' }
  if (!existsSync(src)) return { ok: false, slug: o.slug, error: `The office folder ${src} no longer exists.`, rolledBack: false }
  // Stamp the office marker into the SOURCE first: whatever fails after the swap,
  // the office is recognized wherever it ends up (offices from the default root
  // historically had none).
  markOffice(src, name)
  try { await fsp.mkdir(newRoot, { recursive: true }) } catch (e) {
    return { ok: false, slug: o.slug, error: `Couldn't create ${newRoot} — ${msgOf(e)}`, hint: inUseHint(e), rolledBack: false }
  }
  if (existsSync(dest)) {
    if (nonEmptyDir(dest)) {
      return { ok: false, slug: o.slug, error: `A folder named "${name}" already exists in ${newRoot}.`, hint: 'Move or rename that folder (or pick a different workspace folder), then try again.', rolledBack: false }
    }
    try { await fsp.rmdir(dest) } catch (e) { return { ok: false, slug: o.slug, error: `Couldn't clear the empty folder ${dest} — ${msgOf(e)}`, rolledBack: false } }
  }
  const busyBeforeSwap = async (): Promise<string | null> => {
    if (!o.beforeSwap) return null
    try { return await o.beforeSwap() } catch (e) { return msgOf(e) }
  }

  // ── same device: one atomic rename ──
  let sameDev = false
  if (!o.forceCopy) {
    try { sameDev = (await fsp.stat(src)).dev === (await fsp.stat(newRoot)).dev } catch { sameDev = false }
  }
  if (sameDev) {
    const busy = await busyBeforeSwap()
    if (busy) return { ok: false, slug: o.slug, error: busy, hint: 'Stop it and try again.', rolledBack: true }
    const entry: JournalEntry = { slug: name, from, src, temp, dest, method: 'rename', state: 'swapping' }
    journalUpsert(newRoot, opId, entry)
    try {
      await fsp.rename(src, dest)
    } catch (e) {
      journalDrop(newRoot, name)
      if (codeOf(e) !== 'EXDEV') {
        return { ok: false, slug: o.slug, error: `Couldn't move ${src} — ${msgOf(e)}`, hint: inUseHint(e), rolledBack: true }
      }
      sameDev = false // e.g. a bind mount reporting one dev — fall through to copy
    }
    if (sameDev) {
      try { journalUpsert(newRoot, opId, { ...entry, state: 'swapped' }) } catch { /* recovery sees 'swapping' + src gone ⇒ complete */ }
      emit({ phase: 'fixing' })
      markOffice(dest, name)
      await rebaseSymlinksIn(dest, src, symlink)
      fixupOfficePaths(src, dest, o.win)
      try { journalDrop(newRoot, name) } catch { /* */ }
      return { ok: true, slug: o.slug, from: src, to: dest, method: 'rename' }
    }
  }

  // ── cross device: copy → verify → swap → delete ──
  emit({ phase: 'scanning' })
  let scan: TreeScan
  try { scan = await scanTree(src) } catch (e) {
    return { ok: false, slug: o.slug, error: `Couldn't read ${src} — ${msgOf(e)}`, hint: inUseHint(e), rolledBack: false }
  }
  if (o.freeSpace) {
    const free = await o.freeSpace(newRoot).catch(() => null)
    const need = Math.ceil(scan.bytes * 1.02) + 16 * 1024 * 1024
    if (free !== null && free < need) {
      return { ok: false, slug: o.slug, error: `Not enough free space in ${newRoot}: needs ~${human(need)}, ${human(free)} free.`, hint: 'Free up space on that drive or pick another folder.', rolledBack: false }
    }
  }
  const entry: JournalEntry = { slug: name, from, src, temp, dest, method: 'copy', state: 'copying' }
  const rollback = async (error: string, hint?: string): Promise<MoveOfficeResult> => {
    emit({ phase: 'rolling-back', message: error })
    let leftover = ''
    try { journalUpsert(newRoot, opId, { ...entry, state: 'rolling-back' }) } catch { /* recovery treats 'copying' the same */ }
    try { await forceRemove(temp) } catch { leftover = ` A partial copy may remain at ${temp}.` }
    try { journalDrop(newRoot, name) } catch { /* recovery will roll it back */ }
    return { ok: false, slug: o.slug, error: error + leftover, hint, rolledBack: true }
  }
  try {
    journalUpsert(newRoot, opId, entry)
    if (existsSync(temp)) await forceRemove(temp)
  } catch (e) { return rollback(`Couldn't prepare ${newRoot} — ${msgOf(e)}`, inUseHint(e)) }

  let bytesDone = 0
  let filesDone = 0
  let last = 0
  const filesTotal = scan.files + scan.symlinks
  emit({ phase: 'copying', bytesDone, bytesTotal: scan.bytes, filesDone, filesTotal })
  try {
    await copyTree(src, temp, {
      onBeforeCopyFile: o.onBeforeCopyFile,
      srcRoot: src,
      finalRoot: dest,
      symlink,
      tick: (b) => {
        bytesDone += b; filesDone++
        const now = Date.now()
        if (now - last >= 150) { last = now; emit({ phase: 'copying', bytesDone, bytesTotal: scan.bytes, filesDone, filesTotal }) }
      }
    })
  } catch (e) {
    return rollback(`Copying failed — ${msgOf(e)}. Nothing was changed; the office stays where it was.`, inUseHint(e))
  }
  emit({ phase: 'copying', bytesDone, bytesTotal: scan.bytes, filesDone, filesTotal })

  emit({ phase: 'verifying' })
  try {
    if (o.onBeforeVerify) await o.onBeforeVerify(temp)
    const v = await scanTree(temp)
    if (v.files !== scan.files || v.symlinks !== scan.symlinks || v.dirs !== scan.dirs || v.bytes !== scan.bytes) {
      return rollback(`The copy didn't verify (expected ${scan.files} files / ${scan.bytes} bytes, got ${v.files} / ${v.bytes}). Nothing was changed; the office stays where it was.`, 'Something may have written to the office during the move. Try again.')
    }
  } catch (e) {
    return rollback(`Verifying the copy failed — ${msgOf(e)}. Nothing was changed.`)
  }

  const busy = await busyBeforeSwap()
  if (busy) return rollback(`${busy} Nothing was changed; the office stays where it was.`, 'Stop it and try again.')
  try {
    journalUpsert(newRoot, opId, { ...entry, state: 'swapping' })
    await fsp.rename(temp, dest)
  } catch (e) {
    return rollback(`Couldn't finish placing the copy at ${dest} — ${msgOf(e)}. Nothing was changed.`, inUseHint(e))
  }
  try { journalUpsert(newRoot, opId, { ...entry, state: 'swapped' }) } catch { /* recovery still sees 'swapping' + no temp ⇒ complete */ }

  emit({ phase: 'fixing' })
  markOffice(dest, name)
  fixupOfficePaths(src, dest, o.win)

  emit({ phase: 'removing-source' })
  let warning: string | undefined
  let keepReason: string | null = null
  if (o.beforeDeleteSource) { try { keepReason = await o.beforeDeleteSource() } catch (e) { keepReason = msgOf(e) } }
  if (keepReason) {
    warning = `Moved, but the old copy at ${src} was kept because ${keepReason} — delete it by hand once that's stopped.`
  } else {
    const old = nodePath.join(from, oldNameFor(name))
    try { journalUpsert(newRoot, opId, { ...entry, state: 'removing-source', old }) } catch { /* recovery: 'swapped' does the same */ }
    warning = await retireSource(src, old)
  }
  try { journalDrop(newRoot, name) } catch { /* */ }
  return { ok: true, slug: o.slug, from: src, to: dest, method: 'copy', warning }
}

// ── processes still inside a dir (Linux) ─────────────────────────────────────
/** Pids of processes whose cwd is inside `dir` (Linux /proc only; [] elsewhere).
 *  Reads only the cwd link — never cmdlines. Excludes this process. */
export function processesWithCwdInside(dir: string): number[] {
  if (process.platform !== 'linux') return []
  let target = nodePath.resolve(dir)
  try { target = realpathSync(target) } catch { /* use raw */ }
  const out: number[] = []
  let ents: string[] = []
  try { ents = readdirSync('/proc') } catch { return out }
  for (const ent of ents) {
    if (!/^\d+$/.test(ent)) continue
    const pid = Number(ent)
    if (pid === process.pid) continue
    let cwd: string
    try { cwd = readlinkSync(`/proc/${ent}/cwd`) } catch { continue }
    if (cwd.endsWith(' (deleted)')) cwd = cwd.slice(0, -' (deleted)'.length)
    if (sameOrInside(cwd, target) || sameOrInside(cwd, dir)) out.push(pid)
  }
  return out
}

/** Poll until no process has its cwd inside `dir`, or `ms` elapses. Returns the
 *  survivors (empty = clear). */
export async function waitForProcessesGone(dir: string, ms: number, probe: (d: string) => number[] = processesWithCwdInside): Promise<number[]> {
  const deadline = Date.now() + ms
  for (;;) {
    const left = probe(dir)
    if (left.length === 0 || Date.now() >= deadline) return left
    await new Promise((r) => setTimeout(r, 250))
  }
}

// ── orchestration over many offices ──────────────────────────────────────────
export interface PathRemap { from: string; to: string }

/** Old→new path of every agent workspace in a moved office (non-dot subfolders of
 *  the destination), for retargeting anything keyed by the old path. */
export function agentDirRemaps(from: string, to: string): PathRemap[] {
  try {
    return readdirSync(to, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => ({ from: nodePath.join(from, e.name), to: nodePath.join(to, e.name) }))
  } catch { return [] }
}

export interface RestartItem { path: string; provider?: string }
export interface StopOutcome {
  /** Loops that were running (to restart afterwards — at the new path when moved). */
  restart: RestartItem[]
  /** Set when something under the office is STILL running after the stop deadline:
   *  the office is skipped (never moved while live). */
  blocked?: { error: string; hint?: string }
}
export interface RunMoveDeps {
  /** Fully stop everything tracked under `dir` and wait (bounded) for it. */
  stopOffice: (dir: string) => Promise<StopOutcome>
  /** Survivors whose cwd is inside `dir` after the stop (untracked processes). */
  lingering?: (dir: string) => Promise<number[]>
  /** Re-check that nothing runs in `dir` (null = quiet) — called right before the
   *  swap and before deleting the source. */
  quietCheck?: (dir: string) => Promise<string | null>
  /** App/global state remap after an office landed at `to`; may return the agent
   *  dir remaps it applied (collected into RunMoveResult.remapped). */
  onOfficeMoved?: (from: string, to: string) => Promise<PathRemap[] | void> | PathRemap[] | void
  /** Start these loops again; resolves to how many started. */
  restart?: (items: RestartItem[]) => Promise<number>
  onProgress?: (p: WorkspaceMoveProgress) => void
  freeSpace?: (p: string) => Promise<number | null>
  forceCopy?: boolean
  win?: boolean
  onBeforeCopyFile?: (src: string, dest: string) => void | Promise<void>
  onBeforeVerify?: (tempDir: string) => void | Promise<void>
  symlink?: SymlinkImpl
}
export interface RunMoveResult {
  moved: string[]
  kept: Array<{ slug: string; root: string }>
  failed: Array<{ slug: string; error: string; hint?: string }>
  restarted: number
  warnings: string[]
  /** Agent workspace dirs that moved (old → new), across all moved offices. */
  remapped: PathRemap[]
}

/** Move `offices` into `newRoot` one by one (stop → move → remap), then restart
 *  every loop that was running — at its new path when moved, in place otherwise.
 *  Never throws: an unexpected error on one office (e.g. disk full writing the
 *  journal) fails that office and the run continues to the restart step. */
export async function runWorkspaceMove(offices: Array<{ slug: string; root: string; dir: string }>, newRoot: string, deps: RunMoveDeps): Promise<RunMoveResult> {
  const res: RunMoveResult = { moved: [], kept: [], failed: [], restarted: 0, warnings: [], remapped: [] }
  const toRestart: RestartItem[] = []
  const opId = `${Date.now()}-${process.pid}`
  const officeCount = offices.length
  const emit = (p: WorkspaceMoveProgress): void => { try { deps.onProgress?.({ officeCount, ...p }) } catch { /* */ } }
  for (let i = 0; i < offices.length; i++) {
    const o = offices[i]
    const base = { office: o.slug, officeIndex: i + 1 } // 1-based for "(n/m)"
    const fail = (error: string, hint?: string): void => {
      res.failed.push({ slug: o.slug, error, ...(hint ? { hint } : {}) })
      res.kept.push({ slug: o.slug, root: o.root })
    }
    emit({ ...base, phase: 'stopping', message: 'Stopping agents…' })
    let stopped: StopOutcome
    try { stopped = await deps.stopOffice(o.dir) } catch (e) {
      fail(`Couldn't stop the agents in ${o.slug} — ${msgOf(e)}`)
      continue
    }
    if (stopped.blocked) {
      fail(stopped.blocked.error, stopped.blocked.hint)
      toRestart.push(...stopped.restart)
      continue
    }
    const left = deps.lingering ? await deps.lingering(o.dir).catch(() => []) : []
    if (left.length) {
      fail(`An AutoDev process started outside the app (e.g. \`autodev office\` in a terminal) is still running in ${o.dir}.`,
        'Stop it (or close any terminal/program open in that folder) and try again.')
      toRestart.push(...stopped.restart)
      continue
    }
    let r: MoveOfficeResult
    try {
      r = await moveOffice({
        slug: o.slug, srcDir: o.dir, newRoot, opId, forceCopy: deps.forceCopy, win: deps.win,
        onBeforeCopyFile: deps.onBeforeCopyFile, onBeforeVerify: deps.onBeforeVerify, freeSpace: deps.freeSpace,
        symlink: deps.symlink,
        beforeSwap: deps.quietCheck ? () => deps.quietCheck!(o.dir) : undefined,
        beforeDeleteSource: deps.quietCheck ? () => deps.quietCheck!(o.dir) : undefined,
        onProgress: (p) => emit({ ...p, ...base })
      })
    } catch (e) {
      r = { ok: false, slug: o.slug, error: `Moving ${o.slug} failed unexpectedly — ${msgOf(e)}`, hint: inUseHint(e), rolledBack: false }
    }
    if (r.ok) {
      res.moved.push(o.slug)
      if (r.warning) res.warnings.push(r.warning)
      if (r.method !== 'none') {
        try {
          const remaps = await deps.onOfficeMoved?.(r.from, r.to)
          res.remapped.push(...(Array.isArray(remaps) ? remaps : agentDirRemaps(r.from, r.to)))
        } catch (e) {
          res.remapped.push(...agentDirRemaps(r.from, r.to))
          res.warnings.push(`${o.slug}: moved, but some app state couldn't be updated — ${msgOf(e)}`)
        }
      }
      for (const s of stopped.restart) toRestart.push({ ...s, path: remapPath(s.path, r.from, r.to) ?? s.path })
    } else {
      fail(r.error, r.hint)
      toRestart.push(...stopped.restart)
    }
  }
  if (toRestart.length && deps.restart) {
    // Covers every office — no office/officeIndex on this event.
    emit({ phase: 'restarting', message: `Restarting ${toRestart.length} agent${toRestart.length === 1 ? '' : 's'}…` })
    try { res.restarted = await deps.restart(toRestart) } catch { /* reported as 0 */ }
  }
  emit({ phase: res.failed.length && !res.moved.length ? 'error' : 'done' })
  return res
}
