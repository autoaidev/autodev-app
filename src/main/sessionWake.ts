/**
 * sessionWake — the user's own switch: may office messages start turns in the Claude
 * session that runs a character here? On by default for a session the user connects here:
 * the connect dialog shows it ticked with what it means, and confirming that dialog is what
 * turns it on. A "no" is remembered (`false` in consent.json) and nothing but the user's own
 * click turns it on again. A character connected before this was the default is asked about
 * once, never switched silently. The office can't turn it on, only forbid it. Two homes, depending on how the session reaches the office (the contract is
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
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'fs'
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
  /** Whether it is on couldn't be read; says why. Never shown as off. */
  broken?: string
  /** It counts for every Claude session in this repository. */
  repo?: boolean
}

const read = (f: string): string | null => { try { return readFileSync(f, 'utf8') } catch { return null } }
/** null = there is no such file. Any other trouble is an error, never "nothing there". */
function mustRead(f: string): string | null {
  try { return readFileSync(f, 'utf8') } catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') return null
    throw new Error(`${f} can’t be read (${(e as { code?: string }).code ?? String(e)}).`)
  }
}
function mustParse(f: string): Record<string, unknown> {
  const p = parseMcpText(mustRead(f))
  if (!p.ok) throw new Error(`${f} isn’t valid JSON. Fix it, then try again.`)
  return p.root
}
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
    if (mustRead(target) !== before) return false
    renameSync(tmp, target)
    return true
  } finally { try { unlinkSync(tmp) } catch { /* renamed */ } }
}

// ── mcp-operate: ~/.autodev/consent.json ─────────────────────────────────────

const consentFile = (): string => nodePath.join(homedir(), '.autodev', 'consent.json')
const consentKey = (dir: string): string => (process.platform === 'win32' ? real(dir).toLowerCase() : real(dir))

export function consentSince(dir: string): string | undefined {
  const v = obj(obj(mustParse(consentFile()).folders)[consentKey(dir)]).sessionWake
  return validTime(v) ? v : undefined
}

/** What the user decided for this folder, whichever way its session connects. */
export function wakeDecision(dir: string): 'on' | 'off' | 'never' {
  if (wakeHere(dir)) return 'on'
  return obj(obj(mustParse(consentFile()).folders)[consentKey(dir)]).sessionWake === false ? 'off' : 'never'
}

/** @param since when it was turned on; false = the user's no, which is remembered; null =
 *  it no longer applies here (moved, signed out); a remembered no stays unless `forgetNo` */
export function setConsent(dir: string, since: string | false | null, forgetNo = false): void {
  const file = consentFile()
  for (let i = 0; i < 5; i++) {
    const before = mustRead(file)
    const root = mustParse(file)
    const folders = { ...obj(root.folders) }
    const k = consentKey(dir)
    const { sessionWake: was, ...rest } = obj(folders[k])
    if (since === null && (was === undefined || (was === false && !forgetNo))) return
    const entry = since === null ? rest : { ...rest, sessionWake: since }
    if (Object.keys(entry).length) folders[k] = entry; else delete folders[k]
    if (replacePrivate(file, before, JSON.stringify({ ...root, folders }, null, 2) + '\n')) return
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
      const before = mustRead(file)
      const p = parseMcpText(before)
      if (!p.ok) throw new Error(`${file} can’t be read as JSON, so nothing was changed.`)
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

const claudeRoot = (): Record<string, unknown> => mustParse(claudeConfigFile())

// ── what was turned on here: ~/.autodev/wake.json ────────────────────────────
// Its own file, not the character's folder entry: that one is forgotten when the character
// leaves, and this must be known until the switch really is off.

interface WakeRecord {
  /** The character's folder (real path). */
  path: string
  /** http: where in Claude's config, and the office keys (hashes) AutoDev put there. */
  project?: string
  server?: string
  keyHashes?: string[]
  /** AutoDev made that entry (a copy); else it only added the header to the user's own. */
  ours?: boolean
  /** The entry as AutoDev wrote it, without the header (hash). */
  made?: string
  /** To be turned off; tried again at every start until it is. */
  off?: boolean
}
const recordFile = (): string => nodePath.join(homedir(), '.autodev', 'wake.json')
const records = (): WakeRecord[] => { const l = mustParse(recordFile()).on; return Array.isArray(l) ? l.filter((r): r is WakeRecord => typeof obj(r).path === 'string') : [] }
function saveRecord(dir: string, change: (r: WakeRecord | undefined) => WakeRecord | null): void {
  const file = recordFile(), path = consentKey(dir)
  for (let i = 0; i < 5; i++) {
    const before = mustRead(file)
    const list = records()
    const next = change(list.find((r) => r.path === path))
    const on = [...list.filter((r) => r.path !== path), ...(next ? [next] : [])]
    if (JSON.stringify(on) === JSON.stringify(list)) return
    if (replacePrivate(file, before, JSON.stringify({ on }, null, 2) + '\n')) return
  }
  throw new Error(`${file} keeps changing. Try again.`)
}
const recordOf = (dir: string): WakeRecord | undefined => records().find((r) => r.path === consentKey(dir))

const bodyOf = (e: Record<string, unknown>): string => keyHash(JSON.stringify(withWake(e, null)))
const hasKey = (e: Record<string, unknown> | undefined, hashes: readonly string[]): boolean => { const k = e && entryKey(e); return !!k && hashes.includes(keyHash(k)) }
/** AutoDev's copy, as far as its key tells. An entry the user made is never taken for one. */
const isCopy = (e: Record<string, unknown> | undefined, r: WakeRecord | undefined): boolean => !!r?.ours && hasKey(e, r.keyHashes ?? [])

/** Claude's local-scope entries that carry this character's switch or copy here. */
function switchedEntries(dir: string, hashes: readonly string[]): Array<{ project: string; server: string; entry: Record<string, unknown>; record?: WakeRecord }> {
  const rec = recordOf(dir)
  if (mustRead(claudeConfigFile()) === null) return []
  const root = claudeRoot()
  const out = new Map<string, { project: string; server: string; entry: Record<string, unknown>; record?: WakeRecord }>()
  const add = (project: string | null | undefined, server: string, entry: Record<string, unknown> | undefined): void => {
    if (!project || !entry) return
    const mine = rec?.project === project && rec.server === server
    // The copy counts without its header, too: it holds the key.
    if (hasKey(entry, [...hashes, ...(rec?.keyHashes ?? [])]) && (wakeOf(entry) !== undefined || (mine && isCopy(entry, rec)))) out.set(`${project}\0${server}`, { project, server, entry, ...(mine ? { record: rec } : {}) })
  }
  if (rec?.project && rec.server) add(rec.project, rec.server, localServers(root, rec.project)[rec.server])
  const project = claudeProjectOf(dir)
  if (project) for (const [s, e] of Object.entries(localServers(root, project))) add(project, s, e)
  return [...out.values()]
}

/** Is it on here? Read from this computer alone: no login and no office needed. */
export function wakeHere(dir: string, o: { keyHash?: string; server?: string } = {}): WakeLocal | null {
  try {
    const consent = consentSince(dir)
    const e = switchedEntries(dir, o.keyHash ? [o.keyHash] : []).find((x) => wakeOf(x.entry) !== undefined)
    if (e) return { via: 'http', server: e.server, since: wakeOf(e.entry) }
    return consent ? { via: 'operate', server: o.server ?? '', since: consent } : null
  } catch (e) { return { via: 'http', server: o.server ?? '', since: 'unknown', broken: String((e as Error)?.message ?? e) } }
}

export interface WakeDeps {
  dir: string
  key: string
  knownServer?: string
  /** The CLI behind mcp-operate knows the switch. Asked only when it matters. */
  cliKnows: () => Promise<boolean>
  /** Asked right before anything is written: still signed in, still this character here? */
  still?: () => boolean
}

/** The switch as it is and as it could be set. null = no connection of its own here. */
export async function wakeLocal(d: WakeDeps): Promise<WakeLocal | null> {
  try {
    const project = claudeProjectOf(d.dir)
    const local = project ? localServers(claudeRoot(), project) : {}
    const rec = recordOf(d.dir)
    const c = connectionOf(d.dir, d.key, local, d.knownServer)
    if (!c) return wakeHere(d.dir, { keyHash: keyHash(d.key), server: d.knownServer })
    if (c.via === 'operate') {
      const since = consentSince(d.dir)
      return { via: 'operate', server: c.server, ...(since ? { since } : {}), ...(await d.cliKnows() ? {} : { blocked: 'old-cli' as const }) }
    }
    const base = { via: 'http' as const, server: c.server }
    const there = c.local ? undefined : local[c.server]
    // Our copy covers the folder's entry with a key that isn't the character's any more.
    const covered = isCopy(there, rec) ? wakeOf(there) : undefined
    if (covered) return { ...base, since: covered, stale: true }
    const since = wakeOf(c.entry)
    if (!c.local && since) return { ...base, since, blocked: 'shared-file' }
    if (!project) return { ...base, blocked: 'project-unknown' }
    const repo = project !== real(d.dir) || existsSync(nodePath.join(project, '.git')) ? { repo: true } : {}
    if (c.local) return { ...base, ...repo, ...(since ? { since } : {}) }
    // In a part of a repository the copy would connect every session of the rest as well.
    if (project !== real(d.dir)) return { ...base, blocked: 'subfolder' }
    return { ...base, ...repo, ...(there && !isCopy(there, rec) ? { blocked: 'name-taken' as const } : {}) }
  } catch (e) { return { via: 'http', server: d.knownServer ?? '', since: 'unknown', broken: String((e as Error)?.message ?? e) } }
}

/** The user's no: off now, and not turned on again by a later connect. */
export function refuse(dir: string, o: { keyHash?: string } = {}): void { turnOff(dir, o); setConsent(dir, false) }

/** Drop a pending "turn this off" retry. The user's yes must not be undone at the next start. */
export function clearPendingTurnOff(dir: string): void {
  saveRecord(dir, (r) => (r?.off ? { ...r, off: undefined } : r ?? null))
}

/**
 * What connecting a session does to the wake switch in `consent.json`.
 * `true` is the ticked box in the connect dialog (the user's own click — it may
 * turn a previous no back on). `false` is an untick and is remembered. Omitted:
 * nothing is written, so a stored `false` stays a no. Already on is left as it is.
 * Returns what it is now.
 */
export function applyConnectConsent(dir: string, wake: boolean | undefined, hash?: string): 'on' | 'off' | 'left' {
  if (typeof wake !== 'boolean') return 'left'
  if (!wake) { refuse(dir, hash ? { keyHash: hash } : {}); return 'off' }
  // A consent file that does not parse is not "already on". Say so instead of
  // leaving the tick looking successful.
  const here = wakeHere(dir)
  if (here?.broken) throw new Error(here.broken)
  // turnOn clears this; a connect that only writes consent.json must too, or
  // retryTurnOff undoes the new tick at the next start.
  clearPendingTurnOff(dir)
  if (here) return 'on'
  setConsent(dir, new Date().toISOString())
  return 'on'
}

/** Turn it on (anew). Only ever called for the user's own, confirmed click. */
export async function turnOn(d: WakeDeps, now = new Date()): Promise<void> {
  const state = await wakeLocal(d)
  if (!state) throw new Error('This character has no office connection of its own in this folder.')
  if (state.broken) throw new Error(state.broken)
  if (state.blocked) throw new Error('The switch can’t be used here.')
  // Nothing waits from here to the write, so a sign-out or a move can't slip in between.
  if (d.still && !d.still()) throw new Error('You signed out or moved the character meanwhile, so it stays off.')
  const path = consentKey(d.dir)
  if (state.via === 'operate') {
    saveRecord(d.dir, (r) => ({ ...r, path, off: undefined }))
    setConsent(d.dir, now.toISOString())
    return
  }
  const project = claudeProjectOf(d.dir) as string
  const hash = keyHash(d.key)
  editClaudeConfig((text, root) => {
    const local = localServers(root, project)
    const c = connectionOf(d.dir, d.key, local, d.knownServer)
    if (!c || c.via !== 'http') throw new Error('Its office connection changed meanwhile, so nothing was changed.')
    const before = recordOf(d.dir)
    if (!c.local && local[c.server] && !isCopy(local[c.server], before)) throw new Error(`Claude already has another server called “${c.server}” there.`)
    // On record before it is written: the copy holds the key.
    saveRecord(d.dir, (r) => ({ path, project, server: c.server, keyHashes: [...new Set([...(r?.keyHashes ?? []), hash])], ours: !c.local || isCopy(c.entry, r), made: bodyOf(c.entry) }))
    return editJson(text, ['projects', projectKey(obj(root.projects), project), 'mcpServers', c.server], withWake(c.entry, `on:${now.toISOString()}`))
  })
  setConsent(d.dir, null, true) // an earlier no is history
}

/**
 * Turn it off: both forms, from this computer alone. Throws when anything of it may be
 * left; then it stays on record as "to be turned off" and is tried again at every start.
 * Returns whether it was on.
 */
export function turnOff(dir: string, o: { keyHash?: string } = {}): boolean {
  const hashes = o.keyHash ? [o.keyHash] : []
  let was = false
  const left: string[] = []
  const attempt = (f: () => void): void => { try { f() } catch (e) { left.push(String((e as Error)?.message ?? e)) } }
  attempt(() => { was = consentSince(dir) !== undefined; setConsent(dir, null); if (consentSince(dir)) throw new Error(`${consentFile()} couldn’t be changed.`) })
  attempt(() => {
    const found = switchedEntries(dir, hashes)
    if (!found.length) return
    was ||= found.some((x) => wakeOf(x.entry) !== undefined)
    for (const x of found) {
      editClaudeConfig((text, root) => {
        const e = localServers(root, x.project)[x.server]
        if (!hasKey(e, [...hashes, ...(x.record?.keyHashes ?? [])])) return null // not this character's (any more)
        // Our copy goes. One the user changed since is theirs: it only loses the header.
        const ours = isCopy(e, x.record) && bodyOf(e) === x.record?.made
        if (!ours && wakeOf(e) === undefined) return null
        return editJson(text, ['projects', projectKey(obj(root.projects), x.project), 'mcpServers', x.server], ours ? undefined : withWake(e, null))
      })
    }
    if (switchedEntries(dir, hashes).some((x) => wakeOf(x.entry) !== undefined || bodyOf(x.entry) === x.record?.made)) throw new Error(`${claudeConfigFile()} couldn’t be changed.`)
  })
  if (!left.length) { saveRecord(dir, () => null); return was }
  try { saveRecord(dir, (r) => ({ ...r, path: consentKey(dir), ...(hashes.length ? { keyHashes: [...new Set([...(r?.keyHashes ?? []), ...hashes])] } : {}), off: true })) } catch (e) { left.push(String((e as Error)?.message ?? e)) }
  throw new Error([...new Set(left)].join(' '))
}

/** What is still to be turned off: asked for before, or its character isn't there any
 *  more. Returns what went wrong, per folder. */
export function retryTurnOff(stillThere: (path: string) => boolean): Array<{ path: string; error: string }> {
  const out: Array<{ path: string; error: string }> = []
  let list: WakeRecord[]
  try { list = records() } catch (e) { return [{ path: recordFile(), error: String((e as Error)?.message ?? e) }] }
  for (const r of list) {
    if (!r.off && stillThere(r.path)) continue
    try { turnOff(r.path) } catch (e) { out.push({ path: r.path, error: String((e as Error)?.message ?? e) }) }
  }
  return out
}

/**
 * Does the session act without asking? From the conversation's last record, the command
 * line of the process in the folder, and the settings a new one starts with: any of them
 * saying so is enough. 'unknown' when none says anything.
 */
export function bypasses(dir: string, o: { transcript?: string; argv?: readonly string[][] } = {}): boolean | 'unknown' {
  const args = o.argv ?? []
  if (args.some((a) => a.some((x, i) => x === '--dangerously-skip-permissions' || /^--permission-mode=bypassPermissions$/i.test(x) || (x === '--permission-mode' && /^bypassPermissions$/i.test(a[i + 1] ?? ''))))) return true
  if (o.transcript) return o.transcript === 'bypassPermissions'
  const cfg = process.env.CLAUDE_CONFIG_DIR || nodePath.join(homedir(), '.claude')
  // (the most specific file that says something wins)
  for (const f of [nodePath.join(dir, '.claude', 'settings.local.json'), nodePath.join(dir, '.claude', 'settings.json'), nodePath.join(cfg, 'settings.json')]) {
    const p = parseMcpText(read(f))
    const mode = p.ok ? obj(p.root.permissions).defaultMode : undefined
    if (typeof mode === 'string') return mode === 'bypassPermissions'
  }
  return 'unknown'
}

// ── a session adopted by mistake (CLI 1.9.0 / 1.9.1) ─────────────────────────

function grokFiles(dir: string, id: string, name: string): string[] {
  const base = nodePath.join(process.env.GROK_HOME || nodePath.join(homedir(), '.grok'), 'sessions')
  return [...new Set([nodePath.resolve(dir), real(dir)])].map((cwd) => nodePath.join(base, encodeURIComponent(cwd), id, name))
}

/** When a runner's session began, as far as its own store says. */
export function sessionBegan(dir: string, providerId: string, id: string, now = Date.now()): number | undefined {
  if (providerId.startsWith('grok')) {
    for (const f of grokFiles(dir, id, 'summary.json')) {
      const p = parseMcpText(read(f))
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
  const adir = nodePath.join(dir, '.autodev')
  const file = nodePath.join(adir, 'session-state.json')
  const p = parseMcpText(read(file))
  const since = Date.parse(attachedAt ?? '')
  if (!p.ok || !Object.keys(p.root).length || Number.isNaN(since)) return []
  // attachedAt moved with every save until now, and files get recreated. The earliest trace
  // of AutoDev in the folder bounds it: a session from before that can't be the loop's.
  let limit = since
  try {
    for (const f of ['', ...readdirSync(adir), ...(existsSync(nodePath.join(adir, 'output')) ? readdirSync(nodePath.join(adir, 'output')).map((x) => nodePath.join('output', x)) : [])]) {
      const st = statSync(nodePath.join(adir, f))
      limit = Math.min(limit, st.mtimeMs, st.birthtimeMs || Infinity)
    }
  } catch { return [] } // can't tell: keep them
  const gone = Object.entries(p.root).filter(([k, id]) => {
    if (typeof id !== 'string' || !(k.startsWith('grok-') || k === 'opencode-cli') || k.endsWith('-cleared-at')) return false
    const t = sessionBegan(dir, k, id, now)
    return t !== undefined && t < limit && !beganWithLoop(dir, k, id)
  }).map(([k]) => k)
  if (gone.length) writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(p.root).filter(([k]) => !gone.includes(k))), null, 2))
  return gone
}

/** The loop's prompts name its files in .autodev: a grok session that starts with one is its own. */
function beganWithLoop(dir: string, providerId: string, id: string): boolean {
  if (!providerId.startsWith('grok')) return false
  return grokFiles(dir, id, 'chat_history.jsonl').some((f) => (read(f) ?? '').split('\n').filter((l) => /"(?:type|role)"\s*:\s*"user"/.test(l)).slice(0, 3).some((l) => l.includes('.autodev')))
}
