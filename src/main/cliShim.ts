/**
 * A stable launcher for the bundled AutoDev CLI: `~/.autodev/bin/autodev`
 * (`autodev.cmd` on Windows). MCP entries written into a user's folder point at
 * THIS path instead of the app's install location (an AppImage mount like
 * /tmp/.mount_X changes every launch; a packaged path can move on update). The
 * app rewrites the shim whenever it writes such an entry; when the app's CLI isn't
 * there any more (AppImage not running) the shim falls back to `npx autodev-cli`.
 *
 * Electron-free; no sibling value imports (node --test).
 */
import * as nodePath from 'path'
import { homedir, tmpdir } from 'os'
import { execFile, spawn } from 'child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } from 'fs'

export function cliShimPath(home: string = homedir(), win = process.platform === 'win32'): string {
  return nodePath.join(home, '.autodev', 'bin', win ? 'autodev.cmd' : 'autodev')
}

/** The shim body for a node runner + CLI entry. */
export function cliShimText(o: { node: string; cliJs: string; electronRunAsNode: boolean; win?: boolean }): string {
  const win = o.win ?? process.platform === 'win32'
  if (win) {
    const env = o.electronRunAsNode ? 'set "ELECTRON_RUN_AS_NODE=1"\r\n' : ''
    return `@echo off\r\nrem AutoDev CLI launcher (written by the AutoDev app)\r\nif exist "${o.cliJs}" (\r\n  ${env}"${o.node}" "${o.cliJs}" %*\r\n) else (\r\n  npx -y autodev-cli %*\r\n)\r\n`
  }
  const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`
  const env = o.electronRunAsNode ? 'ELECTRON_RUN_AS_NODE=1 ' : ''
  return `#!/bin/sh\n# AutoDev CLI launcher (written by the AutoDev app)\nif [ -f ${q(o.cliJs)} ]; then\n  exec env ${env}NODE_NO_WARNINGS=1 ${q(o.node)} ${q(o.cliJs)} "$@"\nfi\nexec npx -y autodev-cli "$@"\n`
}

/** Write the shim when its content changed (atomic, executable). Returns its path. */
export function installCliShim(o: { node: string; cliJs: string; electronRunAsNode: boolean }, file: string = cliShimPath()): string {
  const text = cliShimText(o)
  try { if (existsSync(file) && readFileSync(file, 'utf8') === text) return file } catch { /* rewrite */ }
  mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, text, { mode: 0o755 })
  try { chmodSync(tmp, 0o755) } catch { /* windows */ }
  renameSync(tmp, file)
  return file
}

/**
 * What keeps the bridge from starting a Claude of its own. By default `mcp-operate` runs
 * one for every office task and message, in the folder and with permissions bypassed;
 * where the user runs their own session that is a second Claude on the same files.
 *   --no-worker  off, and the live office connection stays (CLIs after 1.9.1)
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

/** The key-less office MCP entry for an attached folder: the bridge reads the key
 *  from `<dir>/.autodev/settings.json` (git-excluded) at runtime. */
export function keylessOfficeEntry(shim: string, dir: string, off?: WorkerOff): Record<string, unknown> {
  return { command: shim, args: ['mcp-operate', dir, ...(off ? [off] : [])] }
}

function cliEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('AUTODEV_') || k === 'ELECTRON_RUN_AS_NODE') delete env[k]
  return env
}

const noWorker = new Map<string, Promise<boolean>>()

/** Can the CLI behind the launcher hold the live connection without that Claude? Asks the
 *  CLI itself (an older one refuses the flag). No answer = no, and it is asked again. */
export function canTurnWorkerOff(shim: string, cliJs: string, timeoutMs = 20_000): Promise<boolean> {
  const key = cliVersionKey(cliJs)
  const known = noWorker.get(key)
  if (known) return known
  const p = new Promise<boolean>((done) => {
    const win = process.platform === 'win32'
    execFile(win ? `"${shim}"` : shim, ['mcp-operate', '--help'], { env: cliEnv(), shell: win, windowsHide: true, timeout: timeoutMs }, (e, out) => {
      if (e) noWorker.delete(key)
      done(!e && /^\s+--no-worker\s/m.test(String(out)))
    })
  })
  noWorker.set(key, p)
  return p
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
