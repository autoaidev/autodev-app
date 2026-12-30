/**
 * A stable launcher for the bundled AutoDev CLI: `~/.autodev/bin/autodev`
 * (`autodev.cmd` on Windows). MCP entries written into a user's folder point at
 * THIS path instead of the app's install location (an AppImage mount like
 * /tmp/.mount_X changes every launch and is gone once the app quits; a packaged
 * path can move on update). So it must work whether or not the app is running:
 *   - the bundled CLI package is copied to `~/.autodev/cli/<version>/` (stable,
 *     versioned, newest two kept) and the shim runs THAT copy;
 *   - the runner is a system `node` that meets the CLI's `engines.node` AND Node
 *     >= 22.12 (the CLI require()s ESM-only domutils; an older Node dies with
 *     ERR_REQUIRE_ESM), else the app binary itself with ELECTRON_RUN_AS_NODE=1
 *     at a stable path ($APPIMAGE on Linux, the installed exe/app on Windows/mac)
 *     — never a /tmp/.mount_* path;
 *   - if neither runner exists, the shim says so and exits. It does not exec the
 *     CLI (or npx) on a Node that would crash loading that dependency.
 *   - if the copy is gone it falls back to `npx -y autodev-cli@>=<bundled>`, pinned
 *     so npx can never pick an old global install, and only when `node` on PATH
 *     is itself new enough.
 * The app refreshes it at startup and whenever it writes an office MCP entry.
 *
 * Electron-free; no sibling value imports (node --test).
 */
import * as nodePath from 'path'
import { homedir, tmpdir } from 'os'
import { execFile, spawn } from 'child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, promises as fsp } from 'fs'

export function cliShimPath(home: string = homedir(), win = process.platform === 'win32'): string {
  return nodePath.join(home, '.autodev', 'bin', win ? 'autodev.cmd' : 'autodev')
}

/** Where stable copies of the bundled CLI live: `<root>/<version>/bin/autodev.js`. */
export function stableCliRoot(home: string = homedir()): string {
  return nodePath.join(home, '.autodev', 'cli')
}

/** A path that will not survive the app: an AppImage mount (or anything under one). */
export function isEphemeralPath(p: string): boolean {
  return /[\\/]\.mount_[^\\/]*([\\/]|$)/.test(p)
}

/**
 * Lowest Node that can require() the CLI's ESM-only dependencies (domutils).
 * Node 22.12 is the first 22.x with unflagged require(esm). 22.0–22.11 crash
 * the CLI with ERR_REQUIRE_ESM. 23+ and Electron's Node 24 are fine.
 */
export const MIN_CLI_NODE = '22.12.0'

/** Shown when no system Node meets the floor and the app's own Node is not on disk. */
export const CLI_NODE_TOO_OLD =
  'AutoDev needs Node.js 22.12 or newer to run its CLI. The Node on this machine is older, and the Node runtime shipped with the app is not available. Install Node.js 22.12 or later and try again.'

/** One-line `node -e` check matching {@link MIN_CLI_NODE}. Unix and cmd need different quotes. */
function nodeFloorExpr(): { unix: string; win: string } {
  const [maj, min] = MIN_CLI_NODE.split('.').map(Number)
  const unix = `const p=process.versions.node.split(".").map(Number);process.exit((p[0]>${maj}||(p[0]===${maj}&&p[1]>=${min}))?0:1)`
  return { unix, win: unix.replace(/"/g, "'") }
}

/** One way to run the CLI's entry. */
export interface ShimRunner { node: string; electronRunAsNode: boolean }

export interface ShimSpec {
  cliJs: string
  /** Tried in order; the first that exists runs the CLI. */
  runners?: ShimRunner[]
  /** Legacy single runner. */
  node?: string
  electronRunAsNode?: boolean
  /** The lowest CLI the npx fallback may resolve (the bundled one). */
  minVersion?: string
  win?: boolean
  /**
   * Real node for hook commands when a runner is the app binary.
   * Undefined: leave the script as before (the caller has not looked).
   * Null: looked, and none exists — the electron branch sets AUTODEV_SKIP_HOOKS.
   * A path: that branch names it and puts its directory on PATH.
   */
  hookNode?: string | null
}

function npxSpec(min?: string): string {
  return /^\d+\.\d+\.\d+$/.test(min ?? '') ? `autodev-cli@>=${min}` : 'autodev-cli@latest'
}

const HOOK_BASE = /^node(js)?(\.exe|\.cmd)?$/i

/** Absolute node path the shim may name, or null when it is missing or is the app. */
function acceptedHookNode(hookNode: string | null | undefined, electronRunner: string, win: boolean): string | null | undefined {
  if (hookNode === undefined) return undefined
  const node = String(hookNode ?? '').trim()
  if (!node || /["%\r\n]/.test(node)) return null
  const pathMod = win ? nodePath.win32 : nodePath.posix
  if (!pathMod.isAbsolute(node) || !HOOK_BASE.test(pathMod.basename(node))) return null
  const norm = (p: string): string => pathMod.normalize(p).replace(/[\\/]+$/, '')
  const same = win ? norm(node).toLowerCase() === norm(electronRunner).toLowerCase() : norm(node) === norm(electronRunner)
  if (same) return null
  return node
}

function runnersOf(o: ShimSpec): ShimRunner[] {
  const list = o.runners ?? (o.node ? [{ node: o.node, electronRunAsNode: !!o.electronRunAsNode }] : [])
  return list.filter((r) => r.node && !isEphemeralPath(r.node))
}

/** The shim body for a CLI entry + its runners. */
export function cliShimText(o: ShimSpec): string {
  const win = o.win ?? process.platform === 'win32'
  const runners = runnersOf(o)
  const cliJs = isEphemeralPath(o.cliJs) ? '' : o.cliJs
  const spec = npxSpec(o.minVersion)
  const floor = nodeFloorExpr()
  if (win) {
    const L: string[] = ['@echo off', 'rem AutoDev CLI launcher (written by the AutoDev app)', 'setlocal']
    if (cliJs && runners.length) {
      L.push(`set "AUTODEV_CLI_JS=${cliJs}"`, 'if not exist "%AUTODEV_CLI_JS%" goto npx')
      runners.forEach((r, i) => L.push(`if exist "${r.node}" goto run${i}`))
      L.push('goto npx')
      runners.forEach((r, i) => {
        const next = i + 1 < runners.length ? `run${i + 1}` : 'npx'
        L.push(`:run${i}`)
        if (r.electronRunAsNode) {
          // The app binary is the runtime the app ships. Use it whenever the file
          // is there — do not re-check it against the system Node floor.
          // Hook commands the CLI writes must still name a real node. The sets
          // sit on this branch only, so a system-node runner is unchanged.
          const hook = acceptedHookNode(o.hookNode, r.node, true)
          if (hook) {
            const dir = nodePath.win32.dirname(hook)
            L.push(`set "AUTODEV_HOOK_NODE=${hook}"`)
            L.push(`set "PATH=${dir};%PATH%"`)
            L.push('set "AUTODEV_SKIP_HOOKS="')
          } else if (hook === null) {
            L.push('set "AUTODEV_SKIP_HOOKS=1"')
          }
          L.push('set "ELECTRON_RUN_AS_NODE=1"')
          L.push(`"${r.node}" "%AUTODEV_CLI_JS%" %*`, 'exit /b %errorlevel%')
        } else {
          L.push(`"${r.node}" -e "${floor.win}"`)
          L.push(`if errorlevel 1 goto ${next}`)
          L.push(`"${r.node}" "%AUTODEV_CLI_JS%" %*`, 'exit /b %errorlevel%')
        }
      })
    }
    L.push(':npx', `node -e "${floor.win}"`, 'if errorlevel 1 goto oldnode', `call npx -y "${spec}" %*`, 'exit /b %errorlevel%', ':oldnode', `echo ${CLI_NODE_TOO_OLD}`, 'exit /b 1')
    return L.join('\r\n') + '\r\n'
  }
  const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`
  const L: string[] = [
    '#!/bin/sh',
    '# AutoDev CLI launcher (written by the AutoDev app)',
    'node_ok() {',
    `  "$1" -e '${floor.unix}' >/dev/null 2>&1`,
    '}'
  ]
  if (cliJs && runners.length) {
    L.push(`CLI=${q(cliJs)}`, 'if [ -f "$CLI" ]; then')
    for (const r of runners) {
      if (r.electronRunAsNode) {
        const hook = acceptedHookNode(o.hookNode, r.node, false)
        const exec = `exec env ELECTRON_RUN_AS_NODE=1 NODE_NO_WARNINGS=1 ${q(r.node)} "$CLI" "$@"`
        if (hook) {
          const dir = nodePath.posix.dirname(hook)
          L.push(`  if [ -x ${q(r.node)} ]; then`)
          L.push(`    export AUTODEV_HOOK_NODE=${q(hook)}`)
          L.push(`    export PATH=${q(dir)}:"$PATH"`)
          L.push('    unset AUTODEV_SKIP_HOOKS')
          L.push(`    ${exec}`)
          L.push('  fi')
        } else if (hook === null) {
          L.push(`  if [ -x ${q(r.node)} ]; then export AUTODEV_SKIP_HOOKS=1; ${exec}; fi`)
        } else {
          L.push(`  if [ -x ${q(r.node)} ]; then ${exec}; fi`)
        }
      } else {
        L.push(`  if [ -x ${q(r.node)} ] && node_ok ${q(r.node)}; then exec env NODE_NO_WARNINGS=1 ${q(r.node)} "$CLI" "$@"; fi`)
      }
    }
    L.push('fi')
  }
  L.push(`if node_ok node; then exec npx -y ${q(spec)} "$@"; fi`)
  L.push(`echo ${q(CLI_NODE_TOO_OLD)} >&2`, 'exit 1')
  return L.join('\n') + '\n'
}

/** Write the shim when its content changed (atomic, executable). Returns its path. */
export function installCliShim(o: ShimSpec, file: string = cliShimPath()): string {
  const text = cliShimText(o)
  try { if (existsSync(file) && readFileSync(file, 'utf8') === text) return file } catch { /* rewrite */ }
  mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, text, { mode: 0o755 })
  try { chmodSync(tmp, 0o755) } catch { /* windows */ }
  renameSync(tmp, file)
  return file
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)/
/** Compare x.y.z (prerelease tags ignored). */
export function cmpVersion(a: string, b: string): number {
  const pa = SEMVER.exec(a.trim().replace(/^v/, '')), pb = SEMVER.exec(b.trim().replace(/^v/, ''))
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa?.[i] ?? 0) - Number(pb?.[i] ?? 0)
    if (d) return d
  }
  return 0
}

/** True when `node -v` / `node --version` output is Node >= {@link MIN_CLI_NODE}. */
export function nodeMeetsCliMinimum(version: string): boolean {
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(version).trim())
  if (!m) return false
  return cmpVersion(`${m[1]}.${m[2]}.${m[3] ?? '0'}`, MIN_CLI_NODE) >= 0
}

/**
 * Which binary runs the CLI. A system Node that already passed the floor wins.
 * Otherwise the app's own Node, when that path exists. Otherwise a message —
 * never an older system Node, which would crash the CLI with ERR_REQUIRE_ESM.
 */
export function chooseCliNode(o: { systemNode: string | null; electronPath?: string | null; electronExists?: boolean }): { cmd: string; electron: boolean } | { error: string } {
  if (o.systemNode) return { cmd: o.systemNode, electron: false }
  if (o.electronPath && o.electronExists) return { cmd: o.electronPath, electron: true }
  return { error: CLI_NODE_TOO_OLD }
}

/** Does `version` (`v22.1.0`) satisfy a simple engines range (`>=18`, `^20 || >=22`, `>=18 <25`)?
 *  No range = yes; a comparator it can't read = no. */
export function satisfiesEngines(version: string, range?: string): boolean {
  if (!range || !range.trim() || range.trim() === '*') return true
  const v = version.trim().replace(/^v/, '')
  if (!SEMVER.test(v)) return false
  const full = (x: string): string => { const p = x.split('.'); while (p.length < 3) p.push('0'); return p.join('.') }
  return range.split('||').some((alt) => alt.trim().split(/\s+/).filter(Boolean).every((c) => {
    const m = /^(>=|<=|>|<|=|\^|~)?v?(\d+(?:\.\d+){0,2})(?:\.[xX*])*$/.exec(c)
    if (!m) return false
    const op = m[1] ?? '=', want = full(m[2]), d = cmpVersion(v, want)
    const [M, m2] = want.split('.').map(Number)
    const [vM, vm] = v.split('.').map(Number)
    switch (op) {
      case '>=': return d >= 0
      case '>': return d > 0
      case '<=': return d <= 0
      case '<': return d < 0
      case '^': return d >= 0 && vM === M
      case '~': return d >= 0 && vM === M && vm === m2
      default: return m[2].split('.').length < 3 ? v.startsWith(m[2] + '.') || v === m[2] : d === 0
    }
  }))
}

function readPkg(dir: string): { version?: string; engines?: { node?: string } } | null {
  try { return JSON.parse(readFileSync(nodePath.join(dir, 'package.json'), 'utf8')) } catch { return null }
}

function isCompleteCopy(dir: string, version: string): boolean {
  return existsSync(nodePath.join(dir, 'bin', 'autodev.js')) && readPkg(dir)?.version === version
}

/**
 * Copy the CLI package at `src` (bin/, out/, node_modules/ …) to `<root>/<version>`
 * unless that version is already there. Atomic: copied into a temp dir beside it,
 * then renamed. Then only the newest `keep` versions are kept (the one just
 * ensured always is). Returns the copy's entry (bin/autodev.js), or null when `src`
 * is not a CLI package.
 */
export async function ensureStableCli(src: string, root: string = stableCliRoot(), keep = 2): Promise<string | null> {
  const version = readPkg(src)?.version
  if (!version || !SEMVER.test(version) || !existsSync(nodePath.join(src, 'bin', 'autodev.js'))) return null
  const dest = nodePath.join(root, version)
  if (nodePath.resolve(src) !== nodePath.resolve(dest) && !isCompleteCopy(dest, version)) {
    await fsp.mkdir(root, { recursive: true, mode: 0o700 })
    const tmp = nodePath.join(root, `.tmp-${version}-${process.pid}-${Date.now()}`)
    try {
      await fsp.cp(src, tmp, { recursive: true, verbatimSymlinks: true, force: true })
      if (!isCompleteCopy(tmp, version)) throw new Error(`incomplete copy of autodev-cli ${version}`)
      if (existsSync(dest)) await fsp.rm(dest, { recursive: true, force: true }) // a broken one
      try {
        await fsp.rename(tmp, dest)
      } catch (e) {
        if (!isCompleteCopy(dest, version)) throw e // else another app instance won the race
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
    }
  }
  await pruneStableClis(root, keep, version)
  return nodePath.join(dest, 'bin', 'autodev.js')
}

/** Keep the newest `keep` version dirs in `root` (plus `protect`); drop the rest and
 *  temp dirs older than an hour (a copy that died half-way). */
export async function pruneStableClis(root: string, keep = 2, protect?: string): Promise<string[]> {
  let names: string[]
  try { names = await fsp.readdir(root) } catch { return [] }
  const removed: string[] = []
  const versions = names.filter((n) => /^\d+\.\d+\.\d+/.test(n)).sort((a, b) => cmpVersion(b, a) || b.localeCompare(a))
  const drop = versions.slice(Math.max(0, keep)).filter((n) => n !== protect)
  for (const n of names.filter((x) => x.startsWith('.tmp-'))) {
    try { if (Date.now() - (await fsp.stat(nodePath.join(root, n))).mtimeMs > 3_600_000) drop.push(n) } catch { /* gone */ }
  }
  for (const n of drop) {
    try { await fsp.rm(nodePath.join(root, n), { recursive: true, force: true }); removed.push(n) } catch { /* in use */ }
  }
  return removed
}

/** Every `node` binary on PATH (+ the usual install spots), stable paths only, deduped. */
export function systemNodeCandidates(env: NodeJS.ProcessEnv = process.env, win = process.platform === 'win32', exclude: string[] = []): string[] {
  const exe = win ? 'node.exe' : 'node'
  const dirs = String(env['PATH'] ?? env['Path'] ?? '').split(win ? ';' : ':').filter(Boolean)
  const extra = win ? [] : ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin']
  const out: string[] = []
  if (env['AUTODEV_NODE']) out.push(env['AUTODEV_NODE'])
  for (const d of [...dirs, ...extra]) out.push(nodePath.join(d, exe))
  const ex = new Set(exclude.map((p) => nodePath.resolve(p)))
  return [...new Set(out.map((p) => nodePath.resolve(p)))].filter((p) => !isEphemeralPath(p) && !ex.has(p) && existsSync(p))
}

function nodeVersion(bin: string, timeoutMs = 5000): Promise<string | null> {
  return new Promise((done) => {
    try {
      execFile(bin, ['--version'], { env: cliEnv(), timeout: timeoutMs, windowsHide: true }, (e, out) => done(e ? null : String(out).trim()))
    } catch { done(null) }
  })
}

/**
 * The first system node that meets `engines` AND {@link MIN_CLI_NODE}
 * (`node --version`), or null. An engines range of `>=18` must not select
 * Node 22.11 — that Node still crashes the CLI with ERR_REQUIRE_ESM.
 */
export async function findEnginesNode(engines: string | undefined, candidates: string[]): Promise<string | null> {
  for (const c of candidates) {
    const v = await nodeVersion(c)
    if (v && nodeMeetsCliMinimum(v) && satisfiesEngines(v, engines)) return c
  }
  return null
}

/**
 * The runners the shim tries, best first: a system node that meets the CLI's engines,
 * then the app binary as node at a STABLE path — `$APPIMAGE` (the .AppImage file, not
 * its mount) on Linux, the installed executable elsewhere. A portable Windows build
 * runs from a temp folder, so it offers none.
 */
export function shimRunners(o: { systemNode: string | null; platform: NodeJS.Platform; execPath: string; appImage?: string; portable?: boolean }): ShimRunner[] {
  const out: ShimRunner[] = []
  if (o.systemNode) out.push({ node: o.systemNode, electronRunAsNode: false })
  let app: string | undefined
  if (o.platform === 'linux') app = o.appImage || o.execPath
  else if (!o.portable) app = o.execPath
  if (app && !isEphemeralPath(app)) out.push({ node: app, electronRunAsNode: true })
  return out
}

export interface RefreshShimDeps {
  /** The bundled CLI's entry (…/autodev-cli/bin/autodev.js); '' / null = none. */
  cliJs: string | null
  /** Copy it to ~/.autodev/cli/<ver> (packaged app). False in dev: run it in place. */
  copy: boolean
  platform?: NodeJS.Platform
  execPath?: string
  appImage?: string
  portable?: boolean
  env?: NodeJS.ProcessEnv
  home?: string
  /** See {@link ShimSpec.hookNode}. Omitted keeps the previous shim text. */
  hookNode?: string | null
}

/** Write ~/.autodev/bin/autodev for the bundled CLI. Returns the shim + the CLI it runs. */
export async function refreshCliShim(d: RefreshShimDeps): Promise<{ shim: string; cliJs: string; text: string }> {
  const platform = d.platform ?? process.platform
  const win = platform === 'win32'
  const home = d.home ?? homedir()
  const execPath = d.execPath ?? process.execPath
  const src = d.cliJs ? nodePath.dirname(nodePath.dirname(d.cliJs)) : null
  const pkg = src ? readPkg(src) : null
  let cliJs = d.cliJs ?? ''
  if (src && d.copy) {
    try { cliJs = (await ensureStableCli(src, stableCliRoot(home))) ?? cliJs } catch (e) {
      // Keep going: a stable path to the bundled CLI, else the pinned npx fallback.
      console.warn('[cli-shim] could not copy the bundled CLI:', String((e as Error)?.message ?? e))
    }
  }
  const systemNode = await findEnginesNode(pkg?.engines?.node, systemNodeCandidates(d.env ?? process.env, win, [execPath]))
  const spec: ShimSpec = {
    cliJs,
    runners: shimRunners({ systemNode, platform, execPath, appImage: d.appImage, portable: d.portable }),
    minVersion: pkg?.version,
    win,
    hookNode: d.hookNode
  }
  const file = cliShimPath(home, win)
  return { shim: installCliShim(spec, file), cliJs, text: cliShimText(spec) }
}

/**
 * What keeps the bridge from starting a Claude of its own. By default `mcp-operate` runs
 * one for every office task and message, in the folder and with permissions bypassed;
 * where the user runs their own session that is a second Claude on the same files.
 *   --no-worker  off, and the live office connection stays (CLIs after 1.9.1; office
 *                entries run `npx -y autodev-cli@latest`, so always available there)
 *   --no-socket  no live connection, and without one there is no worker (any CLI)
 */
export type WorkerOff = '--no-worker' | '--no-socket'

const asked = new Map<string, Promise<boolean>>()
/** Does the CLI behind the launcher know the user's wake switch (after 1.9.2)? An older
 *  one ignores it, so the app must not offer it. */
export function cliKnowsWake(shim: string, cliJs: string, timeoutMs = 20_000): Promise<boolean> {
  const key = cliVersionKey(cliJs)
  const known = asked.get(key)
  if (known) return known
  const p = new Promise<boolean>((done) => {
    const win = process.platform === 'win32'
    const dir = tmpdir()
    execFile(win ? `"${shim}"` : shim, ['config', 'get', 'sessionWake', win ? `"${dir}"` : dir], { env: cliEnv(), shell: win, windowsHide: true, timeout: timeoutMs }, (e, out) => {
      const yes = !e && /^(true|false)\s*$/.test(String(out).trim())
      // An old CLI says so by failing; a killed or missing one hasn't answered.
      if (e && typeof e.code !== 'number') asked.delete(key)
      done(yes)
    })
  })
  asked.set(key, p)
  return p
}

function cliVersionKey(cliJs: string): string {
  try { return cliJs + readFileSync(nodePath.join(nodePath.dirname(cliJs), '..', 'package.json'), 'utf8') } catch { return cliJs }
}

function cliEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('AUTODEV_') || k === 'ELECTRON_RUN_AS_NODE') delete env[k]
  return env
}

/**
 * Start the key-less office connection of `dir` once, through the launcher, and wait for
 * the office's answer to `initialize`. Null = it works; else why not. Runs without the
 * presence socket (it must not look like a session), and is ended right after.
 */
export function tryOfficeBridge(shim: string, dir: string, off?: WorkerOff, timeoutMs = 25_000): Promise<string | null> {
  return new Promise((done) => {
    const win = process.platform === 'win32'
    const flags = [...new Set(['--no-socket', ...(off ? [off] : [])])]
    const child = spawn(win ? `"${shim}"` : shim, ['mcp-operate', win ? `"${dir}"` : dir, ...flags], { cwd: dir, env: cliEnv(), shell: win, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    let over = false
    const end = (r: string | null): void => {
      if (over) return
      over = true
      clearTimeout(t)
      // Closing its input ends the bridge cleanly; make sure of it.
      try { child.stdin.end() } catch { /* gone */ }
      setTimeout(() => child.kill(), 1500).unref?.()
      done(r)
    }
    const t = setTimeout(() => end('it didn’t answer in time'), timeoutMs)
    child.on('error', (e) => end(e.message))
    child.on('exit', (code) => end(err.trim().split('\n').pop()?.slice(0, 200) || `it ended with code ${code}`))
    child.stdin.on('error', () => { /* reported by exit */ })
    child.stderr.on('data', (b) => { err = (err + String(b)).slice(-4000) })
    child.stdout.on('data', (b) => {
      out += String(b)
      for (const line of out.split('\n').slice(0, -1)) {
        try {
          const m = JSON.parse(line) as { id?: unknown; result?: unknown; error?: { message?: unknown } }
          if (m.id !== 'autodev-check') continue
          end(m.result ? null : String(m.error?.message ?? 'the office refused it').slice(0, 200))
          return
        } catch { /* not ours */ }
      }
      out = out.slice(out.lastIndexOf('\n') + 1)
    })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 'autodev-check', method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'autodev-app', version: '1' } } }) + '\n')
  })
}
