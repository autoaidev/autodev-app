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
 * connection (`<shim> mcp-operate <dir>` — the bridge reads the key from the
 * git-excluded `.autodev/settings.json`), so no secret ever lands where git sees
 * it, and a TRACKED `.mcp.json` is never edited (the loop connects through
 * `.autodev/office-mcp.json` instead). Reuse is by agent KEY only: an entry that
 * already carries this character's key is this character's connection.
 *
 * Electron-free, no sibling value imports (node --test).
 */
import * as nodePath from 'path'
import { execFileSync } from 'child_process'
import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync, unlinkSync, statSync, realpathSync, mkdirSync, rmSync } from 'fs'
import { parse as parseJsonc, modify, applyEdits, type ParseError, type FormattingOptions } from 'jsonc-parser'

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

/** New body with `name` set to `entry` under top-level `mcpServers` (verified). */
export function upsertServerText(text: string | null, name: string, entry: Record<string, unknown>): { ok: true; text: string } | { ok: false; error: string } {
  const p = parseMcpText(text)
  if (!p.ok) return p
  if (p.kind === 'empty') return { ok: true, text: JSON.stringify({ mcpServers: { [name]: entry } }, null, 2) + '\n' }
  const src = text as string
  let out: string
  try { out = applyEdits(src, modify(src, ['mcpServers', name], entry, { formattingOptions: formattingOf(src) })) } catch (e) {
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
  try { out = applyEdits(src, modify(src, ['mcpServers', name], undefined, { formattingOptions: formattingOf(src) })) } catch (e) {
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
export function writeFileAtomic(file: string, text: string, newMode = 0o644): void {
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
  try { mode = statSync(target).mode & 0o777 } catch { /* new file */ }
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
  | { ok: true; status: 'existing' | 'added' | 'updated' | 'local-only'; server: string; reason?: string }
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
    if (want.ours && Object.prototype.hasOwnProperty.call(servers, want.ours) && tracked === false) removeMcpServer(file, want.ours)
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
    const kept = list.filter((x) => !isAutodevHookEntry(x))
    if (kept.length === list.length) continue
    removed += list.length - kept.length
    out = applyEdits(out, modify(out, ['hooks', ev], kept.length ? kept : undefined, { formattingOptions: formattingOf(out) }))
  }
  if (!removed) return { removed: 0 }
  const after = parseMcpText(out)
  if (after.ok) {
    const h = after.root.hooks
    if (h && typeof h === 'object' && !Array.isArray(h) && Object.keys(h).length === 0) out = applyEdits(out, modify(out, ['hooks'], undefined, { formattingOptions: formattingOf(out) }))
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
 *  versions / connectSession; the user's own http entries are not matched. */
export function isAutodevKeyedEntry(e: Record<string, unknown>): boolean {
  const args = Array.isArray(e.args) ? e.args.map(String) : []
  return args.includes('mcp-operate') && entryKey(e) !== null
}

/** The office binding AutoDev writes into `.autodev/settings.json`. */
const BINDING_KEYS = ['wsUrl', 'serverBaseUrl', 'serverApiKey', 'webhookSlug', 'autoStartLoop', 'hooksEnabled']

/**
 * Detach / sign-out for an attached folder: undo what AutoDev set up there —
 * its `.mcp.json` server ONLY when it added it (`mcpAdded`; a pre-existing entry
 * stays), the trust entry it added, the office binding + key + autoStartLoop in
 * `.autodev/settings.json`, the local `.autodev/office-mcp.json`, and AutoDev hook
 * entries in the folder's Claude/Copilot settings. The rest of `.autodev/` (the
 * character's notes/history) is kept, git-excluded; the folder is never deleted.
 */
export function releaseOfficeConnection(dir: string, conn: { mcpServer?: string; mcpAdded?: boolean; mcpTrustAdded?: boolean }, opts: { unbind?: boolean; stripKeyed?: boolean } = {}): { removed: boolean; errors: string[] } {
  const errors: string[] = []
  let removed = false
  if (opts.stripKeyed ?? opts.unbind !== false) {
    // Detach / sign-out: no AutoDev bridge entry carrying a key may survive here, whoever
    // wrote it (older versions, connectSession, a map we can't read).
    const mf = nodePath.join(dir, '.mcp.json')
    const p = parseMcpText(readOrNull(mf))
    if (p.ok) for (const [n, e] of Object.entries(serversOf(p.root))) {
      if (e && typeof e === 'object' && isAutodevKeyedEntry(e)) { const r = removeMcpServer(mf, n); if ('error' in r) errors.push(r.error); else removed = removed || r.removed }
    } else if (existsSync(mf)) errors.push(`Didn’t change ${mf} — ${p.error}.`)
  }
  const name = conn.mcpServer
  if (name && conn.mcpAdded === true) {
    const r = removeMcpServer(nodePath.join(dir, '.mcp.json'), name)
    if ('error' in r) errors.push(r.error); else removed = r.removed
    if (conn.mcpTrustAdded) {
      const sf = nodePath.join(dir, '.claude', 'settings.local.json')
      const text = readOrNull(sf)
      const p = parseMcpText(text)
      if (text !== null && p.ok && Array.isArray(p.root.enabledMcpjsonServers) && p.root.enabledMcpjsonServers.includes(name)) {
        const list = (p.root.enabledMcpjsonServers as unknown[]).filter((x) => x !== name)
        try { writeFileAtomic(sf, applyEdits(text, modify(text, ['enabledMcpjsonServers'], list, { formattingOptions: formattingOf(text) }))) } catch (e) { errors.push(String((e as Error)?.message ?? e)) }
      }
    }
  }
  if (opts.unbind !== false) {
    const sfile = nodePath.join(dir, '.autodev', 'settings.json')
    const text = readOrNull(sfile)
    const p = parseMcpText(text)
    if (text !== null && p.ok) {
      let out = text
      for (const k of BINDING_KEYS) if (Object.prototype.hasOwnProperty.call(p.root, k)) out = applyEdits(out, modify(out, [k], undefined, { formattingOptions: formattingOf(out) }))
      if (out !== text) { try { writeFileAtomic(sfile, out, 0o600) } catch (e) { errors.push(String((e as Error)?.message ?? e)) } }
    } else if (text !== null) errors.push(`Didn’t change ${sfile} — it isn’t valid JSON.`)
    for (const f of ATTACHED_GENERATED) {
      try { rmSync(nodePath.join(dir, '.autodev', f), { recursive: true, force: true }) } catch { /* not there */ }
    }
    for (const f of [nodePath.join('.claude', 'settings.json'), nodePath.join('.claude', 'settings.local.json'), nodePath.join('.github', 'copilot', 'settings.json'), nodePath.join('.github', 'copilot', 'settings.local.json')]) {
      const r = stripAutodevHooks(nodePath.join(dir, f))
      if ('error' in r) errors.push(r.error)
    }
  }
  return { removed, errors }
}
