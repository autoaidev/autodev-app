/**
 * Apply an MCP server that carries a secret without putting that secret on a
 * process command line.
 *
 * `autodev mcp add --header=…` shows the bearer in `ps` and, when the CLI
 * fails, in execFile's error text (which would otherwise reach the renderer).
 * The server spec is written to a 0600 temp file, the path is passed in the
 * environment, and a fixed script asks the CLI's own saver + provider sync to
 * read it. The file is removed when the child returns. Error text is scrubbed.
 */
import { execFile as execFileCb } from 'child_process'
import { randomBytes } from 'crypto'
import { chmodSync, closeSync, fchmodSync, openSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

export interface SecretMcpServer {
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  type?: string
  enabled?: boolean
}

const TOKEN_RE = /(?:pat_|agt_)[A-Za-z0-9._-]{6,}/g
const BEARER_RE = /Bearer\s+\S+/gi
const HEADER_ARG_RE = /--header(?:=|\s+)\S+/g
const ENV_ARG_RE = /--env(?:=|\s+)\S+/g
const KEY_ARG_RE = /--key(?:=|\s+)\S+/g

function nonEmptyValues(rec: Record<string, string> | undefined): string[] {
  if (!rec) return []
  return Object.values(rec).filter((v) => typeof v === 'string' && v.length > 0)
}

/** Header, env, or a token embedded in the url/args — must not be an argv element. */
export function serverCarriesSecrets(server: SecretMcpServer | undefined): boolean {
  if (!server) return false
  if (nonEmptyValues(server.headers).length > 0) return true
  if (nonEmptyValues(server.env).length > 0) return true
  const blobs = [server.url ?? '', ...(server.args ?? [])]
  return blobs.some((v) => /(?:pat_|agt_)[A-Za-z0-9._-]{6,}|Bearer\s+\S+/i.test(v))
}

/** Secret strings to strip from any text that might be shown to the renderer. */
export function collectSecrets(server: SecretMcpServer | undefined): string[] {
  const out: string[] = []
  const add = (v: string): void => {
    const t = v.trim()
    if (t.length >= 4) out.push(t)
    const m = /^Bearer\s+(\S+)/i.exec(t)
    if (m && m[1].length >= 4) out.push(m[1])
  }
  for (const v of nonEmptyValues(server?.headers)) add(v)
  for (const v of nonEmptyValues(server?.env)) add(v)
  for (const v of [server?.url ?? '', ...(server?.args ?? [])]) add(v)
  return [...new Set(out)]
}

/** Remove bearer material from text returned to the renderer. */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  const uniq = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 4))]
  uniq.sort((a, b) => b.length - a.length)
  for (const s of uniq) out = out.split(s).join('[redacted]')
  out = out.replace(TOKEN_RE, '[redacted]')
  out = out.replace(BEARER_RE, 'Bearer [redacted]')
  out = out.replace(HEADER_ARG_RE, '--header=[redacted]')
  out = out.replace(ENV_ARG_RE, '--env=[redacted]')
  out = out.replace(KEY_ARG_RE, '--key=[redacted]')
  return out
}

/**
 * Fixed child. Reads AUTODEV_MCP_SPEC_FILE (0600) and AUTODEV_CLI_JS.
 * No secret is interpolated into this source.
 *
 * Prefers the CLI's public entry `autodev-cli/mcp-secrets` (resolved by package
 * self-reference from the CLI beside AUTODEV_CLI_JS, never from some other
 * install). CLIs older than that export lack it: then it falls back to the
 * deep out/ modules it used before. Drop the fallback once the app's bundled
 * CLI pin (package.json devDependencies "autodev-cli") ships the export.
 */
export const MCP_ADD_OFF_ARGV_JS = `
'use strict'
const fs = require('fs')
const path = require('path')
function fail(msg) {
  process.stderr.write(String(msg || 'mcp add failed').slice(0, 800) + '\\n')
  process.exit(1)
}
const specFile = process.env.AUTODEV_MCP_SPEC_FILE
const cliJs = process.env.AUTODEV_CLI_JS
if (!specFile || !cliJs) fail('mcp spec missing')
let spec
try { spec = JSON.parse(fs.readFileSync(specFile, 'utf8')) }
catch (e) { fail('mcp spec unreadable') }
if (!spec || typeof spec.workspace !== 'string' || typeof spec.name !== 'string' || !spec.server || typeof spec.server !== 'object' || Array.isArray(spec.server)) fail('mcp spec invalid')
const root = path.resolve(path.dirname(cliJs), '..')
let api = null
// Node resolves to a realpath, so compare against the CLI root's realpath (a
// symlinked CLI would otherwise be rejected silently).
let realRoot = root
try { realRoot = fs.realpathSync(root) } catch (e) { realRoot = root }
let resolved = null
try {
  resolved = require('module').createRequire(path.join(root, 'package.json')).resolve('autodev-cli/mcp-secrets')
} catch (e) { resolved = null }
if (resolved) {
  const rel = path.relative(realRoot, resolved)
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    try {
      const m = require(resolved)
      if (m && typeof m.addProjectMcpServerFromSpec === 'function') api = m
      else process.stderr.write('warning: autodev-cli/mcp-secrets has no addProjectMcpServerFromSpec; using the CLI internals\\n')
    } catch (e) {
      process.stderr.write('warning: autodev-cli/mcp-secrets failed to load (' + String(e && e.message ? e.message : e).slice(0, 200) + '); using the CLI internals\\n')
    }
  }
}
if (api) {
  try { api.addProjectMcpServerFromSpec(spec, function () {}) }
  catch (e) { fail(e && e.message ? e.message : 'mcp add failed') }
  process.stdout.write('added\\n')
  process.exit(0)
}
let projectMcp, ConfigManager, builtinAddRefusal
try {
  projectMcp = require(path.join(root, 'out', 'core', 'projectMcp.js'))
  ConfigManager = require(path.join(root, 'out', 'configManager.js')).ConfigManager
  builtinAddRefusal = require(path.join(root, 'out', 'commands', 'mcp.js')).builtinAddRefusal
} catch (e) { fail('autodev CLI not found') }
try {
  const refusal = builtinAddRefusal(spec.workspace, spec.name)
  if (refusal) fail(refusal)
  const user = projectMcp.loadProjectUserMcp(spec.workspace)
  user[spec.name] = spec.server
  projectMcp.saveProjectUserMcp(spec.workspace, user)
  ConfigManager.syncProjectMcpServers(spec.workspace, function () {})
  if (!projectMcp.loadProjectUserMcp(spec.workspace)[spec.name]) fail('MCP server was not saved')
} catch (e) {
  fail(e && e.message ? e.message : 'mcp add failed')
}
process.stdout.write('added\\n')
`

type ExecFn = (
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number; windowsHide?: boolean },
  cb: (err: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void
) => void

export interface SecretAddOptions {
  cliJs: string
  workspace: string
  name: string
  server: SecretMcpServer
  cmd?: string
  baseEnv?: NodeJS.ProcessEnv
  execFileImpl?: ExecFn
  beforeSpawn?: (info: { specFile: string; args: readonly string[]; env: NodeJS.ProcessEnv }) => void
  /** Warnings from the child (e.g. the CLI export failed to load and the fallback ran). Default console.warn. */
  onWarning?: (msg: string) => void
}

function writeSpecFile(payload: unknown): string {
  const file = join(tmpdir(), `autodev-mcp-spec-${randomBytes(16).toString('hex')}`)
  const fd = openSync(file, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(payload))
    fchmodSync(fd, 0o600)
  } finally {
    closeSync(fd)
  }
  try { chmodSync(file, 0o600) } catch { /* best effort */ }
  return file
}

/**
 * Add one MCP server through the CLI's saver and provider sync.
 * The bearer stays in the temp file, never in argv or in the env values.
 */
export async function runSecretMcpAdd(opts: SecretAddOptions): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
  const secrets = collectSecrets(opts.server)
  const workspace = resolve(opts.workspace)
  const name = String(opts.name ?? '')
  if (!opts.cliJs) return { ok: false, error: 'autodev CLI not found' }
  if (!workspace || !name) return { ok: false, error: 'No workspace path' }
  let specFile: string | null = null
  try {
    specFile = writeSpecFile({ workspace, name, server: opts.server })
    const env: NodeJS.ProcessEnv = {
      ...(opts.baseEnv ?? process.env),
      AUTODEV_CLI_JS: opts.cliJs,
      AUTODEV_MCP_SPEC_FILE: specFile,
      NODE_NO_WARNINGS: '1'
    }
    const args = ['-e', MCP_ADD_OFF_ARGV_JS]
    opts.beforeSpawn?.({ specFile, args, env })
    const cmd = opts.cmd || process.execPath
    const exec = opts.execFileImpl ?? (execFileCb as unknown as ExecFn)
    const result = await new Promise<{ code: number; stdout: string; stderr: string; message: string }>((done) => {
      exec(cmd, args, { cwd: workspace, env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        done({
          code: err ? ((err as { code?: number }).code ?? 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          message: err ? String(err.message ?? '') : ''
        })
      })
    })
    if (result.code !== 0 || !result.stdout.includes('added')) {
      const error = scrubSecrets(
        [result.stderr, result.stdout, result.message].filter(Boolean).join('\n') || 'mcp add failed',
        secrets
      ).trim()
      return { ok: false, error: error || 'mcp add failed' }
    }
    const warnings = result.stderr.split(/\r?\n/).filter((l) => l.startsWith('warning: '))
    if (warnings.length) {
      const warn = opts.onWarning ?? ((m: string) => console.warn(`[mcp secret add] ${m}`))
      for (const w of warnings) warn(scrubSecrets(w, secrets))
    }
    return { ok: true, stdout: 'Added MCP server.' }
  } catch (e) {
    if (e && typeof e === 'object' && (e as { name?: string }).name === 'AssertionError') throw e
    return { ok: false, error: scrubSecrets(String((e as Error)?.message ?? e), secrets) || 'mcp add failed' }
  } finally {
    if (specFile) {
      try { unlinkSync(specFile) } catch { /* already gone */ }
    }
  }
}
