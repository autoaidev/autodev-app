/**
 * SyntheticMem one-click connect, owned by the main process.
 *
 * The renderer asks for a workspace and an issuer. It receives `{ ok, agentName }`
 * and never the bearer. The bearer is sealed with safeStorage when the OS
 * keychain works (source of truth) and copied into the workspace `.mcp.json`
 * because the MCP client has to present it. That file is gitignored and mode 0600.
 * Without a keychain the bearer stays in process memory plus that MCP file —
 * never a second plaintext copy.
 *
 * Remove revokes the minted key at `{issuer}/oauth/revoke` before the MCP entry
 * is deleted.
 */
import { app, safeStorage } from 'electron'
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync, appendFileSync } from 'fs'
import { join } from 'path'
import { isTrackedByGit, parseMcpText, serversOf, entryKey } from './mcpJsonEdit'
import { runDesktopOAuth } from './oauthFlow'
import { issuerOrigin, type MemoryGrant } from './oauthPkce'
import { revokeOAuthToken } from './oauthRevoke'

const MEMORY_SERVER = 'syntheticmem'
const STORE_FILE = 'syntheticmem-oauth.json'

export interface MemoryGrantRecord {
  agentPath: string
  issuer: string
  token: string
  agentId: string
  agentName: string
  mcpUrl: string
}

interface IndexEntry {
  agentPath: string
  issuer: string
  agentId: string
  agentName: string
  mcpUrl: string
}

type McpApply = (opts: {
  path: string
  op: 'add' | 'remove' | 'enable' | 'disable'
  name: string
  server?: { type?: string; url?: string; headers?: Record<string, string> }
}) => Promise<{ ok: true; stdout: string } | { ok: false; error: string }>

type Catalog = () => Promise<
  { servers: Array<{ id: string; server?: { url?: string }; auth?: { header?: string } }> } | { error: string }
>

const memory = new Map<string, MemoryGrantRecord>()

function pathKey(agentPath: string): string {
  return agentPath.replace(/[/\\]+$/, '')
}

function storeFile(): string {
  return join(app.getPath('userData'), STORE_FILE)
}

function canSeal(): boolean {
  try { return safeStorage.isEncryptionAvailable() } catch { return false }
}

function seal(json: string): string | null {
  try {
    if (!canSeal()) return null
    return JSON.stringify({ enc: safeStorage.encryptString(json).toString('base64') })
  } catch { return null }
}

function unseal(raw: string): string | null {
  try {
    const obj = JSON.parse(raw) as { enc?: string }
    if (typeof obj.enc !== 'string' || !canSeal()) return null
    return safeStorage.decryptString(Buffer.from(obj.enc, 'base64'))
  } catch { return null }
}

function writeOwnerFile(file: string, data: string): void {
  writeFileSync(file, data, { mode: 0o600 })
  try { chmodSync(file, 0o600) } catch { /* best effort */ }
}

function readRecords(): MemoryGrantRecord[] {
  try {
    if (!existsSync(storeFile())) return []
    const raw = readFileSync(storeFile(), 'utf8')
    const clear = unseal(raw)
    if (clear === null) return []
    const parsed = JSON.parse(clear) as { entries?: MemoryGrantRecord[] }
    return Array.isArray(parsed.entries) ? parsed.entries.filter((e) => e && typeof e.token === 'string' && typeof e.agentPath === 'string') : []
  } catch { return [] }
}

function readIndex(): IndexEntry[] {
  try {
    if (!existsSync(storeFile())) return []
    const raw = readFileSync(storeFile(), 'utf8')
    if (unseal(raw) !== null) return []
    const parsed = JSON.parse(raw) as { index?: IndexEntry[] }
    return Array.isArray(parsed.index) ? parsed.index.filter((e) => e && typeof e.agentPath === 'string' && typeof e.issuer === 'string') : []
  } catch { return [] }
}

function persist(): void {
  const entries = [...memory.values()]
  if (!entries.length) {
    try { if (existsSync(storeFile())) unlinkSync(storeFile()) } catch { /* already gone */ }
    return
  }
  const sealed = seal(JSON.stringify({ entries }))
  if (sealed) {
    writeOwnerFile(storeFile(), sealed)
    return
  }
  // No keychain: the file holds the issuer and the agent name, never the bearer.
  const index: IndexEntry[] = entries.map((e) => ({
    agentPath: e.agentPath,
    issuer: e.issuer,
    agentId: e.agentId,
    agentName: e.agentName,
    mcpUrl: e.mcpUrl
  }))
  writeOwnerFile(storeFile(), JSON.stringify({ index }))
}

function hydrate(): void {
  if (memory.size) return
  for (const rec of readRecords()) memory.set(pathKey(rec.agentPath), { ...rec, agentPath: pathKey(rec.agentPath) })
  if (memory.size) return
  for (const ix of readIndex()) {
    memory.set(pathKey(ix.agentPath), {
      agentPath: pathKey(ix.agentPath),
      issuer: ix.issuer,
      token: '',
      agentId: ix.agentId || '',
      agentName: ix.agentName || '',
      mcpUrl: ix.mcpUrl || ''
    })
  }
}

export function rememberMemoryGrant(rec: MemoryGrantRecord): void {
  hydrate()
  const key = pathKey(rec.agentPath)
  memory.set(key, { ...rec, agentPath: key })
  persist()
}

/** The OAuth grant for this workspace, if Connect minted one. Does not forget it. */
export function peekMemoryGrant(agentPath: string): MemoryGrantRecord | null {
  hydrate()
  return memory.get(pathKey(agentPath)) ?? null
}

/** Whether the on-disk grant file contains this exact secret (it must not, without a keychain). */
export function memoryStoreLeaks(secret: string): boolean {
  try {
    if (!secret || !existsSync(storeFile())) return false
    return readFileSync(storeFile(), 'utf8').includes(secret)
  } catch { return false }
}

export function forgetMemoryGrant(agentPath: string): void {
  hydrate()
  memory.delete(pathKey(agentPath))
  persist()
}

function bearerInWorkspace(agentPath: string): string | null {
  try {
    const text = readFileSync(join(agentPath, '.mcp.json'), 'utf8')
    const parsed = parseMcpText(text)
    if (!parsed.ok) return null
    const entry = serversOf(parsed.root)[MEMORY_SERVER]
    if (!entry || typeof entry !== 'object') return null
    return entryKey(entry as Record<string, unknown>)
  } catch { return null }
}

function ensureGitignored(dir: string): void {
  try {
    const gi = join(dir, '.gitignore')
    let cur = ''
    try { cur = readFileSync(gi, 'utf8') } catch { /* none yet */ }
    const have = new Set(cur.split(/\r?\n/).map((l) => l.trim()))
    if (have.has('.mcp.json')) return
    appendFileSync(gi, (cur && !cur.endsWith('\n') ? '\n' : '') + '.mcp.json\n')
  } catch { /* best effort */ }
}

function tightenMcpFile(agentPath: string): void {
  const file = join(agentPath, '.mcp.json')
  try { if (existsSync(file)) chmodSync(file, 0o600) } catch { /* best effort */ }
}

/** Keep a memory MCP URL only when it is the issuer the user signed in to. */
export function pickMemoryUrl(grantUrl: string | undefined, catalogUrl: string | undefined, issuer: string): string {
  const origin = issuerOrigin(issuer)
  const candidates = [grantUrl, catalogUrl, origin ? `${origin}/api/mcp` : '']
  for (const c of candidates) {
    if (!c || !origin) continue
    try {
      const u = new URL(c)
      if (u.username || u.password) continue
      if (u.origin !== origin) continue
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))) continue
      return u.toString()
    } catch { /* skip */ }
  }
  return origin ? `${origin}/api/mcp` : ''
}

async function catalogTarget(catalog: Catalog, issuer: string, grantUrl?: string): Promise<{ url: string; header: string }> {
  let catalogUrl: string | undefined
  let header = 'Authorization'
  try {
    const cat = await catalog()
    if ('servers' in cat) {
      const entry = cat.servers.find((s) => s.id === MEMORY_SERVER)
      if (typeof entry?.server?.url === 'string') catalogUrl = entry.server.url
      const h = entry?.auth?.header?.trim()
      if (h) header = h
    }
  } catch { /* the public path is enough */ }
  return { url: pickMemoryUrl(grantUrl, catalogUrl, issuer), header }
}

export async function connectSyntheticMem(opts: {
  issuer: string
  agentPath: string
  deviceName: string
  openBrowser: (url: string) => void | Promise<void>
  mcpApply: McpApply
  mcpCatalog: Catalog
  fetchImpl?: typeof fetch
}): Promise<{ ok: true; agentName: string } | { error: string }> {
  const agentPath = pathKey(String(opts.agentPath ?? '').trim())
  if (!agentPath) return { error: 'No workspace path.' }
  const origin = issuerOrigin(opts.issuer)
  if (!origin) return { error: 'Server URL must use https:// (http is only allowed for localhost).' }
  // A tracked .mcp.json would put the bearer in git. Refuse before minting a key.
  if (isTrackedByGit(agentPath, '.mcp.json') !== false) {
    return { error: '.mcp.json is tracked by git here. Add it to .gitignore before connecting SyntheticMem — the memory key cannot go in a tracked file.' }
  }
  const grant = await runDesktopOAuth({
    issuer: origin,
    scope: 'memory',
    deviceName: opts.deviceName,
    openBrowser: opts.openBrowser,
    fetchImpl: opts.fetchImpl
  })
  if ('error' in grant) return grant
  if (grant.scope !== 'memory') return { error: 'SyntheticMem did not return a memory connection.' }
  const mem: MemoryGrant = grant
  const target = await catalogTarget(opts.mcpCatalog, origin, mem.mcp_url)
  if (!target.url) return { error: 'SyntheticMem did not return a memory server URL this app will use.' }
  ensureGitignored(agentPath)
  const applied = await opts.mcpApply({
    path: agentPath,
    op: 'add',
    name: MEMORY_SERVER,
    server: { type: 'http', url: target.url, headers: { [target.header]: `Bearer ${mem.access_token}` } }
  })
  if (!applied.ok) {
    await revokeOAuthToken(origin, mem.access_token, opts.fetchImpl).catch(() => undefined)
    return { error: applied.error || 'Failed to enable SyntheticMem.' }
  }
  tightenMcpFile(agentPath)
  rememberMemoryGrant({
    agentPath,
    issuer: origin,
    token: mem.access_token,
    agentId: mem.agent?.id ?? '',
    agentName: mem.agent?.name ?? '',
    mcpUrl: target.url
  })
  return { ok: true, agentName: mem.agent?.name ?? '' }
}

export async function removeSyntheticMem(
  agentPathRaw: string,
  mcpApply: McpApply,
  fetchImpl?: typeof fetch
): Promise<{ ok: true; warning?: string } | { error: string }> {
  const agentPath = pathKey(String(agentPathRaw ?? '').trim())
  if (!agentPath) return { error: 'No workspace path.' }
  const stored = peekMemoryGrant(agentPath)
  let warning: string | undefined
  if (stored) {
    const token = stored.token || bearerInWorkspace(agentPath) || ''
    if (token && stored.issuer) {
      const rev = await revokeOAuthToken(stored.issuer, token, fetchImpl)
      if ('error' in rev) warning = `Removed here, but the server did not confirm the key was revoked (${rev.error}).`
    }
  }
  const applied = await mcpApply({ path: agentPath, op: 'remove', name: MEMORY_SERVER })
  if (!applied.ok) return { error: applied.error || 'Failed to remove SyntheticMem.' }
  if (stored) forgetMemoryGrant(agentPath)
  return warning ? { ok: true, warning } : { ok: true }
}
