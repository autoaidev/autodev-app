/**
 * officeConnectionSwitch — change how a character's own entry in a folder's `.mcp.json`
 * reaches the office: plain http (the key in the entry) ↔ `autodev mcp-operate` (a
 * key-less entry; the bridge reads the key from the git-excluded .autodev/settings.json).
 * Only ever on the user's explicit choice.
 *
 * The entry is the user's. It is found by the character's KEY (never by its name), only
 * its value is replaced in place (mcpJsonEdit), and the file is left alone when git
 * tracks it. Order: checks → key into settings.json → the new connection really starts →
 * the entry. Any failure puts both files back. The old entry is kept as a template with
 * the key cut out (in ~/.autodev, see characterFolders savedEntry), so switching back
 * restores it byte for byte and no second copy of the key exists anywhere.
 */
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync } from 'fs'
import { join } from 'path'
import { findNodeAtLocation, parseTree, type Node as JsonNode } from 'jsonc-parser'
import { entryKey, entryUrl, isOperateEntryFor, isTrackedByGit, parseMcpText, serversOf, upsertServerText, writeFileAtomic } from './mcpJsonEdit'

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
}

export interface SwitchDeps {
  dir: string
  /** The character's current office key + the office it belongs to. */
  key: string
  officeUrl: string
  /** Settings the bridge needs in .autodev/settings.json (they include the key). */
  binding: Record<string, unknown>
  /** The key-less entry (the stable launcher). */
  operateEntry: Record<string, unknown>
  /** What was replaced earlier, for the way back. */
  saved?: SavedEntry
  /** The entry's name in the folder map. */
  knownServer?: string
  /** Confirms git can't see .autodev/'s private files (adds the exclude). */
  confirmPrivate: (dir: string) => { ok: true } | { error: string; hint?: string }
  /** Starts the key-less connection once and reports why it failed, if it did. */
  tryStart: () => Promise<string | null>
  /** Remembers the new state (template + name); may throw. */
  remember: (s: { server: string; saved: SavedEntry | null }) => void
  /** A loop of ours uses the binding in settings.json too → leave it on the way back. */
  keepBinding?: boolean
  isTracked?: (dir: string, rel: string) => boolean | null
}

export type SwitchResult =
  | { ok: true; state: ConnectionState }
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
    return typeof e.url === 'string' ? { kind: 'http', server } : { kind: 'operate', server, ownKey: true }
  }
  // Key-less: the key that says whose it is lies in this folder's settings.json.
  const bound = settingsOf(dir).serverApiKey
  const mine = Object.entries(servers).filter(([, e]) => e && typeof e === 'object' && isOperateEntryFor(e, dir)).map(([n]) => n)
  const server = mine.includes(knownServer ?? '') ? knownServer : mine[0]
  if (!server) return { kind: 'none' }
  if (bound === key) return { kind: 'operate', server }
  // Another key there: ours from before it was renewed, or not this character at all.
  return server === knownServer ? { kind: 'operate', server, keyStale: true } : { kind: 'none' }
}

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

/** Snapshot of both files, to put everything back. */
function snapshot(dir: string): () => string[] {
  const adir = join(dir, '.autodev')
  const hadDir = existsSync(adir)
  const files = [join(dir, '.mcp.json'), join(adir, 'settings.json')].map((f) => ({ f, text: read(f) }))
  return () => {
    const failed: string[] = []
    for (const { f, text } of files) {
      try {
        if (text === null) rmSync(f, { force: true })
        else if (read(f) !== text) writeFileAtomic(f, text, 0o600)
      } catch { failed.push(f) }
    }
    if (!hadDir) { try { rmdirSync(adir) } catch { /* something else is in it */ } }
    return failed
  }
}

function undo(back: () => string[], error: string): SwitchResult {
  const failed = back()
  return { error: failed.length ? `${error} Couldn’t put ${failed.join(' and ')} back.` : `${error} Nothing was changed.` }
}

const trackedWhy = (t: boolean | null): string => (t ? 'git tracks your .mcp.json' : 'AutoDev can’t tell whether git tracks your .mcp.json')

/** http → `autodev mcp-operate` (also: renew the stored key of one already switched). */
export async function switchToOperate(d: SwitchDeps): Promise<SwitchResult> {
  const file = join(d.dir, '.mcp.json')
  const now = connectionState(d.dir, d.key, d.knownServer)
  if (now.kind === 'none' || !now.server) return { error: 'This character has no office connection of its own in this folder’s .mcp.json.' }
  if (now.ownKey || (now.kind === 'operate' && !now.keyStale)) return { ok: true, state: now }
  const server = now.server
  if (now.kind === 'http') {
    const p = parseMcpText(read(file))
    const url = p.ok ? entryUrl(serversOf(p.root)[server]) : null
    if (originOf(url) !== originOf(d.officeUrl)) return { error: `“${server}” points to another server than your office, so it was left as it is.` }
  }
  // The key is about to be stored there: git must not be able to see it.
  const priv = d.confirmPrivate(d.dir)
  if ('error' in priv) return priv
  const back = snapshot(d.dir)
  const sfile = join(d.dir, '.autodev', 'settings.json')
  try {
    const s = parseMcpText(read(sfile))
    if (!s.ok) return { error: `${sfile} isn’t valid JSON. Fix it, then try again.` }
    mkdirSync(join(d.dir, '.autodev'), { recursive: true })
    writeFileAtomic(sfile, JSON.stringify({ ...s.root, ...d.binding }, null, 2) + '\n', 0o600)
  } catch (e) { return undo(back, `Couldn’t store the character’s key: ${why(e)}.`) }
  const broken = await d.tryStart().catch(why)
  if (broken) return undo(back, `The new connection didn’t start (${broken}), so the working one was kept.`)
  if (now.kind === 'operate') return { ok: true, state: { kind: 'operate', server } }

  const tracked = (d.isTracked ?? isTrackedByGit)(d.dir, '.mcp.json')
  if (tracked !== false) return { manual: { file, server, entry: JSON.stringify(d.operateEntry, null, 2), why: trackedWhy(tracked) } }
  // Read again right before the edit (the check above took a while) and match by key again.
  const src = read(file)
  if (src === null || connectionState(d.dir, d.key, d.knownServer).server !== server) return undo(back, 'Your .mcp.json changed meanwhile.')
  const old = valueText(src, server)
  const text = old?.split(d.key).join(KEY_SLOT)
  if (!text || !text.includes(KEY_SLOT)) return undo(back, 'The old entry couldn’t be kept for switching back.')
  const r = upsertServerText(src, server, d.operateEntry)
  if (!r.ok) return undo(back, `Your .mcp.json couldn’t be changed: ${r.error}.`)
  try {
    d.remember({ server, saved: { server, text } })
    writeFileAtomic(file, r.text, 0o600)
  } catch (e) {
    try { d.remember({ server, saved: d.saved ?? null }) } catch { /* the template is harmless */ }
    return undo(back, `Couldn’t write: ${why(e)}.`)
  }
  return { ok: true, state: { kind: 'operate', server } }
}

/** `autodev mcp-operate` → http: the entry that was there before, with today's key. */
export async function switchToHttp(d: SwitchDeps): Promise<SwitchResult> {
  const file = join(d.dir, '.mcp.json')
  const now = connectionState(d.dir, d.key, d.knownServer)
  if (now.kind === 'http') return { ok: true, state: now }
  if (now.kind === 'none' || !now.server) return { error: 'This character has no office connection of its own in this folder’s .mcp.json.' }
  if (now.ownKey) return { error: `“${now.server}” holds its key itself; change it by hand.` }
  const server = now.server
  const saved = d.saved?.server === server ? d.saved : undefined
  const fresh = { type: 'http', url: d.officeUrl, headers: { Authorization: `Bearer ${KEY_SLOT}` } }
  const tracked = (d.isTracked ?? isTrackedByGit)(d.dir, '.mcp.json')
  if (tracked !== false) return { manual: { file, server, entry: (saved?.text ?? JSON.stringify(fresh, null, 2)).split(KEY_SLOT).join('<the character’s office key>'), why: trackedWhy(tracked) } }
  // The entry never was http here: a key would newly appear in a file git may pick up.
  if (!saved && !ignoredByGit(d.dir)) return { error: 'The http entry holds the character’s key, and git doesn’t ignore .mcp.json here.', hint: 'Add .mcp.json to .gitignore first.' }
  const back = snapshot(d.dir)
  const src = read(file) ?? ''
  const out = saved
    ? replaceValue(src, server, saved.text.split(KEY_SLOT).join(d.key))
    : ((): string | null => { const r = upsertServerText(src, server, JSON.parse(JSON.stringify(fresh).split(KEY_SLOT).join(d.key)) as Record<string, unknown>); return r.ok ? r.text : null })()
  if (!out) return { error: 'Your .mcp.json couldn’t be changed safely. Nothing was changed.' }
  try {
    writeFileAtomic(file, out, 0o600)
    // The key is back in the entry; nothing else here needs the stored copy.
    if (!d.keepBinding) {
      const sfile = join(d.dir, '.autodev', 'settings.json')
      const s = parseMcpText(read(sfile))
      if (s.ok && s.kind !== 'empty') {
        const rest = { ...s.root }
        for (const k of ['serverApiKey', 'wsUrl', 'serverBaseUrl', 'webhookSlug']) delete rest[k]
        writeFileAtomic(sfile, JSON.stringify(rest, null, 2) + '\n', 0o600)
      }
    }
    d.remember({ server, saved: null })
  } catch (e) { return undo(back, `Couldn’t write: ${why(e)}.`) }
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
