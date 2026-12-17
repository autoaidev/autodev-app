/**
 * Find AI coding agents ALREADY running on this machine (the user's own Claude
 * Code in VS Code or a terminal, grok, opencode, codex, copilot, gemini …) so a new
 * office character can be pointed at the same folder.
 *
 * READ-ONLY: this only lists processes and reads files the current user can read.
 * It never signals, attaches to or writes anything belonging to those agents.
 *
 *  - Linux: /proc/<pid>/cmdline + readlink /proc/<pid>/cwd (other users' processes
 *    are unreadable → skipped silently), start time from /proc/<pid>/stat.
 *  - macOS: `ps -axo pid=,ppid=,uid=,lstart=,command=` + `lsof -a -d cwd -Fn -p …`.
 *  - Windows: a process's cwd isn't readily available, so only the session-store
 *    fallback below is used.
 *  - Every OS, as a supplement: recently-written session stores ("active N min
 *    ago") — Claude `~/.claude/projects/<lossy-name>/*.jsonl` (the cwd is read from
 *    the newest line, never decoded from the lossy dir name) and grok
 *    `~/.grok/sessions/<url-encoded cwd>/<id>/`.
 *
 * AutoDev's OWN agents are excluded: any process whose cwd is inside an AutoDev
 * workspace root (caller's `isExcludedCwd`), and any process descending from an
 * `autodev … start|office|harness|mcp-operate` process or from this app itself.
 *
 * Electron-free and pure apart from the injected fs/exec, so tests drive it with
 * fixtures. NOTE: tested modules must not value-import siblings (see
 * workspaceRoot.ts header) — hence the small local helpers.
 */
import * as nodePath from 'path'
import { homedir } from 'os'
import { execFile } from 'child_process'
import { promises as fsp } from 'fs'

export type AgentKind = 'claude' | 'grok' | 'opencode' | 'codex' | 'copilot' | 'gemini'

export interface RunningAgent {
  provider: AgentKind
  /** The folder the agent works in (absolute). */
  cwd: string
  /** "Claude Code · VS Code", "Grok · terminal", "Claude Code · recent session". */
  label: string
  /** Where it runs: "VS Code", "terminal", "Cursor", … or "recent session". */
  host: string
  /** 'process' = running now; 'session' = its session store was written recently. */
  source: 'process' | 'session'
  /** A one-off scripted run (`claude -p …`), not a session someone is in. */
  oneShot?: boolean
  /** Has a controlling terminal (Linux) — "terminal" is then known, not assumed. */
  tty?: boolean
  /** Command line — only in agentProcessesNow (never shown: it can hold secrets). */
  argv?: string[]
  /** Claude's own record of what the process has open (agentProcessesNow; see
   *  claudeSessionRecord). Absent = there is no record that is certainly this process's. */
  record?: { sessionId: string }
  /** Started by AutoDev (this app, a loop, its bridge) — agentProcessesNow. */
  owned?: boolean
  /** Start time in clock ticks since boot (Linux) — identifies the process for good. */
  startTicks?: number
  /** Lowest pid of the (deduped) processes. */
  pid?: number
  pids?: number[]
  /** Process start time (ms since epoch), when known. */
  startedAt?: number
  /** Last session-store write (ms since epoch) — 'session' entries. */
  lastActiveAt?: number
}

export const PROVIDER_NAMES: Record<AgentKind, string> = {
  claude: 'Claude Code', grok: 'Grok', opencode: 'OpenCode', codex: 'Codex', copilot: 'Copilot CLI', gemini: 'Gemini CLI'
}

/** Executable basenames (no extension) that ARE an agent CLI. */
const BIN_KIND: Record<string, AgentKind> = {
  claude: 'claude', grok: 'grok', opencode: 'opencode', codex: 'codex', copilot: 'copilot', gemini: 'gemini'
}
/** Script runtimes that host a JS agent CLI (argv[1] = the script). */
const RUNTIMES = new Set(['node', 'nodejs', 'bun', 'deno'])
/** Script-path signatures of JS-distributed agent CLIs. */
const SCRIPT_KIND: Array<[RegExp, AgentKind]> = [
  [/[\\/]@anthropic-ai[\\/]claude-code[\\/]/i, 'claude'],
  [/[\\/]@openai[\\/]codex[\\/]/i, 'codex'],
  [/[\\/]@google[\\/]gemini-cli[\\/]/i, 'gemini'],
  [/[\\/]@github[\\/]copilot[\\/]/i, 'copilot'],
  [/[\\/]opencode-ai[\\/]/i, 'opencode'],
  [/[\\/](?:@vibe-kit[\\/])?grok-cli[\\/]/i, 'grok']
]
/** First-argument subcommands that are not an agent session (one-shot / servers). */
const NOT_A_SESSION = new Set([
  'mcp', '--version', '-v', '-V', 'version', '--help', '-h', 'help', 'update', 'upgrade', 'doctor',
  'login', 'logout', 'auth', 'install', 'uninstall', 'completion', 'setup-token', 'migrate-installer'
])

/** comm values worth a cmdline read on Linux (≤15 chars, lowercased). */
export const AGENT_COMMS: ReadonlySet<string> = new Set([...Object.keys(BIN_KIND), ...RUNTIMES, 'mainthread'])

function baseNoExt(p: string): string {
  const b = String(p ?? '').split(/[\\/]/).pop() ?? ''
  return b.replace(/\.(exe|cmd|bat|js|mjs|cjs)$/i, '').toLowerCase()
}

/** Where the agent runs, from its executable/script path and arguments. */
export function hostOf(exe: string, args: string[], kind: AgentKind): string {
  const p = exe.replace(/\\/g, '/').toLowerCase()
  if (p.includes('/.vscode-server')) return 'VS Code (remote)'
  if (p.includes('/.vscode-insiders/')) return 'VS Code Insiders'
  if (p.includes('/.vscode/') || p.includes('/code/user/') || p.includes('/vscode/')) return 'VS Code'
  if (p.includes('/.cursor/') || p.includes('/cursor/')) return 'Cursor'
  if (p.includes('/.windsurf/') || p.includes('/windsurf/')) return 'Windsurf'
  if (p.includes('/jetbrains/')) return 'JetBrains'
  if (kind === 'grok' && args.includes('agent') && args.includes('stdio')) return 'editor'
  return 'terminal'
}

/**
 * Is this argv an agent CLI session? Returns its kind + host, or null. Handles a
 * native binary (`…/native-binary/claude …`) and a JS CLI run by a runtime
 * (`node …/@anthropic-ai/claude-code/cli.js …`).
 */
export function classifyAgentArgv(argv: string[]): { provider: AgentKind; host: string; oneShot?: true } | null {
  const a = argv.filter((x) => x !== '')
  if (!a.length) return null
  const bin = baseNoExt(a[0])
  let kind: AgentKind | undefined = BIN_KIND[bin]
  let exe = a[0]
  let rest = a.slice(1)
  if (!kind && RUNTIMES.has(bin)) {
    let i = 1
    while (i < a.length && a[i].startsWith('-')) i++ // runtime flags (--no-warnings, …)
    const script = a[i]
    if (!script) return null
    kind = SCRIPT_KIND.find(([re]) => re.test(script))?.[1] ?? BIN_KIND[baseNoExt(script)]
    exe = script
    rest = a.slice(i + 1)
  }
  if (!kind) return null
  if (rest.length && NOT_A_SESSION.has(rest[0])) return null
  if (kind === 'opencode' && rest[0] === 'serve') return null
  // AutoDev's always-open grok LEADER daemon (`grok agent … leader --leader-socket …`)
  // is reparented to init, so ancestry can't tell — its argv can.
  if (kind === 'grok' && (rest.includes('--leader-socket') || (rest[0] === 'agent' && rest.includes('leader')))) return null
  const oneShot = rest.includes('-p') || rest.includes('--print') || (kind === 'codex' && rest[0] === 'exec') || (kind === 'opencode' && rest[0] === 'run')
  return { provider: kind, host: hostOf(exe, rest, kind), ...(oneShot ? { oneShot: true as const } : {}) }
}

/** AutoDev's own long-running processes: a loop, office supervisor, harness host,
 *  MCP bridge. Their descendants (the provider CLIs they drive) are ours. */
export function isAutodevOwnerArgv(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i]
    const isCli = /(?:^|[\\/])autodev(?:\.js|\.cmd|\.exe)?$/i.test(s) || /[\\/]autodev-cli[\\/](?:bin[\\/]autodev|out[\\/]cli)\.js$/i.test(s)
    if (!isCli) continue
    const verb = argv[i + 1]
    if (verb && ['start', 'office', 'harness', 'mcp-operate', 'up', 'resume', 'remote', 'pr'].includes(verb)) return true
  }
  return false
}

/** /proc/<pid>/stat → ppid + start time (clock ticks since boot). The comm field
 *  may contain spaces and parentheses, so parse after the LAST ')'. */
export function parseProcStat(stat: string): { ppid: number; startTicks: number; tty: boolean } | null {
  const close = stat.lastIndexOf(')')
  if (close < 0) return null
  const f = stat.slice(close + 2).trim().split(/\s+/)
  // f[0] = state (field 3) → ppid = field 4 = f[1]; starttime = field 22 = f[19].
  const ppid = Number(f[1])
  const startTicks = Number(f[19])
  if (!Number.isFinite(ppid) || !Number.isFinite(startTicks)) return null
  return { ppid, startTicks, tty: Number(f[4]) > 0 } // field 7 = tty_nr
}

/** `btime` (boot time, seconds since epoch) from /proc/stat. */
export function parseBootTime(procStat: string): number | null {
  const m = procStat.match(/^btime\s+(\d+)/m)
  return m ? Number(m[1]) : null
}

/** Normalized dedupe/compare key (resolved, trailing separators dropped,
 *  lower-cased on Windows). Mirrors workspaceRoot.pathKey for plain paths. */
export function cwdKey(p: string, win = process.platform === 'win32'): string {
  const P = win ? nodePath.win32 : nodePath.posix
  let r = P.resolve(p)
  const root = P.parse(r).root
  while (r.length > root.length && (r.endsWith('/') || r.endsWith('\\'))) r = r.slice(0, -1)
  return win ? r.toLowerCase() : r
}

/** One entry per (provider, folder). Running beats recently-active; among running
 *  processes the oldest start time is kept and every pid is listed. Sorted: running
 *  first (newest start first), then recent sessions (most recent first). */
export function dedupeAgents(list: RunningAgent[], win = process.platform === 'win32'): RunningAgent[] {
  const by = new Map<string, RunningAgent>()
  for (const a of list) {
    const k = `${a.provider}\0${cwdKey(a.cwd, win)}`
    const cur = by.get(k)
    if (!cur) { by.set(k, { ...a, pids: a.pid != null ? [a.pid] : a.pids }); continue }
    if (cur.source === 'session' && a.source === 'process') { by.set(k, { ...a, pids: a.pid != null ? [a.pid] : a.pids }); continue }
    if (cur.source === 'process' && a.source === 'process') {
      const pids = [...new Set([...(cur.pids ?? []), ...(a.pid != null ? [a.pid] : [])])].sort((x, y) => x - y)
      const older = (a.startedAt ?? Infinity) < (cur.startedAt ?? Infinity) ? a : cur
      // Prefer an IDE host over "terminal" for the label (the IDE spawned it).
      const host = cur.host !== 'terminal' ? cur.host : a.host
      by.set(k, { ...older, host, label: `${PROVIDER_NAMES[older.provider]} · ${host}`, pid: pids[0], pids })
      continue
    }
    if (cur.source === 'session' && a.source === 'session' && (a.lastActiveAt ?? 0) > (cur.lastActiveAt ?? 0)) by.set(k, a)
  }
  const out = [...by.values()]
  out.sort((x, y) => {
    if (x.source !== y.source) return x.source === 'process' ? -1 : 1
    if (x.source === 'process') return (y.startedAt ?? 0) - (x.startedAt ?? 0)
    return (y.lastActiveAt ?? 0) - (x.lastActiveAt ?? 0)
  })
  return out
}

// ── Linux /proc ──────────────────────────────────────────────────────────────

/** The bits of /proc this scan reads — async (libuv pool), so the caller's
 *  timeout really bounds the scan and the main thread never blocks on /proc. */
export interface ProcReader {
  readdir(dir: string): Promise<string[]>
  readFile(path: string): Promise<string>
  readlink(path: string): Promise<string>
}

/** A process AutoDev started: the CLI loop exports AUTODEV_LOOP_ROOT to itself and
 *  every provider it spawns (also survives reparenting, e.g. the grok keepalive); this
 *  app marks its Operate terminals AUTODEV_APP_PTY. */
export function isAutodevEnv(environ: string): boolean {
  return /(?:^|\0)AUTODEV_(?:LOOP_ROOT|APP_PTY)=/.test(environ)
}

export interface ScanOpts {
  /** This app's own pid: its descendants (operate PTYs, spawned loops) are ours. */
  selfPid: number
  /** True for a cwd AutoDev owns (inside a workspace root). */
  isExcludedCwd: (cwd: string) => boolean
  /** Linux clock ticks per second (USER_HZ — 100 on every mainstream kernel). */
  clkTck?: number
  root?: string
  /** Every agent process, AutoDev's own included, with its command line; one whose
   *  folder can't be read is listed with cwd '' instead of being left out. */
  everything?: { uid: number }
}

/** Running agent processes from a /proc tree (Linux). Unreadable entries — another
 *  user's process (EACCES), a process that just exited — are skipped silently. */
export async function scanProc(fs: ProcReader, opts: ScanOpts): Promise<RunningAgent[]> {
  const root = opts.root ?? '/proc'
  const clk = opts.clkTck ?? 100
  let ents: string[]
  try { ents = await fs.readdir(root) } catch { return [] }
  let btime: number | null = null
  try { btime = parseBootTime(await fs.readFile(`${root}/stat`)) } catch { /* no start times */ }
  type Stat = ReturnType<typeof parseProcStat>
  const statCache = new Map<number, Stat>()
  const stat = async (pid: number): Promise<Stat> => {
    if (!statCache.has(pid)) {
      let st: Stat = null
      try { st = parseProcStat(await fs.readFile(`${root}/${pid}/stat`)) } catch { /* gone */ }
      statCache.set(pid, st)
    }
    return statCache.get(pid) ?? null
  }
  const argvOf = async (pid: number): Promise<string[]> => {
    try { return (await fs.readFile(`${root}/${pid}/cmdline`)).split('\0').filter(Boolean) } catch { return [] }
  }
  /** Descends from this app or from an AutoDev loop/supervisor/bridge? */
  const ownedByAutodev = async (pid: number): Promise<boolean> => {
    let cur = (await stat(pid))?.ppid ?? 0
    for (let depth = 0; depth < 16 && cur > 1; depth++) {
      if (cur === opts.selfPid) return true
      if (isAutodevOwnerArgv(await argvOf(cur))) return true
      cur = (await stat(cur))?.ppid ?? 0
    }
    return false
  }

  const ours = async (pid: number, ent: string): Promise<boolean> => {
    try { if (isAutodevEnv(await fs.readFile(`${root}/${ent}/environ`))) return true } catch { /* unreadable: ancestry decides */ }
    return ownedByAutodev(pid)
  }

  const out: RunningAgent[] = []
  for (const ent of ents) {
    if (!/^\d+$/.test(ent)) continue
    const pid = Number(ent)
    if (pid === opts.selfPid) continue
    try {
      const comm = (await fs.readFile(`${root}/${ent}/comm`)).trim().toLowerCase()
      // (npm installs Claude Code's program as `claude.exe` on every system.)
      if (comm && !AGENT_COMMS.has(comm.replace(/\.exe$/, ''))) continue
    } catch { /* unreadable comm: fall through to the cmdline check */ }
    const argv = await argvOf(pid)
    const cls = classifyAgentArgv(argv)
    if (!cls) continue
    let cwd: string
    try { cwd = await fs.readlink(`${root}/${ent}/cwd`) } catch {
      // another user's / gone
      if (!opts.everything) continue
      let uid = NaN
      try { uid = Number((await fs.readFile(`${root}/${ent}/status`)).match(/^Uid:\s+(\d+)/m)?.[1]) } catch { continue }
      if (uid === opts.everything.uid) out.push({ provider: cls.provider, cwd: '', host: cls.host, label: '', source: 'process', pid, argv, startTicks: (await stat(pid))?.startTicks, ...(cls.oneShot ? { oneShot: true } : {}), ...(await ours(pid, ent) ? { owned: true } : {}) })
      continue
    }
    if (opts.everything) {
      const st = await stat(pid)
      out.push({ provider: cls.provider, cwd, host: cls.host, label: '', source: 'process', pid, argv, tty: st?.tty, startTicks: st?.startTicks, ...(cls.oneShot ? { oneShot: true } : {}), ...(await ours(pid, ent) ? { owned: true } : {}) })
      continue
    }
    if (!cwd || cwd.endsWith(' (deleted)') || cwd === '/') continue
    if (opts.isExcludedCwd(cwd)) continue
    try { if (isAutodevEnv(await fs.readFile(`${root}/${ent}/environ`))) continue } catch { /* unreadable: ancestry decides */ }
    if (await ownedByAutodev(pid)) continue
    const st = await stat(pid)
    const startedAt = st && btime != null ? Math.round(btime * 1000 + (st.startTicks / clk) * 1000) : undefined
    out.push({ provider: cls.provider, cwd, host: cls.host, label: `${PROVIDER_NAMES[cls.provider]} · ${cls.host}`, source: 'process', pid, startedAt, tty: st?.tty, ...(cls.oneShot ? { oneShot: true } : {}) })
  }
  return out
}

// ── macOS ps + lsof ──────────────────────────────────────────────────────────

export interface PsRow { pid: number; ppid: number; uid: number; startedAt?: number; command: string }

/** `ps -axo pid=,ppid=,uid=,lstart=,command=` rows (lstart = 5 tokens, e.g.
 *  "Mon Dec 16 10:00:00 2026"). */
export function parsePs(text: string): PsRow[] {
  const out: PsRow[] = []
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/)
    if (!m) continue
    const t = Date.parse(m[4].replace(/^\S+\s+/, ''))
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), startedAt: Number.isFinite(t) ? t : undefined, command: m[5] })
  }
  return out
}

/** `lsof -a -d cwd -Fn -p …` → pid → cwd. */
export function parseLsofCwd(text: string): Map<number, string> {
  const out = new Map<number, string>()
  let pid = 0
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && pid) out.set(pid, line.slice(1))
  }
  return out
}

/** `ps` joins argv with spaces, so an executable path containing spaces arrives
 *  split. Re-join the shortest prefix whose basename is a known agent/runtime. */
export function argvFromPsCommand(cmd: string): string[] {
  const t = cmd.trim().split(/\s+/)
  for (let k = 1; k <= Math.min(8, t.length); k++) {
    const head = t.slice(0, k).join(' ')
    const b = baseNoExt(head)
    if (BIN_KIND[b] || RUNTIMES.has(b)) return [head, ...t.slice(k)]
  }
  return t
}

/** Running agents from ps rows + a cwd map (macOS). */
export function agentsFromPs(rows: PsRow[], cwds: Map<number, string>, opts: { selfPid: number; uid: number; isExcludedCwd: (cwd: string) => boolean }): RunningAgent[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]))
  const owned = (pid: number): boolean => {
    let cur = byPid.get(pid)?.ppid ?? 0
    for (let d = 0; d < 16 && cur > 1; d++) {
      if (cur === opts.selfPid) return true
      const r = byPid.get(cur)
      if (!r) return false
      if (isAutodevOwnerArgv(argvFromPsCommand(r.command))) return true
      cur = r.ppid
    }
    return false
  }
  const out: RunningAgent[] = []
  for (const r of rows) {
    if (r.uid !== opts.uid || r.pid === opts.selfPid) continue
    const cls = classifyAgentArgv(argvFromPsCommand(r.command))
    if (!cls) continue
    const cwd = cwds.get(r.pid)
    if (!cwd || cwd === '/' || opts.isExcludedCwd(cwd) || owned(r.pid)) continue
    out.push({ provider: cls.provider, cwd, host: cls.host, label: `${PROVIDER_NAMES[cls.provider]} · ${cls.host}`, source: 'process', pid: r.pid, startedAt: r.startedAt, ...(cls.oneShot ? { oneShot: true } : {}) })
  }
  return out
}

/** The ps rows worth an lsof cwd lookup (this user's agent processes). */
export function psAgentPids(rows: PsRow[], uid: number): number[] {
  return rows.filter((r) => r.uid === uid && classifyAgentArgv(argvFromPsCommand(r.command))).map((r) => r.pid)
}

// ── session stores (every OS) ────────────────────────────────────────────────

export interface SessionFs {
  readdir(dir: string): Promise<string[]>
  stat(p: string): Promise<{ mtimeMs: number; isDirectory(): boolean }>
  /** The last `bytes` of a file as utf8. */
  readTail(p: string, bytes: number): Promise<string>
}

/** The `cwd` of the newest transcript line that carries one (Claude jsonl). */
export function cwdFromClaudeJsonlTail(tail: string): string | null {
  const lines = tail.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]
    if (!l.includes('"cwd"')) continue
    try {
      const j = JSON.parse(l) as { cwd?: unknown }
      if (typeof j.cwd === 'string' && j.cwd) return j.cwd
    } catch { /* a partial first line of the tail window */ }
  }
  return null
}

export interface SessionScanOpts {
  home: string
  now: number
  /** Only stores written within this window count (default 30 min). */
  windowMs?: number
  /** Stop scanning after this many stat calls (bounded cost on huge stores). */
  maxStats?: number
  isExcludedCwd: (cwd: string) => boolean
  join?: (...p: string[]) => string
}

/** Recently-active sessions from Claude + grok session stores. */
export async function scanSessionStores(fs: SessionFs, o: SessionScanOpts): Promise<RunningAgent[]> {
  const join = o.join ?? nodePath.join
  const windowMs = o.windowMs ?? 30 * 60_000
  let budget = o.maxStats ?? 4000
  const recent = (m: number): boolean => o.now - m <= windowMs
  const out: RunningAgent[] = []
  const ls = async (d: string): Promise<string[]> => { try { return await fs.readdir(d) } catch { return [] } }
  const st = async (p: string): Promise<{ mtimeMs: number; isDirectory(): boolean } | null> => {
    if (budget-- <= 0) return null
    try { return await fs.stat(p) } catch { return null }
  }

  // Claude: newest recent transcript per project dir → cwd from its last lines.
  const projects = join(o.home, '.claude', 'projects')
  const files: Array<{ file: string; mtimeMs: number }> = []
  for (const d of await ls(projects)) {
    if (budget <= 0) break
    const dir = join(projects, d)
    let best: { file: string; mtimeMs: number } | null = null
    for (const f of await ls(dir)) {
      if (!f.endsWith('.jsonl')) continue
      const s = await st(join(dir, f))
      if (s && recent(s.mtimeMs) && (!best || s.mtimeMs > best.mtimeMs)) best = { file: join(dir, f), mtimeMs: s.mtimeMs }
    }
    if (best) files.push(best)
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const f of files.slice(0, 40)) {
    let tail = ''
    try { tail = await fs.readTail(f.file, 64 * 1024) } catch { continue }
    const cwd = cwdFromClaudeJsonlTail(tail)
    if (!cwd || o.isExcludedCwd(cwd)) continue
    out.push({ provider: 'claude', cwd, host: 'recent session', label: `${PROVIDER_NAMES.claude} · recent session`, source: 'session', lastActiveAt: f.mtimeMs })
  }

  // grok: ~/.grok/sessions/<url-encoded cwd>/<session id>/… (lossless dir name).
  const gs = join(o.home, '.grok', 'sessions')
  for (const enc of await ls(gs)) {
    if (budget <= 0) break
    let cwd: string
    try { cwd = decodeURIComponent(enc) } catch { continue }
    if (!cwd || o.isExcludedCwd(cwd)) continue
    let newest = 0
    for (const id of await ls(join(gs, enc))) {
      const s = (await st(join(gs, enc, id, 'chat_history.jsonl'))) ?? (await st(join(gs, enc, id)))
      if (s && s.mtimeMs > newest) newest = s.mtimeMs
    }
    if (newest && recent(newest)) {
      out.push({ provider: 'grok', cwd, host: 'recent session', label: `${PROVIDER_NAMES.grok} · recent session`, source: 'session', lastActiveAt: newest })
    }
  }
  return out
}

/** Real-fs SessionFs (async, libuv pool). */
export const nodeSessionFs: SessionFs = {
  readdir: (d) => fsp.readdir(d),
  stat: (p) => fsp.stat(p),
  async readTail(p, bytes) {
    const fh = await fsp.open(p, 'r')
    try {
      const { size } = await fh.stat()
      const len = Math.min(size, bytes)
      const buf = Buffer.alloc(len)
      await fh.read(buf, 0, len, size - len)
      return buf.toString('utf8')
    } finally { await fh.close() }
  }
}

/** Resolve within `ms` or give up with `fallback` (never rejects). */
export function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms)
    p.then((v) => { clearTimeout(t); resolve(v) }, () => { clearTimeout(t); resolve(fallback) })
  })
}

// ── orchestration ────────────────────────────────────────────────────────────

/** Real /proc reader. */
export const nodeProcReader: ProcReader = {
  readdir: (d) => fsp.readdir(d),
  readFile: (p) => fsp.readFile(p, 'utf8'),
  readlink: (p) => fsp.readlink(p)
}

function execText(cmd: string, args: string[], ms: number): Promise<string> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: ms, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (_err, stdout) => resolve(String(stdout ?? '')))
    } catch { resolve('') }
  })
}

export interface DetectOpts {
  isExcludedCwd: (cwd: string) => boolean
  platform?: NodeJS.Platform
  selfPid?: number
  home?: string
  now?: number
  /** Overall budget for each source (ms). */
  timeoutMs?: number
  /** Include recently-active session stores (default true). */
  sessions?: boolean
  /** Include one-off scripted runs (default true). */
  oneShots?: boolean
  /** Reject when the process list took too long, instead of answering "none". */
  strict?: boolean
}

/**
 * Every agent running (or recently active) on this machine, deduped by
 * provider + folder, AutoDev's own excluded. Bounded: each source gets
 * `timeoutMs` (default 3s) and a slow/failed source just contributes nothing.
 * Call on demand (a modal opening, a Refresh click) — never on a poll.
 */
export async function detectRunningAgents(o: DetectOpts): Promise<RunningAgent[]> {
  const platform = o.platform ?? process.platform
  const selfPid = o.selfPid ?? process.pid
  const ms = o.timeoutMs ?? 3000
  const home = o.home ?? homedir()
  const procs: Promise<RunningAgent[]> = (async () => {
    if (platform === 'linux') return scanProc(nodeProcReader, { selfPid, isExcludedCwd: o.isExcludedCwd })
    if (platform === 'darwin') {
      const rows = parsePs(await execText('ps', ['-axo', 'pid=,ppid=,uid=,lstart=,command='], ms))
      const uid = typeof process.getuid === 'function' ? process.getuid() : -1
      const pids = psAgentPids(rows, uid).slice(0, 200)
      if (!pids.length) return []
      const cwds = parseLsofCwd(await execText('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', pids.join(',')], ms))
      return agentsFromPs(rows, cwds, { selfPid, uid, isExcludedCwd: o.isExcludedCwd })
    }
    return [] // Windows: no cheap per-process cwd — session stores only.
  })()
  const sessions: Promise<RunningAgent[]> = o.sessions === false
    ? Promise.resolve([])
    : scanSessionStores(nodeSessionFs, { home, now: o.now ?? Date.now(), isExcludedCwd: o.isExcludedCwd })
  const [found, b] = await Promise.all([within<RunningAgent[] | null>(procs, ms, null), within(sessions, ms, [])])
  if (!found && o.strict) throw new Error('The process list took too long.')
  const a = found ?? []
  return dedupeAgents([...a.filter((x) => o.oneShots !== false || !x.oneShot), ...b], platform === 'win32')
}

/** Whether `pid` is still an agent session in `cwd` — one process looked at instead of
 *  a whole scan. Reads only. Elsewhere than Linux its existence says nothing (the number
 *  may belong to another program by now), so its command and start time must match. */
export async function agentStillIn(
  pid: number, cwd: string, startedAt?: number, platform: NodeJS.Platform = process.platform, fs: ProcReader = nodeProcReader,
  ps: (pid: number) => Promise<string> = (p) => execText('ps', ['-o', 'pid=,ppid=,uid=,lstart=,command=', '-p', String(p)], 3000)
): Promise<boolean> {
  try {
    if (platform === 'win32') return false
    if (platform !== 'linux') {
      const row = parsePs(await ps(pid)).find((r) => r.pid === pid)
      const cls = row && classifyAgentArgv(argvFromPsCommand(row.command))
      return !!cls && !cls.oneShot && startedAt !== undefined && row?.startedAt === startedAt
    }
    if (cwdKey(await fs.readlink(`/proc/${pid}/cwd`), false) !== cwdKey(cwd, false)) return false
    const cls = classifyAgentArgv((await fs.readFile(`/proc/${pid}/cmdline`)).split('\0').filter(Boolean))
    return !!cls && !cls.oneShot
  } catch { return false }
}

/**
 * Claude Code keeps `~/.claude/sessions/<pid>.json` for a running session: which
 * conversation it has open, whatever folder it was started in. Files of ended processes
 * stay behind and process numbers are reused, so it only counts when its recorded start
 * is this process's (exact on Linux, within a minute where only the clock time is known).
 */
export function claudeSessionRecord(text: string, p: { pid: number; startTicks?: number; startedAt?: number }): { sessionId: string } | null {
  let r: { pid?: unknown; sessionId?: unknown; procStart?: unknown; startedAt?: unknown }
  try { r = JSON.parse(text) as typeof r } catch { return null }
  if (!r || r.pid !== p.pid || typeof r.sessionId !== 'string' || !r.sessionId) return null
  const same = p.startTicks !== undefined
    ? String(r.procStart) === String(p.startTicks)
    : p.startedAt !== undefined && typeof r.startedAt === 'number' && r.startedAt >= p.startedAt - 2000 && r.startedAt - p.startedAt < 60_000
  return same ? { sessionId: r.sessionId } : null
}

/** Split a Windows command line into arguments (quotes group, as CommandLineToArgvW). */
export function splitWindowsCommandLine(line: string): string[] {
  return (line.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []).map((x) => x.replace(/"/g, ''))
}

/** `Win32_Process | Select ProcessId,CommandLine,ExecutablePath | ConvertTo-Json` → agent
 *  processes; null when the output isn't a process list (blocked, timed out). */
export function parseWindowsProcesses(json: string, selfPid = -1): RunningAgent[] | null {
  let rows: unknown
  try { rows = JSON.parse(json) } catch { return null }
  if (!Array.isArray(rows) || !rows.length) return null
  type Row = { ProcessId?: number; ParentProcessId?: number; CommandLine?: string | null; ExecutablePath?: string | null; CreationDate?: string | null }
  const list = (rows as Row[]).map((r) => ({ r, argv: splitWindowsCommandLine(String(r?.CommandLine || (r?.ExecutablePath ? `"${r.ExecutablePath}"` : ''))) }))
  const byPid = new Map(list.map((x) => [x.r?.ProcessId, x]))
  const owned = (pid?: number): boolean => {
    let cur = byPid.get(pid)?.r.ParentProcessId
    for (let d = 0; d < 16 && cur; d++) {
      if (cur === selfPid) return true
      const p = byPid.get(cur)
      if (!p) return false
      if (isAutodevOwnerArgv(p.argv)) return true
      cur = p.r.ParentProcessId
    }
    return false
  }
  const out: RunningAgent[] = []
  for (const { r, argv } of list) {
    const cls = classifyAgentArgv(argv)
    const ms = Number(/\/Date\((\d+)/.exec(String(r?.CreationDate ?? ''))?.[1])
    if (cls) out.push({ provider: cls.provider, cwd: '', host: cls.host, label: '', source: 'process', pid: r.ProcessId, argv, ...(ms ? { startedAt: ms } : {}), ...(cls.oneShot ? { oneShot: true } : {}), ...(owned(r.ProcessId) ? { owned: true } : {}) })
  }
  return out
}

/** PowerShell alone can take many seconds to start on a busy PC. */
export const scanTimeoutMs = (platform: NodeJS.Platform): number => (platform === 'win32' ? 20_000 : 5000)

/** The process list for starting several agents in a row: on Windows one for all of them
 *  (each costs a PowerShell start), elsewhere a fresh look before each. */
export function batchScan(platform: NodeJS.Platform = process.platform, scan: () => Promise<RunningAgent[] | null> = agentProcessesNow): () => Promise<RunningAgent[] | null> {
  if (platform !== 'win32') return () => scan()
  let one: Promise<RunningAgent[] | null> | undefined
  return () => (one ??= scan())
}

/**
 * EVERY agent process of this user right now, with command lines — for deciding whether
 * a conversation is open somewhere before opening it here. Null when that can't be told
 * (the list couldn't be read, or took too long); never a silently short list.
 */
export async function agentProcessesNow(o: { platform?: NodeJS.Platform; timeoutMs?: number; home?: string } = {}): Promise<RunningAgent[] | null> {
  const platform = o.platform ?? process.platform
  const ms = o.timeoutMs ?? scanTimeoutMs(platform)
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1
  const run = async (): Promise<RunningAgent[] | null> => {
    if (platform === 'linux') {
      await fsp.readFile(`/proc/${process.pid}/stat`) // throws when /proc isn't usable
      return scanProc(nodeProcReader, { selfPid: process.pid, isExcludedCwd: () => false, everything: { uid } })
    }
    if (platform === 'darwin') {
      const rows = parsePs(await execText('ps', ['-axo', 'pid=,ppid=,uid=,lstart=,command='], ms))
      if (!rows.length) return null
      const pids = psAgentPids(rows, uid)
      const cwds = pids.length ? parseLsofCwd(await execText('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', pids.join(',')], ms)) : new Map<number, string>()
      const parents = new Map(rows.map((r) => [r.pid, r]))
      const owned = (pid: number): boolean => {
        for (let cur = parents.get(pid)?.ppid ?? 0, d = 0; d < 16 && cur > 1; d++) {
          if (cur === process.pid) return true
          const r = parents.get(cur)
          if (!r) return false
          if (isAutodevOwnerArgv(argvFromPsCommand(r.command))) return true
          cur = r.ppid
        }
        return false
      }
      return rows.filter((r) => pids.includes(r.pid)).flatMap((r) => {
        const argv = argvFromPsCommand(r.command)
        const cls = classifyAgentArgv(argv)
        return cls ? [{ provider: cls.provider, cwd: cwds.get(r.pid) ?? '', host: cls.host, label: '', source: 'process' as const, pid: r.pid, argv, startedAt: r.startedAt, ...(owned(r.pid) ? { owned: true } : {}), ...(cls.oneShot ? { oneShot: true } : {}) }] : []
      })
    }
    if (platform === 'win32') {
      return parseWindowsProcesses(await execText('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'ConvertTo-Json -Compress @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,ExecutablePath,@{n="CreationDate";e={"/Date(" + [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() + ")/"}})'], ms), process.pid)
    }
    return null
  }
  const list = await within(run().catch(() => null), ms, null)
  // What each Claude has open, by its own account: its folder doesn't tell (a
  // conversation can be opened from anywhere).
  const dir = nodePath.join(o.home ?? homedir(), '.claude', 'sessions')
  await Promise.all((list ?? []).map(async (p) => {
    if (p.provider !== 'claude' || p.pid == null) return
    let text: string
    try { text = await fsp.readFile(nodePath.join(dir, `${p.pid}.json`), 'utf8') } catch { return }
    const record = claudeSessionRecord(text, { pid: p.pid, startTicks: p.startTicks, startedAt: p.startedAt })
    if (record) p.record = record
  }))
  return list
}
