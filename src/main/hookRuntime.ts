/**
 * Node runtime baked into commands a third-party tool will execute later
 * (Claude/Copilot hooks, MCP stdio entries).
 *
 * The desktop app often runs the bundled CLI with its own Electron binary and
 * ELECTRON_RUN_AS_NODE=1. Inside that process `process.execPath` is the app,
 * not node. A hook command that records that path opens the app window on
 * every tool event. These helpers never return that binary as a hook runtime.
 *
 * Electron-free. Path joins follow the *target* platform (tests pass win32
 * while running on Linux), not the host's `path` module.
 */
import nodePath from 'path'
import { parseMcpText, editJson, isAutodevHookEntry } from './mcpJsonEdit'

export const HOOK_NODE_ENV = 'AUTODEV_HOOK_NODE'
export const SKIP_HOOKS_ENV = 'AUTODEV_SKIP_HOOKS'

/** Shown when hooks are not installed because no real Node binary exists. */
export const NO_NODE_HOOK_NOTICE =
  'AutoDev could not find a Node.js runtime, so it did not install Claude or Copilot hooks. A hook pointed at this app would open a window on every tool event instead of running. Install Node.js and restart AutoDev.'

/** Shown when existing hook commands already point at an app binary and this CLI cannot repair them. */
export const HOOK_REPAIR_UNAVAILABLE_NOTICE =
  'AutoDev hook commands point at an app binary instead of Node.js, so a tool event can open a window instead of running the hook. This version of the CLI cannot repair them yet. Install Node.js and restart AutoDev.'

const NODE_BASE = /^node(js)?(\.exe|\.cmd)?$/i

function P(platform: NodeJS.Platform): typeof nodePath.win32 | typeof nodePath.posix {
  return platform === 'win32' ? nodePath.win32 : nodePath.posix
}

export function isNodeBasename(exe: string, platform: NodeJS.Platform = 'linux'): boolean {
  return NODE_BASE.test(P(platform).basename(exe))
}

/** Compare paths the way the target platform does (Windows is case-insensitive). */
export function sameBinaryPath(a: string, b: string, platform: NodeJS.Platform): boolean {
  const norm = (p: string): string => {
    const n = P(platform).normalize(p).replace(/[\\/]+$/, '')
    return platform === 'win32' ? n.toLowerCase() : n
  }
  const left = norm(a)
  const right = norm(b)
  if (left === right) return true
  if (platform === 'win32') return left.replace(/\.exe$/i, '') === right.replace(/\.exe$/i, '')
  return false
}

/** True when `candidate` is this app's Electron binary (never a hook runtime). */
export function isAppBinary(candidate: string, execPath: string, platform: NodeJS.Platform): boolean {
  if (!candidate || !execPath) return false
  return sameBinaryPath(candidate, execPath, platform)
}

export interface ResolveExternalNodeInput {
  platform: NodeJS.Platform
  /** The running app binary. Never returned. */
  execPath: string
  env?: NodeJS.ProcessEnv
  /** Absolute path of a Node binary the app ships, when it ships one. */
  bundledNode?: string | null
  home?: string
  exists?: (p: string) => boolean
}

function pushUnique(out: string[], seen: Set<string>, platform: NodeJS.Platform, value: string | null | undefined): void {
  const v = String(value ?? '').trim()
  if (!v) return
  const key = platform === 'win32' ? P(platform).normalize(v).toLowerCase() : P(platform).normalize(v)
  if (seen.has(key)) return
  seen.add(key)
  out.push(v)
}

/** Absolute node candidates, best first: bundled, AUTODEV_HOOK_NODE, AUTODEV_NODE, PATH, well-known dirs. */
export function externalNodeCandidates(input: ResolveExternalNodeInput): string[] {
  const platform = input.platform
  const pathMod = P(platform)
  const win = platform === 'win32'
  const env = input.env ?? {}
  const exe = win ? 'node.exe' : 'node'
  const out: string[] = []
  const seen = new Set<string>()
  pushUnique(out, seen, platform, input.bundledNode)
  pushUnique(out, seen, platform, env[HOOK_NODE_ENV])
  pushUnique(out, seen, platform, env.AUTODEV_NODE)
  const pathValue = String(env.PATH ?? env.Path ?? '')
  const sep = win ? ';' : ':'
  const dirs = pathValue.split(sep).filter(Boolean)
  const extra: string[] = []
  if (!win) {
    extra.push('/usr/local/bin', '/usr/bin', '/opt/homebrew/bin')
    if (input.home) extra.push(pathMod.join(input.home, '.local', 'bin'))
  } else {
    const pf = env.ProgramFiles || 'C:\\Program Files'
    extra.push(pathMod.join(pf, 'nodejs'))
    if (env.LOCALAPPDATA) extra.push(pathMod.join(env.LOCALAPPDATA, 'Programs', 'nodejs'))
  }
  for (const dir of [...dirs, ...extra]) pushUnique(out, seen, platform, pathMod.join(dir, exe))
  return out
}

/**
 * A real Node binary a third party can execute with no Electron flag.
 * Bundled node wins, then an explicit env path, then PATH and the usual install dirs.
 * The app binary is never returned, including when AUTODEV_NODE points at it.
 */
export function resolveExternalNode(input: ResolveExternalNodeInput): string | null {
  const exists = input.exists ?? (() => false)
  const platform = input.platform
  for (const candidate of externalNodeCandidates(input)) {
    if (!pathModIsAbsolute(candidate, platform)) continue
    if (isAppBinary(candidate, input.execPath, platform)) continue
    // A shipped file that is not named node is not a hook runtime. The app
    // binary is already skipped above; this also rejects a renamed copy.
    if (!isNodeBasename(candidate, platform)) continue
    if (!exists(candidate)) continue
    return candidate
  }
  return null
}

function pathModIsAbsolute(p: string, platform: NodeJS.Platform): boolean {
  return P(platform).isAbsolute(p)
}

/** Where a packaged app might have placed a standalone node binary. */
export function bundledNodeCandidates(resourcesPath?: string, execPath?: string): string[] {
  const out: string[] = []
  const add = (root: string | undefined, winNames: boolean): void => {
    if (!root) return
    const pathMod = winNames ? nodePath.win32 : nodePath
    out.push(pathMod.join(root, 'node'), pathMod.join(root, 'bin', 'node'))
    if (winNames) out.push(pathMod.join(root, 'node.exe'), pathMod.join(root, 'bin', 'node.exe'))
  }
  add(resourcesPath, false)
  if (resourcesPath) add(resourcesPath, true)
  if (execPath) add(nodePath.dirname(execPath), process.platform === 'win32')
  return out
}

export function firstBundledNode(exists: (p: string) => boolean, resourcesPath?: string, execPath?: string): string | null {
  for (const c of bundledNodeCandidates(resourcesPath, execPath)) {
    if (execPath && sameBinaryPath(c, execPath, process.platform)) continue
    if (exists(c)) return c
  }
  return null
}

function quoteHookPath(p: string): string {
  return `"${p.replace(/\\/g, '/')}"`
}

export interface HookCommandInput {
  platform: NodeJS.Platform
  execPath: string
  /** Absolute node from {@link resolveExternalNode}, or null. */
  node: string | null
  script: string
  args?: string[]
}

export interface HookCommandResult {
  command: string | null
  skipped: boolean
  notice?: string
}

/**
 * Shell command Claude or Copilot will run. A real node path, or nothing.
 * Never the app binary, with or without an ELECTRON_RUN_AS_NODE prefix, and
 * never the bare app executable on Windows.
 */
export function buildHookCommand(input: HookCommandInput): HookCommandResult {
  const node = input.node
  if (!node || !pathModIsAbsolute(node, input.platform) || isAppBinary(node, input.execPath, input.platform) || !isNodeBasename(node, input.platform)) {
    return { command: null, skipped: true, notice: NO_NODE_HOOK_NOTICE }
  }
  const parts = [quoteHookPath(node), quoteHookPath(input.script), ...(input.args ?? []).map(quoteHookPath)]
  const command = parts.join(' ')
  if (hookCommandIsUnsafe(command, input.execPath, input.platform)) {
    return { command: null, skipped: true, notice: NO_NODE_HOOK_NOTICE }
  }
  return { command, skipped: false }
}

/** Executable token of a hook command, after a POSIX `VAR=val` or Windows `set "VAR=val" &&` prefix. */
export function hookExecutable(command: string, platform: NodeJS.Platform): string | null {
  let s = String(command ?? '').trim()
  if (!s) return null
  if (platform === 'win32') s = s.replace(/^(?:set\s+"[^"]*"\s*&&\s*)+/i, '')
  else s = s.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:(?:"[^"]*")|\S*)\s+)+/, '')
  const quoted = /^"([^"]+)"/.exec(s)
  if (quoted) return quoted[1]
  const bare = /^(\S+)/.exec(s)
  return bare ? bare[1] : null
}

/**
 * An AutoDev hook command is unsafe when the program it runs is not a Node
 * binary. That includes this app, VS Code's `code`, and an Electron binary
 * even when the line sets ELECTRON_RUN_AS_NODE (third parties do not always
 * honor that prefix, and on Windows the app exe must not appear at all).
 */
export function hookCommandIsUnsafe(command: string, _execPath: string, platform: NodeJS.Platform): boolean {
  const exe = hookExecutable(command, platform)
  if (!exe) return false
  if (isNodeBasename(exe, platform)) return false
  return true
}

export interface HookFinding {
  event: string
  command: string
}

function commandStrings(node: unknown): string[] {
  if (!node || typeof node !== 'object') return []
  const o = node as Record<string, unknown>
  const out: string[] = []
  for (const key of ['command', 'bash', 'powershell']) {
    if (typeof o[key] === 'string') out.push(o[key])
  }
  if (Array.isArray(o.hooks)) for (const child of o.hooks) out.push(...commandStrings(child))
  return out
}

export function entryIsUnsafeAutodevHook(entry: unknown, execPath: string, platform: NodeJS.Platform): boolean {
  if (!isAutodevHookEntry(entry)) return false
  return commandStrings(entry).some((command) => hookCommandIsUnsafe(command, execPath, platform))
}

export function findUnsafeHookCommands(text: string, execPath: string, platform: NodeJS.Platform): HookFinding[] {
  const parsed = parseMcpText(text)
  if (!parsed.ok) return []
  const hooks = parsed.root.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return []
  const out: HookFinding[] = []
  for (const [event, list] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (!entryIsUnsafeAutodevHook(entry, execPath, platform)) continue
      const command = commandStrings(entry).find((c) => hookCommandIsUnsafe(c, execPath, platform)) ?? ''
      out.push({ event, command })
    }
  }
  return out
}

/** Remove AutoDev hook entries whose command is not a real node. Other entries stay. */
export function scrubUnsafeHookText(text: string, execPath: string, platform: NodeJS.Platform): { text: string; removed: number } | { error: string } {
  const parsed = parseMcpText(text)
  if (!parsed.ok) return { error: parsed.error }
  const hooks = parsed.root.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return { text, removed: 0 }
  let out = text
  let removed = 0
  for (const [event, list] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue
    const bad = list.map((entry, i) => (entryIsUnsafeAutodevHook(entry, execPath, platform) ? i : -1)).filter((i) => i >= 0)
    if (!bad.length) continue
    removed += bad.length
    if (bad.length === list.length) out = editJson(out, ['hooks', event], undefined)
    else for (const i of [...bad].reverse()) out = editJson(out, ['hooks', event, i], undefined)
  }
  if (!removed) return { text, removed: 0 }
  const after = parseMcpText(out)
  if (after.ok) {
    const h = after.root.hooks
    if (h && typeof h === 'object' && !Array.isArray(h) && Object.keys(h).length === 0) out = editJson(out, ['hooks'], undefined)
  }
  if (!parseMcpText(out).ok) return { error: 'the edit could not be verified' }
  return { text: out, removed }
}

/** `autodev hooks --help` (or the parent help) advertises `hooks doctor`. */
export function cliSupportsHooksDoctor(helpText: string): boolean {
  return /\bhooks\b/i.test(helpText) && /\bdoctor\b/i.test(helpText)
}

/** The doctor subcommand accepts `--fix`. */
export function hooksDoctorSupportsFix(helpText: string): boolean {
  return cliSupportsHooksDoctor(helpText) && /--fix\b/.test(helpText)
}

export interface CliChildEnvOptions {
  /** This spawn's program is the app binary, so the CLI process needs the flag. */
  electronRuntime: boolean
  /** Absolute node third parties should run. Null when none exists. */
  externalNode: string | null
  /** Reject an external node that is actually this app binary. */
  execPath?: string
  platform: NodeJS.Platform
}

/**
 * Env for a CLI child. ELECTRON_RUN_AS_NODE is never inherited: it is set only
 * when this spawn is the Electron runtime. When a real node exists, its
 * directory is prepended to PATH and AUTODEV_HOOK_NODE names it, so a CLI that
 * bakes `node` from PATH (or that env) does not bake the app binary. When no
 * node exists, AUTODEV_SKIP_HOOKS asks the CLI not to install hooks.
 */
export function cliChildEnv(base: NodeJS.ProcessEnv, opts: CliChildEnvOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, NODE_NO_WARNINGS: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  if (opts.electronRuntime) env.ELECTRON_RUN_AS_NODE = '1'
  const nodeOk = !!opts.externalNode
    && pathModIsAbsolute(opts.externalNode, opts.platform)
    && isNodeBasename(opts.externalNode, opts.platform)
    && !isAppBinary(opts.externalNode, opts.execPath || opts.externalNode + '.__not_the_app__', opts.platform)
  if (nodeOk && opts.externalNode) {
    env[HOOK_NODE_ENV] = opts.externalNode
    const pinned = String(env.AUTODEV_NODE ?? '')
    if (!pinned || (opts.execPath && isAppBinary(pinned, opts.execPath, opts.platform))) env.AUTODEV_NODE = opts.externalNode
    const dir = P(opts.platform).dirname(opts.externalNode)
    const sep = opts.platform === 'win32' ? ';' : ':'
    const current = String(env.PATH ?? env.Path ?? '')
    const parts = current.split(sep).filter(Boolean)
    const has = parts.some((p) => sameBinaryPath(p, dir, opts.platform))
    if (!has) {
      const next = [dir, ...parts].join(sep)
      env.PATH = next
      if (opts.platform === 'win32') env.Path = next
    }
    delete env[SKIP_HOOKS_ENV]
  } else {
    env[SKIP_HOOKS_ENV] = '1'
  }
  return env
}

/**
 * Env for an agent shell (a provider TUI, a terminal pane, a user command).
 * ELECTRON_RUN_AS_NODE is always removed. An inherited flag makes `code` and
 * other Electron commands run as Node instead of opening. Callers that spawn
 * the CLI itself put the flag back explicitly on that one process.
 */
export function agentShellEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

/**
 * Which node hook commands should name for a CLI the app is about to start.
 * The CLI's own runner wins when it is a real node (it is already new enough
 * to load the CLI). An older node is used only while the CLI itself runs on
 * the app binary, so hook commands still do not record that binary.
 */
export function hookNodeForCliRunner(input: {
  platform: NodeJS.Platform
  execPath: string
  runnerCmd: string
  runnerIsElectron: boolean
  externalNode: string | null
}): string | null {
  const ok = (p: string | null): p is string => !!p
    && pathModIsAbsolute(p, input.platform)
    && isNodeBasename(p, input.platform)
    && !isAppBinary(p, input.execPath, input.platform)
  if (!input.runnerIsElectron && ok(input.runnerCmd)) return input.runnerCmd
  return ok(input.externalNode) ? input.externalNode : null
}

/**
 * Node a third-party MCP client should execute for the office bridge.
 * The app binary is not used here: callers fall through to {@link mcpBridgeLaunch}
 * with `node: null`, which sets ELECTRON_RUN_AS_NODE on that one process
 * through the entry's `env`, on Windows too. An older hook node is not used
 * while the CLI is on Electron — that node cannot load the CLI.
 */
export function mcpCommandNode(input: {
  platform: NodeJS.Platform
  execPath: string
  runnerCmd: string
  electronRuntime: boolean
  hookNode: string | null
}): string | null {
  if (input.electronRuntime) return null
  return hookNodeForCliRunner({
    platform: input.platform,
    execPath: input.execPath,
    runnerCmd: input.runnerCmd,
    runnerIsElectron: false,
    externalNode: input.hookNode
  })
}

/**
 * Env keys to add when a direct PTY launch is the CLI. Inherited
 * ELECTRON_RUN_AS_NODE is not one of them: the launch overlay sets it only
 * for the process that is the app binary. PATH names the hook node so a CLI
 * that resolves `node` from PATH does not record the app.
 */
export function hookSpawnOverlay(
  base: NodeJS.ProcessEnv,
  opts: { externalNode: string | null; execPath?: string; platform: NodeJS.Platform }
): Record<string, string> {
  const env = cliChildEnv(base, {
    electronRuntime: false,
    externalNode: opts.externalNode,
    execPath: opts.execPath,
    platform: opts.platform
  })
  const out: Record<string, string> = {}
  if (typeof env.PATH === 'string') out.PATH = env.PATH
  if (opts.platform === 'win32' && typeof env.Path === 'string') out.Path = env.Path
  const hook = env[HOOK_NODE_ENV]
  if (typeof hook === 'string') out[HOOK_NODE_ENV] = hook
  if (env[SKIP_HOOKS_ENV] === '1') out[SKIP_HOOKS_ENV] = '1'
  if (typeof env.AUTODEV_NODE === 'string' && env.AUTODEV_NODE !== base.AUTODEV_NODE) out.AUTODEV_NODE = env.AUTODEV_NODE
  return out
}

/**
 * Build the env of a process the app starts. Inherited ELECTRON_RUN_AS_NODE is
 * dropped first. `overlay.env` may set it again only for a CLI process that is
 * the Electron runtime; `overlay.unset` drops keys before that overlay.
 */
export function mergeSpawnEnv(
  base: NodeJS.ProcessEnv,
  overlay?: { env?: Record<string, string | undefined>; unset?: string[] } | null
): NodeJS.ProcessEnv {
  const env = agentShellEnv(base)
  if (!overlay) return env
  for (const key of overlay.unset ?? []) {
    if (!overlay.env || !Object.prototype.hasOwnProperty.call(overlay.env, key)) delete env[key]
  }
  if (overlay.env) {
    for (const [key, value] of Object.entries(overlay.env)) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
  }
  return env
}

export interface McpBridgeLaunch {
  command: string
  args: string[]
  env: Record<string, string>
}

/**
 * MCP stdio launch a third-party client will execute.
 * A real node is the command when one exists. Otherwise the app binary is used
 * only with ELECTRON_RUN_AS_NODE set on that process through the entry's `env`
 * (the client sets it on the child; there is no shell line to quote).
 */
export function mcpBridgeLaunch(opts: {
  platform: NodeJS.Platform
  execPath: string
  node: string | null
  cliJs: string
  cliArgs: string[]
}): McpBridgeLaunch {
  const quiet = { NODE_NO_WARNINGS: '1' }
  if (opts.node && pathModIsAbsolute(opts.node, opts.platform) && isNodeBasename(opts.node, opts.platform) && !isAppBinary(opts.node, opts.execPath, opts.platform)) {
    return { command: opts.node, args: [opts.cliJs, ...opts.cliArgs], env: quiet }
  }
  // Every platform, Windows included: the MCP client applies `env` to the child
  // directly, so no shell syntax is involved. A `cmd /c set "…"&& …` line is not
  // safe here: Node/libuv (and cross-spawn, which the MCP SDK uses) quotes an
  // argument containing quotes as `\"…\"`, cmd.exe does not unescape that,
  // ELECTRON_RUN_AS_NODE is never set, and the app window opens on every spawn.
  return {
    command: opts.execPath,
    args: [opts.cliJs, ...opts.cliArgs],
    env: { ...quiet, ELECTRON_RUN_AS_NODE: '1' }
  }
}
