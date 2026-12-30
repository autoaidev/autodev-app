import { existsSync } from 'fs'
import { join, dirname, isAbsolute } from 'path'
import { homedir } from 'os'
import { app } from 'electron'
import { chooseCliNode, nodeMeetsCliMinimum, refreshCliShim } from './cliShim'
import { agentShellEnv, cliChildEnv, firstBundledNode, hookNodeForCliRunner, isAppBinary, resolveExternalNode } from './hookRuntime'

/**
 * Locate the `autodev` CLI entry (bin/autodev.js). Resolution order:
 *   1. AUTODEV_CLI_JS env override
 *   2. sibling `autodev-cli` repo next to this app (dev / monorepo layout)
 *   3. a few parent levels up
 * Returns the absolute path to bin/autodev.js, or null if not found.
 */
export function resolveCliJs(): string | null {
  const env = process.env['AUTODEV_CLI_JS']
  if (env && existsSync(env)) return env

  const candidates: string[] = []
  // Packaged: bundled at <resourcesPath>/autodev-cli (electron-builder extraResources).
  if (process.resourcesPath) {
    const bundled = join(process.resourcesPath, 'autodev-cli', 'bin', 'autodev.js')
    if (existsSync(bundled)) return bundled
  }
  // app root in dev is the project dir; in prod it's resources/app
  const roots = [app.getAppPath(), process.cwd(), dirname(app.getAppPath())]
  for (const root of roots) {
    let dir = root
    for (let i = 0; i < 5; i++) {
      candidates.push(join(dir, 'autodev-cli', 'bin', 'autodev.js'))
      candidates.push(join(dir, '..', 'autodev-cli', 'bin', 'autodev.js'))
      dir = dirname(dir)
    }
  }
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

/**
 * The GENERATED model catalog shipped next to the bundled CLI
 * (resources/autodev-cli/model-catalog.json, written by scripts/bundle-cli.mjs
 * from `autodev models --json` at build time). It sits one dir above bin/, so
 * derive it from the resolved CLI entry. This is the OFFLINE fallback for the
 * model pickers — real, versioned with the CLI, and never hand-maintained (so it
 * cannot drift). Returns null when no CLI (hence no catalog) is present.
 */
export function resolveModelCatalogJson(): string | null {
  const cliJs = resolveCliJs()
  if (!cliJs) return null
  const p = join(dirname(dirname(cliJs)), 'model-catalog.json')
  return existsSync(p) ? p : null
}

/**
 * Where a GENERATED model-catalog.json may live, best first: beside the CLI that
 * will actually run (resolveModelCatalogJson), then the packaged bundled-CLI copy
 * (<resources>/autodev-cli), then the dev staging copy (<app>/vendor/autodev-cli,
 * written by `npm run bundle:cli`). Only the first one that exists is used; it is
 * the instant first-screen answer for `models:list` until the live CLI refresh lands.
 */
export function modelCatalogJsonCandidates(): string[] {
  const out: string[] = []
  const beside = resolveModelCatalogJson()
  if (beside) out.push(beside)
  if (process.resourcesPath) out.push(join(process.resourcesPath, 'autodev-cli', 'model-catalog.json'))
  try { out.push(join(app.getAppPath(), 'vendor', 'autodev-cli', 'model-catalog.json')) } catch { /* no app path */ }
  return [...new Set(out)].filter((p) => existsSync(p))
}

/**
 * The GENERATED MCP catalog shipped next to the bundled CLI
 * (resources/autodev-cli/mcp-catalog.json, written by scripts/bundle-cli.mjs from
 * `autodev mcp catalog --json` at build time). Twin of resolveModelCatalogJson —
 * the OFFLINE fallback for the MCP catalog picker, versioned with the CLI so it
 * cannot drift. Returns null when no CLI (hence no catalog) is present.
 */
export function resolveMcpCatalogJson(): string | null {
  const cliJs = resolveCliJs()
  if (!cliJs) return null
  const p = join(dirname(dirname(cliJs)), 'mcp-catalog.json')
  return existsSync(p) ? p : null
}

import { execFile, execFileSync } from 'child_process'

let _systemNode: string | null | undefined
let _systemNodeProbe: Promise<string | null> | null = null

/**
 * The cached system Node, without probing. `undefined` means nothing has looked
 * yet; `null` means a probe found no Node ≥ 22.12. Callers that must not block
 * (a PTY allow-list check on a warm cache) read this instead of `nodeRunner()`.
 */
export function peekSystemNode(): string | null | undefined {
  return _systemNode
}

/** Candidate system node binaries, in preference order. Never this app's binary. */
function nodeCandidates(): string[] {
  const execPath = process.execPath
  return [process.env['AUTODEV_NODE'], '/usr/bin/node', '/usr/local/bin/node', 'node']
    .filter((c): c is string => !!c && !isAppBinary(c, execPath, process.platform))
}

/**
 * Probe env for `node -v`. An inherited ELECTRON_RUN_AS_NODE would make the app
 * binary print a Node version and look like a system Node. The probe must not
 * rely on that flag; the CLI spawn sets it explicitly when it needs it.
 */
function nodeProbeEnv(): NodeJS.ProcessEnv {
  return agentShellEnv(process.env)
}

/**
 * Parse `node -v` output (e.g. "v22.22.2") → true when it is Node ≥ 22.12.
 * The name is historical: Node 22.0–22.11 is not enough. The CLI require()s an
 * ESM-only domutils, and that only works from 22.12 (unflagged require(esm)).
 */
export function isNode22Plus(version: string): boolean {
  return nodeMeetsCliMinimum(version)
}

/** Same check as {@link isNode22Plus}, named for the real floor. */
export const isSupportedCliNode = isNode22Plus

export interface CliNodeRunner {
  cmd: string
  baseEnv: NodeJS.ProcessEnv
  /** Set when the CLI must not be started. Show this; do not spawn. */
  error?: string
}

/**
 * Locate a SYSTEM Node ≥ 22.12 binary. Prefer a real system node so the CLI runs
 * in its native environment; fall back to Electron's bundled node (process.execPath +
 * ELECTRON_RUN_AS_NODE — Node 24, has `node:sqlite`) when that file exists. If the
 * only Node on the machine is older and Electron's runtime is missing, `nodeRunner`
 * returns a clear error instead of starting a CLI that would die with ERR_REQUIRE_ESM.
 *
 * ASYNC + cached: probing runs `node -v` per candidate (~11 ms each when run
 * synchronously, on the main thread). index.ts warms this after the window has
 * loaded, so the sync `nodeRunner()` callers below hit the cache. Concurrent calls
 * share one probe.
 */
export function findSystemNodeAsync(): Promise<string | null> {
  if (_systemNode !== undefined) return Promise.resolve(_systemNode)
  if (!_systemNodeProbe) {
    _systemNodeProbe = (async () => {
      for (const c of nodeCandidates()) {
        const v = await new Promise<string | null>((res) => {
          try {
            execFile(c, ['-v'], { encoding: 'utf8', timeout: 5000, windowsHide: true, env: nodeProbeEnv() }, (err, stdout) => res(err ? null : String(stdout)))
          } catch { res(null) }
        })
        // A sync probe may have resolved it meanwhile — never contradict it.
        if (_systemNode !== undefined) return _systemNode
        if (v && isSupportedCliNode(v)) { _systemNode = c; return c }
      }
      if (_systemNode === undefined) _systemNode = null
      return _systemNode
    })().finally(() => { _systemNodeProbe = null })
  }
  return _systemNodeProbe
}

/**
 * Sync twin for the sync `nodeRunner()` callers. Uses the cache the async probe
 * filled; only when nothing has been resolved yet (a CLI run before the deferred
 * warm-up) does it fall back to the old synchronous probe.
 */
function findSystemNode(): string | null {
  if (_systemNode !== undefined) return _systemNode
  for (const c of nodeCandidates()) {
    try {
      const v = execFileSync(c, ['-v'], { encoding: 'utf8', windowsHide: true, env: nodeProbeEnv() })
      if (isSupportedCliNode(v)) { _systemNode = c; return c }
    } catch { /* not present */ }
  }
  _systemNode = null
  return null
}

/**
 * Absolute Node binary third-party hook and MCP commands should name.
 * Independent of the CLI runner: an older node on PATH is still a valid hook
 * runtime when the CLI itself has to run on Electron. Never the app binary.
 */
export function externalCommandNode(): string | null {
  const electronPath = process.execPath
  const bundled = firstBundledNode(existsSync, process.resourcesPath, electronPath)
  const found = resolveExternalNode({
    platform: process.platform,
    execPath: electronPath,
    env: process.env,
    bundledNode: bundled,
    home: homedir(),
    exists: existsSync
  })
  return found && isAbsolute(found) ? found : null
}

/**
 * Node executable + env to run the `autodev` CLI with. `error` means do not spawn.
 *
 * ELECTRON_RUN_AS_NODE is set only when the program is the app binary. It is
 * never copied from the parent. When a real node exists, the child env names it
 * (AUTODEV_HOOK_NODE) and puts its directory on PATH so hook and MCP commands
 * the CLI writes do not record this app's path. When none exists, the child
 * env sets AUTODEV_SKIP_HOOKS.
 */
export function nodeRunner(): CliNodeRunner {
  const sys = findSystemNode()
  const electronPath = process.execPath
  const platform = process.platform
  const choice = chooseCliNode({
    systemNode: sys,
    electronPath,
    electronExists: !!electronPath && existsSync(electronPath)
  })
  const runnerCmd = 'error' in choice ? '' : choice.cmd
  const runnerIsElectron = !('error' in choice) && choice.electron
  // The CLI runner, when it is a real node, is the hook runtime too. An older
  // node found earlier on PATH must not shadow it. While the runner is the
  // app binary, any other real node is still right for hook commands.
  const external = hookNodeForCliRunner({
    platform,
    execPath: electronPath,
    runnerCmd,
    runnerIsElectron,
    externalNode: externalCommandNode()
  })
  const baseEnv = cliChildEnv(process.env, {
    electronRuntime: runnerIsElectron,
    externalNode: external,
    execPath: electronPath,
    platform
  })
  if ('error' in choice) return { cmd: '', baseEnv, error: choice.error }
  // Electron fallback requires the RunAsNode fuse. Packaging leaves that fuse
  // ON: there is no separate Node binary, and this path is the fallback when
  // the machine has no Node ≥ 22.12. NODE_OPTIONS and --inspect stay fused off.
  return { cmd: choice.cmd, baseEnv }
}

/**
 * Keep `~/.autodev/bin/autodev` working without the app (see cliShim.ts): copies the
 * bundled CLI to ~/.autodev/cli/<ver> when packaged, picks a stable runner, writes the
 * shim. Single-flight; a result is reused while the CLI it points at still exists.
 */
let _shim: { src: string | null; p: Promise<{ shim: string; cliJs: string }> } | null = null
export function ensureCliShim(): Promise<{ shim: string; cliJs: string }> {
  const src = resolveCliJs()
  const cur = _shim
  if (cur && cur.src === src) {
    return cur.p.then((r) => {
      if (r.cliJs && existsSync(r.cliJs)) return r
      if (_shim === cur) _shim = null // the copy was removed: write it again
      return ensureCliShim()
    })
  }
  const p = refreshCliShim({
    cliJs: src,
    copy: app.isPackaged,
    appImage: process.env['APPIMAGE'] || undefined,
    portable: !!process.env['PORTABLE_EXECUTABLE_DIR'],
    // Null (not omitted) means we looked: the electron branch of the shim sets
    // AUTODEV_SKIP_HOOKS instead of leaving the CLI to record this app's path.
    hookNode: externalCommandNode()
  }).then(({ shim, cliJs }) => ({ shim, cliJs }))
  const entry = { src, p }
  _shim = entry
  p.catch(() => { if (_shim === entry) _shim = null })
  return p
}
