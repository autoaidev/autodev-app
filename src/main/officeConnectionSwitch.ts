/**
 * officeConnectionSwitch — change how a character's own entry in a folder's `.mcp.json`
 * reaches the office: plain http (the key in the entry) ↔ `autodev mcp-operate` (a
 * key-less entry; the bridge reads the key from the git-excluded .autodev/settings.json).
 * Only ever on the user's explicit choice.
 *
 * The entry is the user's. It is found by the character's KEY (never by its name), only
 * its value is replaced in place (mcpJsonEdit), and the file is left alone when git
 * tracks it. Order: checks → key into settings.json → the new connection really starts →
 * the entry. A failure takes back exactly what was written here, value by value: whatever
 * the user changed meanwhile stays. The old entry is kept as a template with
 * the key cut out (in ~/.autodev, see characterFolders savedEntry), so switching back
 * restores it byte for byte and no second copy of the key exists anywhere.
 */
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync } from 'fs'
import { join } from 'path'
import { findNodeAtLocation, parseTree, type Node as JsonNode } from 'jsonc-parser'
import { editJson, entryKey, entryUrl, isOperateEntryFor, isTrackedByGit, parseMcpText, serversOf, upsertServerText, writeFileAtomic } from './mcpJsonEdit'

export const KEY_SLOT = '{{office-key}}'

export interface SavedEntry { server: string; text: string }

export interface ConnectionState {
  /** What the character's entry in this folder is now. */
  kind: 'http' | 'operate' | 'none'
  server?: string
  /** 'operate' whose stored key is no longer the character's key. */
  keyStale?: boolean
  /** The entry holds its key itself (`mcp-operate --key`): the user's own form, left as it is. */
  ownKey?: boolean
  /** 'operate' that starts a hidden Claude of its own for office tasks (cliShim WorkerOff). */
  worker?: boolean
  /** 'operate' without the live office connection (`--no-socket`). */
  polling?: boolean
  /** Why a live connection can't be offered, when it can't. */
  noLive?: 'cli'
}

export interface SwitchDeps {
  dir: string
  /** The character's current office key + the office it belongs to. */
  key: string
  officeUrl: string
  /** Settings the bridge needs in .autodev/settings.json (they include the key). */
  binding: Record<string, unknown>
  /** The key-less entry (the stable launcher), with the bridge's own Claude turned off. */
  operateEntry: Record<string, unknown>
  /** The installed CLI can hold a live connection without that Claude. */
  live: boolean
  /** What was replaced earlier, for the way back. */
  saved?: SavedEntry
  /** The entry's name in the folder map. */
  knownServer?: string
  /** Confirms git can't see .autodev/'s private files (adds the exclude). */
  confirmPrivate: (dir: string) => { ok: true } | { error: string; hint?: string }
  /** Starts the key-less connection once and reports why it failed, if it did. */
  tryStart: () => Promise<string | null>
  /** Called before the key is written into the folder, every time: the folder must be on
   *  record, or a later sign-out wouldn't take the key out again. Throws = don't write. */
  beforeKeyStored: () => void
  /** Remembers the new state (template + name); may throw. */
  remember: (s: { server: string; saved: SavedEntry | null }) => void
  /** A loop of ours uses the binding in settings.json too → leave it on the way back. */
  keepBinding?: boolean
  isTracked?: (dir: string, rel: string) => boolean | null
}

export type SwitchResult =
  /** `wakeOff`: office messages could start work in the session before, and no longer can. */
  | { ok: true; state: ConnectionState; wakeOff?: boolean }
  /** git tracks .mcp.json (or can't tell): what to change by hand. Never holds a key. */
  | { manual: { file: string; server: string; entry: string; why: string } }
  | { error: string; hint?: string }

const read = (f: string): string | null => { try { return readFileSync(f, 'utf8') } catch { return null } }
const originOf = (u: string | null): string => { try { return new URL(u ?? '').origin } catch { return '' } }
const why = (e: unknown): string => String((e as Error)?.message ?? e)

function settingsOf(dir: string): Record<string, unknown> {
  const p = parseMcpText(read(join(dir, '.autodev', 'settings.json')))
  return p.ok ? p.root : {}
}

/** How the character with `key` is connected in `dir`. */
export function connectionState(dir: string, key: string, knownServer?: string): ConnectionState {
  const p = parseMcpText(read(join(dir, '.mcp.json')))
  if (!p.ok || !key) return { kind: 'none' }
  const servers = serversOf(p.root)
  for (const [server, e] of Object.entries(servers)) {
    if (!e || typeof e !== 'object' || entryKey(e) !== key) continue
    return typeof e.url === 'string' ? { kind: 'http', server } : { kind: 'operate', server, ownKey: true, ...modeOf(e) }
  }
  // Key-less: the key that says whose it is lies in this folder's settings.json.
  const bound = settingsOf(dir).serverApiKey
  const mine = Object.entries(servers).filter(([, e]) => e && typeof e === 'object' && isOperateEntryFor(e, dir)).map(([n]) => n)
  const server = mine.includes(knownServer ?? '') ? knownServer : mine[0]
  if (!server) return { kind: 'none' }
  const mode = modeOf(servers[server])
  if (bound === key) return { kind: 'operate', server, ...mode }
  // Another key there: ours from before it was renewed, or not this character at all.
  return server === knownServer ? { kind: 'operate', server, keyStale: true, ...mode } : { kind: 'none' }
}

function modeOf(e: Record<string, unknown>): Pick<ConnectionState, 'worker' | 'polling'> {
  const args = Array.isArray(e.args) ? e.args.map(String) : []
  if (args.includes('--no-socket')) return { polling: true }
  return args.includes('--no-worker') ? {} : { worker: true }
}

const NEEDS_NEWER_CLI = 'The installed AutoDev CLI can’t do this without starting a second, hidden Claude in the folder, so nothing was changed. It needs a newer AutoDev CLI.'

function valueText(src: string, server: string): string | null {
  const n = findNodeAtLocation(parseTree(src) as JsonNode, ['mcpServers', server])
  return n ? src.slice(n.offset, n.offset + n.length) : null
}

/** Put `text` (a complete JSON value) in place of one server's value, verbatim. */
function replaceValue(src: string, server: string, text: string): string | null {
  const n = findNodeAtLocation(parseTree(src) as JsonNode, ['mcpServers', server])
  if (!n) return null
  const out = src.slice(0, n.offset) + text + src.slice(n.offset + n.length)
  const a = parseMcpText(src), b = parseMcpText(out)
  if (!a.ok || !b.ok) return null
  const rest = (r: Record<string, unknown>): string => JSON.stringify({ ...r, mcpServers: { ...serversOf(r), [server]: 0 } })
  return rest(a.root) === rest(b.root) ? out : null
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * Put `values` into .autodev/settings.json (owner-only from here on: it holds the key) and
 * return how to take them out again: only values that are still ours go back to what they
 * were, so an edit made meanwhile is never lost. Throws when it can't be written.
 */
function storeSettings(dir: string, values: Record<string, unknown>): () => string | null {
  const adir = join(dir, '.autodev')
  const file = join(adir, 'settings.json')
  const hadDir = existsSync(adir)
  const before = read(file)
  const parsed = parseMcpText(before)
  if (!parsed.ok) throw new Error(`${file} isn’t valid JSON`)
  let text = before?.trim() ? before : '{}\n'
  for (const [k, v] of Object.entries(values)) if (!same(parsed.root[k], v)) text = editJson(text, [k], v)
  mkdirSync(adir, { recursive: true })
  writeFileAtomic(file, text, 0o600, true)
  return () => {
    try {
      const now = read(file)
      const cur = parseMcpText(now)
      if (now === null) return null
      if (!cur.ok) return file
      let out = now
      for (const [k, v] of Object.entries(values)) {
        if (!same(cur.root[k], v)) continue
        if (Object.prototype.hasOwnProperty.call(parsed.root, k)) { if (!same(parsed.root[k], v)) out = editJson(out, [k], parsed.root[k]) } else out = editJson(out, [k], undefined)
      }
      const left = parseMcpText(out)
      if (before === null && left.ok && !Object.keys(left.root).length) {
        rmSync(file, { force: true })
        if (!hadDir) { try { rmdirSync(adir) } catch { /* something else is in it */ } }
      } else if (out !== now) writeFileAtomic(file, out, 0o600, true)
      return null
    } catch { return file }
  }
}

function undone(error: string, left: Array<string | null>): SwitchResult {
  const stuck = left.filter((x): x is string => !!x)
  return { error: stuck.length ? `${error} Couldn’t take back what was written to ${stuck.join(' and ')}.` : `${error} Nothing was changed.` }
}

const trackedWhy = (t: boolean | null): string => (t ? 'git tracks your .mcp.json' : 'AutoDev can’t tell whether git tracks your .mcp.json')

/** http → `autodev mcp-operate` (also: renew the stored key of one already switched, or
 *  turn off the hidden Claude of one that still starts it). */
export async function switchToOperate(d: SwitchDeps): Promise<SwitchResult> {
  const file = join(d.dir, '.mcp.json')
  const now = connectionState(d.dir, d.key, d.knownServer)
  if (now.kind === 'none' || !now.server) return { error: 'This character has no office connection of its own in this folder’s .mcp.json.' }
  if (now.ownKey) return { ok: true, state: now }
  if (now.kind === 'http' && !d.live) return { error: NEEDS_NEWER_CLI }
  // An entry already switched is rewritten only for what it lacks.
  const rewrite = now.kind === 'http' || !!now.worker || (!!now.polling && d.live)
  if (!rewrite && !now.keyStale) return { ok: true, state: now }
  const after: ConnectionState = { kind: 'operate', server: now.server, ...(rewrite ? modeOf(d.operateEntry) : now.polling ? { polling: true } : {}) }
  const server = now.server
  if (now.kind === 'http') {
    const p = parseMcpText(read(file))
    const url = p.ok ? entryUrl(serversOf(p.root)[server]) : null
    if (originOf(url) !== originOf(d.officeUrl)) return { error: `“${server}” points to another server than your office, so it was left as it is.` }
  }
  // The key is about to be stored there: git must not be able to see it.
  const priv = d.confirmPrivate(d.dir)
  if ('error' in priv) return priv
  let back: () => string | null
  try {
    d.beforeKeyStored()
    back = storeSettings(d.dir, d.binding)
  } catch (e) { return undone(`Couldn’t store the character’s key: ${why(e)}.`, []) }
  const broken = await d.tryStart().catch(why)
  if (broken) return undone(`The new connection didn’t start (${broken}), so the old one was kept.`, [back()])
  if (!rewrite) return { ok: true, state: after }

  const tracked = (d.isTracked ?? isTrackedByGit)(d.dir, '.mcp.json')
  if (tracked !== false) return { manual: { file, server, entry: JSON.stringify(d.operateEntry, null, 2), why: trackedWhy(tracked) } }
  // Read again right before the edit (the check above took a while) and match by key again.
  const src = read(file)
  if (src === null || connectionState(d.dir, d.key, d.knownServer).server !== server) return undone('Your .mcp.json changed meanwhile, so it was left as it is.', [back()])
  let saved = d.saved ? { server: d.saved.server, text: withoutWake(d.saved.text) } : null
  if (now.kind === 'http') {
    const text = valueText(src, server)?.split(d.key).join(KEY_SLOT)
    if (!text || !text.includes(KEY_SLOT)) return undone('The old entry couldn’t be kept for switching back.', [back()])
    saved = { server, text: withoutWake(text) }
  }
  const r = upsertServerText(src, server, d.operateEntry)
  if (!r.ok) return undone(`Your .mcp.json couldn’t be changed: ${r.error}.`, [back()])
  try {
    d.remember({ server, saved })
    writeFileAtomic(file, r.text, 0o600)
  } catch (e) {
    try { d.remember({ server, saved: d.saved ?? null }) } catch { /* the template is harmless */ }
    return undone(`Couldn’t write: ${why(e)}.`, [back()]) // .mcp.json is written last: untouched
  }
  return { ok: true, state: after }
}

/**
 * Replace ONE plain-http office entry we added (`server`) with the key-less operator
 * entry. A different server in the same file is never read as the one to change.
 * A tracked `.mcp.json` is not edited. The old text is kept (key cut out) so a
 * switch back can restore it.
 */
export async function switchNamedHttpToOperate(d: SwitchDeps, server: string): Promise<SwitchResult> {
  const file = join(d.dir, '.mcp.json')
  const src = read(file)
  const p = parseMcpText(src)
  if (src === null || !p.ok) return { error: 'Your .mcp.json wasn’t changed.' }
  const entry = serversOf(p.root)[server]
  if (!entry || typeof entry !== 'object' || typeof entry.url !== 'string') return { error: 'That entry isn’t a plain http office connection, so it was left as it is.' }
  if (entryKey(entry) !== d.key) return { error: 'That entry isn’t this character’s, so it was left as it is.' }
  if (originOf(entryUrl(entry)) !== originOf(d.officeUrl)) return { error: `“${server}” points to another server than your office, so it was left as it is.` }
  // Store the key before deciding the file is tracked, same as switchToOperate:
  // the pasted entry is key-less and only works once the key is in .autodev/.
  // A tracked .mcp.json is still not edited. If .autodev/ cannot be kept private,
  // nothing is written.
  const priv = d.confirmPrivate(d.dir)
  if ('error' in priv) return priv
  let back: () => string | null
  try {
    d.beforeKeyStored()
    back = storeSettings(d.dir, d.binding)
  } catch (e) { return undone(`Couldn’t store the character’s key: ${why(e)}.`, []) }
  const broken = await d.tryStart().catch(why)
  if (broken) return undone(`The new connection didn’t start (${broken}), so the old one was kept.`, [back()])
  const tracked = (d.isTracked ?? isTrackedByGit)(d.dir, '.mcp.json')
  if (tracked !== false) return { manual: { file, server, entry: JSON.stringify(d.operateEntry, null, 2), why: trackedWhy(tracked) } }
  const text = valueText(src, server)?.split(d.key).join(KEY_SLOT)
  if (!text || !text.includes(KEY_SLOT)) return undone('The old entry couldn’t be kept for switching back.', [back()])
  const saved = { server, text: withoutWake(text) }
  const fresh = read(file)
  if (fresh !== src) return undone('Your .mcp.json changed meanwhile, so it was left as it is.', [back()])
  const r = upsertServerText(src, server, d.operateEntry)
  if (!r.ok) return undone(`Your .mcp.json couldn’t be changed: ${r.error}.`, [back()])
  try {
    d.remember({ server, saved })
    writeFileAtomic(file, r.text, 0o600)
  } catch (e) {
    try { d.remember({ server, saved: d.saved ?? null }) } catch { /* the template is harmless */ }
    return undone(`Couldn’t write: ${why(e)}.`, [back()])
  }
  return { ok: true, state: { kind: 'operate', server, ...modeOf(d.operateEntry) } }
}

/** An entry's text without the wake header: what was allowed once isn't put back unasked. */
function withoutWake(text: string): string {
  const src = `{"e":${text}}`
  const p = parseMcpText(src)
  const headers = p.ok ? (p.root.e as { headers?: unknown } | null)?.headers : undefined
  if (!headers || typeof headers !== 'object') return text
  let out = src
  for (const k of Object.keys(headers)) if (k.trim().toLowerCase() === 'x-autodev-wake') out = editJson(out, ['e', 'headers', k], undefined)
  return out.slice(5, -1)
}

const KEY_SETTINGS = ['serverApiKey', 'wsUrl', 'serverBaseUrl', 'webhookSlug']

/** Take the key and its endpoints out of settings.json; returns how to put them back. */
function dropStoredKey(dir: string): () => string | null {
  const file = join(dir, '.autodev', 'settings.json')
  const before = read(file)
  const p = parseMcpText(before)
  if (before === null || !p.ok) return () => null
  const had = Object.fromEntries(KEY_SETTINGS.filter((k) => Object.prototype.hasOwnProperty.call(p.root, k)).map((k) => [k, p.root[k]]))
  let out = before
  for (const k of Object.keys(had)) out = editJson(out, [k], undefined)
  if (out !== before) writeFileAtomic(file, out, 0o600, true)
  return () => {
    try {
      let now = read(file) ?? '{}\n'
      const cur = parseMcpText(now)
      if (!cur.ok) return file
      for (const [k, v] of Object.entries(had)) if (!Object.prototype.hasOwnProperty.call(cur.root, k)) now = editJson(now, [k], v)
      writeFileAtomic(file, now, 0o600, true)
      return null
    } catch { return file }
  }
}

/** `autodev mcp-operate` → http: the entry that was there before, with today's key. */
export async function switchToHttp(d: SwitchDeps): Promise<SwitchResult> {
  const file = join(d.dir, '.mcp.json')
  const now = connectionState(d.dir, d.key, d.knownServer)
  if (now.kind === 'http') return { ok: true, state: now }
  if (now.kind === 'none' || !now.server) return { error: 'This character has no office connection of its own in this folder’s .mcp.json.' }
  if (now.ownKey) return { error: `“${now.server}” holds its key itself; change it by hand.` }
  const server = now.server
  const saved = d.saved?.server === server ? { server, text: withoutWake(d.saved.text) } : undefined
  const fresh = { type: 'http', url: d.officeUrl, headers: { Authorization: `Bearer ${KEY_SLOT}` } }
  const tracked = (d.isTracked ?? isTrackedByGit)(d.dir, '.mcp.json')
  if (tracked !== false) return { manual: { file, server, entry: (saved?.text ?? JSON.stringify(fresh, null, 2)).split(KEY_SLOT).join('<the character’s office key>'), why: trackedWhy(tracked) } }
  // The entry never was http here: a key would newly appear in a file git may pick up.
  if (!saved && !ignoredByGit(d.dir)) return { error: 'The http entry holds the character’s key, and git doesn’t ignore .mcp.json here.', hint: 'Add .mcp.json to .gitignore first.' }
  const src = read(file) ?? ''
  const out = saved
    ? replaceValue(src, server, saved.text.split(KEY_SLOT).join(d.key))
    : ((): string | null => { const r = upsertServerText(src, server, JSON.parse(JSON.stringify(fresh).split(KEY_SLOT).join(d.key)) as Record<string, unknown>); return r.ok ? r.text : null })()
  if (!out) return { error: 'Your .mcp.json couldn’t be changed safely. Nothing was changed.' }
  try { writeFileAtomic(file, out, 0o600) } catch (e) { return undone(`Couldn’t write: ${why(e)}.`, []) }
  let back: () => string | null = () => null
  try {
    // The key is back in the entry; nothing else here needs the stored copy.
    if (!d.keepBinding) back = dropStoredKey(d.dir)
    d.remember({ server, saved: null })
  } catch (e) {
    // Only the entry we just wrote, and only while the file is exactly as we left it.
    const entry = ((): string | null => {
      try { if (read(file) === out) { writeFileAtomic(file, src, 0o600); return null } } catch { /* reported */ }
      return file
    })()
    return undone(`Couldn’t write: ${why(e)}.`, [entry, back()])
  }
  return { ok: true, state: { kind: 'http', server } }
}

function ignoredByGit(dir: string): boolean {
  // Outside a repository nothing can commit it.
  for (let cur = dir; ;) {
    if (existsSync(join(cur, '.git'))) break
    const up = join(cur, '..')
    if (up === cur) return true
    cur = up
  }
  try {
    execFileSync('git', ['check-ignore', '-q', '--', '.mcp.json'], { cwd: dir, stdio: 'ignore', timeout: 5000, windowsHide: true })
    return true
  } catch { return false }
}
