/**
 * IPC input checks for the privileged renderer channels (shell:openPath,
 * cli:run, pty:spawn, and the path-taking handlers next to them).
 *
 * A compromised renderer shares no Node, but it can call the preload. These
 * checks run in the main process before any of those calls touch the disk, the
 * bundled CLI, or a shell. The module is Electron-free so the node test runner
 * can import it directly.
 *
 * Paths must resolve inside a known workspace or an app directory. A symlink
 * that points out of those directories is rejected. cli:run only accepts the
 * subcommands the UI actually sends, and never a shell. pty:spawn either runs
 * an allow-listed provider command or a direct `node <cli> start <dir> -p
 * <provider>` argv — never an arbitrary string handed to bash/cmd.
 */
import { lstatSync } from 'node:fs'
import * as nodePath from 'node:path'
import { OPERATE_KICK_PROMPT } from './operateCommand'
import { LAUNCHABLE_PROVIDER_IDS } from './runnerDefaults'

const SHELL_META = /[;&|`$<>\n\r\\\u0000"&]/
/** Bytes that are not a single argv element the CLI can store (NUL, newlines). */
const CONTROL = /[\u0000-\u001f\u007f]/
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const CONFIG_KEY = /^[A-Za-z][A-Za-z0-9_]{0,64}$/
const PROVIDER_TOKEN = /^[A-Za-z0-9._-]{1,64}$/
const PROVIDERS = new Set<string>(LAUNCHABLE_PROVIDER_IDS)
/** A bare executable name resolved on PATH (`node`, `node.exe`). */
const BARE_BIN = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/

const LAUNCH_ENV_FLAGS = new Set(['NODE_NO_WARNINGS', 'ELECTRON_RUN_AS_NODE', 'AUTODEV_GROK_LEADER', 'AUTODEV_ATTACHED'])
const LAUNCH_UNSET = new Set(['AUTODEV_ATTACHED', 'AUTODEV_EXIT_WITH_PARENT', 'ELECTRON_RUN_AS_NODE'])

export type Realpath = (p: string) => string | null

export type GuardOk<T> = { ok: true } & T
export type GuardNo = { ok: false; error: string }

function no(error: string): GuardNo {
  return { ok: false, error }
}

function normalize(p: string): string {
  return nodePath.resolve(p)
}

/**
 * Absolute path with symlinks resolved one component at a time.
 * `path.resolve` deletes `..` before looking at the disk, so
 * `<root>/link/..` looks like `<root>` even when `link` points at `/etc`
 * and a later chdir lands outside. Walking component-by-component applies
 * `..` to the real directory. A missing tail (an `init` that has not created
 * the folder yet) stays appended to the real ancestor. Returns null when `p`
 * is not absolute.
 */
export function canonicalPath(p: string, realpath?: Realpath): string | null {
  if (typeof p !== 'string' || !p.trim() || !nodePath.isAbsolute(p)) return null
  const root = nodePath.parse(p).root
  const parts = p.slice(root.length).split(/[/\\]+/).filter(Boolean)
  let cur = root
  const pending: string[] = []
  for (const part of parts) {
    if (part === '.') continue
    if (pending.length > 0) {
      if (part === '..') pending.pop()
      else pending.push(part)
      continue
    }
    if (part === '..') {
      if (cur !== root) cur = nodePath.dirname(cur)
      continue
    }
    const next = nodePath.join(cur, part)
    if (!realpath) {
      cur = next
      continue
    }
    const real = realpath(next)
    if (real && nodePath.isAbsolute(real)) cur = normalize(real)
    else if (isSymlink(next)) return null
    else pending.push(part)
  }
  const target = pending.length > 0 ? nodePath.resolve(cur, ...pending) : cur
  if (target !== root && target.endsWith(nodePath.sep)) return target.slice(0, -1)
  return target
}

/** True when `p` is a symlink. A dangling link makes `realpath` fail like a missing path. */
function isSymlink(p: string): boolean {
  try { return lstatSync(p).isSymbolicLink() } catch { return false }
}

/** True when `child` is `parent` or a directory inside it (not a prefix sibling). */
function inside(child: string, parent: string): boolean {
  const c = normalize(child)
  const p = normalize(parent)
  // A parent of `/` (or `C:\`) would match every absolute path.
  if (p === nodePath.parse(p).root) return false
  if (c === p) return true
  const prefix = p.endsWith(nodePath.sep) ? p : p + nodePath.sep
  return c.startsWith(prefix)
}

/** A filesystem root (`/` or `C:\`) must never become an allow-all. */
function usableRoot(r: string): boolean {
  if (!r.trim() || !nodePath.isAbsolute(r)) return false
  const abs = normalize(r)
  return abs !== nodePath.parse(abs).root
}

function rootsOf(roots: readonly string[]): string[] {
  return roots.filter((r) => typeof r === 'string' && usableRoot(r))
}

/**
 * `p` is an absolute path inside one of `roots`. When `realpath` is given, a
 * symlink (or an ancestor of a not-yet-created path) that resolves outside
 * those roots is rejected. A missing path is allowed when its nearest existing
 * ancestor stays inside a root — `init` creates the directory.
 */
export function pathAllowed(p: unknown, roots: readonly string[], realpath?: Realpath): boolean {
  if (typeof p !== 'string') return false
  const abs = canonicalPath(p, realpath)
  if (!abs) return false
  const list = rootsOf(roots)
  if (list.length === 0) return false
  return list.some((r) => {
    const parent = canonicalPath(r, realpath)
    // A root that is a symlink to `/` must not become an allow-all.
    if (!parent || parent === nodePath.parse(parent).root) return false
    return inside(abs, parent)
  })
}

function sameFile(a: string, b: string, realpath?: Realpath): boolean {
  const ra = canonicalPath(a, realpath)
  const rb = canonicalPath(b, realpath)
  return !!ra && !!rb && ra === rb
}

export function validateOpenPath(p: unknown, roots: readonly string[], realpath?: Realpath): GuardOk<{ path: string }> | GuardNo {
  if (typeof p !== 'string' || !pathAllowed(p, roots, realpath)) return no('Refusing to open a path outside a workspace or app folder.')
  return { ok: true, path: canonicalPath(p, realpath) as string }
}

/**
 * A file the user just confirmed in a native save dialog, or a path already
 * inside a workspace / app directory.
 */
export function validateOutputPath(
  p: unknown,
  roots: readonly string[],
  granted: readonly string[],
  realpath?: Realpath
): GuardOk<{ path: string }> | GuardNo {
  if (typeof p !== 'string' || !p.trim() || !nodePath.isAbsolute(p)) {
    return no('Refusing to write a path outside a workspace or app folder.')
  }
  const abs = canonicalPath(p, realpath)
  if (!abs) return no('Refusing to write a path outside a workspace or app folder.')
  for (const g of granted) {
    if (typeof g === 'string' && g.trim() && sameFile(abs, g, realpath)) return { ok: true, path: abs }
  }
  if (pathAllowed(abs, roots, realpath)) return { ok: true, path: abs }
  return no('Refusing to write a path outside a workspace or app folder.')
}

function safeValue(s: string): boolean {
  return s.length <= 512 && !SHELL_META.test(s) && !/(^|\/)\.\.(\/|$)/.test(s) && !s.startsWith('~')
}

/**
 * Office and agent names are free text (`R&D`, `Design & Research`, quotes).
 * `cli:run` is `execFile`, so those characters are not a shell. Control
 * characters, `~`, and absolute paths are still rejected.
 */
function sessionLabel(s: string): boolean {
  return s.length >= 1 && s.length <= 200 && !CONTROL.test(s) && !s.startsWith('~') && !nodePath.isAbsolute(s) && !/(^|[/\\])\.\.([/\\]|$)/.test(s)
}

function asArgs(args: unknown): string[] | null {
  if (!Array.isArray(args) || args.length < 1 || args.length > 16) return null
  const out: string[] = []
  for (const a of args) {
    if (typeof a !== 'string' || a.length > 4096 || CONTROL.test(a)) return null
    out.push(a)
  }
  return out
}

function pathArg(p: string, roots: readonly string[], realpath?: Realpath): boolean {
  return pathAllowed(p, roots, realpath)
}

/**
 * Renderer `cli:run` — argv for the bundled `autodev` binary via execFile,
 * never a shell. Only the subcommands the desktop UI sends are accepted, and
 * every absolute path has to sit in a known root.
 */
export function validateCliRun(
  args: unknown,
  cwd: unknown,
  roots: readonly string[],
  realpath?: Realpath
): GuardOk<{ args: string[]; cwd?: string }> | GuardNo {
  const list = asArgs(args)
  if (!list) return no('Refusing cli:run: arguments are not allowed.')
  let cwdOut: string | undefined
  if (cwd !== undefined && cwd !== null && cwd !== '') {
    if (typeof cwd !== 'string' || !pathArg(cwd, roots, realpath)) return no('Refusing cli:run: path is outside a workspace or app folder.')
    cwdOut = canonicalPath(cwd, realpath) ?? undefined
    if (!cwdOut) return no('Refusing cli:run: path is outside a workspace or app folder.')
  }
  const cmd = list[0]
  if (cmd === 'config') return checkConfig(list, cwdOut, roots, realpath)
  if (cmd === 'init') return checkInit(list, cwdOut, roots, realpath)
  if (cmd === 'mcp') return checkMcp(list, cwdOut, roots, realpath)
  return no('Refusing cli:run: command is not allowed.')
}

function checkConfig(args: string[], cwd: string | undefined, roots: readonly string[], realpath?: Realpath): GuardOk<{ args: string[]; cwd?: string }> | GuardNo {
  const sub = args[1]
  if (sub !== 'get' && sub !== 'set') return no('Refusing cli:run: command is not allowed.')
  const key = args[2]
  if (typeof key !== 'string' || !CONFIG_KEY.test(key)) return no('Refusing cli:run: arguments are not allowed.')
  let path: string | undefined
  if (sub === 'get') {
    if (args.length !== 3 && args.length !== 4) return no('Refusing cli:run: arguments are not allowed.')
    path = args[3]
  } else {
    if (args.length !== 4 && args.length !== 5) return no('Refusing cli:run: arguments are not allowed.')
    const valueOk = key === 'sessionName' ? sessionLabel(args[3]) : safeValue(args[3]) && !nodePath.isAbsolute(args[3])
    if (!valueOk) return no('Refusing cli:run: arguments are not allowed.')
    path = args[4]
  }
  if (path !== undefined) {
    const canon = canonicalPath(path, realpath)
    if (!canon || !pathArg(path, roots, realpath)) return no('Refusing cli:run: path is outside a workspace or app folder.')
    args = args.slice()
    args[args.length - 1] = canon
  }
  return { ok: true, args, ...(cwd ? { cwd } : {}) }
}

function checkInit(args: string[], cwd: string | undefined, roots: readonly string[], realpath?: Realpath): GuardOk<{ args: string[]; cwd?: string }> | GuardNo {
  if (args.length < 2 || args.length > 6) return no('Refusing cli:run: arguments are not allowed.')
  const initDir = canonicalPath(args[1], realpath)
  if (!initDir || !pathArg(args[1], roots, realpath)) return no('Refusing cli:run: path is outside a workspace or app folder.')
  args = args.slice()
  args[1] = initDir
  let provider = false
  let session = false
  for (let i = 2; i < args.length; i++) {
    const flag = args[i]
    if (flag === '--provider') {
      if (provider || i + 1 >= args.length || !PROVIDER_TOKEN.test(args[i + 1])) return no('Refusing cli:run: arguments are not allowed.')
      provider = true
      i++
      continue
    }
    if (flag === '--session-name') {
      if (session || i + 1 >= args.length || !sessionLabel(args[i + 1])) return no('Refusing cli:run: arguments are not allowed.')
      session = true
      i++
      continue
    }
    return no('Refusing cli:run: arguments are not allowed.')
  }
  return { ok: true, args, ...(cwd ? { cwd } : {}) }
}

function checkMcp(args: string[], cwd: string | undefined, roots: readonly string[], realpath?: Realpath): GuardOk<{ args: string[]; cwd?: string }> | GuardNo {
  const sub = args[1]
  if (sub === 'demo-key') {
    if (args.length !== 2 && !(args.length === 3 && args[2] === '--json')) return no('Refusing cli:run: arguments are not allowed.')
    if (!cwd) return no('Refusing cli:run: path is outside a workspace or app folder.')
    return { ok: true, args, cwd }
  }
  if (sub === 'remove') {
    if (args.length !== 3 && args.length !== 4) return no('Refusing cli:run: arguments are not allowed.')
    const name = args[2]
    if (!name || name.length > 128 || SHELL_META.test(name) || /\s/.test(name) || name.includes('..') || name.startsWith('/') || name.startsWith('~')) {
      return no('Refusing cli:run: arguments are not allowed.')
    }
    if (args[3] !== undefined) {
      const canon = canonicalPath(args[3], realpath)
      if (!canon || !pathArg(args[3], roots, realpath)) return no('Refusing cli:run: path is outside a workspace or app folder.')
      args = args.slice()
      args[3] = canon
    }
    if (!cwd && args[3] === undefined) return no('Refusing cli:run: path is outside a workspace or app folder.')
    return { ok: true, args, ...(cwd ? { cwd } : {}) }
  }
  return no('Refusing cli:run: command is not allowed.')
}

const KICK = `'${OPERATE_KICK_PROMPT}'`

/** Shell lines the app itself builds for a provider TUI. Anything else is rejected. */
function commandAllowed(command: string): boolean {
  if (SHELL_META.test(command)) return false
  const t = command.trim()
  if (t !== command.trim()) return false
  if (t === '') return true
  const fixed = new Set([
    'claude',
    'claude --continue',
    `claude ${KICK}`,
    `claude --continue ${KICK}`,
    `claude --mcp-config .autodev/office-mcp.json ${KICK}`,
    'grok',
    'grok --continue',
    'grok --always-approve',
    'grok login --device-code',
    `grok --always-approve ${KICK}`,
    `grok --continue --always-approve ${KICK}`,
    'opencode',
    `opencode --prompt ${KICK}`,
    'copilot',
    `copilot -i ${KICK}`
  ])
  if (fixed.has(t)) return true
  let m = /^claude --resume (\S+)$/.exec(t)
  if (m && SESSION_ID.test(m[1])) return true
  m = /^opencode --session (\S+)$/.exec(t)
  if (m && SESSION_ID.test(m[1])) return true
  m = /^copilot --resume=(\S+)$/.exec(t)
  if (m && SESSION_ID.test(m[1])) return true
  return false
}

export interface PtyGuardContext {
  roots: readonly string[]
  /** Node binaries the app itself would spawn (system Node, or the app binary). */
  nodeBins: readonly string[]
  /** Absolute path of the bundled CLI entry, or null when it cannot be resolved. */
  cliJs: string | null
  realpath?: Realpath
}

interface LaunchLike {
  file?: unknown
  args?: unknown
  env?: unknown
  unset?: unknown
}

function launchOf(opts: Record<string, unknown>): LaunchLike | null {
  const launch = opts.launch
  if (launch === undefined || launch === null) return null
  if (typeof launch !== 'object') return null
  return launch as LaunchLike
}

/**
 * `pty:spawn`. An empty command is a plain terminal whose argv is chosen here
 * (`bash -il` / `cmd.exe`), not by the renderer — and only inside a known
 * directory. Any other command must be one of the provider lines the app
 * builds. A `launch` object is the ACP loop: Node + the bundled CLI + `start`,
 * with an allow-listed environment and no shell.
 */
export function validatePtySpawn(id: unknown, opts: unknown, ctx: PtyGuardContext): GuardOk<{ cwd: string }> | GuardNo {
  if (typeof id !== 'string' || id.length < 1 || id.length > 1024 || id.includes('\0')) return no('Refusing pty:spawn: arguments are not allowed.')
  if (!opts || typeof opts !== 'object') return no('Refusing pty:spawn: arguments are not allowed.')
  const o = opts as Record<string, unknown>
  if (typeof o.cwd !== 'string' || !pathAllowed(o.cwd, ctx.roots, ctx.realpath)) return no('Refusing pty:spawn: path is outside a workspace or app folder.')
  const cwd = canonicalPath(o.cwd, ctx.realpath)
  if (!cwd) return no('Refusing pty:spawn: path is outside a workspace or app folder.')
  if (o.cols !== undefined && (typeof o.cols !== 'number' || !Number.isFinite(o.cols))) return no('Refusing pty:spawn: arguments are not allowed.')
  if (o.rows !== undefined && (typeof o.rows !== 'number' || !Number.isFinite(o.rows))) return no('Refusing pty:spawn: arguments are not allowed.')
  if (o.keepShell !== undefined && typeof o.keepShell !== 'boolean') return no('Refusing pty:spawn: arguments are not allowed.')
  if (o.gen !== undefined && (typeof o.gen !== 'number' || !Number.isFinite(o.gen))) return no('Refusing pty:spawn: arguments are not allowed.')
  if (o.command !== undefined && typeof o.command !== 'string') return no('Refusing pty:spawn: arguments are not allowed.')
  const launch = launchOf(o)
  // Any launch object is a direct exec. A blank or whitespace `file` is still
  // truthy in the spawner (`opts.launch?.file`), so it must not fall through
  // to the shell command while its argv rides along.
  if (o.launch !== undefined && o.launch !== null) {
    if (!launch) return no('Refusing pty:spawn: launch is not allowed.')
    const rawFile = typeof launch.file === 'string' ? launch.file : ''
    if (!rawFile.trim() || !validateDirectLaunch(launch, cwd, ctx)) return no('Refusing pty:spawn: launch is not allowed.')
    return { ok: true, cwd }
  }
  const command = typeof o.command === 'string' ? o.command : ''
  if (!commandAllowed(command)) return no('Refusing pty:spawn: command is not allowed.')
  return { ok: true, cwd }
}

function validateDirectLaunch(launch: LaunchLike, cwd: string, ctx: PtyGuardContext): boolean {
  if (!ctx.cliJs || !Array.isArray(launch.args) || launch.args.length !== 5) return false
  const file = typeof launch.file === 'string' ? launch.file : ''
  // nodeRunner() may pick a bare `node` (found on PATH: Windows, Homebrew, nvm) —
  // the app itself chose that name, so an exact match is the same binary.
  const bareSame = (b: string): boolean => b === file && BARE_BIN.test(b)
  if (!ctx.nodeBins.some((b) => typeof b === 'string' && b.trim() && (bareSame(b) || sameFile(file, b, ctx.realpath)))) return false
  const args = launch.args
  if (!args.every((a) => typeof a === 'string')) return false
  const [cli, sub, dir, flag, provider] = args as string[]
  if (!sameFile(cli, ctx.cliJs, ctx.realpath)) return false
  if (sub !== 'start' || flag !== '-p') return false
  if (!PROVIDERS.has(provider)) return false
  if (!pathAllowed(dir, ctx.roots, ctx.realpath) || !sameFile(dir, cwd, ctx.realpath)) return false
  if (launch.env !== undefined) {
    if (!launch.env || typeof launch.env !== 'object' || Array.isArray(launch.env)) return false
    for (const [k, v] of Object.entries(launch.env as Record<string, unknown>)) {
      if (typeof v !== 'string') return false
      if (k === 'AUTODEV_WORKSPACE_ROOT') {
        if (!pathAllowed(v, ctx.roots, ctx.realpath)) return false
        continue
      }
      if (!LAUNCH_ENV_FLAGS.has(k) || v !== '1') return false
    }
  }
  if (launch.unset !== undefined) {
    if (!Array.isArray(launch.unset)) return false
    for (const u of launch.unset) {
      if (typeof u !== 'string' || !LAUNCH_UNSET.has(u)) return false
    }
  }
  return true
}

/**
 * Log a refusal without echoing renderer-controlled argv (log injection, secrets).
 * `error` is one of the fixed strings above. Newlines are flattened so a message
 * cannot forge a second log line.
 */
export function logIpcRefusal(channel: string, error: string, write: (line: string) => void = (line) => console.error(line)): void {
  const safe = String(error).replace(/[\r\n]/g, ' ').slice(0, 300)
  write(`[ipc] refused ${channel}: ${safe}`)
}
