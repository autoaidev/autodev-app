/**
 * Safe edits of a folder's `.mcp.json` (and other small JSON config files) — the
 * ONE writer for office-connection entries (pixelOffice.mergeMcpJson routes
 * through `upsertMcpServer`).
 *
 * Rules (the folder may be the USER's project, see characterFolders.ts):
 *  - MERGE, never overwrite: edits go through jsonc-parser `modify` + `applyEdits`,
 *    so only the named server changes — every other server, top-level key, key
 *    order, formatting, comments (JSONC) and the user's disabled flags stay. After
 *    an edit the text is re-parsed and the entry verified at top-level
 *    `mcpServers` before anything is written.
 *  - An unparseable file is NEVER touched — the caller surfaces the error.
 *  - Writes are atomic (temp + rename) to the file's REAL path (a symlinked
 *    `.mcp.json` stays a symlink) and keep the file's own mode.
 *
 * Attached folders (a character works in the user's own repo) get a KEY-LESS
 * connection (`npx -y autodev-cli@latest mcp-operate <dir>` — the bridge reads the key from the
 * git-excluded `.autodev/settings.json`), so no secret ever lands where git sees
 * it, and a TRACKED `.mcp.json` is never edited (the loop connects through
 * `.autodev/office-mcp.json` instead). Reuse is by agent KEY only: an entry that
 * already carries this character's key is this character's connection.
 *
 * Electron-free, no sibling value imports (node --test).
 */
import * as nodePath from 'path'
import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync, unlinkSync, statSync, realpathSync, mkdirSync, rmSync } from 'fs'
import { parse as parseJsonc, modify, applyEdits, parseTree, findNodeAtLocation, type ParseError, type FormattingOptions, type Node as JsonNode } from 'jsonc-parser'

export type McpServers = Record<string, Record<string, unknown>>

export type ParsedMcp =
  | { ok: true; kind: 'json' | 'jsonc' | 'empty'; root: Record<string, unknown> }
  | { ok: false; error: string }

/** Parse a config body: strict JSON, else JSONC (comments / trailing commas); an
 *  empty/missing body = {}. Anything else (syntax errors, non-object) = not ok. */
export function parseMcpText(text: string | null): ParsedMcp {
  if (text === null || !text.trim()) return { ok: true, kind: 'empty', root: {} }
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  try {
    const r: unknown = JSON.parse(text)
    return isObj(r) ? { ok: true, kind: 'json', root: r } : { ok: false, error: 'its top level isn’t a JSON object' }
  } catch { /* try JSONC */ }
  const errors: ParseError[] = []
  const r: unknown = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length || !isObj(r)) return { ok: false, error: 'it isn’t valid JSON' }
  return { ok: true, kind: 'jsonc', root: r }
}

export function serversOf(root: Record<string, unknown>): McpServers {
  const s = root.mcpServers
  return s && typeof s === 'object' && !Array.isArray(s) ? s as McpServers : {}
}

/** The agent key an office entry carries (http bearer header or bridge `--key`). */
export function entryKey(e: Record<string, unknown>): string | null {
  const h = e.headers as Record<string, unknown> | undefined
  const auth = h && typeof h === 'object' ? (h.Authorization ?? h.authorization) : undefined
  if (typeof auth === 'string') { const m = auth.match(/^\s*Bearer\s+(\S+)/i); if (m) return m[1] }
  const args = Array.isArray(e.args) ? e.args.map(String) : Array.isArray(e.command) ? (e.command as unknown[]).map(String) : []
  const i = args.indexOf('--key')
  if (i >= 0 && args[i + 1]) return args[i + 1]
  return null
}

/** The office endpoint an entry talks to (http `url` or bridge `--url`). */
export function entryUrl(e: Record<string, unknown>): string | null {
  if (typeof e.url === 'string') return e.url
  const args = Array.isArray(e.args) ? e.args.map(String) : Array.isArray(e.command) ? (e.command as unknown[]).map(String) : []
  const i = args.indexOf('--url')
  return i >= 0 && args[i + 1] ? args[i + 1] : null
}

/** The server in `servers` that carries THIS character's agent key, or null. The
 *  key identifies agent + office; names and URLs alone prove nothing. */
export function findServerByKey(servers: McpServers, key: string): string | null {
  if (!key) return null
  for (const [n, e] of Object.entries(servers)) {
    if (e && typeof e === 'object' && entryKey(e) === key) return n
  }
  return null
}

/**
 * The `.mcp.json` entry in `dir` that already carries THIS character's key — in
 * any form the office accepts: an http entry with `headers.Authorization: Bearer
 * agt_…` or an `mcp-operate --key agt_…` bridge. Matched by key fingerprint
 * (keyHash), never by name or URL. null when there is none / the file is
 * missing or unparseable.
 */
export function keyedServerIn(dir: string, key: string): string | null {
  if (!key) return null
  const p = parseMcpText(readOrNull(nodePath.join(dir, '.mcp.json')))
  if (!p.ok) return null
  const want = keyHash(key)
  for (const [n, e] of Object.entries(serversOf(p.root))) {
    if (!e || typeof e !== 'object') continue
    const k = entryKey(e)
    if (k && keyHash(k) === want) return n
  }
  return null
}

/** `pixel-office-<slug>` or `pixel-office-<slug>-2` — the name AutoDev picks. */
export function isOurOfficeServerName(name: string, slug: string): boolean {
  const base = `pixel-office-${slug}`
  if (name === base) return true
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${esc}-\\d+$`).test(name)
}

function isHttpOfficeEntry(e: Record<string, unknown> | undefined): boolean {
  if (!e || typeof e !== 'object') return false
  if (e.type !== undefined && e.type !== 'http') return false
  if (typeof e.url !== 'string' || !e.url.includes('/api/office-mcp')) return false
  return entryKey(e) !== null
}

/**
 * The plain-http office entry AutoDev added in `dir`, or null.
 * Ours only when the folder map says we added `mcpServer` (`mcpAdded`). The name
 * proves nothing: the office's own Connect panel hands out exactly
 * `pixel-office-<slug>` with `Authorization: Bearer …` for people to paste, and a
 * reused entry is recorded `mcpAdded:false`. Anything else is someone else's, even
 * with this character's key. `keyHash`, when known, drops an entry that holds a
 * different key.
 */
export function ourHttpOfficeServer(dir: string, spec: { slug: string; mcpServer?: string | null; mcpAdded?: boolean; keyHash?: string | null }): string | null {
  const p = parseMcpText(readOrNull(nodePath.join(dir, '.mcp.json')))
  if (!p.ok) return null
  const servers = serversOf(p.root)
  const ours = (name: string): boolean => {
    const e = servers[name]
    if (!isHttpOfficeEntry(e)) return false
    if (!spec.keyHash) return true
    const k = entryKey(e)
    return !!k && keyHash(k) === spec.keyHash
  }
  return spec.mcpAdded && spec.mcpServer && ours(spec.mcpServer) ? spec.mcpServer : null
}

/** A server name for this character that isn't taken by someone else. */
export function freeServerName(servers: McpServers, base: string): string {
  if (!Object.prototype.hasOwnProperty.call(servers, base)) return base
  for (let i = 2; i < 100; i++) if (!Object.prototype.hasOwnProperty.call(servers, `${base}-${i}`)) return `${base}-${i}`
  return `${base}-${Date.now()}`
}

function formattingOf(text: string): FormattingOptions {
  const m = text.match(/\n([ \t]+)"/)
  const ind = m ? m[1] : '  '
  return { insertSpaces: !ind.includes('\t'), tabSize: ind.includes('\t') ? 1 : ind.length, eol: /\r\n/.test(text) ? '\r\n' : '\n' }
}

function deepEqual(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b) }

/**
 * Remove the property / array element at `path` by cutting exactly its text plus
 * ONE separating comma, so every sibling keeps its bytes: a later child takes the
 * comma before it; the first child takes everything up to the next sibling's start
 * (jsonc-parser's raw removal mis-cuts array elements and eats the first sibling's
 * line break). An only child falls back to jsonc-parser (nothing else to keep).
 */
function removeChild(src: string, path: Array<string | number>): string {
  const last = path[path.length - 1]
  const parent = findNodeAtLocation(parseTree(src) as JsonNode, path.slice(0, -1))
  if (!parent) return src
  const kids = parent.children ?? []
  const idx = typeof last === 'number'
    ? (parent.type === 'array' ? last : -1)
    : (parent.type === 'object' ? kids.findIndex((k) => k.children?.[0]?.value === last) : -1)
  const el = kids[idx]
  if (!el) return src
  if (kids.length === 1 && parent.type === 'object') return applyEdits(src, modify(src, path, undefined, {}))
  let start: number, end: number
  if (idx > 0) { const prev = kids[idx - 1]; start = prev.offset + prev.length; end = el.offset + el.length }
  else if (kids.length > 1) { start = el.offset; end = kids[1].offset }
  else { start = el.offset; end = el.offset + el.length }
  return src.slice(0, start) + src.slice(end)
}

/**
 * Set or remove one value at `path` touching ONLY that value's text — jsonc-parser's
 * own formatting pass would also reflow neighbouring entries. Removals are applied
 * raw (exact); a set is applied raw and its new text pretty-printed at its own
 * depth in the file's indent style. Only falls back to jsonc-parser formatting when
 * the parent object is being created (nothing of the user's to disturb).
 */
export function editJson(src: string, path: Array<string | number>, value: unknown): string {
  if (value === undefined) return removeChild(src, path)
  const fmt = formattingOf(src)
  const edits = modify(src, path, value, {})
  if (edits.length !== 1) return applyEdits(src, modify(src, path, value, { formattingOptions: fmt }))
  const e = edits[0]
  const unit = fmt.insertSpaces ? ' '.repeat(fmt.tabSize ?? 2) : '\t'
  const eol = fmt.eol ?? '\n'
  const pretty = (v: unknown, depth: number): string => JSON.stringify(v, null, unit).split('\n').map((l, i) => (i === 0 ? l : unit.repeat(depth) + l)).join(eol)
  const depth = path.length
  let content: string
  const ins = e.length === 0 ? /^,\s*("(?:[^"\\]|\\.)*")\s*:\s*([\s\S]*)$/.exec(e.content) : null
  if (ins) {
    // insertion after a sibling: `,"k": value` → `,<eol><indent>"k": <pretty value>`, where
    // "k" may be a missing PARENT on the path (e.g. "mcpServers" itself) — indent it at its own depth.
    const k = JSON.parse(ins[1]) as string
    const at = path.findIndex((x) => x === k)
    const d = at >= 0 ? at + 1 : depth
    let v: unknown
    try { v = JSON.parse(ins[2]) } catch { return applyEdits(src, modify(src, path, value, { formattingOptions: fmt })) }
    content = `,${eol}${unit.repeat(d)}${JSON.stringify(k)}: ${pretty(v, d)}`
  } else if (e.length > 0 && !/^\s*,/.test(e.content)) {
    // replacing an existing value in place
    content = pretty(value, depth)
  } else {
    return applyEdits(src, modify(src, path, value, { formattingOptions: fmt }))
  }
  return src.slice(0, e.offset) + content + src.slice(e.offset + e.length)
}

/** New body with `name` set to `entry` under top-level `mcpServers` (verified). */
export function upsertServerText(text: string | null, name: string, entry: Record<string, unknown>): { ok: true; text: string } | { ok: false; error: string } {
  const p = parseMcpText(text)
  if (!p.ok) return p
  if (p.kind === 'empty') return { ok: true, text: JSON.stringify({ mcpServers: { [name]: entry } }, null, 2) + '\n' }
  const src = text as string
  let out: string
  try { out = editJson(src, ['mcpServers', name], entry) } catch (e) {
    return { ok: false, error: `it couldn’t be edited safely (${String((e as Error)?.message ?? e)})` }
  }
  const check = parseMcpText(out)
  if (!check.ok || !deepEqual(serversOf(check.root)[name], entry)) return { ok: false, error: 'the edit couldn’t be verified, so nothing was changed' }
  return { ok: true, text: out }
}

/** New body without server `name` (verified; other content kept verbatim). */
export function removeServerText(text: string | null, name: string): { ok: true; text: string | null; removed: boolean } | { ok: false; error: string } {
  const p = parseMcpText(text)
  if (!p.ok) return p
  if (!Object.prototype.hasOwnProperty.call(serversOf(p.root), name)) return { ok: true, text, removed: false }
  const src = text as string
  let out: string
  try { out = editJson(src, ['mcpServers', name], undefined) } catch (e) {
    return { ok: false, error: `it couldn’t be edited safely (${String((e as Error)?.message ?? e)})` }
  }
  const check = parseMcpText(out)
  if (!check.ok || Object.prototype.hasOwnProperty.call(serversOf(check.root), name)) return { ok: false, error: 'the edit couldn’t be verified, so nothing was changed' }
  return { ok: true, text: out, removed: true }
}

function readOrNull(file: string): string | null {
  try { return existsSync(file) ? readFileSync(file, 'utf8') : null } catch { return null }
}

/**
 * Atomic write (temp + rename) to the file's REAL path — a symlinked config stays
 * a symlink and its target is updated — keeping the existing file's mode. A new
 * file gets `newMode` (owner-only when it holds a secret).
 */
/** `forceMode`: give an existing file `newMode` too (it is about to hold a secret). */
export function writeFileAtomic(file: string, text: string, newMode = 0o644, forceMode = false): void {
  let target = file
  try { target = realpathSync.native(file) } catch { /* new file */ }
  if (target !== file) {
    // A symlinked config is followed only to a target inside the same folder —
    // never out into another project or a shared file elsewhere.
    let dirReal = nodePath.dirname(file)
    try { dirReal = realpathSync.native(dirReal) } catch { /* keep */ }
    const rel = nodePath.relative(dirReal, target)
    if (!rel || rel.startsWith('..') || nodePath.isAbsolute(rel)) throw new Error(`${file} is a link to ${target}, outside this folder — AutoDev won’t change it`)
  }
  let mode = newMode
  if (!forceMode) { try { mode = statSync(target).mode & 0o777 } catch { /* new file */ } }
  const tmp = nodePath.join(nodePath.dirname(target), `.${nodePath.basename(target)}.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(tmp, text, { mode })
  try { chmodSync(tmp, mode) } catch { /* best effort */ }
  try { renameSync(tmp, target) } catch (e) { try { unlinkSync(tmp) } catch { /* */ } throw e }
}

/** Set one server in `<file>`; refuses (untouched) when the file can't be parsed. */
export function upsertMcpServer(file: string, name: string, entry: Record<string, unknown>, newMode = 0o600): { ok: true } | { error: string } {
  const r = upsertServerText(readOrNull(file), name, entry)
  if (!r.ok) return { error: `Didn’t change ${file} — ${r.error}.` }
  try { writeFileAtomic(file, r.text, newMode); return { ok: true } } catch (e) { return { error: `Couldn’t write ${file} — ${String((e as Error)?.message ?? e)}` } }
}

/** Remove one server from `<file>` (only that one); untouched when unparseable. */
export function removeMcpServer(file: string, name: string): { ok: true; removed: boolean } | { error: string } {
  const before = readOrNull(file)
  if (before === null) return { ok: true, removed: false }
  const r = removeServerText(before, name)
  if (!r.ok) return { error: `Didn’t change ${file} — ${r.error}.` }
  if (!r.removed || r.text === null) return { ok: true, removed: false }
  try { writeFileAtomic(file, r.text); return { ok: true, removed: true } } catch (e) { return { error: `Couldn’t write ${file} — ${String((e as Error)?.message ?? e)}` } }
}

/** Is `rel` (relative to the repo at `dir`) tracked by git? false when not a repo
 *  / git missing; null when git couldn't tell (treat as tracked = don't edit). */
export function isTrackedByGit(dir: string, rel: string): boolean | null {
  // git decides — the folder may be a package inside a parent repo (monorepo).
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', rel], { cwd: dir, stdio: 'ignore', timeout: 5000, windowsHide: true })
    return true
  } catch (e) {
    const status = (e as { status?: number | null }).status
    if (status === 1) return false // "did not match any file"
    return hasDotGitAbove(dir) ? null : false // not in a repo → untracked; a repo git can't read → unknown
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

export const OFFICE_MCP_FILE = nodePath.join('.autodev', 'office-mcp.json')

export type ConnectionResult =
  | { ok: true; status: 'existing' | 'added' | 'updated' | 'local-only'; server: string; reason?: string; removedOurs?: boolean }
  | { ok: false; error: string }

/**
 * The office connection of a character attached to the user's folder `dir`.
 *  1. Always: `.autodev/office-mcp.json` (git-excluded, local-only) holds the
 *     key-less `server` entry — what the AutoDev loop itself connects through.
 *  2. `.mcp.json`, only when it is NOT tracked by git and parses:
 *     - an entry carrying this character's KEY → reused as-is ('existing');
 *     - else the entry WE added earlier (`ours`) → refreshed if stale ('updated'
 *       — e.g. an old launcher path) or kept ('existing');
 *     - else a new key-less entry under a free `pixel-office-<slug>` name ('added').
 *     A same-name entry with another key belongs to someone else and is left alone.
 *  Tracked / unparseable `.mcp.json` → 'local-only' with the reason (never edited).
 * The name is picked inside the synchronous read-modify-write (after every await).
 */
export function ensureCharacterConnection(dir: string, want: {
  slug: string
  key: string
  entry: Record<string, unknown>
  /** The server WE added in this folder before (from the folder mapping). */
  ours?: string | null
  /** false = don't connect Claude sessions here: no `.mcp.json` entry (ours is removed). */
  writeMcpJson?: boolean
  isTracked?: (dir: string, rel: string) => boolean | null
}): ConnectionResult {
  const base = `pixel-office-${want.slug}`
  // 1. The loop's own, local-only connection.
  const local = nodePath.join(dir, OFFICE_MCP_FILE)
  try {
    mkdirSync(nodePath.dirname(local), { recursive: true })
    writeFileAtomic(local, JSON.stringify({ mcpServers: { [base]: want.entry } }, null, 2) + '\n', 0o600)
  } catch (e) { return { ok: false, error: `Couldn’t write ${local} — ${String((e as Error)?.message ?? e)}` } }

  // 2. The folder's .mcp.json.
  const file = nodePath.join(dir, '.mcp.json')
  const tracked = (want.isTracked ?? isTrackedByGit)(dir, '.mcp.json')
  const text = readOrNull(file)
  const p = parseMcpText(text)
  if (!p.ok) return { ok: true, status: 'local-only', server: base, reason: `Your .mcp.json wasn’t changed — ${p.error}.` }
  const servers = serversOf(p.root)
  if (want.writeMcpJson === false) {
    if (want.ours && Object.prototype.hasOwnProperty.call(servers, want.ours)) {
      if (tracked !== false) return { ok: true, status: 'local-only', server: base, reason: `Still connected via your tracked .mcp.json — remove “${want.ours}” from it by hand.` }
      const r = removeMcpServer(file, want.ours)
      if ('error' in r) return { ok: true, status: 'local-only', server: base, reason: r.error }
      return { ok: true, status: 'local-only', server: base, removedOurs: true, reason: 'Claude sessions in this folder aren’t connected to the office any more (you turned that off).' }
    }
    return { ok: true, status: 'local-only', server: base, reason: 'Claude sessions in this folder aren’t connected to the office (you turned that off).' }
  }
  const byKey = findServerByKey(servers, want.key)
  if (byKey) return { ok: true, status: 'existing', server: byKey }
  if (tracked !== false) {
    return { ok: true, status: 'local-only', server: base, reason: tracked ? 'Your .mcp.json is tracked by git, so AutoDev didn’t change it.' : 'Couldn’t tell whether your .mcp.json is tracked by git, so AutoDev didn’t change it.' }
  }
  if (want.ours && Object.prototype.hasOwnProperty.call(servers, want.ours)) {
    if (deepEqual(servers[want.ours], want.entry)) return { ok: true, status: 'existing', server: want.ours }
    const w = upsertMcpServer(file, want.ours, want.entry, 0o644)
    return 'error' in w ? { ok: true, status: 'local-only', server: base, reason: w.error } : { ok: true, status: 'updated', server: want.ours }
  }
  // The user's own entry, switched to the key-less form earlier: one per folder is enough.
  const keyless = Object.keys(servers).find((n) => isOperateEntryFor(servers[n], dir))
  if (keyless) {
    // Written by an older app with a launcher it no longer uses: same arguments, new launcher.
    if (!isOutdatedOfficeEntry(servers[keyless], dir)) return { ok: true, status: 'existing', server: keyless }
    const w = upsertMcpServer(file, keyless, upgradedOfficeEntry(servers[keyless]), 0o644)
    return 'error' in w ? { ok: true, status: 'local-only', server: base, reason: w.error } : { ok: true, status: 'updated', server: keyless }
  }
  const name = freeServerName(servers, base)
  const w = upsertMcpServer(file, name, want.entry, 0o644)
  if ('error' in w) return { ok: true, status: 'local-only', server: base, reason: w.error }
  return { ok: true, status: 'added', server: name }
}

/**
 * One of AutoDev's hook entries: Claude entries carry `__autodev_hooks__: true`;
 * Copilot entries carry no marker, so (like the CLI's isAutodevCopilotEntry) they
 * are recognised by their command running AutoDev's hook script / writing its
 * `.autodev/hooks-events.jsonl`.
 */
export function isAutodevHookEntry(x: unknown): boolean {
  if (!x || typeof x !== 'object') return false
  const o = x as Record<string, unknown>
  if (o.__autodev_hooks__ === true) return true
  const cmd = [o.bash, o.powershell, o.command].filter((v): v is string => typeof v === 'string').join(' ').replace(/\\/g, '/')
  return /\.autodev\/(?:scripts|hooks)\//.test(cmd) || cmd.includes('.autodev/hooks-events.jsonl')
}

/** Strip AutoDev's hook entries (see isAutodevHookEntry) from a settings file;
 *  everything else kept. JSON/JSONC-aware; an unparseable file is left alone. */
export function stripAutodevHooks(file: string): { removed: number } | { error: string } {
  const text = readOrNull(file)
  if (text === null) return { removed: 0 }
  const p = parseMcpText(text)
  if (!p.ok) return { error: `Didn’t change ${file} — ${p.error}.` }
  const hooks = p.root.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return { removed: 0 }
  let out = text
  let removed = 0
  for (const [ev, list] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue
    const ours = list.map((x, i) => (isAutodevHookEntry(x) ? i : -1)).filter((i) => i >= 0)
    if (!ours.length) continue
    removed += ours.length
    if (ours.length === list.length) out = editJson(out, ['hooks', ev], undefined)
    else for (const i of ours.reverse()) out = editJson(out, ['hooks', ev, i], undefined)
  }
  if (!removed) return { removed: 0 }
  const after = parseMcpText(out)
  if (after.ok) {
    const h = after.root.hooks
    if (h && typeof h === 'object' && !Array.isArray(h) && Object.keys(h).length === 0) out = editJson(out, ['hooks'], undefined)
  }
  if (!parseMcpText(out).ok) return { error: `Didn’t change ${file} — the edit couldn’t be verified.` }
  try { writeFileAtomic(file, out); return { removed } } catch (e) { return { error: String((e as Error)?.message ?? e) } }
}

/** Files AutoDev creates under `.autodev/` in an attached folder that copy the
 *  user's MCP config (env / headers) or the office connection — removed on detach. */
export const ATTACHED_GENERATED = [
  'office-mcp.json', 'claude-mcp.json', 'claude-settings.json', 'copilot-mcp.json', 'mcp-remote.json', 'opencode', 'opencode-acp.json', 'claude', 'SKILLS.md', 'session-bridge.json'
]

/** AutoDev's own KEYED bridge entry (`… mcp-operate … --key <k>`) — written by older
 *  versions; the user's own http entries are not matched. A session the user connects
 *  now gets the key-less operator entry instead. */
export function isAutodevKeyedEntry(e: Record<string, unknown>): boolean {
  const args = Array.isArray(e.args) ? e.args.map(String) : []
  return args.includes('mcp-operate') && entryKey(e) !== null
}

/** A key-less `mcp-operate <dir>` entry: the bridge of the character whose key is in
 *  `<dir>/.autodev/settings.json`. Any launcher: `npx -y autodev-cli@latest`, `cmd /c npx …`,
 *  the old `~/.autodev/bin/autodev` shim, or a plain `autodev`. */
export function isOperateEntryFor(e: Record<string, unknown> | undefined, dir: string): boolean {
  if (!e || typeof e !== 'object') return false
  const op = splitOfficeLauncher(e)?.operate ?? []
  return op[0] === 'mcp-operate' && op[1] === dir && entryKey(e) === null
}

// ── the launcher of AutoDev's key-less office entries ───────────────────────

/** What an office entry runs: always the newest published CLI, fetched by npx. */
export const OFFICE_CLI_SPEC = 'autodev-cli@latest'

/** `npx -y autodev-cli@latest <args>` as an MCP entry; Windows needs `cmd /c` to run npx. */
export function officeLauncher(args: string[], platform: NodeJS.Platform = process.platform): { command: string; args: string[] } {
  const npx = ['-y', OFFICE_CLI_SPEC, ...args]
  return platform === 'win32' ? { command: 'cmd', args: ['/c', 'npx', ...npx] } : { command: 'npx', args: npx }
}

/** What keeps the bridge from starting a Claude of its own (see cliShim WorkerOff). */
export type OfficeWorkerOff = '--no-worker' | '--no-socket'

/** The key-less office MCP entry for an attached folder: the bridge reads the key from
 *  `<dir>/.autodev/settings.json` (git-excluded) at runtime. `--no-worker` by default:
 *  the CLI npx fetches is always new enough for it. */
export function keylessOfficeEntry(dir: string, off: OfficeWorkerOff | null = '--no-worker', platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  return officeLauncher(['mcp-operate', dir, ...(off ? [off] : [])], platform)
}

/** The app's old launcher, `~/.autodev/bin/autodev` (or `autodev.cmd`): office entries
 *  must not point at it any more. */
const LEGACY_SHIM = /(^|[\\/])\.autodev[\\/]bin[\\/]autodev(\.cmd)?$/i
const CLI_SPEC = /^autodev-cli(@.*)?$/

type LauncherKind = 'shim' | 'npx-bare' | 'npx-latest' | 'npx-other' | 'other'

/** Split an entry into its launcher and the CLI arguments it runs (`mcp-operate …`). */
function splitOfficeLauncher(e: Record<string, unknown>): { kind: LauncherKind; operate: string[] } | null {
  const command = typeof e.command === 'string' ? e.command : ''
  const args = Array.isArray(e.args) ? e.args.map(String) : []
  const npxAt = (i: number): { kind: LauncherKind; operate: string[] } | null => {
    if (args[i] !== '-y' || !CLI_SPEC.test(args[i + 1] ?? '')) return null
    const spec = args[i + 1]
    return { kind: spec === 'autodev-cli' ? 'npx-bare' : spec === OFFICE_CLI_SPEC ? 'npx-latest' : 'npx-other', operate: args.slice(i + 2) }
  }
  if (LEGACY_SHIM.test(command)) return { kind: 'shim', operate: args }
  const c = command.toLowerCase()
  if (c === 'npx' || c === 'npx.cmd') return npxAt(0) ?? { kind: 'other', operate: args }
  if ((c === 'cmd' || c === 'cmd.exe') && args[0]?.toLowerCase() === '/c' && ['npx', 'npx.cmd'].includes(args[1]?.toLowerCase() ?? '')) return npxAt(2) ?? { kind: 'other', operate: args }
  return { kind: 'other', operate: args }
}

/**
 * A key-less office entry the app wrote with a launcher it no longer uses: the
 * `~/.autodev/bin/autodev` shim (which failed in users' folders) or a bare,
 * unversioned `npx -y autodev-cli`. Only `mcp-operate <dir>` entries without a key (and
 * no url) count; anything else is the user's and is left alone.
 */
export function isOutdatedOfficeEntry(e: unknown, dir?: string): boolean {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false
  const o = e as Record<string, unknown>
  if (typeof o.url === 'string' || entryKey(o) !== null) return false
  const s = splitOfficeLauncher(o)
  if (!s || (s.kind !== 'shim' && s.kind !== 'npx-bare')) return false
  return s.operate[0] === 'mcp-operate' && typeof s.operate[1] === 'string' && (dir === undefined || s.operate[1] === dir)
}

/** The same entry (same CLI arguments, every other field kept) run by `npx … @latest`. */
export function upgradedOfficeEntry(e: Record<string, unknown>, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const s = splitOfficeLauncher(e)
  return { ...e, ...officeLauncher(s?.operate ?? [], platform) }
}

/**
 * Rewrite the outdated office entries (isOutdatedOfficeEntry) of `dir`: in
 * `.autodev/office-mcp.json` (the app's own file) and in `.mcp.json` only when git
 * doesn't track it. Only those values change; returns the servers rewritten.
 */
export function migrateOfficeEntries(dir: string, opts: { isTracked?: (dir: string, rel: string) => boolean | null; platform?: NodeJS.Platform } = {}): { migrated: string[]; errors: string[] } {
  const migrated: string[] = []
  const errors: string[] = []
  for (const rel of [OFFICE_MCP_FILE, '.mcp.json']) {
    const file = nodePath.join(dir, rel)
    const text = readOrNull(file)
    if (text === null) continue
    const p = parseMcpText(text)
    if (!p.ok) continue
    const stale = Object.entries(serversOf(p.root)).filter(([, e]) => isOutdatedOfficeEntry(e, dir))
    if (!stale.length) continue
    if (rel === '.mcp.json' && (opts.isTracked ?? isTrackedByGit)(dir, rel) !== false) continue
    let out = text
    for (const [name, e] of stale) {
      const r = upsertServerText(out, name, upgradedOfficeEntry(e, opts.platform))
      if (r.ok) { out = r.text; migrated.push(`${rel}:${name}`) } else errors.push(`Didn’t change ${file} — ${r.error}.`)
    }
    if (out !== text) { try { writeFileAtomic(file, out) } catch (x) { errors.push(`Couldn’t write ${file} — ${String((x as Error)?.message ?? x)}`) } }
  }
  return { migrated, errors }
}

/** The note for a reused entry that was switched to the key-less form and stays in the
 *  file after a detach / sign-out took the key away. */
export function keylessLeftNote(server: string, character: string): string {
  return `Your .mcp.json entry “${server}” was left in place. It can’t connect as ${character} any more, because the key it used was removed from .autodev/settings.json.`
}

/** The office binding AutoDev writes into `.autodev/settings.json`. */
const BINDING_KEYS = ['wsUrl', 'serverBaseUrl', 'serverApiKey', 'webhookSlug', 'autoStartLoop', 'hooksEnabled']

/** A binding that REUSES the user's own `.mcp.json` entry (recorded with
 *  mcpAdded:false) — that entry, whatever its form, is never removed by AutoDev. */
export function isReusedConnection(conn: { mcpServer?: string | null; mcpAdded?: boolean }): boolean {
  return !!conn.mcpServer && conn.mcpAdded === false
}

/** The note for a `.mcp.json` entry left in place that still carries a
 *  character's key (never includes the key itself). */
export function keyStillThereNote(server: string, character: string): string {
  return `Your .mcp.json entry “${server}” still holds ${character}’s office key. Remove it if you don’t want that session to keep acting as ${character}.`
}

/**
 * Detach / sign-out for an attached folder: undo what AutoDev set up there —
 * its `.mcp.json` server ONLY when it added it (`mcpAdded:true`), the trust entry
 * it added, the office binding + key + autoStartLoop in `.autodev/settings.json`,
 * the local `.autodev/office-mcp.json`, and AutoDev hook entries in the folder's
 * Claude/Copilot settings. The rest of `.autodev/` (the character's notes/history)
 * is kept, git-excluded; the folder is never deleted.
 *
 * A REUSED user entry (isReusedConnection — an http `Authorization: Bearer` or
 * `mcp-operate --key` entry the user had before) is never removed, on detach or
 * sign-out (`opts.keep` carries every reused entry in the folder, so another
 * character's sign-out pass can't take it either). Any entry left that still
 * carries this character's key (by fingerprint) is reported in `manual`
 * (keyStillThereNote).
 */
export function releaseOfficeConnection(
  dir: string,
  conn: { mcpServer?: string; mcpAdded?: boolean; mcpTrustAdded?: boolean; keyHash?: string; name?: string; slug?: string },
  opts: {
    unbind?: boolean; stripAllKeyed?: boolean; isTracked?: (dir: string, rel: string) => boolean | null
    /** Reused entries of ANY character in this folder: never removed. */
    keep?: { names?: Iterable<string>; keyHashes?: Iterable<string> }
  } = {}
): { removed: boolean; errors: string[]; manual: string[] } {
  const errors: string[] = []
  const manual: string[] = []
  let removed = false
  const mf = nodePath.join(dir, '.mcp.json')
  const tracked = existsSync(mf) ? (opts.isTracked ?? isTrackedByGit)(dir, '.mcp.json') : false
  const p = parseMcpText(readOrNull(mf))
  const servers = p.ok ? serversOf(p.root) : {}
  // What to take out of .mcp.json: the entry WE added for this character, plus —
  // unless this binding REUSES the user's own entry — any AutoDev KEYED bridge
  // entry carrying THIS character's key (older versions wrote those). Never a
  // reused entry, never another character's. A sign-out (stripAllKeyed) removes
  // every AutoDev keyed bridge entry except the reused ones (`keep`).
  const reuse = isReusedConnection(conn)
  const keepNames = new Set<string>(opts.keep?.names ?? [])
  const keepHashes = new Set<string>(opts.keep?.keyHashes ?? [])
  if (reuse && conn.mcpServer) keepNames.add(conn.mcpServer)
  if (reuse && conn.keyHash) keepHashes.add(conn.keyHash)
  const hashOf = (e: Record<string, unknown>): string => { const k = entryKey(e); return k ? keyHash(k) : '' }
  const drop = new Set<string>()
  if (conn.mcpServer && conn.mcpAdded === true && Object.prototype.hasOwnProperty.call(servers, conn.mcpServer)) drop.add(conn.mcpServer)
  for (const [n, e] of Object.entries(servers)) {
    if (!e || typeof e !== 'object' || !isAutodevKeyedEntry(e)) continue
    if (keepNames.has(n) || keepHashes.has(hashOf(e))) continue
    if (opts.stripAllKeyed || (!reuse && conn.keyHash && hashOf(e) === conn.keyHash)) drop.add(n)
  }
  if (!p.ok && existsSync(mf) && (conn.mcpAdded || opts.stripAllKeyed)) errors.push(`Didn’t change ${mf} — ${p.error}.`)
  if (drop.size && tracked !== false) {
    // Never edit a tracked .mcp.json — say exactly what to remove by hand.
    for (const n of drop) manual.push(`Still connected via your tracked .mcp.json — remove “${n}” from it by hand.`)
  } else {
    for (const n of drop) { const r = removeMcpServer(mf, n); if ('error' in r) errors.push(r.error); else removed = removed || r.removed }
  }
  // Entries left in place (reused / tracked / unparseable-free) that still carry
  // this character's key: tell the user — the session there keeps acting as it.
  if (conn.keyHash) {
    const who = conn.name || conn.slug || 'this character'
    for (const [n, e] of Object.entries(servers)) {
      if (!e || typeof e !== 'object' || hashOf(e) !== conn.keyHash) continue
      if (drop.has(n)) continue // removed just now, or already reported as "remove by hand"
      manual.push(keyStillThereNote(n, who))
    }
  }
  // The user's entry, switched to the key-less form: it stays, but its key goes (below).
  if (reuse && opts.unbind !== false && isOperateEntryFor(servers[conn.mcpServer as string], dir)) {
    manual.push(keylessLeftNote(conn.mcpServer as string, conn.name || conn.slug || 'this character'))
  }
  const name = conn.mcpServer
  if (name && conn.mcpAdded === true && conn.mcpTrustAdded) {
    const sf = nodePath.join(dir, '.claude', 'settings.local.json')
    const text = readOrNull(sf)
    const sp = parseMcpText(text)
    if (text !== null && sp.ok && Array.isArray(sp.root.enabledMcpjsonServers)) {
      const idx = (sp.root.enabledMcpjsonServers as unknown[]).indexOf(name)
      if (idx >= 0) { try { writeFileAtomic(sf, editJson(text, ['enabledMcpjsonServers', idx], undefined)) } catch (e) { errors.push(String((e as Error)?.message ?? e)) } }
    }
  }
  if (opts.unbind !== false) {
    // A team may commit some of these files on purpose: never edit or delete a
    // file git tracks (a tracked settings.json never held our key — attach refuses it).
    const isTracked = opts.isTracked ?? isTrackedByGit
    const tracked = (rel: string): boolean => isTracked(dir, rel) === true
    const sfile = nodePath.join(dir, '.autodev', 'settings.json')
    const text = existsSync(sfile) && tracked('.autodev/settings.json') ? null : readOrNull(sfile)
    const sp = parseMcpText(text)
    if (text !== null && sp.ok) {
      let out = text
      for (const k of BINDING_KEYS) if (Object.prototype.hasOwnProperty.call(sp.root, k)) out = editJson(out, [k], undefined)
      if (out !== text) { try { writeFileAtomic(sfile, out, 0o600) } catch (e) { errors.push(String((e as Error)?.message ?? e)) } }
    } else if (text !== null) errors.push(`Didn’t change ${sfile} — it isn’t valid JSON.`)
    for (const f of ATTACHED_GENERATED) {
      const p = nodePath.join(dir, '.autodev', f)
      if (!existsSync(p) || tracked(`.autodev/${f}`)) continue
      try { rmSync(p, { recursive: true, force: true }) } catch { /* not there */ }
    }
    for (const f of [nodePath.join('.claude', 'settings.json'), nodePath.join('.claude', 'settings.local.json'), nodePath.join('.github', 'copilot', 'settings.json'), nodePath.join('.github', 'copilot', 'settings.local.json')]) {
      const r = stripAutodevHooks(nodePath.join(dir, f))
      if ('error' in r) errors.push(r.error)
    }
  }
  return { removed, errors, manual }
}

/** A short, non-reversible fingerprint of an agent key (stored in the folder map
 *  to recognise this character's keyed entries later — never the key itself). */
export function keyHash(key: string): string {
  return key ? createHash('sha256').update(key).digest('hex').slice(0, 16) : ''
}

/** Sign-out's git-status rule: only a file git positively reports as TRACKED is
 *  left alone; an unknown status (no git binary, "dubious ownership") is editable,
 *  because leaving a live office key behind is worse than editing that file. */
export function editableUnlessTracked(probe: (dir: string, rel: string) => boolean | null = isTrackedByGit): (dir: string, rel: string) => boolean {
  return (dir, rel) => probe(dir, rel) === true
}
