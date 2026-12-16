/**
 * Safe edits of a folder's `.mcp.json` — the ONE writer for office-connection
 * entries (pixelOffice.mergeMcpJson routes through `upsertMcpServer`).
 *
 * Rules (the folder may be the USER's project, see characterFolders.ts):
 *  - MERGE, never overwrite: only the named server changes; every other server,
 *    top-level key, key order and the user's `enabled:false`/disabled flags stay.
 *  - JSON is re-serialized with the file's own indent + trailing newline. A JSONC
 *    file (comments / trailing commas) is edited TEXTUALLY (the new entry is
 *    inserted right after `"mcpServers": {`), so comments and formatting survive;
 *    removing from a JSONC file is refused (the caller says "remove it by hand").
 *  - An unparseable file is NEVER touched — the caller surfaces the error.
 *  - Writes are atomic (temp file + rename) and owner-only (entries carry keys).
 *
 * Office connections: a character is "already connected" in a folder when an
 * office entry carries ITS agent key (Authorization: Bearer … / `--key …`) — the
 * key identifies agent + office — or, failing that, an entry named
 * `pixel-office-<slug>` points at the same office origin. A match is reused as-is:
 * no new key, no duplicate. Other characters' `pixel-office-*` entries are left
 * alone. Key values are compared in memory only and never logged or returned.
 *
 * Electron-free, no sibling value imports (node --test).
 */
import * as nodePath from 'path'
import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync, unlinkSync } from 'fs'

export type McpServers = Record<string, Record<string, unknown>>

/** Strip `//` and block comments (outside strings) and trailing commas. */
export function stripJsonc(text: string): string {
  let out = ''
  let i = 0
  let inStr = false
  while (i < text.length) {
    const c = text[i]
    if (inStr) {
      out += c
      if (c === '\\') { out += text[i + 1] ?? ''; i += 2; continue }
      if (c === '"') inStr = false
      i++
      continue
    }
    if (c === '"') { inStr = true; out += c; i++; continue }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue }
    if (c === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 2; continue }
    out += c
    i++
  }
  return out.replace(/,(\s*[}\]])/g, '$1')
}

export type ParsedMcp =
  | { ok: true; kind: 'json' | 'jsonc' | 'empty'; root: Record<string, unknown> }
  | { ok: false; error: string }

/** Parse a `.mcp.json` body: strict JSON, else JSONC; an empty/missing body = {}. */
export function parseMcpText(text: string | null): ParsedMcp {
  if (text === null || !text.trim()) return { ok: true, kind: 'empty', root: {} }
  const asObj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null)
  try {
    const r = asObj(JSON.parse(text))
    if (r) return { ok: true, kind: 'json', root: r }
    return { ok: false, error: 'its top level isn’t a JSON object' }
  } catch { /* try JSONC */ }
  try {
    const r = asObj(JSON.parse(stripJsonc(text)))
    if (r) return { ok: true, kind: 'jsonc', root: r }
  } catch { /* unparseable */ }
  return { ok: false, error: 'it isn’t valid JSON' }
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

function originOf(u: string | null | undefined): string | null {
  try { return u ? new URL(u).origin : null } catch { return null }
}

/** Office-connection server names: `pixel-office` and `pixel-office-<slug>`. */
export function isOfficeServerName(name: string): boolean {
  return name === 'pixel-office' || name.startsWith('pixel-office-')
}

/**
 * The server in `servers` that already connects THIS character (see header), or
 * null. `key` = the character's agent key; `officeUrl` = its office-MCP url.
 */
export function findCharacterServer(servers: McpServers, want: { name: string; key?: string | null; officeUrl: string }): string | null {
  if (want.key) {
    for (const [n, e] of Object.entries(servers)) {
      if (e && typeof e === 'object' && entryKey(e) === want.key) return n
    }
  }
  const e = servers[want.name]
  if (e && typeof e === 'object') {
    const o = originOf(entryUrl(e))
    if (o && o === originOf(want.officeUrl)) return want.name
  }
  return null
}

/** A server name for this character that isn't taken by someone else. */
export function freeServerName(servers: McpServers, base: string): string {
  if (!servers[base]) return base
  for (let i = 2; i < 100; i++) if (!servers[`${base}-${i}`]) return `${base}-${i}`
  return `${base}-${Date.now()}`
}

function detectIndent(text: string): string {
  const m = text.match(/\n([ \t]+)"/)
  return m ? m[1] : '  '
}

/** New body with `name` set to `entry` (see header for JSON vs JSONC). */
export function upsertServerText(text: string | null, name: string, entry: Record<string, unknown>): { ok: true; text: string } | { ok: false; error: string } {
  const p = parseMcpText(text)
  if (!p.ok) return p
  if (p.kind !== 'jsonc') {
    const root = p.root
    const servers = root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers) ? root.mcpServers as McpServers : (root.mcpServers = {}) as McpServers
    servers[name] = entry
    const indent = text ? detectIndent(text) : '  '
    const nl = text && /\r\n/.test(text) ? '\r\n' : '\n'
    let out = JSON.stringify(root, null, indent)
    if (nl === '\r\n') out = out.replace(/\n/g, '\r\n')
    return { ok: true, text: out + (text === null || !text.trim() || /\r?\n$/.test(text) ? nl : '') }
  }
  // JSONC: insert textually so comments/formatting survive.
  const src = text as string
  if (Object.prototype.hasOwnProperty.call(serversOf(p.root), name)) return { ok: false, error: `it has comments and already lists "${name}" — edit that entry by hand` }
  const m = /"mcpServers"\s*:\s*\{/.exec(src)
  if (!m) return { ok: false, error: 'it has comments and no "mcpServers" section to add to' }
  const indent = detectIndent(src)
  const at = m.index + m[0].length
  const empty = Object.keys(serversOf(p.root)).length === 0
  const body = JSON.stringify(entry, null, indent).split('\n').map((l, i) => (i === 0 ? l : indent + indent + l)).join('\n')
  const insert = `\n${indent}${indent}${JSON.stringify(name)}: ${body}${empty ? '' : ','}`
  return { ok: true, text: src.slice(0, at) + insert + src.slice(at) }
}

/** New body without server `name` (JSON only; JSONC is refused). */
export function removeServerText(text: string | null, name: string): { ok: true; text: string | null; removed: boolean } | { ok: false; error: string } {
  const p = parseMcpText(text)
  if (!p.ok) return p
  if (!Object.prototype.hasOwnProperty.call(serversOf(p.root), name)) return { ok: true, text, removed: false }
  if (p.kind === 'jsonc') return { ok: false, error: `it has comments — remove the "${name}" entry by hand` }
  delete serversOf(p.root)[name]
  const indent = detectIndent(text as string)
  const nl = /\r\n/.test(text as string) ? '\r\n' : '\n'
  let out = JSON.stringify(p.root, null, indent)
  if (nl === '\r\n') out = out.replace(/\n/g, '\r\n')
  return { ok: true, text: out + (/\r?\n$/.test(text as string) ? nl : ''), removed: true }
}

function readOrNull(file: string): string | null {
  try { return existsSync(file) ? readFileSync(file, 'utf8') : null } catch { return null }
}

/** Atomic owner-only write (temp + rename in the same folder). */
export function writeFileAtomic(file: string, text: string): void {
  const tmp = nodePath.join(nodePath.dirname(file), `.${nodePath.basename(file)}.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(tmp, text, { mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch { /* best effort */ }
  try { renameSync(tmp, file) } catch (e) { try { unlinkSync(tmp) } catch { /* */ } throw e }
}

/** Set one server in `<file>`; refuses (untouched) when the file can't be parsed. */
export function upsertMcpServer(file: string, name: string, entry: Record<string, unknown>): { ok: true } | { error: string } {
  const r = upsertServerText(readOrNull(file), name, entry)
  if (!r.ok) return { error: `Didn’t change ${file} — ${r.error}.` }
  try { writeFileAtomic(file, r.text); return { ok: true } } catch (e) { return { error: `Couldn’t write ${file} — ${String((e as Error)?.message ?? e)}` } }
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

export type ConnectionResult =
  | { ok: true; status: 'existing' | 'added'; server: string }
  | { ok: false; error: string }

/**
 * Make sure `<dir>/.mcp.json` connects this character to its office: reuse an
 * entry that already does (status 'existing' — nothing written), else add
 * `entry` under a free `pixel-office-<slug>` name (status 'added'). `getKey` is
 * only called when no entry matches by name+URL (so an existing connection never
 * needs the key at all); `buildEntry` gets the key to put in the new entry.
 */
export async function ensureCharacterConnection(dir: string, want: {
  slug: string
  officeUrl: string
  getKey: () => Promise<string | null>
  buildEntry: (key: string) => Record<string, unknown>
}): Promise<ConnectionResult> {
  const file = nodePath.join(dir, '.mcp.json')
  const p = parseMcpText(readOrNull(file))
  if (!p.ok) return { ok: false, error: `Didn’t change ${file} — ${p.error}. Fix it, then save again.` }
  const base = `pixel-office-${want.slug}`
  const servers = serversOf(p.root)
  const byName = findCharacterServer(servers, { name: base, officeUrl: want.officeUrl })
  if (byName) return { ok: true, status: 'existing', server: byName }
  const key = await want.getKey()
  if (!key) return { ok: false, error: 'The office didn’t return a key for this character.' }
  const byKey = findCharacterServer(servers, { name: base, key, officeUrl: want.officeUrl })
  if (byKey) return { ok: true, status: 'existing', server: byKey }
  const name = freeServerName(servers, base)
  const w = upsertMcpServer(file, name, want.buildEntry(key))
  if ('error' in w) return { ok: false, error: w.error }
  return { ok: true, status: 'added', server: name }
}

/**
 * Detach: undo ONLY what AutoDev added for a character in `dir` — its `.mcp.json`
 * server when `mcpAdded`, and its name in `.claude/settings.local.json`
 * `enabledMcpjsonServers` when `mcpTrustAdded`. A pre-existing entry
 * (`mcpAdded: false`) and every other server are left exactly as they are.
 */
export function releaseOfficeConnection(dir: string, conn: { mcpServer?: string; mcpAdded?: boolean; mcpTrustAdded?: boolean }): { removed: boolean; error?: string } {
  const name = conn.mcpServer
  if (!name || conn.mcpAdded !== true) return { removed: false }
  const r = removeMcpServer(nodePath.join(dir, '.mcp.json'), name)
  if (conn.mcpTrustAdded) {
    const sf = nodePath.join(dir, '.claude', 'settings.local.json')
    try {
      const text = readOrNull(sf)
      if (text !== null) {
        const s = JSON.parse(text) as Record<string, unknown>
        const list = Array.isArray(s.enabledMcpjsonServers) ? s.enabledMcpjsonServers : null
        if (list && list.includes(name)) {
          s.enabledMcpjsonServers = list.filter((x) => x !== name)
          writeFileAtomic(sf, JSON.stringify(s, null, detectIndent(text)) + (/\n$/.test(text) ? '\n' : ''))
        }
      }
    } catch { /* unparseable / gone — leave it */ }
  }
  return 'error' in r ? { removed: false, error: r.error } : { removed: r.removed }
}
