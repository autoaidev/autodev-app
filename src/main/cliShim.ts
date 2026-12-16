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
import { homedir } from 'os'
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

/** The key-less office MCP entry for an attached folder: the bridge reads the key
 *  from `<dir>/.autodev/settings.json` (git-excluded) at runtime. */
export function keylessOfficeEntry(shim: string, dir: string): Record<string, unknown> {
  return { command: shim, args: ['mcp-operate', dir] }
}
