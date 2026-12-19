import { existsSync } from 'fs'
import { join, dirname } from 'path'
import { app } from 'electron'
import { refreshCliShim } from './cliShim'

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

/** Candidate system node binaries, in preference order. */
function nodeCandidates(): string[] {
  return [process.env['AUTODEV_NODE'], '/usr/bin/node', '/usr/local/bin/node', 'node'].filter((c): c is string => !!c)
}

/** Parse `node -v` output (e.g. "v22.22.2") → true when it is Node ≥ 22. */
export function isNode22Plus(version: string): boolean {
  const major = parseInt(String(version).trim().replace(/^v/, '').split('.')[0], 10)
  return Number.isFinite(major) && major >= 22
}

/**
 * Locate a SYSTEM Node ≥ 22 binary. Electron's bundled node (process.execPath +
 * ELECTRON_RUN_AS_NODE) is Node 20, which lacks `node:sqlite` (Node 22.5+) — so
 * opencode session/export features silently fail when the CLI runs under it.
 * Prefer a real system node so the CLI runs in its native environment; fall back
 * to Electron's node if none is found (claude/copilot still work).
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
            execFile(c, ['-v'], { encoding: 'utf8', timeout: 5000, windowsHide: true }, (err, stdout) => res(err ? null : String(stdout)))
          } catch { res(null) }
        })
        // A sync probe may have resolved it meanwhile — never contradict it.
        if (_systemNode !== undefined) return _systemNode
        if (v && isNode22Plus(v)) { _systemNode = c; return c }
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
      const v = execFileSync(c, ['-v'], { encoding: 'utf8', windowsHide: true })
      if (isNode22Plus(v)) { _systemNode = c; return c }
    } catch { /* not present */ }
  }
  _systemNode = null
  return null
}

/** Node executable + env to run the `autodev` CLI with. */
export function nodeRunner(): { cmd: string; baseEnv: NodeJS.ProcessEnv } {
  const sys = findSystemNode()
  if (sys) {
    return { cmd: sys, baseEnv: { ...process.env, NODE_NO_WARNINGS: '1' } }
  }
  // Fallback: Electron's bundled node (no node:sqlite — opencode portability degraded).
  return { cmd: process.execPath, baseEnv: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1' } }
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
    portable: !!process.env['PORTABLE_EXECUTABLE_DIR']
  }).then(({ shim, cliJs }) => ({ shim, cliJs }))
  const entry = { src, p }
  _shim = entry
  p.catch(() => { if (_shim === entry) _shim = null })
  return p
}
