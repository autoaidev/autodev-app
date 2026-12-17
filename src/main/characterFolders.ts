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
import { homedir, tmpdir } from 'os'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, statSync, unlinkSync, copyFileSync } from 'fs'
import { execFileSync } from 'child_process'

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
  /**
   * Who runs the character here: 'session' = the user's own agent session in
   * this folder (via the key-less `.mcp.json` entry) — no AutoDev loop is
   * started for it (app + `autodev office`); 'loop' = an AutoDev loop (default).
   */
  mode?: 'session' | 'loop'
  /** sha256 prefix of the character's agent key (never the key) — recognises its
   *  keyed entries at detach without touching other characters'. */
  keyHash?: string
  /** Put the key-less `pixel-office-<slug>` entry in the folder's (untracked)
   *  `.mcp.json` so Claude sessions there connect as the character (default true). */
  connectSessions?: boolean
  /** The user's http entry that was switched to `autodev mcp-operate`, verbatim but with
   *  the key cut out (officeConnectionSwitch.ts) — what switching back restores. */
  savedEntry?: { server: string; text: string }
  /** The server AutoDev copied into Claude's local scope here to carry the user's
   *  "office messages may start turns" switch (sessionWake.ts). */
  wakeCopy?: string
  /** The loop's stored sessions were checked for one that was the user's (once). */
  sessionsChecked?: boolean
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
      if (x.mode === 'session' || x.mode === 'loop') entry.mode = x.mode
      if (typeof x.connectSessions === 'boolean') entry.connectSessions = x.connectSessions
      if (typeof x.keyHash === 'string' && /^[0-9a-f]{8,64}$/.test(x.keyHash)) entry.keyHash = x.keyHash
      const sv = x.savedEntry as { server?: unknown; text?: unknown } | undefined
      if (sv && typeof sv === 'object' && typeof sv.server === 'string' && typeof sv.text === 'string') entry.savedEntry = { server: sv.server, text: sv.text }
      if (typeof x.wakeCopy === 'string') entry.wakeCopy = x.wakeCopy
      if (x.sessionsChecked === true) entry.sessionsChecked = true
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
  opts: { gitExclude?: boolean; now?: Date; mode?: 'session' | 'loop'; connectSessions?: boolean } = {}, file: string = characterFoldersPath()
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
    // (When it was attached, not when its settings were last saved.)
    attachedAt: (samePlace ? prev.attachedAt : undefined) ?? (opts.now ?? new Date()).toISOString(),
    mode: opts.mode ?? (samePlace ? prev.mode : undefined) ?? 'loop',
    connectSessions: opts.connectSessions ?? (samePlace ? prev.connectSessions : undefined) ?? true,
    // Same folder again (e.g. the git choice changed): keep what we know about its
    // office connection, so a later detach still removes only what we added.
    ...(samePlace && prev.mcpServer ? { mcpServer: prev.mcpServer, mcpAdded: prev.mcpAdded, mcpTrustAdded: prev.mcpTrustAdded } : {}),
    ...(samePlace && prev.savedEntry ? { savedEntry: prev.savedEntry } : {}),
    ...(samePlace && prev.wakeCopy ? { wakeCopy: prev.wakeCopy } : {}),
    // A folder attached from now on has nothing to check: the CLI no longer does that.
    ...(samePlace && !prev.sessionsChecked ? {} : { sessionsChecked: true }),
    ...(prev?.keyHash ? { keyHash: prev.keyHash } : {})
  }
  ;(data.offices[office] ??= {})[id] = entry
  writeCharacterFolders(data, file)
  return entry
}

/** Remember which `.mcp.json` server connects this character in its folder, and
 *  whether AutoDev added it. An entry we ADDED stays marked added even when a
 *  later check finds it again ("existing"). No-op when not attached. */
export function recordCharacterConnection(
  officeSlug: string, agentId: string, conn: { mcpServer: string | null; mcpAdded: boolean; mcpTrustAdded?: boolean; keyHash?: string }, file: string = characterFoldersPath()
): CharacterFolderEntry | null {
  const data = readCharacterFolders(file)
  const e = data.offices[officeKey(officeSlug)]?.[String(agentId ?? '').trim()]
  if (!e) return null
  if (conn.keyHash) e.keyHash = conn.keyHash
  if (conn.mcpServer === null) {
    // we just removed our entry → nothing of ours is in .mcp.json any more
    delete e.mcpServer; delete e.mcpAdded; delete e.mcpTrustAdded
    writeCharacterFolders(data, file)
    return e
  }
  const ours = e.mcpServer === conn.mcpServer && e.mcpAdded === true
  e.mcpServer = conn.mcpServer
  e.mcpAdded = ours || conn.mcpAdded
  e.mcpTrustAdded = (ours && e.mcpTrustAdded === true) || conn.mcpTrustAdded === true
  writeCharacterFolders(data, file)
  return e
}

/** Remember (or forget) the entry a connection switch replaced. Whose entry it is stays
 *  as recorded: switching never makes the user's entry ours. Throws when not attached. */
export function recordConnectionSwitch(officeSlug: string, agentId: string, s: { server: string; saved: { server: string; text: string } | null; keyHash: string }, file: string = characterFoldersPath()): void {
  const data = readCharacterFolders(file)
  const e = data.offices[officeKey(officeSlug)]?.[String(agentId ?? '').trim()]
  if (!e) throw new Error('the character isn’t attached to this folder any more')
  if (e.mcpServer !== s.server) { e.mcpServer = s.server; e.mcpAdded = false; e.mcpTrustAdded = false }
  e.keyHash = s.keyHash
  if (s.saved) e.savedEntry = s.saved
  else delete e.savedEntry
  writeCharacterFolders(data, file)
}

/** The character's key as it is about to be stored in its folder: what recognises it at
 *  detach / sign-out. Throws when not attached or not writable. */
export function recordKeyStored(officeSlug: string, agentId: string, keyHash: string, file: string = characterFoldersPath()): void {
  const data = readCharacterFolders(file)
  const e = data.offices[officeKey(officeSlug)]?.[String(agentId ?? '').trim()]
  if (!e) throw new Error('the character isn’t attached to this folder any more')
  if (e.keyHash === keyHash) return
  e.keyHash = keyHash
  writeCharacterFolders(data, file)
}

/** Change one character's entry in place. No-op when it isn't attached. */
export function patchCharacterFolder(officeSlug: string, agentId: string, patch: Partial<Pick<CharacterFolderEntry, 'wakeCopy' | 'sessionsChecked'>>, file: string = characterFoldersPath()): void {
  const data = readCharacterFolders(file)
  const e = data.offices[officeKey(officeSlug)]?.[String(agentId ?? '').trim()]
  if (!e) return
  Object.assign(e, patch)
  for (const k of Object.keys(patch) as Array<keyof typeof patch>) if (patch[k] === undefined) delete e[k]
  writeCharacterFolders(data, file)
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

/** True when this character is run by the user's own session (no AutoDev loop). */
export function isSessionOperated(e: Pick<CharacterFolderEntry, 'mode'> | null | undefined): boolean {
  return e?.mode === 'session'
}

/**
 * Why AutoDev won't open a terminal / loop for this character, or null when it may:
 * the user's own session in its folder IS the character, and a second agent there
 * would work on the same files as a different conversation.
 */
export function sessionOperateRefusal(officeSlug: string, agentId: string | undefined, agentSlug: string | undefined, name?: string, file: string = characterFoldersPath()): string | null {
  const e = characterFolderFor(officeSlug, agentId, agentSlug, file)
  if (!e || !isSessionOperated(e)) return null
  return `${name || e.name || 'This character'} is run by your own session in ${e.path}, so AutoDev won’t start a second agent there. To let AutoDev run it, turn on “Run an AutoDev loop here” in the character’s settings.`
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

/**
 * Does a loop in `p` run in ATTACHED (low-footprint) mode? A separate question
 * from "is `p` protected from deletion": deletion fails closed (a corrupt map
 * protects everything), but a corrupt map must never flip a normal workspace into
 * attached mode — only a POSITIVE match counts: a current or released entry in a
 * readable map, or the folder's own `.autodev/settings.json` saying attachedFolder.
 */
export function runsAttached(p: string, file: string = characterFoldersPath(), P: PathMod = HOST_PATH): boolean {
  try {
    const s = JSON.parse(readFileSync(nodePath.join(p, '.autodev', 'settings.json'), 'utf8')) as { attachedFolder?: unknown }
    if (s && s.attachedFolder === true) return true
  } catch { /* none / unreadable */ }
  if (characterFoldersState(file) !== 'ok') return false
  const k = folderKey(p, P)
  return (protectedFolders(file) ?? []).some((a) => folderKey(a, P) === k)
}

/**
 * Can't tell whether a loop in `p` must run attached: the map is corrupt, the
 * folder's own settings don't say attachedFolder, and it isn't inside one of
 * AutoDev's own workspace roots (where no user folder can be attached). A start
 * there is refused rather than risking normal mode in the user's repo.
 */
export function attachedModeUnknown(p: string, autodevRoots: string[], file: string = characterFoldersPath(), P: PathMod = HOST_PATH): boolean {
  if (characterFoldersState(file) !== 'corrupt') return false
  if (runsAttached(p, file, P)) return false
  return !autodevRoots.some((r) => r && sameOrInside(p, r, P) && folderKey(p, P) !== folderKey(r, P))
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

export type GitRepoInfo =
  | { kind: 'none' }
  | { kind: 'repo'; commonDir: string; prefix: string }
  | { kind: 'unknown'; why: string }

/**
 * The git repository `dir` lives in — the folder may be a package INSIDE a parent
 * repo (monorepo), a linked worktree or a submodule, so git itself decides
 * (`git rev-parse --git-common-dir --show-prefix`). 'unknown' = there is a `.git`
 * above but git couldn't answer (not installed / broken): callers fail closed.
 */
export function gitRepoOf(dir: string): GitRepoInfo {
  try {
    const out = execFileSync('git', ['rev-parse', '--git-common-dir', '--show-prefix'], { cwd: dir, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    const [common, prefix = ''] = out.replace(/\r/g, '').split('\n')
    if (!common) return { kind: 'unknown', why: 'git gave no repository path' }
    return { kind: 'repo', commonDir: nodePath.resolve(dir, common.trim()), prefix: prefix.trim() }
  } catch (e) {
    const err = e as { status?: number | null; code?: string }
    if (err.status === 128 && !hasDotGitAbove(dir)) return { kind: 'none' }
    return { kind: 'unknown', why: err.code === 'ENOENT' ? 'git isn’t installed' : 'git couldn’t read the repository' }
  }
}
function hasDotGitAbove(dir: string): boolean {
  let cur = nodePath.resolve(dir)
  for (;;) {
    if (existsSync(nodePath.join(cur, '.git'))) return true
    const up = nodePath.dirname(cur)
    if (up === cur) return false
    cur = up
  }
}

/** `info/exclude` of the repo `root` lives in; null when not in a repo. */
export function gitExcludeFile(root: string): string | null {
  const g = gitRepoOf(root)
  return g.kind === 'repo' ? nodePath.join(g.commonDir, 'info', 'exclude') : null
}

export function isGitRepo(dir: string): boolean { return gitRepoOf(dir).kind === 'repo' }

/** The exclude line for `entry` relative to the repo root (anchored, so a package
 *  folder's `.autodev/` is excluded exactly, not every `.autodev/` in the repo). */
function excludeLine(prefix: string, entry: string): string {
  return prefix ? `/${prefix.replace(/\\/g, '/').replace(/\/?$/, '/')}${entry}` : entry
}

/** Append missing entries to the repo's `info/exclude` (git-internal; creates
 *  `info/`). Returns what was added; [] for a non-repo. Never throws. */
export function ensureGitExclude(root: string, entries: readonly string[] = ATTACHED_EXCLUDE_ENTRIES): string[] {
  const g = gitRepoOf(root)
  if (g.kind !== 'repo') return []
  const file = nodePath.join(g.commonDir, 'info', 'exclude')
  try {
    let content = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const norm = (x: string): string => x.trim().replace(/\/$/, '')
    const present = new Set(content.split(/\r?\n/).map(norm).filter(Boolean))
    const lines = entries.map((e) => excludeLine(g.prefix, e))
    const missing = lines.filter((l) => { const k = norm(l); if (present.has(k)) return false; present.add(k); return true })
    if (!missing.length) return []
    if (content.length > 0 && !content.endsWith('\n')) content += '\n'
    if (!content) content = '# AutoDev (kept out of git without editing .gitignore)\n'
    mkdirSync(nodePath.dirname(file), { recursive: true })
    writeFileSync(file, content + missing.join('\n') + '\n', 'utf8')
    return missing
  } catch { return [] }
}

/**
 * The files AutoDev writes under an attached folder's `.autodev/` that hold a
 * secret (the office key, MCP tokens) or per-machine state (launcher paths, hook
 * commands, session ids, event logs). These — and only these — must never be
 * tracked by git. Mirror of the CLI's ATTACHED_PRIVATE_FILES (parity-tested).
 * Anything else a team commits under `.autodev/` on purpose (SOUL.md,
 * CONTRACTS.md, skills/…) is fine: the anchored exclude still keeps every NEW
 * file there out of git.
 */
export const ATTACHED_PRIVATE_FILES: readonly string[] = [
  'settings.json', 'office-mcp.json', 'mcp-remote.json', 'mcp-disabled.json',
  'claude-mcp.json', 'claude-settings.json', 'copilot-mcp.json',
  'opencode-acp.json', 'opencode/opencode.json', 'opencode/plugins/',
  'harness.json', 'harness.lock', 'harness/tasks.json',
  'session-state.json', 'session-bridge.json', 'leader.json',
  'current-turn.json', 'seen-deliveries.json', 'warnings.json',
  'hooks-events*.jsonl', 'pending-steers.jsonl'
]
// Entry syntax (same in the CLI): `dir/` = everything under it; `*` = any run of
// characters except `/` (git's :(glob) meaning); anything else is an exact path.

const reEscape = (x: string): string => x.replace(/[.+?^$()|[\]{}\\]/g, '\\$&')
/** `*` = any run of characters except `/` (git's :(glob) meaning). */
const globRe = (pat: string): RegExp => new RegExp('^' + pat.split('*').map(reEscape).join('[^/]*') + '$')

/** Does `rel` (a root-relative path like `.autodev/settings.json`) name one of
 *  AutoDev's private files? Case-insensitive when the repo/filesystem is. */
export function isAttachedPrivatePath(rel: string, icase = false): boolean {
  const norm = (x: string): string => { const y = x.replace(/\\/g, '/'); return icase ? y.toLowerCase() : y }
  const r = norm(rel)
  return ATTACHED_PRIVATE_FILES.some((f) => {
    const pat = norm(`.autodev/${f}`)
    if (pat.endsWith('/')) return r.startsWith(pat)
    if (pat.includes('*')) return globRe(pat).test(r)
    return r === pat
  })
}

/** Concrete paths to ask `git check-ignore` about — one per entry (a glob's
 *  plain name, a folder's file). */
export function privateProbePaths(): string[] {
  return ATTACHED_PRIVATE_FILES.map((f) => `.autodev/${f.endsWith('/') ? `${f}autodev-hooks.ts` : f.replace(/\*/g, '')}`)
}

export type AutodevGitStatus =
  | { kind: 'none' }
  | { kind: 'unknown'; why: string }
  | {
      kind: 'repo'
      /** AutoDev's private files git tracks (each one blocks writing the key). */
      privateTracked: string[]
      /** AutoDev's private files git would NOT ignore (untracked but visible). */
      privateVisible: string[]
      /** …of those, the ones git would STILL not ignore once AutoDev adds its
       *  `.git/info/exclude` line (e.g. a `.gitignore` rule un-ignores them) —
       *  what a save will refuse. Read-only prediction. */
      privateVisibleAfterExclude: string[]
      /** Other tracked files under .autodev/ (a team's SOUL.md, skills…) — fine,
       *  but a loop in this folder will update them. */
      otherTracked: string[]
    }

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
}
const nulList = (out: string): string[] => out.split('\0').map((x) => x.trim()).filter(Boolean)

/** Does git (or the filesystem) treat names case-insensitively here? Then
 *  `.autodev/Settings.json` IS the file AutoDev writes its key into. */
export function gitIgnoresCase(root: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32' || platform === 'darwin') return true
  try { return git(root, ['config', '--bool', 'core.ignorecase']).trim() === 'true' } catch { return false }
}

/**
 * What git does with AutoDev's files in `<root>/.autodev/` (read-only). Paths are
 * relative to `root` (git runs there, so a package inside a parent repo works).
 * 'unknown' when git couldn't answer — callers fail closed.
 */
export function autodevGitStatus(root: string): AutodevGitStatus {
  const g = gitRepoOf(root)
  if (g.kind !== 'repo') return g
  try {
    const icase = gitIgnoresCase(root)
    // :(icase) so a `.AutoDev/Settings.json` tracked on a case-insensitive disk is seen.
    const tracked = nulList(git(root, ['ls-files', '-z', '--', icase ? ':(icase).autodev' : '.autodev']))
    const privateTracked = tracked.filter((p) => isAttachedPrivatePath(p, icase))
    const otherTracked = tracked.filter((p) => !isAttachedPrivatePath(p, icase))
    const probes = privateProbePaths()
    // check-ignore prints the paths that ARE ignored (exit 1 = none of them).
    let ignored: string[] = []
    // (no -z: git only allows it with --stdin; these fixed paths never need quoting)
    try { ignored = git(root, ['check-ignore', '--no-index', '--', ...probes]).split(/\r?\n/).map((x) => x.trim()).filter(Boolean) } catch (e) {
      if ((e as { status?: number | null }).status !== 1) throw e
    }
    const low = (x: string): string => x.toLowerCase()
    const ign = new Set(ignored.map(low))
    const trackedLow = new Set(privateTracked.map(low))
    const privateVisible = probes.filter((p) => !ign.has(low(p)) && !trackedLow.has(low(p)))
    const privateVisibleAfterExclude = privateVisible.length ? visibleWithOurExclude(root, g.prefix, privateVisible) : []
    return { kind: 'repo', privateTracked, privateVisible, privateVisibleAfterExclude, otherTracked }
  } catch {
    return { kind: 'unknown', why: 'git couldn’t list the files in .autodev' }
  }
}

/**
 * Which of `paths` git would still NOT ignore once our anchored `.autodev/` line
 * is in place — without writing `.git/info/exclude`: the line (plus the user's
 * own global excludes) goes into a temporary `core.excludesFile`, which, like
 * info/exclude, ranks below every `.gitignore`. On any doubt, `paths` (fail closed).
 */
function visibleWithOurExclude(root: string, prefix: string, paths: string[]): string[] {
  let tmp = ''
  try {
    let global = ''
    try {
      const gp = git(root, ['config', '--path', 'core.excludesFile']).trim()
      global = readFileSync(gp || nodePath.join(process.env.XDG_CONFIG_HOME || nodePath.join(homedir(), '.config'), 'git', 'ignore'), 'utf8')
    } catch { /* none */ }
    tmp = nodePath.join(tmpdir(), `autodev-exclude-${process.pid}-${Date.now()}`)
    writeFileSync(tmp, `${global}\n${excludeLine(prefix, '.autodev/')}\n`, 'utf8')
    let out = ''
    try { out = git(root, ['-c', `core.excludesFile=${tmp}`, 'check-ignore', '--no-index', '--', ...paths]) } catch (e) {
      if ((e as { status?: number | null }).status !== 1) return paths
    }
    const ign = new Set(out.split(/\r?\n/).map((x) => x.trim().toLowerCase()).filter(Boolean))
    return paths.filter((p) => !ign.has(p.toLowerCase()))
  } catch { return paths } finally { if (tmp) try { unlinkSync(tmp) } catch { /* gone */ } }
}

/**
 * Are AutoDev's private files in `<root>/.autodev/` (ATTACHED_PRIVATE_FILES) all
 * untracked AND ignored by git? true for a folder outside any repo; false when
 * git can't confirm. Attach and bind refuse to write the office key unless this
 * is true. Other tracked files under .autodev/ don't matter.
 */
export function gitExcludeConfirmed(root: string): boolean {
  const s = autodevGitStatus(root)
  if (s.kind === 'none') return true
  if (s.kind === 'unknown') return false
  return s.privateTracked.length === 0 && s.privateVisible.length === 0
}

/** "a, b and 2 more" for a short list of paths in a sentence. */
export function listForSentence(paths: string[], max = 2): string {
  if (paths.length <= max) return paths.length === 2 ? `${paths[0]} and ${paths[1]}` : (paths[0] ?? '')
  return `${paths.slice(0, max).join(', ')} and ${paths.length - max} more`
}

export type ExcludeRefusal = { error: string; hint?: string; untrack?: string[] }

/** Ensure + confirm (see gitExcludeConfirmed), with a plain-words error. When
 *  git TRACKS some of AutoDev's private files, `untrack` lists them (the
 *  "Untrack AutoDev’s settings for me" fix). */
export function ensureAutodevExcluded(root: string): { ok: true } | ExcludeRefusal {
  ensureGitExclude(root)
  const s = autodevGitStatus(root)
  if (s.kind === 'none') return { ok: true }
  if (s.kind === 'unknown') return { error: `AutoDev can’t check git for this folder (${s.why}), so it can’t keep the character’s office key out of git.` }
  if (s.privateTracked.length) {
    const files = listForSentence(s.privateTracked)
    return {
      error: `This repository tracks ${files}, where AutoDev keeps the character’s office key, so the key would end up in your repository.`,
      hint: `Untrack ${s.privateTracked.length === 1 ? 'it' : 'them'} (git rm --cached -- ${s.privateTracked.join(' ')}) and commit that, or pick another folder.`,
      untrack: s.privateTracked
    }
  }
  if (s.privateVisible.length) return { error: `AutoDev couldn’t confirm that git ignores ${listForSentence(s.privateVisible)} here, so it won’t put the character’s office key in this folder.` }
  return { ok: true }
}

/**
 * The one-click fix: `git rm --cached` ONLY AutoDev's tracked private files (the
 * files stay on disk; the user commits the removal), then re-confirm the exclude.
 * Nothing else in the repository is touched.
 */
export function untrackAutodevPrivate(root: string): { ok: true; untracked: string[] } | { error: string } {
  const s = autodevGitStatus(root)
  if (s.kind === 'none') return { ok: true, untracked: [] }
  if (s.kind === 'unknown') return { error: `AutoDev can’t check git for this folder (${s.why}).` }
  if (s.privateTracked.length) {
    try {
      execFileSync('git', ['rm', '--cached', '--quiet', '--', ...s.privateTracked], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'], timeout: 10000, windowsHide: true })
    } catch (e) {
      const msg = String((e as { stderr?: Buffer | string }).stderr ?? (e as Error).message ?? e).trim().split('\n')[0]
      return { error: `git couldn’t untrack ${listForSentence(s.privateTracked)} — ${msg}` }
    }
  }
  const ex = ensureAutodevExcluded(root)
  if ('error' in ex) return { error: ex.error }
  return { ok: true, untracked: s.privateTracked }
}

/** The CLI setting that matches an attached folder's git choice
 *  (`.autodev/settings.json` → `gitIgnoreMode`, honoured by the CLI dispatcher). */
export function gitIgnoreModeFor(entry: Pick<CharacterFolderEntry, 'gitExclude'>): 'exclude' | 'off' {
  return entry.gitExclude === false ? 'off' : 'exclude'
}
