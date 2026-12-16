/**
 * Character folders — the ONE source of truth for "this office character works in
 * an existing folder of the user's" (instead of its default
 * `<workspace root>/<office>/<character>` folder, see workspaceRoot.ts).
 *
 *   ~/.autodev/character-folders.json
 *   { "version": 1,
 *     "offices": { "<office slug, lower-cased>": {
 *       "<agent id>": { "path": "/abs/dir", "slug": "<agent slug>", "name": "…",
 *                       "gitExclude": true, "attachedAt": "ISO" } } } }
 *
 * WHY a per-machine file in ~/.autodev (next to the CLI's config.json) and not a
 * file inside the office folder: the CLI's `autodev office <slug>` must read the
 * same map (autodev-cli src/core/characterFolders.ts — parity vectors in both test
 * suites), but the app's default office root (~/.autodev-app/offices) and the
 * CLI's (~/.autodev/offices) differ; a workspace-root move relocates office dirs
 * and "Remove office" deletes them. A map in ~/.autodev is seen by both, never
 * moved, never deleted with an office. Paths are machine-specific anyway. No
 * symlinks/junctions are involved, so no delete/move path can follow one into the
 * user's folder.
 *
 * Lookup: by agent id; by slug ONLY when the caller has no id (a slug hit stored
 * under a different id is another character that reused the slug).
 *
 * SAFETY: an attached folder belongs to the USER. AutoDev never creates, moves,
 * empties or deletes it — removing the character / office / workspace only drops
 * the mapping (see `deleteBlockedReason`). A missing folder is an error, never
 * recreated.
 *
 * Electron-free; no value imports of siblings (node --test can't resolve them —
 * see workspaceRoot.ts), hence the local path-key mirror (parity-tested).
 */
import * as nodePath from 'path'
import { homedir } from 'os'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, statSync, unlinkSync, copyFileSync } from 'fs'

export type PathMod = typeof nodePath.posix
const HOST_PATH: PathMod = nodePath as unknown as PathMod

export const CHARACTER_FOLDERS_FILE = 'character-folders.json'

export interface CharacterFolderEntry {
  path: string
  slug?: string
  name?: string
  /** Keep AutoDev's files out of git via `.git/info/exclude` (default true). */
  gitExclude?: boolean
  attachedAt?: string
  /** The `.mcp.json` server that connects this character to its office here. */
  mcpServer?: string
  /** True when AutoDev ADDED that server (detach removes it); false = it was
   *  already in the folder (left alone forever). */
  mcpAdded?: boolean
  /** True when AutoDev added it to `.claude/settings.local.json` enabledMcpjsonServers. */
  mcpTrustAdded?: boolean
}

export interface CharacterFoldersFile {
  version: 1
  offices: Record<string, Record<string, CharacterFolderEntry>>
  /** Folders that WERE attached (mapping since dropped / changed). Still the
   *  user's: an Agents-tab row left over for one must never delete it. */
  released?: string[]
}

export interface AttachedRef { officeSlug: string; agentId: string; entry: CharacterFolderEntry }

/** Default location: ~/.autodev/character-folders.json (same dir as the CLI config). */
export function characterFoldersPath(home: string = homedir()): string {
  return nodePath.join(home, '.autodev', CHARACTER_FOLDERS_FILE)
}

function isWin(P: PathMod): boolean { return P.sep === '\\' }
function stripLong(p: string): string {
  if (p.startsWith('\\\\?\\UNC\\')) return '\\\\' + p.slice(8)
  if (p.startsWith('\\\\?\\') || p.startsWith('//?/')) return p.slice(4)
  return p
}
/** Mirror of workspaceRoot.pathKey (parity-tested). */
export function folderKey(p: string, P: PathMod = HOST_PATH): string {
  let r = P.resolve(stripLong(p))
  const root = P.parse(r).root
  while (r.length > root.length && (r.endsWith('/') || r.endsWith('\\'))) r = r.slice(0, -1)
  return isWin(P) ? r.toLowerCase() : r
}
function sameOrInside(child: string, parent: string, P: PathMod): boolean {
  const c = folderKey(child, P)
  const p = folderKey(parent, P)
  return c === p || c.startsWith(p.endsWith(P.sep) ? p : p + P.sep)
}

const officeKey = (slug: string): string => String(slug ?? '').trim().toLowerCase()

/** Parsed file per path, keyed on (mtime, size) — resolvers run on every office
 *  poll, so an unchanged file costs one stat, not a read + parse. */
const _cache = new Map<string, { mtimeMs: number; size: number; data: CharacterFoldersFile }>()

/** Parse + sanitise; anything malformed is dropped, never thrown. Returns a fresh
 *  copy the caller may mutate. */
export function readCharacterFolders(file: string = characterFoldersPath()): CharacterFoldersFile {
  let st: { mtimeMs: number; size: number } | null = null
  try { st = statSync(file) } catch { _cache.delete(file); return { version: 1, offices: {} } }
  const hit = _cache.get(file)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return structuredClone(hit.data)
  const data = parseCharacterFolders(file)
  _cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, data })
  return structuredClone(data)
}

function parseCharacterFolders(file: string): CharacterFoldersFile {
  const out: CharacterFoldersFile = { version: 1, offices: {} }
  let raw: unknown
  try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch { return out }
  const rel = raw && typeof raw === 'object' ? (raw as { released?: unknown }).released : null
  if (Array.isArray(rel)) out.released = rel.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
  const offices = raw && typeof raw === 'object' ? (raw as { offices?: unknown }).offices : null
  if (!offices || typeof offices !== 'object') return out
  for (const [office, agents] of Object.entries(offices as Record<string, unknown>)) {
    if (!agents || typeof agents !== 'object') continue
    const key = officeKey(office)
    if (!key) continue
    for (const [id, e] of Object.entries(agents as Record<string, unknown>)) {
      if (!e || typeof e !== 'object') continue
      const x = e as Record<string, unknown>
      if (typeof x.path !== 'string' || !x.path.trim()) continue
      const entry: CharacterFolderEntry = { path: x.path }
      if (typeof x.slug === 'string') entry.slug = x.slug
      if (typeof x.name === 'string') entry.name = x.name
      if (typeof x.gitExclude === 'boolean') entry.gitExclude = x.gitExclude
      if (typeof x.attachedAt === 'string') entry.attachedAt = x.attachedAt
      if (typeof x.mcpServer === 'string') entry.mcpServer = x.mcpServer
      if (typeof x.mcpAdded === 'boolean') entry.mcpAdded = x.mcpAdded
      if (typeof x.mcpTrustAdded === 'boolean') entry.mcpTrustAdded = x.mcpTrustAdded
      ;(out.offices[key] ??= {})[id] = entry
    }
  }
  return out
}

/** 'missing' (no attachments yet), 'ok', or 'corrupt' (exists but unreadable —
 *  destructive ops that need it are refused and it is never overwritten). */
export function characterFoldersState(file: string = characterFoldersPath()): 'missing' | 'ok' | 'corrupt' {
  if (!existsSync(file)) return 'missing'
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? 'ok' : 'corrupt'
  } catch { return 'corrupt' }
}

/** Copy a corrupt map aside (once per content) so nothing in it is lost. */
export function backupCorrupt(file: string = characterFoldersPath()): string | null {
  try {
    const dest = `${file}.corrupt-${statSync(file).mtimeMs.toFixed(0)}`
    if (!existsSync(dest)) copyFileSync(file, dest)
    return dest
  } catch { return null }
}

export const CORRUPT_MAP_ERROR = 'AutoDev can’t read its list of character folders (~/.autodev/character-folders.json), so it won’t change or delete anything that might be one of your folders.'

/** Atomic owner-only write (tmp + rename). Throws on failure (callers report it).
 *  REFUSES to replace a corrupt file (it may list folders that must stay
 *  protected) — the file is backed up and the caller gets an error. */
export function writeCharacterFolders(data: CharacterFoldersFile, file: string = characterFoldersPath()): void {
  if (characterFoldersState(file) === 'corrupt') {
    const b = backupCorrupt(file)
    throw new Error(`${CORRUPT_MAP_ERROR}${b ? ` A copy is at ${b}.` : ''} Fix or remove it, then try again.`)
  }
  for (const k of Object.keys(data.offices)) if (!Object.keys(data.offices[k]).length) delete data.offices[k]
  mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  const body: CharacterFoldersFile = { version: 1, offices: data.offices }
  if (data.released?.length) body.released = data.released.slice(-500)
  writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch { /* best effort */ }
  try { renameSync(tmp, file) } catch (e) { try { unlinkSync(tmp) } catch { /* */ } throw e }
  _cache.delete(file)
}

/** The stored entry for a character (see the lookup rule above), or null. */
export function characterFolderEntry(
  data: CharacterFoldersFile, officeSlug: string, agentId: string | undefined, agentSlug: string | undefined, P: PathMod = HOST_PATH
): CharacterFolderEntry | null {
  const office = data.offices[officeKey(officeSlug)]
  if (!office) return null
  const id = String(agentId ?? '').trim()
  let e: CharacterFolderEntry | undefined
  if (id) e = office[id]
  else {
    const slug = String(agentSlug ?? '').trim().toLowerCase()
    if (slug) e = Object.values(office).find((x) => (x.slug ?? '').toLowerCase() === slug)
  }
  if (!e || !P.isAbsolute(stripLong(e.path))) return null
  return { ...e, path: P.resolve(stripLong(e.path)) }
}

/** Read the file and return a character's attached folder entry, or null. */
export function characterFolderFor(officeSlug: string, agentId: string | undefined, agentSlug: string | undefined, file: string = characterFoldersPath()): CharacterFolderEntry | null {
  return characterFolderEntry(readCharacterFolders(file), officeSlug, agentId, agentSlug)
}

/** Point a character at `dir` (already validated by the caller). */
export function setCharacterFolder(
  officeSlug: string, agent: { id: string; slug?: string; name?: string }, dir: string,
  opts: { gitExclude?: boolean; now?: Date } = {}, file: string = characterFoldersPath()
): CharacterFolderEntry {
  const id = String(agent.id ?? '').trim()
  const office = officeKey(officeSlug)
  if (!id || !office) throw new Error('Invalid office or character identifier.')
  const data = readCharacterFolders(file)
  const prev = data.offices[office]?.[id]
  const samePlace = !!prev && folderKey(prev.path) === folderKey(dir)
  if (prev && !samePlace) release(data, prev.path)
  const entry: CharacterFolderEntry = {
    path: nodePath.resolve(dir),
    ...(agent.slug ? { slug: String(agent.slug) } : {}),
    ...(agent.name ? { name: String(agent.name) } : {}),
    gitExclude: opts.gitExclude !== false,
    attachedAt: (opts.now ?? new Date()).toISOString(),
    // Same folder again (e.g. the git choice changed): keep what we know about its
    // office connection, so a later detach still removes only what we added.
    ...(samePlace && prev.mcpServer ? { mcpServer: prev.mcpServer, mcpAdded: prev.mcpAdded, mcpTrustAdded: prev.mcpTrustAdded } : {})
  }
  ;(data.offices[office] ??= {})[id] = entry
  writeCharacterFolders(data, file)
  return entry
}

/** Remember which `.mcp.json` server connects this character in its folder, and
 *  whether AutoDev added it. An entry we ADDED stays marked added even when a
 *  later check finds it again ("existing"). No-op when not attached. */
export function recordCharacterConnection(
  officeSlug: string, agentId: string, conn: { mcpServer: string; mcpAdded: boolean; mcpTrustAdded?: boolean }, file: string = characterFoldersPath()
): CharacterFolderEntry | null {
  const data = readCharacterFolders(file)
  const e = data.offices[officeKey(officeSlug)]?.[String(agentId ?? '').trim()]
  if (!e) return null
  const ours = e.mcpServer === conn.mcpServer && e.mcpAdded === true
  e.mcpServer = conn.mcpServer
  e.mcpAdded = ours || conn.mcpAdded
  e.mcpTrustAdded = (ours && e.mcpTrustAdded === true) || conn.mcpTrustAdded === true
  writeCharacterFolders(data, file)
  return e
}

/** Drop ONE character's mapping (the folder itself is never touched). Returns the
 *  removed entry, or null when there was none. */
export function clearCharacterFolder(officeSlug: string, agentId: string, file: string = characterFoldersPath()): CharacterFolderEntry | null {
  const data = readCharacterFolders(file)
  const office = data.offices[officeKey(officeSlug)]
  const id = String(agentId ?? '').trim()
  if (!office || !id || !office[id]) return null
  const gone = office[id]
  delete office[id]
  release(data, gone.path)
  writeCharacterFolders(data, file)
  return gone
}

/** Drop every mapping of an office (e.g. "Remove office"). Folders are untouched. */
export function clearOfficeFolders(officeSlug: string, file: string = characterFoldersPath()): CharacterFolderEntry[] {
  const data = readCharacterFolders(file)
  const k = officeKey(officeSlug)
  const office = data.offices[k]
  if (!office) return []
  delete data.offices[k]
  for (const e of Object.values(office)) release(data, e.path)
  writeCharacterFolders(data, file)
  return Object.values(office)
}

/** Remember a folder that stops being attached (see `released`). */
function release(data: CharacterFoldersFile, p: string): void {
  const list = data.released ?? (data.released = [])
  if (!list.some((x) => folderKey(x) === folderKey(p))) list.push(p)
}

/** Every mapping, flattened. */
export function listAttached(file: string = characterFoldersPath()): AttachedRef[] {
  const out: AttachedRef[] = []
  const data = readCharacterFolders(file)
  for (const [officeSlug, agents] of Object.entries(data.offices)) {
    for (const [agentId, entry] of Object.entries(agents)) {
      if (nodePath.isAbsolute(stripLong(entry.path))) out.push({ officeSlug, agentId, entry })
    }
  }
  return out
}

/** The mappings of one office. */
export function attachedForOffice(officeSlug: string, file: string = characterFoldersPath()): AttachedRef[] {
  const k = officeKey(officeSlug)
  return listAttached(file).filter((a) => a.officeSlug === k)
}

/** Who (if anyone) is attached to exactly this folder. */
export function attachedOwnerOf(dir: string, file: string = characterFoldersPath(), P: PathMod = HOST_PATH): AttachedRef | null {
  const k = folderKey(dir, P)
  return listAttached(file).find((a) => folderKey(a.entry.path, P) === k) ?? null
}

/** Every folder that is or ever was attached on this machine (the user's); null
 *  when the map is corrupt (nothing can be proven safe). */
export function protectedFolders(file: string = characterFoldersPath()): string[] | null {
  if (characterFoldersState(file) === 'corrupt') { backupCorrupt(file); return null }
  const data = readCharacterFolders(file)
  const out = listAttached(file).map((a) => a.entry.path)
  for (const r of data.released ?? []) if (nodePath.isAbsolute(stripLong(r))) out.push(r)
  return out
}

/** `p` is (exactly) a folder that is or was attached — the user's own folder. */
export function isProtectedFolder(p: string, file: string = characterFoldersPath(), P: PathMod = HOST_PATH): boolean {
  const k = folderKey(p, P)
  const list = protectedFolders(file)
  return list === null || list.some((a) => folderKey(a, P) === k)
}

/**
 * Why deleting/moving/emptying `p` must be refused (null = fine): `p` IS a folder
 * a character is (or was) attached to, lives INSIDE one, or CONTAINS one
 * (deleting a parent would take the user's folder with it); or the map is corrupt
 * (nothing can be proven safe). A second layer behind the delete allowlist
 * (folderRemoval.ts).
 */
export function deleteBlockedReason(p: string, attached: string[] | null = null, file: string = characterFoldersPath(), P: PathMod = HOST_PATH): string | null {
  const list = attached ?? protectedFolders(file)
  if (list === null) return CORRUPT_MAP_ERROR
  for (const a of list) {
    if (folderKey(a, P) === folderKey(p, P)) return `${a} is your own folder (a character works or worked in it) — AutoDev never deletes it.`
    if (sameOrInside(a, p, P)) return `That folder contains ${a}, a folder of yours a character works in — AutoDev never deletes it.`
    if (sameOrInside(p, a, P)) return `That’s inside ${a}, a folder of yours a character works in — AutoDev never deletes anything there.`
  }
  return null
}

// ── git: keep AutoDev's files out of the user's repo without editing .gitignore ──

/**
 * Kept out of git in an attached folder (mirror of the CLI's
 * ATTACHED_EXCLUDE_ENTRIES — parity-tested): `.autodev/` holds the office key, so
 * it is ALWAYS excluded. In attached mode the CLI writes nothing else into the
 * folder (its queue, notes, skills and provider configs all live under .autodev/),
 * so nothing else needs hiding — and the user's own untracked files stay visible.
 */
export const ATTACHED_EXCLUDE_ENTRIES: readonly string[] = ['.autodev/']

/** `info/exclude` of the repo whose work tree is `root` (handles a `.git` FILE —
 *  worktree/submodule, `commondir` for linked worktrees); null when not a repo. */
export function gitExcludeFile(root: string): string | null {
  const dotGit = nodePath.join(root, '.git')
  let isDir: boolean
  try { isDir = statSync(dotGit).isDirectory() } catch { return null }
  let gitDir = dotGit
  if (!isDir) {
    let txt = ''
    try { txt = readFileSync(dotGit, 'utf8') } catch { return null }
    const m = txt.match(/^gitdir:\s*(.+)\s*$/m)
    if (!m) return null
    gitDir = nodePath.resolve(root, m[1].trim())
    try {
      const common = readFileSync(nodePath.join(gitDir, 'commondir'), 'utf8').trim()
      if (common) gitDir = nodePath.resolve(gitDir, common)
    } catch { /* not a linked worktree */ }
  }
  try { if (!statSync(gitDir).isDirectory()) return null } catch { return null }
  return nodePath.join(gitDir, 'info', 'exclude')
}

export function isGitRepo(dir: string): boolean { return gitExcludeFile(dir) !== null }

/** Append missing entries to `.git/info/exclude` (git-internal; creates `info/`).
 *  Returns what was added; [] for a non-repo. Never throws. */
export function ensureGitExclude(root: string, entries: readonly string[] = ATTACHED_EXCLUDE_ENTRIES): string[] {
  const file = gitExcludeFile(root)
  if (!file) return []
  try {
    let content = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const norm = (s: string): string => s.trim().replace(/^\//, '').replace(/\/$/, '')
    const present = new Set(content.split(/\r?\n/).map(norm).filter(Boolean))
    const missing = entries.filter((e) => { const k = norm(e); if (present.has(k)) return false; present.add(k); return true })
    if (!missing.length) return []
    if (content.length > 0 && !content.endsWith('\n')) content += '\n'
    if (!content) content = '# AutoDev (kept out of git without editing .gitignore)\n'
    mkdirSync(nodePath.dirname(file), { recursive: true })
    writeFileSync(file, content + missing.join('\n') + '\n', 'utf8')
    return missing
  } catch { return [] }
}

/** The CLI setting that matches an attached folder's git choice
 *  (`.autodev/settings.json` → `gitIgnoreMode`, honoured by the CLI dispatcher). */
export function gitIgnoreModeFor(entry: Pick<CharacterFolderEntry, 'gitExclude'>): 'exclude' | 'off' {
  return entry.gitExclude === false ? 'off' : 'exclude'
}
