/**
 * The CLI's MCP doctor for one folder: will the folder's AutoDev / npx MCP entries
 * really start? (`autodev mcp doctor --json [--repair] <dir>`, CLIs newer than 1.10.20.)
 *
 * The 2026-12-22 incident: an office entry `npx -y autodev-cli@latest mcp-operate
 * <dir> --no-worker` failed with "unknown option '--no-worker'" because npx's own
 * copy of autodev-cli was a partial install, so npx silently ran an ancient global
 * `autodev` from PATH. The CLI owns the check (and the one-click repair, which
 * deletes only incomplete autodev-cli installs in the user's npx cache); the app
 * runs it through the bundled CLI in a child process — never on the UI thread —
 * with a timeout, keeps the answer per folder for a minute, and never polls.
 *
 * Asked by: the folder picker (attach a character / connect an existing session),
 * the character's settings ("Check MCP setup"), and next to an own session after its
 * office entry was (re)written (forgetMcpDoctor drops the cached answer then).
 */
import { execFile } from 'child_process'
import { statSync } from 'fs'
import { isAbsolute, resolve } from 'path'
import { scrubSecrets } from './mcpSecretApply'

export type DoctorStatus = 'ok' | 'warn' | 'error'

/** One thing to show: what is wrong, in the CLI's plain words, and what to do. */
export interface DoctorProblem {
  status: 'warn' | 'error'
  /** The MCP server it is about (none: the machine, e.g. an old global autodev). */
  server?: string
  reason: string
  fix?: string
  command?: string
  repairable?: boolean
}

export type DoctorSummary =
  | { ok: true; status: DoctorStatus; problems: DoctorProblem[]; repairable: boolean; checked: number; checkedAt: number; repaired?: number }
  | { ok: false; unavailable?: boolean; error: string }

export interface DoctorRunOptions {
  /** Also time how long each npx server takes to start (slower; Settings asks for it). */
  full?: boolean
  /** Delete incomplete autodev-cli installs in the npx cache, then check again. */
  repair?: boolean
  /** Ignore a cached answer. */
  force?: boolean
}

export interface DoctorDeps {
  cliJs: () => string | null
  runner: () => { cmd: string; baseEnv: NodeJS.ProcessEnv }
  execFile?: typeof execFile
  now?: () => number
}

/** How long an answer is reused for the same folder (no background refresh). */
export const DOCTOR_CACHE_MS = 60_000

type Finding = { status?: unknown; reason?: unknown; fix?: unknown; command?: unknown; repairable?: unknown }

function asProblem(f: Finding, server?: string): DoctorProblem | null {
  if ((f.status !== 'warn' && f.status !== 'error') || typeof f.reason !== 'string') return null
  return {
    status: f.status, ...(server ? { server } : {}), reason: f.reason,
    ...(typeof f.fix === 'string' ? { fix: f.fix } : {}),
    ...(typeof f.command === 'string' && f.command ? { command: f.command } : {}),
    ...(f.repairable === true ? { repairable: true } : {})
  }
}

/** The CLI's JSON report → what the UI shows (problems first, errors before warnings). */
export function summarizeDoctorReport(report: unknown, now = Date.now()): DoctorSummary {
  const r = report as { status?: unknown; entries?: unknown; findings?: unknown; repaired?: unknown; error?: unknown } | null
  if (!r || typeof r !== 'object') return { ok: false, error: 'The MCP check gave no answer.' }
  if (typeof r.error === 'string') return { ok: false, error: r.error }
  if (r.status !== 'ok' && r.status !== 'warn' && r.status !== 'error') return { ok: false, error: 'The MCP check gave an answer this app doesn’t understand.' }
  const problems: DoctorProblem[] = []
  const entries = Array.isArray(r.entries) ? r.entries as Array<{ name?: unknown; findings?: unknown }> : []
  for (const e of entries) {
    for (const f of Array.isArray(e.findings) ? e.findings as Finding[] : []) {
      const p = asProblem(f, typeof e.name === 'string' ? e.name : undefined)
      if (p) problems.push(p)
    }
  }
  for (const f of Array.isArray(r.findings) ? r.findings as Finding[] : []) {
    const p = asProblem(f)
    if (p) problems.push(p)
  }
  problems.sort((a, b) => (a.status === b.status ? 0 : a.status === 'error' ? -1 : 1))
  return {
    ok: true, status: r.status, problems, repairable: problems.some((p) => p.repairable),
    checked: entries.length, checkedAt: now,
    ...(Array.isArray(r.repaired) ? { repaired: r.repaired.length } : {})
  }
}

const cache = new Map<string, { at: number; p: Promise<DoctorSummary> }>()

/** Drop the cached answers for `dir` (its MCP entries were just written). */
export function forgetMcpDoctor(dir: string): void {
  const d = resolve(dir)
  for (const k of [...cache.keys()]) if (k.slice(2) === d) cache.delete(k)
}

function cliEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base }
  // The doctor strips these for what it starts; the CLI itself must not see an
  // inherited attached-loop marker either. ELECTRON_RUN_AS_NODE stays when the
  // runner is Electron's node (nodeRunner sets it for exactly that case).
  for (const k of Object.keys(env)) if (k.startsWith('AUTODEV_')) delete env[k]
  return env
}

/**
 * Run the doctor for `dir` through the bundled CLI. Never throws. A CLI older than
 * the doctor answers `{ ok:false, unavailable:true }` (the UI then shows nothing).
 */
export function runMcpDoctor(dir: string, opts: DoctorRunOptions, deps: DoctorDeps): Promise<DoctorSummary> {
  const now = deps.now ?? Date.now
  if (typeof dir !== 'string' || !dir || !isAbsolute(dir)) return Promise.resolve({ ok: false, error: 'No folder to check.' })
  const d = resolve(dir)
  try { if (!statSync(d).isDirectory()) throw new Error('x') } catch { return Promise.resolve({ ok: false, error: 'That folder doesn’t exist.' }) }
  const key = `${opts.full ? 'f' : 'q'}:${d}`
  const hit = cache.get(key)
  if (!opts.repair && !opts.force && hit && now() - hit.at < DOCTOR_CACHE_MS) return hit.p
  const p = new Promise<DoctorSummary>((done) => {
    const cliJs = deps.cliJs()
    if (!cliJs) { done({ ok: false, unavailable: true, error: 'The AutoDev CLI wasn’t found.' }); return }
    const { cmd, baseEnv } = deps.runner()
    const args = [cliJs, 'mcp', 'doctor', '--json', '--timeout', opts.full ? '45' : '30', ...(opts.full ? [] : ['--no-start-probe']), ...(opts.repair ? ['--repair'] : []), d]
    const run = deps.execFile ?? execFile
    run(cmd, args, { cwd: d, env: cliEnv(baseEnv), timeout: opts.full ? 300_000 : 120_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const out = String(stdout ?? '')
      const start = out.indexOf('{')
      if (start >= 0) {
        try { done(summarizeDoctorReport(JSON.parse(out.slice(start)), now())); return } catch { /* fall through */ }
      }
      const text = scrubSecrets(`${String(stderr ?? '')}\n${out}`, []).trim()
      if (/unknown command|too many arguments/i.test(text)) { done({ ok: false, unavailable: true, error: 'This AutoDev CLI has no MCP check yet (it needs a newer CLI).' }); return }
      if (err && (err as { killed?: boolean }).killed) { done({ ok: false, error: 'The MCP check took too long and was stopped.' }); return }
      done({ ok: false, error: text.split('\n').filter(Boolean).pop()?.slice(0, 300) || 'The MCP check failed.' })
    })
  })
  // A repair changes the answer for both kinds of check.
  if (opts.repair) forgetMcpDoctor(d)
  cache.set(key, { at: now(), p })
  // A failed run is not worth remembering.
  void p.then((s) => { if (!s.ok && !s.unavailable && cache.get(key)?.p === p) cache.delete(key) })
  return p
}
