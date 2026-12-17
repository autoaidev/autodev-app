import { EventEmitter } from 'events'
import { existsSync, promises as fsp, readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'fs'
import { execFile } from 'child_process'
import type { FSWatcher } from 'chokidar'

// chokidar (+ its readdirp/anymatch/braces graph, ~12–22 ms of sync require) is only
// needed once a session transcript is opened for live tail — require it then, not at
// app start. Externalized CJS dependency, so a runtime require resolves it as before.
let _chokidarWatch: typeof import('chokidar').watch | null = null
function watch(...args: Parameters<typeof import('chokidar').watch>): FSWatcher {
  if (!_chokidarWatch) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    _chokidarWatch = (require('chokidar') as typeof import('chokidar')).watch
  }
  return _chokidarWatch(...args)
}
import { homedir } from 'os'
import { join } from 'path'
import { resolveCliJs, nodeRunner } from './cli'
import { underProjects } from './sessionConfine'
import { sessionStoresFingerprint, GatedScan } from './sessionStoreFingerprint'
import { FolderSessions, pickFolderSession, readLinesBackward, type FolderSessionCandidate } from './folderSession'
import { folderKey } from './characterFolders'

/**
 * Discovers and live-streams Claude Code sessions on this machine.
 *
 * Claude stores each session as a JSONL transcript at
 *   ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl
 * (encoded-cwd = the workspace path with / : \ collapsed to '-'). We scan every
 * project folder — not just registered agent workspaces — so sessions started
 * anywhere (a manual `claude`, an MCP bridge, etc.) can be captured, and we tail
 * a chosen transcript in real time. Cross-user homes need elevated reads
 * (deferred to the credentials work); this covers the current user's sessions.
 */

export interface SessionMeta {
  id: string
  provider: string // 'claude' | 'grok' | 'opencode' | 'copilot'
  file: string // claude: transcript path; other providers: '' (no cheap live-tail)
  project: string // the encoded ~/.claude/projects folder name (claude only)
  cwd: string // best-effort real workspace path
  title: string
  mtime: number
  sizeKb: number
  msgs: number
  live: boolean
}

export interface SessionMsg {
  role: 'user' | 'assistant' | 'tool' | 'system'
  text: string
  ts?: number
  /** Characters left out of a very long `text`; `id` fetches it whole (fullMessage). */
  more?: number
  id?: string
}

/** The conversation the user is having in one folder (see folderSession.ts). */
export interface FolderSession {
  /** 'unsupported' = AutoDev can't read this provider's conversations. */
  status: 'found' | 'none' | 'unsupported'
  provider: string
  session?: SessionMeta
  /** When its last message was written (ms) — not the file's last write, which also
   *  moves when a process merely exits. */
  lastMessageAt?: number
  /** Mid-turn by what the transcript says (absent where the store doesn't say). */
  inTurn?: boolean
}

const claudeDir = (): string => join(homedir(), '.claude')

/** sessionId → newest display title, from ~/.claude/history.jsonl. */
function titleMap(): Map<string, string> {
  const m = new Map<string, string>()
  try {
    const f = join(claudeDir(), 'history.jsonl')
    if (!existsSync(f)) return m
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const o = JSON.parse(line) as { sessionId?: string; display?: string }
        if (o.sessionId && o.display) m.set(o.sessionId, o.display)
      } catch { /* skip */ }
    }
  } catch { /* none */ }
  return m
}

/** Decode a `~/.claude/projects` folder name back to a plausible cwd. Lossy
 *  (dashes in real names collapse), so callers prefer the transcript's own cwd. */
function decodeProject(folder: string): string {
  return '/' + folder.replace(/^-+/, '').replace(/-/g, '/')
}

/** Read the real cwd + title hint from a transcript. Reads only a bounded head
 *  for large files so discovery never loads 100s of MB (msg count is then a
 *  floor). Small files are read whole for an exact count. */
function peekTranscript(file: string, size: number): { cwd?: string; firstUser?: string; count: number } {
  let cwd: string | undefined
  let firstUser: string | undefined
  let count = 0
  const MAX = 256_000
  try {
    let text: string
    if (size > MAX) {
      const fd = openSync(file, 'r')
      try { const buf = Buffer.alloc(MAX); readSync(fd, buf, 0, MAX, 0); text = buf.toString('utf8') } finally { closeSync(fd) }
    } else {
      text = readFileSync(file, 'utf8')
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      count++
      try {
        const o = JSON.parse(line) as Record<string, any>
        if (!cwd && typeof o.cwd === 'string') cwd = o.cwd
        if (!firstUser && o.type === 'user') {
          const t = extractText(o.message)
          if (t) firstUser = t.slice(0, 80)
        }
      } catch { /* skip */ }
    }
  } catch { /* unreadable */ }
  return { cwd, firstUser, count }
}

/** Pull readable text out of a transcript entry's `message`. */
function extractText(message: any): string {
  if (!message) return ''
  const c = message.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c
      .map((b: any) => {
        if (b?.type === 'text') return b.text
        if (b?.type === 'tool_use') return `🔧 ${b.name}(${shortJson(b.input)})`
        if (b?.type === 'tool_result') return `↳ ${shortJson(b.content)}`
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

/** True when every block of a message is of `type` (thinking blocks aside). */
function onlyBlocks(message: any, type: string): boolean {
  const c = message?.content
  if (!Array.isArray(c)) return false
  const seen = c.filter((b: any) => b?.type !== 'thinking' && b?.type !== 'redacted_thinking')
  return seen.length > 0 && seen.every((b: any) => b?.type === type)
}

function shortJson(v: unknown): string {
  try {
    const s = typeof v === 'string' ? v : JSON.stringify(v)
    return s.length > 120 ? s.slice(0, 120) + '…' : s
  } catch { return '' }
}

/** A message as shown: a pasted log of megabytes would stall the window. The rest is a
 *  click away (fullMessage). Cut between characters, never inside one. */
const SHOWN_MAX = 20_000
export function cutForShowing(text: string, max = SHOWN_MAX): { text: string; more?: number } {
  if (text.length <= max) return { text }
  // Only the stretch around the cut is segmented; it starts outside any surrogate pair.
  let from = Math.max(0, max - 200)
  if (/[\uDC00-\uDFFF]/.test(text[from] ?? '')) from--
  let end = from
  for (const s of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text.slice(from, max + 200))) {
    if (from + s.index + s.segment.length > max) break
    end = from + s.index + s.segment.length
  }
  return { text: text.slice(0, end), more: text.length - end }
}

/** Parse a transcript line into a renderable message, or null to skip. */
function parseLine(line: string, whole = false): SessionMsg | null {
  if (!line.trim()) return null
  try {
    const o = JSON.parse(line) as Record<string, any>
    const ts = o.timestamp ? Date.parse(o.timestamp) : undefined
    // Claude stores tool results as `user` entries and tool calls as `assistant` ones;
    // neither is somebody talking, so they render as tool lines (not as "you").
    const body = (): Pick<SessionMsg, 'text' | 'more' | 'id'> => {
      const t = extractText(o.message)
      const c = whole ? { text: t } : cutForShowing(t)
      return c.more && typeof o.uuid === 'string' ? { ...c, id: o.uuid } : c
    }
    if (o.type === 'user') return o.isMeta ? null : { role: onlyBlocks(o.message, 'tool_result') ? 'tool' : 'user', ...body(), ts }
    if (o.type === 'assistant') return { role: onlyBlocks(o.message, 'tool_use') ? 'tool' : 'assistant', ...body(), ts }
    if (o.type === 'system' && o.content) return { role: 'system', text: String(o.content).slice(0, 200), ts }
    return null
  } catch { return null }
}

/** Best-effort liveness from the transcript's mtime alone. discover() is polled
 *  every 5s on the Electron main thread, so we deliberately avoid the previous
 *  per-session blocking `lsof` child-process spawn (which janked the UI and any
 *  open terminal): a transcript written within the last 45s is treated as live. */
function isLive(mtimeMs: number): boolean {
  return Date.now() - mtimeMs < 45_000
}

export class SessionManager extends EventEmitter {
  private _watchers = new Map<string, FSWatcher>()
  private _offsets = new Map<string, number>()
  // Cache of parsed transcript heads keyed by file, invalidated by mtime, so the
  // 5s discovery poll doesn't re-read + re-JSON.parse unchanged transcripts.
  private _peekCache = new Map<string, { mtimeMs: number; peek: ReturnType<typeof peekTranscript> }>()

  private _peekCached(file: string, size: number, mtimeMs: number): ReturnType<typeof peekTranscript> {
    const hit = this._peekCache.get(file)
    if (hit && hit.mtimeMs === mtimeMs) return hit.peek
    const peek = peekTranscript(file, size)
    this._peekCache.set(file, { mtimeMs, peek })
    return peek
  }

  /**
   * All sessions on this machine across EVERY provider (claude, grok, opencode,
   * copilot), newest first. Shells the bundled autodev CLI (`sessions --all
   * --json`) via a system Node ≥22 so the CLI's node:sqlite readers work — the
   * app's Electron main is Node 20 and can't read grok/opencode's SQLite stores.
   * On any error, unavailable CLI, or empty result, FALLS BACK to the local
   * filesystem Claude scan so Claude discovery never regresses on an old/missing
   * bundled CLI. Polled every 5s, so the CLI call is bounded by a short timeout.
   */
  async discover(force = false): Promise<SessionMeta[]> {
    return this._gate.run(force)
  }

  /**
   * The Sessions tab polls discover(); each real scan spawns `autodev sessions
   * --all` (~360 ms of Node start-up). Gate it on a stat fingerprint of the exact
   * stores the CLI reads (sessionStoreFingerprint.ts): unchanged stores → reuse the
   * last rows (re-deriving only the time-based `live` flag). A 5-minute max age and
   * the user's explicit Refresh (force) still rescan unconditionally.
   */
  private _gate = new GatedScan<SessionMeta>({
    fingerprint: () => sessionStoresFingerprint({ home: homedir(), env: process.env }),
    scan: async () => {
      const viaCli = await this._discoverViaCli()
      if (viaCli && viaCli.length > 0) return viaCli
      return this._discoverClaudeFs()
    },
    refresh: (rows) => {
      let changed = false
      const next = rows.map((r) => {
        const live = isLive(r.mtime)
        if (live === r.live) return r
        changed = true
        return { ...r, live }
      })
      return changed ? next : rows
    }
  })

  /** Number of real (spawning) discovery scans so far — diagnostics. */
  get scanCount(): number { return this._gate.scans }

  /** Run the bundled CLI and map `sessions --all --json` → SessionMeta, or null
   *  on any failure (missing CLI, non-zero exit, timeout, unparseable output). */
  private _runCli(args: string[], timeoutMs: number): Promise<string | null> {
    return new Promise((resolveCli) => {
      const cliJs = resolveCliJs()
      if (!cliJs) return resolveCli(null)
      const { cmd, baseEnv } = nodeRunner()
      execFile(cmd, [cliJs, ...args], { env: baseEnv, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolveCli(null)
        resolveCli(stdout || '')
      })
    })
  }

  private async _discoverViaCli(): Promise<SessionMeta[] | null> {
    const out = await this._runCli(['sessions', '--all', '--json'], 8000)
    if (out == null) return null
    let arr: any[]
    try { arr = JSON.parse(out) } catch { return null }
    if (!Array.isArray(arr)) return null
    return arr.map((s) => {
      const updated = Number(s.updated || 0)
      return {
        id: String(s.id),
        provider: String(s.provider || 'claude'),
        file: typeof s.file === 'string' ? s.file : '',
        project: '',
        cwd: String(s.cwd || ''),
        title: String(s.name || '(untitled)'),
        mtime: updated,
        sizeKb: 0,
        msgs: Number(s.msgs || 0),
        live: isLive(updated)
      } as SessionMeta
    })
  }

  /** Filesystem-only Claude discovery — the resilient fallback. */
  private _discoverClaudeFs(): SessionMeta[] {
    const projects = join(claudeDir(), 'projects')
    if (!existsSync(projects)) return []
    const titles = titleMap()
    const out: SessionMeta[] = []
    let folders: string[] = []
    try { folders = readdirSync(projects) } catch { return [] }
    for (const folder of folders) {
      const dir = join(projects, folder)
      let files: string[] = []
      try {
        if (!statSync(dir).isDirectory()) continue
        files = readdirSync(dir).filter((f) => f.endsWith('.jsonl') && !f.startsWith('agent-'))
      } catch { continue }
      for (const f of files) {
        const file = join(dir, f)
        const id = f.replace(/\.jsonl$/, '')
        let st: ReturnType<typeof statSync>
        try { st = statSync(file) } catch { continue }
        const peek = this._peekCached(file, st.size, st.mtimeMs)
        out.push({
          id,
          provider: 'claude',
          file,
          project: folder,
          cwd: peek.cwd || decodeProject(folder),
          title: titles.get(id) || peek.firstUser || '(untitled)',
          mtime: st.mtimeMs,
          sizeKb: Math.round(st.size / 1024),
          msgs: peek.count,
          live: isLive(st.mtimeMs),
        })
      }
    }
    return out.sort((a, b) => b.mtime - a.mtime)
  }

  /**
   * Read a session's transcript so far (capped). Claude uses the fast local FS
   * reader (and seeds the live-tail offset). Every other provider has no cheap
   * live-tail, so we one-shot the bundled CLI (`session-show`) — the single
   * source of truth for reading grok/opencode (SQLite) and copilot stores.
   */
  async backlog(opts: { file?: string; provider?: string; id?: string; cwd?: string }, limit = 300): Promise<SessionMsg[]> {
    const provider = opts.provider || 'claude'
    if (provider === 'claude') {
      return opts.file ? this._claudeBacklog(opts.file, limit) : []
    }
    if (!opts.id) return []
    const args = ['session-show', opts.id, '--provider', provider, '--json', '--limit', String(limit)]
    if (opts.cwd) args.push('--cwd', opts.cwd)
    if (opts.file) args.push('--file', opts.file)
    const out = await this._runCli(args, 10000)
    if (out == null) return []
    try {
      const arr = JSON.parse(out)
      return Array.isArray(arr) ? (arr as SessionMsg[]) : []
    } catch { return [] }
  }

  /**
   * The conversation the user is having in `folder`: the newest one started in exactly
   * that folder. Looks in the character's own provider first, then in the other stores
   * we can read cheaply (the folder may well be worked in with another agent).
   * (`only`: just the given provider's.) `currentId` is the one already shown, so the answer stays put while it's going.
   */
  async forFolder(opts: { cwd: string; provider?: string; currentId?: string; only?: boolean }): Promise<FolderSession> {
    const family = sessionFamily(opts.provider)
    if (!opts.cwd) return { status: 'none', provider: family }
    const order = (opts.only ? [family] : [family, 'claude', 'grok']).filter((p, i, a) => a.indexOf(p) === i)
    for (const p of order) {
      const pick = pickFolderSession(await this._candidates(p, opts.cwd), opts.currentId)
      if (!pick) continue
      return {
        status: 'found', provider: p, lastMessageAt: pick.lastMessageAt, ...(pick.inTurn === undefined ? {} : { inTurn: pick.inTurn }),
        session: {
          id: pick.id, provider: p, file: pick.file, project: '', cwd: pick.cwd, title: pick.title,
          mtime: pick.mtimeMs, sizeKb: Math.round(pick.size / 1024), msgs: 0, live: isLive(pick.lastMessageAt)
        }
      }
    }
    return { status: ['claude', 'grok', 'opencode', 'copilot'].includes(family) ? 'none' : 'unsupported', provider: family }
  }

  private _folder = new FolderSessions({ home: homedir(), grokHome: process.env['GROK_HOME'] })

  private async _candidates(provider: string, cwd: string): Promise<FolderSessionCandidate[]> {
    if (provider === 'claude') return this._folder.claude(cwd)
    if (provider === 'grok') return this._folder.grok(cwd)
    if (provider !== 'opencode' && provider !== 'copilot') return []
    // Their stores need the CLI; discover() only re-runs it when a store changed.
    return (await this.discover())
      .filter((s) => s.provider === provider && s.cwd && folderKey(s.cwd) === folderKey(cwd))
      .map((s) => ({ id: s.id, provider, file: s.file, cwd: s.cwd, title: s.title, mtimeMs: s.mtime, birthMs: 0, size: 0, lastMessageAt: s.mtime }))
  }

  /** Claude FS backlog: the newest `limit` messages, read backwards from the end in
   *  bounded steps (a transcript can be gigabytes, and one pasted image can be larger
   *  than a fixed tail). Seeds the tail offset so open() continues right after it. */
  private async _claudeBacklog(file: string, limit = 300): Promise<SessionMsg[]> {
    if (!underProjects(file) || !existsSync(file)) return []
    const msgs: SessionMsg[] = []
    try {
      const { end } = await readLinesBackward(file, (line) => {
        const m = parseLine(line)
        if (m && m.text) msgs.push(m)
        return msgs.length < limit
      })
      this._offsets.set(file, end)
    } catch { /* unreadable */ }
    return msgs.reverse()
  }

  /** The whole text of one message whose `text` was cut, or null when it's gone. */
  async fullMessage(file: string, id: string): Promise<string | null> {
    if (!underProjects(file) || !id) return null
    let text: string | null = null
    try {
      await readLinesBackward(file, (line) => {
        if (!line.includes(id)) return true
        try { if ((JSON.parse(line) as { uuid?: unknown }).uuid !== id) return true } catch { return true }
        text = parseLine(line, true)?.text ?? null
        return false
      })
    } catch { /* unreadable */ }
    return text
  }

  /** Start tailing a transcript; emits `data` {file, msgs} as lines are appended. */
  open(file: string): void {
    if (!underProjects(file)) return
    if (this._watchers.has(file)) return
    if (!existsSync(file)) return
    if (!this._offsets.has(file)) this._offsets.set(file, safeSize(file))
    const w = watch(file, { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 } })
    w.on('change', () => void this._drain(file))
    // A tool that replaces the file (write + rename) shows up as a new file.
    w.on('add', () => void this._drain(file))
    this._watchers.set(file, w)
    // Anything appended between reading the backlog and the watcher being ready.
    w.on('ready', () => void this._drain(file))
  }

  close(file: string): void {
    const w = this._watchers.get(file)
    if (w) { void w.close(); this._watchers.delete(file) }
    this._offsets.delete(file)
  }

  closeAll(): void {
    for (const w of this._watchers.values()) void w.close()
    this._watchers.clear()
    this._offsets.clear()
  }

  /** Read the COMPLETE lines appended since the last offset and emit their messages.
   *  One pass at a time per file; a burst larger than DRAIN_MAX skips to its end. */
  private async _drain(file: string): Promise<void> {
    if (this._draining.has(file)) { this._draining.set(file, true); return }
    this._draining.set(file, false)
    try {
      do {
        this._draining.set(file, false)
        await this._drainOnce(file)
      } while (this._draining.get(file) && this._watchers.has(file))
    } catch { /* unreadable right now — the next change tries again */ } finally { this._draining.delete(file) }
  }
  private _draining = new Map<string, boolean>()

  private async _drainOnce(file: string): Promise<void> {
    const fh = await fsp.open(file, 'r')
    let msgs: SessionMsg[] = []
    try {
      const { size } = await fh.stat()
      const known = this._offsets.get(file) ?? 0
      // Rewritten shorter (compacted / pruned by a tool): carry on from its new end.
      if (size < known) { this._offsets.set(file, size); return }
      if (size === known) return
      const from = Math.max(known, size - DRAIN_MAX)
      const buf = Buffer.alloc(size - from)
      const { bytesRead } = await fh.read(buf, 0, buf.length, from)
      const lastNl = buf.lastIndexOf(10, bytesRead - 1)
      if (bytesRead <= 0) return
      if (lastNl < 0) {
        // Still one unfinished line; give up on it only when it outgrows the window.
        if (from > known) this._offsets.set(file, size)
        return
      }
      const firstNl = from > known ? buf.indexOf(10) : -1
      msgs = buf.toString('utf8', firstNl + 1, lastNl + 1).split('\n').map((l) => parseLine(l)).filter((m): m is SessionMsg => !!m && !!m.text)
      if (!this._watchers.has(file)) return // closed meanwhile
      this._offsets.set(file, from + lastNl + 1)
    } finally { await fh.close() }
    if (msgs.length) this.emit('data', { file, msgs })
  }
}

/** Most appended bytes read in one go. */
const DRAIN_MAX = 8 * 1024 * 1024

/** A character's provider id (`claude-tui`, `grok-acp`, '') → its session store. */
export function sessionFamily(provider?: string): string {
  return (provider || 'claude').toLowerCase().split('-')[0] || 'claude'
}

function safeSize(file: string): number {
  try { return statSync(file).size } catch { return 0 }
}
