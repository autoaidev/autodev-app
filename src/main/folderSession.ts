/**
 * folderSession — "which conversation is the user having in this folder?", for a
 * character that is run by the user's own session (character-folders.json
 * `mode: 'session'`), plus the bounded backwards reader every Claude transcript
 * read goes through.
 *
 * A conversation is identified by its SESSION ID (the transcript file), never by a
 * process: VS Code can restart, the old process can linger or exit, and the next one
 * carries on writing the same file — the answer here doesn't change. Which process
 * (if any) serves it is deliberately not looked at.
 *
 * Read-only. Async fs, bounded reads (transcripts reach gigabytes). Pure Node, so it
 * is unit-tested directly (test/folderSession.test.mts).
 */
import { promises as fsp, readFileSync } from 'fs'
import { join, resolve, sep } from 'path'

// ── bounded backwards line reader ────────────────────────────────────────────

/** Bytes read per step, from the end backwards. */
export const TAIL_STEP = 1024 * 1024
/** Never read further back than this, however few messages were found. */
export const TAIL_MAX = 24 * 1024 * 1024
/** A single line longer than this (a pasted file / image) is skipped, not kept. */
export const LINE_MAX = 4 * 1024 * 1024

export interface TailOpts {
  step?: number; maxBytes?: number; maxLine?: number
  /** A line longer than maxLine was passed over. */
  onSkip?: () => void
}

/**
 * Visit a file's lines newest-first until `visit` returns false, the start of the
 * file, or `maxBytes`. Holds at most about `step + maxLine` bytes. Only COMPLETE
 * lines of the first `size` bytes are visited; a last line still being written is
 * left out. Returns `size` and `end` — the offset just after the last complete line,
 * where a live tail has to continue — and how many bytes were read.
 */
export async function readLinesBackward(
  file: string, visit: (line: string) => boolean, opts: TailOpts = {}
): Promise<{ size: number; end: number; bytesRead: number }> {
  const step = opts.step ?? TAIL_STEP
  const maxBytes = opts.maxBytes ?? TAIL_MAX
  const maxLine = opts.maxLine ?? LINE_MAX
  const fh = await fsp.open(file, 'r')
  try {
    const { size } = await fh.stat()
    const buf = Buffer.allocUnsafe(Math.min(step, Math.max(size, 1)))
    let pos = size
    let bytesRead = 0
    let end = -1 // offset after the last '\n' seen
    // Pieces of the line whose start hasn't been reached yet (newest piece first).
    let carry: Buffer[] = []
    let carryLen = 0
    let tooLong = false
    const emit = (head: Buffer): boolean => {
      const skip = tooLong || head.length + carryLen > maxLine
      const line = skip ? '' : Buffer.concat([head, ...carry.slice().reverse()]).toString('utf8')
      carry = []; carryLen = 0; tooLong = false
      if (skip) opts.onSkip?.()
      return skip || !line.trim() ? true : visit(line)
    }
    while (pos > 0 && bytesRead < maxBytes) {
      const want = Math.min(buf.length, pos, maxBytes - bytesRead)
      const start = pos - want
      let got = 0
      while (got < want) {
        const r = await fh.read(buf, got, want - got, start + got)
        if (!r.bytesRead) return { size, end: end < 0 ? start : end, bytesRead } // truncated under us
        got += r.bytesRead
      }
      bytesRead += want
      let hi = want // exclusive end of the not-yet-consumed part of this window
      for (let nl = buf.lastIndexOf(10, hi - 1); nl >= 0 && hi > 0; nl = nl > 0 ? buf.lastIndexOf(10, nl - 1) : -1) {
        if (end < 0) end = start + nl + 1 // what follows is a line still being written
        else if (!emit(buf.subarray(nl + 1, hi))) return { size, end, bytesRead }
        hi = nl
      }
      if (end >= 0 && hi > 0) {
        if (tooLong || carryLen + hi > maxLine) { carry = []; carryLen = 0; tooLong = true }
        else { carry.push(Buffer.from(buf.subarray(0, hi))); carryLen += hi }
      }
      pos = start
    }
    // Reached the very beginning: what's left is the first line.
    if (pos === 0 && end >= 0 && (carryLen || tooLong)) emit(Buffer.alloc(0))
    return { size, end: end < 0 ? 0 : end, bytesRead }
  } finally { await fh.close() }
}

// ── picking the session ──────────────────────────────────────────────────────

/** Claude Code's folder name for a working directory (every non-alphanumeric → '-';
 *  long names are cut at 200 characters + a hash). Documented in its "Manage
 *  sessions" page; lossy, so the transcript's own `cwd` has the last word. */
export function claudeProjectName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

function pathKey(p: string): string {
  let r = resolve(p)
  while (r.length > 1 && (r.endsWith('/') || r.endsWith('\\'))) r = r.slice(0, -1)
  return sep === '\\' ? r.toLowerCase() : r
}

function projectDirMatches(dirName: string, cwd: string): boolean {
  const fold = (s: string): string => (sep === '\\' ? s.toLowerCase() : s)
  const want = fold(claudeProjectName(cwd))
  const have = fold(dirName)
  return want.length > 200 ? have.startsWith(want.slice(0, 200)) : have === want
}

export interface FolderSessionCandidate {
  id: string
  provider: string
  /** Transcript path (claude); '' for providers read through the CLI. */
  file: string
  cwd: string
  title: string
  /** Last write to the store — also moves on bookkeeping (e.g. a process exiting). */
  mtimeMs: number
  birthMs: number
  size: number
  /** When the last message was written (falls back to mtime where unknown). */
  lastMessageAt: number
  /** Mid-turn: the newest entry is a prompt, a tool call or a tool result, not a
   *  finished reply. Absent where the store doesn't say. */
  inTurn?: boolean
  /** Started by a script (`claude -p`, an SDK), not by someone typing. */
  scripted?: boolean
}

/** Keep showing the current conversation over another one until it has been quiet
 *  this long, so two conversations in one folder don't make the tab flip. */
export const SWITCH_QUIET_MS = 2 * 60_000

/**
 * The conversation to show: the one with the newest message, the user's own before
 * scripted runs. The one already shown stays until a conversation STARTED LATER
 * takes over, or until it has been quiet for a while and another is newer.
 */
export function pickFolderSession(
  list: readonly FolderSessionCandidate[], currentId: string | undefined, now = Date.now()
): FolderSessionCandidate | null {
  const own = list.filter((c) => !c.scripted)
  const pool = own.length ? own : list
  const best = pool.reduce<FolderSessionCandidate | null>((b, c) => (!b || c.lastMessageAt > b.lastMessageAt ? c : b), null)
  const cur = currentId ? pool.find((c) => c.id === currentId) : undefined
  if (!best || !cur || best.id === cur.id) return best
  if (best.birthMs > cur.birthMs) return best
  return now - cur.lastMessageAt > SWITCH_QUIET_MS ? best : cur
}

interface ClaudeFacts { cwd: string; lastMessageAt: number; title: string; scripted: boolean; inTurn: boolean }

/** Whether a transcript whose newest message entry is `o` stands mid-turn. */
export function entryLeavesTurnOpen(o: Record<string, unknown>): boolean {
  const m = (o.message ?? {}) as { stop_reason?: unknown; content?: unknown }
  if (o.type === 'assistant') return m.stop_reason === 'tool_use' || m.stop_reason == null
  const c = m.content
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b?.type === 'text' ? String(b.text ?? '') : '')).join('') : ''
  // Esc, and the output of a local /command: nobody is answering these.
  return !/^\s*(\[Request interrupted|<local-command|<command-name>)/.test(text)
}

/** How much of a transcript's end / start is read to identify it — the end further back
 *  when one long line fills it and no message was seen yet. */
const FACTS_TAIL = 1024 * 1024
const FACTS_HEAD = 256 * 1024
/** Only this many of a folder's most recently written transcripts are looked into. */
const MAX_LOOKED_INTO = 8

export class FolderSessions {
  private _facts = new Map<string, { sig: string; facts: ClaudeFacts | null }>()
  private readonly _opts: { home: string; grokHome?: string }

  constructor(opts: { home: string; grokHome?: string }) { this._opts = opts }

  /** Claude conversations started in exactly `folder`, with at least one message. */
  async claude(folder: string): Promise<FolderSessionCandidate[]> {
    const projects = join(this._opts.home, '.claude', 'projects')
    const wanted = [folder]
    try { const real = await fsp.realpath(folder); if (pathKey(real) !== pathKey(folder)) wanted.push(real) } catch { /* gone — its transcripts may remain */ }
    const dirs = (await ls(projects)).filter((d) => wanted.some((w) => projectDirMatches(d, w)))
    const files: Array<{ id: string; file: string; mtimeMs: number; birthMs: number; size: number; dir: string }> = []
    for (const dir of dirs) {
      for (const f of await ls(join(projects, dir))) {
        if (!f.endsWith('.jsonl') || f.startsWith('agent-')) continue
        const file = join(projects, dir, f)
        try {
          const st = await fsp.stat(file)
          if (st.isFile() && st.size > 0) files.push({ id: f.slice(0, -6), file, mtimeMs: st.mtimeMs, birthMs: st.birthtimeMs || st.ctimeMs, size: st.size, dir })
        } catch { /* vanished */ }
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const out: FolderSessionCandidate[] = []
    for (const f of files.slice(0, MAX_LOOKED_INTO)) {
      const facts = await this._claudeFacts(f.file, f.dir, `${f.size}:${f.mtimeMs}`, f.mtimeMs)
      if (!facts || !wanted.some((w) => pathKey(w) === pathKey(facts.cwd))) continue
      out.push({
        id: f.id, provider: 'claude', file: f.file, cwd: facts.cwd, title: facts.title,
        mtimeMs: f.mtimeMs, birthMs: f.birthMs, size: f.size, lastMessageAt: facts.lastMessageAt, scripted: facts.scripted, inTurn: facts.inTurn
      })
    }
    return out
  }

  /** grok conversations in exactly `folder` (~/.grok/sessions/<url-encoded cwd>/<id>/). */
  async grok(folder: string): Promise<FolderSessionCandidate[]> {
    const base = join(this._opts.grokHome || join(this._opts.home, '.grok'), 'sessions')
    const out: FolderSessionCandidate[] = []
    for (const enc of await ls(base)) {
      let cwd = ''
      try { cwd = decodeURIComponent(enc) } catch { continue }
      if (!cwd || pathKey(cwd) !== pathKey(folder)) continue
      for (const id of await ls(join(base, enc))) {
        try {
          const st = await fsp.stat(join(base, enc, id, 'chat_history.jsonl'))
          if (!st.isFile() || !st.size) continue
          out.push({ id, provider: 'grok', file: '', cwd, title: '', mtimeMs: st.mtimeMs, birthMs: st.birthtimeMs || st.ctimeMs, size: st.size, lastMessageAt: st.mtimeMs })
        } catch { /* no transcript in it */ }
      }
    }
    return out
  }

  /** The folder a transcript was started in, its last message's time and its title. */
  private async _claudeFacts(file: string, projectDir: string, sig: string, mtimeMs: number): Promise<ClaudeFacts | null> {
    const hit = this._facts.get(file)
    if (hit && hit.sig === sig) return hit.facts
    // Claude `cd`s around, so later lines can carry other folders: the one it was
    // started in is the one its project folder is named after.
    const cwds = new Set<string>()
    let lastMessageAt = 0
    let custom = ''
    let ai = ''
    let scripted: boolean | undefined
    let inTurn: boolean | undefined
    const read = (line: string): void => {
      let o: Record<string, unknown>
      try { o = JSON.parse(line) as Record<string, unknown> } catch { return }
      if (typeof o.cwd === 'string' && o.cwd) cwds.add(o.cwd)
      if (scripted === undefined && typeof o.entrypoint === 'string') scripted = o.entrypoint.startsWith('sdk')
      if (!custom && o.type === 'custom-title' && typeof o.customTitle === 'string') custom = o.customTitle
      if (!ai && o.type === 'ai-title' && typeof o.aiTitle === 'string') ai = o.aiTitle
      // Written when a turn ends (newer than its last message when read backwards).
      if (inTurn === undefined && o.type === 'system' && /^(stop_hook_summary|turn_duration|away_summary)$/.test(String(o.subtype))) inTurn = false
      if (!lastMessageAt && !o.isMeta && (o.type === 'user' || o.type === 'assistant')) {
        inTurn ??= entryLeavesTurnOpen(o)
        const t = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN
        if (Number.isFinite(t)) lastMessageAt = t
      }
    }
    const started = (): string | undefined => [...cwds].find((c) => projectDirMatches(projectDir, c))
    let facts: ClaudeFacts | null = null
    try {
      let seen = 0
      await readLinesBackward(file, (line) => {
        read(line)
        seen += line.length
        return !(lastMessageAt && started() && (seen > FACTS_TAIL || (custom && scripted !== undefined)))
      }, {
        step: 256 * 1024,
        // Too long to look into, and newer than any message seen: it is (about) the last write.
        onSkip: () => { seen += LINE_MAX; lastMessageAt ||= mtimeMs }
      })
      // The start says where it was started, never when it was last used.
      if (!started()) {
        const at = lastMessageAt
        for (const line of await headLines(file, FACTS_HEAD)) read(line)
        lastMessageAt = at
      }
      const cwd = started()
      if (cwd && lastMessageAt) facts = { cwd, lastMessageAt, title: custom || ai, scripted: scripted === true, inTurn: inTurn === true }
    } catch { /* unreadable */ }
    this._facts.set(file, { sig, facts })
    return facts
  }
}

async function ls(dir: string): Promise<string[]> {
  try { return await fsp.readdir(dir) } catch { return [] }
}

async function headLines(file: string, bytes: number): Promise<string[]> {
  const fh = await fsp.open(file, 'r')
  try {
    const { size } = await fh.stat()
    const buf = Buffer.alloc(Math.min(size, bytes))
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    const lines = buf.toString('utf8', 0, bytesRead).split('\n')
    if (bytesRead < size) lines.pop()
    return lines.filter((l) => l.trim())
  } finally { await fh.close() }
}

/** The permission mode a Claude conversation was last in, from its own transcript. */
export async function lastPermissionMode(file: string): Promise<string | undefined> {
  let mode: string | undefined
  try {
    await readLinesBackward(file, (line) => {
      // On any line (a user's message carries it, too), but only as a field of its own.
      if (!line.includes('"permissionMode"')) return true
      try { const m = (JSON.parse(line) as { permissionMode?: unknown }).permissionMode; if (typeof m === 'string' && m) mode = m } catch { /* a cut line */ }
      return mode === undefined
    })
  } catch { /* unreadable */ }
  return mode
}

/** The session AutoDev's loop in `dir` stored for itself and resumes (a full provider id:
 *  autodev-cli keeps one per runner in `.autodev/session-state.json`). */
export function storedSessionId(dir: string, providerId: string): string | undefined {
  try {
    const id = (JSON.parse(readFileSync(join(dir, '.autodev', 'session-state.json'), 'utf8')) as Record<string, unknown>)[providerId]
    return typeof id === 'string' && id ? id : undefined
  } catch { return undefined }
}
