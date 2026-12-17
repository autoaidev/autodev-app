/**
 * sessionWake — the user's own switch: may office messages start turns in the Claude
 * session that runs a character here? Off unless the user turns it on, for one character
 * at a time; nothing else in the app ever does. The office can't turn it on, only forbid
 * it. Two homes, depending on how the session reaches the office (the contract is
 * autodev-cli core/localConsent.ts + pixel-office OfficeMcpWait):
 *
 *   autodev mcp-operate   `~/.autodev/consent.json`, by the folder's real path. Off counts
 *                         within seconds; on when the bridge next starts.
 *   plain http            the header `X-Autodev-Wake: on:<time>` on the office entry in
 *                         Claude's LOCAL scope (`~/.claude.json`, private to this user),
 *                         never in .mcp.json, which others can change. Claude reads it
 *                         when the server connects.
 *
 * Claude 2.1.351, tried: a local-scope entry REPLACES the .mcp.json entry of the same name
 * (one connection; headers are not merged) and /mcp → Reconnect picks up the change. So
 * the local entry is a copy of the whole entry, under the same name. Claude keeps local
 * scope per repository: all its sub-folders and worktrees share it.
 */
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import * as nodePath from 'path'
import { editJson, entryKey, findServerByKey, isOperateEntryFor, keyHash, parseMcpText, serversOf, type McpServers } from './mcpJsonEdit'

export const WAKE_HEADER = 'X-Autodev-Wake'
const isWake = (name: string): boolean => name.trim().toLowerCase() === WAKE_HEADER.toLowerCase()

export type WakeVia = 'operate' | 'http'
export interface WakeLocal {
  /** How the session reaches the office, and the server's name in its /mcp list. */
  via: WakeVia
  server: string
  /** When it was turned on here; absent = off. */
  since?: string
  /** The switch can't be used, and why. */
  blocked?: 'subfolder' | 'project-unknown' | 'old-cli' | 'shared-file' | 'name-taken'
  /** On, but Claude's copy of the entry holds an old office key: turn it on again. */
  stale?: boolean
  /** It counts for every Claude session in this repository. */
  repo?: boolean
}

const read = (f: string): string | null => { try { return readFileSync(f, 'utf8') } catch { return null } }
const real = (p: string): string => { try { return realpathSync.native(p) } catch { return nodePath.resolve(p) } }
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})
const validTime = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v))

/** Replace a private file in the user's home: unreadable by others, never half-written,
 *  and only if nobody wrote it since `before` was read. */
function replacePrivate(file: string, before: string | null, text: string): boolean {
  const target = existsSync(file) ? real(file) : file
  mkdirSync(nodePath.dirname(target), { recursive: true, mode: 0o700 })
  const tmp = `${target}.autodev-${process.pid}.tmp`
  try { unlinkSync(tmp) } catch { /* none left behind */ }
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' })
    if (read(target) !== before) return false
    renameSync(tmp, target)
    return true
  } finally { try { unlinkSync(tmp) } catch { /* renamed */ } }
}

// ── mcp-operate: ~/.autodev/consent.json ─────────────────────────────────────

const consentFile = (): string => nodePath.join(homedir(), '.autodev', 'consent.json')
const consentKey = (dir: string): string => (process.platform === 'win32' ? real(dir).toLowerCase() : real(dir))

export function consentSince(dir: string): string | undefined {
  const p = parseMcpText(read(consentFile()))
  const v = p.ok ? obj(obj(p.root.folders)[consentKey(dir)]).sessionWake : undefined
  return validTime(v) ? v : undefined
}

export function setConsent(dir: string, since: string | null): void {
  const file = consentFile()
  for (let i = 0; i < 5; i++) {
    const before = read(file)
    const p = parseMcpText(before)
    if (!p.ok) throw new Error(`${file} isn’t valid JSON. Fix or delete it, then try again.`)
    const folders = { ...obj(p.root.folders) }
    const k = consentKey(dir)
    const { sessionWake: was, ...rest } = obj(folders[k])
    if (since === null && was === undefined) return
    const entry = since === null ? rest : { ...rest, sessionWake: since }
    if (Object.keys(entry).length) folders[k] = entry; else delete folders[k]
    if (replacePrivate(file, before, JSON.stringify({ ...p.root, folders }, null, 2) + '\n')) return
  }
  throw new Error(`${file} keeps changing. Try again.`)
}

// ── http: Claude's local scope ───────────────────────────────────────────────

export const claudeConfigFile = (): string => nodePath.join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json')

/** The folder Claude files local scope under: the repository for anything inside one
 *  (shared by its worktrees), else the folder itself. null = can't be told. */
export function claudeProjectOf(dir: string): string | null {
  const here = real(dir)
  let up = here
  while (!existsSync(nodePath.join(up, '.git'))) { const p = nodePath.dirname(up); if (p === up) return here; up = p }
  try {
    const [common, top] = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], { cwd: here, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\r?\n/)
    if (nodePath.basename(common) === '.git') return real(nodePath.dirname(common))
    return /[\\/]\.git[\\/]modules[\\/]/.test(common) && top ? real(top) : null // a submodule is its own project
  } catch { return null }
}

/** Claude writes Windows paths with forward slashes. An existing spelling wins. */
function projectKey(projects: Record<string, unknown>, project: string): string {
  if (process.platform !== 'win32') return project
  const same = (k: string): string => k.replace(/\\/g, '/').toLowerCase()
  const want = project.replace(/\\/g, '/')
  return Object.prototype.hasOwnProperty.call(projects, want) ? want : Object.keys(projects).find((k) => same(k) === same(want)) ?? want
}

function localServers(root: Record<string, unknown>, project: string): McpServers {
  return serversOf(obj(obj(root.projects)[projectKey(obj(root.projects), project)]))
}

/** Change Claude's config the way Claude does: under its lock, from a fresh read, only the
 *  text that changes. `edit` returns null for "nothing to do". */
function editClaudeConfig(edit: (text: string, root: Record<string, unknown>) => string | null, waitMs = 2000): void {
  const file = claudeConfigFile()
  const lock = `${existsSync(file) ? real(file) : file}.lock`
  const until = Date.now() + waitMs
  for (;;) {
    try { mkdirSync(lock); break } catch (e) {
      if ((e as { code?: string }).code !== 'EEXIST') throw e
      // Held for moments only; one this old was left behind (Claude judges it the same way).
      try { if (Date.now() - statSync(lock).mtimeMs > 10_000) { rmdirSync(lock); continue } } catch { continue }
      if (Date.now() > until) throw new Error('Claude is busy with its settings file. Try again.')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
  try {
    for (let i = 0; i < 5; i++) {
      const before = read(file)
      const p = parseMcpText(before)
      if (!p.ok || (before === null && existsSync(file))) throw new Error(`${file} can’t be read as JSON, so nothing was changed.`)
      const out = edit(before?.trim() ? before : '{}\n', p.root)
      if (out === null) return
      if (!parseMcpText(out).ok) throw new Error(`${file} couldn’t be changed safely, so nothing was changed.`)
      if (replacePrivate(file, before, out)) return
    }
    throw new Error(`${file} keeps changing. Try again.`)
  } finally { try { rmdirSync(lock) } catch { /* gone */ } }
}

const headersOf = (e: Record<string, unknown> | undefined): Record<string, unknown> => obj(e?.headers)
function wakeOf(e: Record<string, unknown> | undefined): string | undefined {
  const v = Object.entries(headersOf(e)).find(([k]) => isWake(k))?.[1]
  const m = typeof v === 'string' ? /^\s*on(?::\s*(\S+))?\s*$/i.exec(v) : null
  return m ? m[1] ?? 'on' : undefined
}
function withWake(e: Record<string, unknown>, value: string | null): Record<string, unknown> {
  const headers = Object.fromEntries(Object.entries(headersOf(e)).filter(([k]) => !isWake(k)))
  return { ...e, headers: value === null ? headers : { ...headers, [WAKE_HEADER]: value } }
}

// ── both ─────────────────────────────────────────────────────────────────────

interface Found { via: WakeVia; server: string; entry: Record<string, unknown>; local: boolean }

/** The entry the character's session connects through. Local scope comes first, as in Claude. */
function connectionOf(dir: string, key: string, local: McpServers, knownServer?: string): Found | null {
  const shared = parseMcpText(read(nodePath.join(dir, '.mcp.json')))
  const inFile = shared.ok ? serversOf(shared.root) : {}
  for (const [servers, isLocal] of [[local, true], [inFile, false]] as const) {
    const server = findServerByKey(servers, key)
    if (server && typeof servers[server].url === 'string') return { via: 'http', server, entry: servers[server], local: isLocal }
    if (server) return { via: 'operate', server, entry: servers[server], local: isLocal }
  }
  const keyless = Object.keys(inFile).filter((n) => isOperateEntryFor(inFile[n], dir))
  const server = keyless.includes(knownServer ?? '') ? knownServer as string : keyless[0]
  return server ? { via: 'operate', server, entry: inFile[server], local: false } : null
}

function claudeRoot(): Record<string, unknown> { const p = parseMcpText(read(claudeConfigFile())); return p.ok ? p.root : {} }

export interface WakeDeps {
  dir: string
  key: string
  knownServer?: string
  /** The server whose local copy AutoDev made here before. */
  copy?: string
  /** The CLI behind mcp-operate knows the switch. Asked only when it matters. */
  cliKnows: () => Promise<boolean>
}

/** null = the character has no connection of its own here. */
export async function wakeLocal(d: WakeDeps): Promise<WakeLocal | null> {
  const project = claudeProjectOf(d.dir)
  const local = project ? localServers(claudeRoot(), project) : {}
  const c = connectionOf(d.dir, d.key, local, d.knownServer)
  if (!c) return null
  if (c.via === 'operate') {
    const since = consentSince(d.dir)
    return { via: 'operate', server: c.server, ...(since ? { since } : {}), ...(await d.cliKnows() ? {} : { blocked: 'old-cli' as const }) }
  }
  const base = { via: 'http' as const, server: c.server }
  // Our copy covers the folder's entry with a key that isn't the character's any more.
  const covered = !c.local && d.copy === c.server && local[c.server] ? wakeOf(local[c.server]) : undefined
  if (covered) return { ...base, since: covered, stale: true }
  const since = wakeOf(c.entry)
  if (!c.local && since) return { ...base, since, blocked: 'shared-file' }
  if (!project) return { ...base, blocked: 'project-unknown' }
  const repo = project !== real(d.dir) || existsSync(nodePath.join(project, '.git')) ? { repo: true } : {}
  if (c.local) return { ...base, ...repo, ...(since ? { since } : {}) }
  // In a part of a repository the copy would connect every session of the rest as well.
  if (project !== real(d.dir)) return { ...base, blocked: 'subfolder' }
  return { ...base, ...repo, ...(local[c.server] && d.copy !== c.server ? { blocked: 'name-taken' as const } : {}) }
}

/**
 * Set the switch. Only ever called for the user's own click on it. `record` is told about
 * a copy of the entry before it is written.
 * Returns the local copy AutoDev now has there (to take away again), if any.
 */
export async function setWake(d: WakeDeps, on: boolean, record: (copy: string) => void = () => {}, now = new Date()): Promise<{ copy?: string }> {
  const state = await wakeLocal(d)
  if (!state) throw new Error('This character has no office connection of its own in this folder.')
  if (state.blocked && (on || state.blocked === 'shared-file')) throw new Error('The switch can’t be used here.')
  if (state.via === 'operate') { setConsent(d.dir, on ? now.toISOString() : null); return d.copy ? { copy: d.copy } : {} }
  if (!on) { dropWakeEntry(d.dir, { server: state.server, copy: d.copy }); return {} }
  const project = claudeProjectOf(d.dir) as string
  let copy = d.copy
  editClaudeConfig((text, root) => {
    const local = localServers(root, project)
    const c = connectionOf(d.dir, d.key, local, d.knownServer)
    if (!c || c.via !== 'http') throw new Error('Its office connection changed meanwhile, so nothing was changed.')
    if (!c.local && copy !== c.server) record(copy = c.server)
    return editJson(text, ['projects', projectKey(obj(root.projects), project), 'mcpServers', c.server], withWake(c.entry, `on:${now.toISOString()}`))
  })
  return copy ? { copy } : {}
}

/** Off for http: our copy goes, so the folder's own entry counts again; a local entry of
 *  the user's only loses the header. */
function dropWakeEntry(dir: string, o: { server: string; copy?: string }): void {
  const project = claudeProjectOf(dir)
  if (!project || !existsSync(claudeConfigFile())) return
  editClaudeConfig((text, root) => {
    const e = localServers(root, project)[o.server]
    if (!e || (o.copy !== o.server && !Object.keys(headersOf(e)).some(isWake))) return null
    return editJson(text, ['projects', projectKey(obj(root.projects), project), 'mcpServers', o.server], o.copy === o.server ? undefined : withWake(e, null))
  })
}

/**
 * The character's connection here ends or changes (another type, another folder, detached,
 * signed out): what was allowed for it doesn't carry over. Also takes the key out of the
 * copy AutoDev made. Returns whether it was on.
 */
export function forgetWake(dir: string, e: { mcpServer?: string; wakeCopy?: string; keyHash?: string }): boolean {
  const consent = consentSince(dir) !== undefined
  setConsent(dir, null)
  const project = claudeProjectOf(dir)
  const local = project ? localServers(claudeRoot(), project) : {}
  const mine = (s?: string): boolean => !!s && !!local[s] && (s === e.wakeCopy || (!!e.keyHash && keyHash(entryKey(local[s]) ?? '') === e.keyHash))
  const server = [e.wakeCopy, e.mcpServer, ...Object.keys(local)].find(mine)
  if (!server) return consent
  const on = wakeOf(local[server]) !== undefined
  dropWakeEntry(dir, { server, copy: e.wakeCopy })
  return consent || on
}

/** Does the folder's Claude session act without asking? By its own last record, else by
 *  the settings a new one would start with. */
export function startsBypassing(dir: string, home = homedir()): boolean {
  const cfg = process.env.CLAUDE_CONFIG_DIR || nodePath.join(home, '.claude')
  // (the most specific file that says something wins)
  for (const f of [nodePath.join(dir, '.claude', 'settings.local.json'), nodePath.join(dir, '.claude', 'settings.json'), nodePath.join(cfg, 'settings.json')]) {
    const p = parseMcpText(read(f))
    const mode = p.ok ? obj(p.root.permissions).defaultMode : undefined
    if (typeof mode === 'string') return mode === 'bypassPermissions'
  }
  return false
}

// ── a session adopted by mistake (CLI 1.9.0 / 1.9.1) ─────────────────────────

/** When a runner's session began, as far as its own store says. */
export function sessionBegan(dir: string, providerId: string, id: string, now = Date.now()): number | undefined {
  if (providerId.startsWith('grok')) {
    const base = nodePath.join(process.env.GROK_HOME || nodePath.join(homedir(), '.grok'), 'sessions')
    for (const cwd of new Set([nodePath.resolve(dir), real(dir)])) {
      const p = parseMcpText(read(nodePath.join(base, encodeURIComponent(cwd), id, 'summary.json')))
      const t = p.ok ? Date.parse(String(p.root.created_at ?? '')) : NaN
      if (!Number.isNaN(t)) return t
    }
    return undefined
  }
  // OpenCode's ids count down from the time: the low 36 bits of the milliseconds, inverted.
  const hex = /^ses_([0-9a-f]{12})/.exec(id)?.[1]
  if (providerId !== 'opencode-cli' || !hex) return undefined
  const span = 2 ** 36
  const low = Number((~BigInt(`0x${hex}`) & 0xffffffffffffn) / 4096n)
  const t = Math.floor(now / span) * span + low
  return t > now + 86_400_000 ? t - span : t
}

/**
 * A loop in an attached folder may still have the USER's conversation stored as its own:
 * CLI 1.9.0 and 1.9.1 took the folder's newest one. Such a session is older than the
 * attachment; drop it, so the loop starts its own. Returns the runners it was dropped for.
 */
export function dropAdoptedSessions(dir: string, attachedAt: string | undefined, now = Date.now()): string[] {
  const file = nodePath.join(dir, '.autodev', 'session-state.json')
  const p = parseMcpText(read(file))
  const since = Date.parse(attachedAt ?? '')
  if (!p.ok || !Object.keys(p.root).length || Number.isNaN(since)) return []
  // attachedAt moved with every save of the folder's settings until now. The loop's first
  // stored session made this file, minutes after that session began at most.
  let born = Infinity
  try { born = statSync(file).birthtimeMs || Infinity } catch { /* unknown */ }
  const limit = Math.min(since, born - 120_000)
  const gone = Object.entries(p.root).filter(([k, id]) => {
    if (typeof id !== 'string' || !(k.startsWith('grok-') || k === 'opencode-cli') || k.endsWith('-cleared-at')) return false
    const t = sessionBegan(dir, k, id, now)
    return t !== undefined && t < limit
  }).map(([k]) => k)
  if (gone.length) writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(p.root).filter(([k]) => !gone.includes(k))), null, 2))
  return gone
}

