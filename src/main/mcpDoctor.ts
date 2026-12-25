/**
 * The CLI's MCP doctor for one folder: will the folder's AutoDev / npx MCP entries
 * really start? (`autodev mcp doctor --json [--repair] <dir>`, CLIs newer than 1.10.20.)
 *
 * The 2026-12-22 incident: an office entry `npx -y autodev-cli@latest mcp-operate
 * <dir> --no-worker` failed with "unknown option '--no-worker'" because npx's own
 * copy of autodev-cli was a partial install, so npx silently ran an ancient global
 * `autodev` from PATH. The CLI owns the check (and the one-click repair, which
 * deletes only idle, incomplete autodev-cli installs in the user's npx cache); the
 * app runs it through the bundled CLI in a child process — never on the UI thread.
 *
 *   passive (default) — `--no-version-probe`: reads files only (the npx cache, PATH,
 *                       Claude's logs) and starts nothing from the folder. That is
 *                       enough for the incident. Picking a folder never runs it.
 *   full              — the explicit "Check MCP setup": also runs AutoDev's own CLI
 *                       with --version. Third-party servers are never started.
 *
 * The answer is kept per folder until the app rewrites that folder's office entries
 * (forgetMcpDoctor), the user asks again (force), or it is 30 minutes old and the
 * folder is shown again — no timer, no polling. Runs for
 * one folder are serialized (a Repair waits for a check in flight). The app owns the
 * timeout: on expiry, and on quit (reapMcpDoctors), the CLI's whole process tree is
 * killed with killTree — its probes too, on Windows as well.
 *
 * Asked by: the folder picker (attach a character / connect an existing session),
 * the character's settings ("Check MCP setup"), and next to an own session.
 */
import { execFile, type ChildProcess } from 'child_process'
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
  /** The explicit check: also run AutoDev's own CLI with --version. */
  full?: boolean
  /** Delete idle, incomplete autodev-cli installs in the npx cache, then check again. */
  repair?: boolean
  /** Ignore a cached answer. */
  force?: boolean
}

export interface DoctorDeps {
  cliJs: () => string | null
  runner: () => { cmd: string; baseEnv: NodeJS.ProcessEnv; error?: string }
  /** Kills a process's whole tree (main/killTree.ts). */
  killTree: (pid: number | undefined) => void
  execFile?: typeof execFile
  now?: () => number
  /** How long the app waits for the CLI (default: 90 s passive, 180 s full/repair). */
  timeoutMs?: number
}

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

/** How long an answer is reused when nothing changed (so a startup "ok" doesn't stay all session). */
export const DOCTOR_TTL_MS = 30 * 60_000

/** Answers per `<kind>:<folder>`, kept until forgotten, forced or DOCTOR_TTL_MS old. */
const cache = new Map<string, { at: number; p: Promise<DoctorSummary> }>()
/** The last run started per folder: the next one waits for it (no overlapping runs). */
const lastRun = new Map<string, Promise<unknown>>()
/** CLI doctors running now, with what stops one (kill its tree, settle its answer). */
const running = new Map<ChildProcess, () => void>()

/** Drop the cached answers for `dir` (its MCP entries were just written). */
export function forgetMcpDoctor(dir: string): void {
  const d = resolve(dir)
  for (const k of [...cache.keys()]) if (k.slice(2) === d) cache.delete(k)
}

/** Kill every running doctor with its whole process tree (app quit). */
export function reapMcpDoctors(): void {
  for (const [child, stop] of [...running]) {
    running.delete(child)
    try { stop() } catch { /* best effort */ }
  }
}

function cliEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base }
  // The CLI must not see an inherited attached-loop marker. ELECTRON_RUN_AS_NODE
  // stays when the runner is Electron's node (nodeRunner sets it for exactly that).
  for (const k of Object.keys(env)) if (k.startsWith('AUTODEV_')) delete env[k]
  return env
}

function runOnce(d: string, opts: DoctorRunOptions, deps: DoctorDeps, now: () => number): Promise<DoctorSummary> {
  return new Promise<DoctorSummary>((done) => {
    const cliJs = deps.cliJs()
    if (!cliJs) { done({ ok: false, unavailable: true, error: 'The AutoDev CLI wasn’t found.' }); return }
    const { cmd, baseEnv, error: nodeError } = deps.runner()
    if (nodeError || !cmd) { done({ ok: false, error: nodeError || 'AutoDev needs Node.js 22.12 or newer to run its CLI.' }); return }
    const deep = opts.full || opts.repair
    const args = [
      cliJs, 'mcp', 'doctor', '--json',
      ...(opts.full ? ['--timeout', '30', '--deadline', '120'] : ['--no-version-probe', '--deadline', '60']),
      ...(opts.repair ? ['--repair'] : []), d
    ]
    const limit = deps.timeoutMs ?? (deep ? 180_000 : 90_000)
    let over = false
    const run = deps.execFile ?? execFile
    // No execFile `timeout`: it would SIGTERM the CLI alone and orphan its probes.
    const child = run(cmd, args, { cwd: d, env: cliEnv(baseEnv), maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      clearTimeout(timer)
      running.delete(child)
      if (over) return
      over = true
      const out = String(stdout ?? '')
      const start = out.indexOf('{')
      if (start >= 0) {
        try { done(summarizeDoctorReport(JSON.parse(out.slice(start)), now())); return } catch { /* fall through */ }
      }
      const text = scrubSecrets(`${String(stderr ?? '')}\n${out}`, []).trim()
      if (/unknown command|unknown option '--no-version-probe'|too many arguments/i.test(text)) { done({ ok: false, unavailable: true, error: 'This AutoDev CLI has no MCP check yet (it needs a newer CLI).' }); return }
      done({ ok: false, error: text.split('\n').filter(Boolean).pop()?.slice(0, 300) || (err ? 'The MCP check failed.' : 'The MCP check gave no answer.') })
    })
    // Stop it: the CLI and every probe it started, on every platform.
    const stop = (error: string): void => {
      if (over) return
      over = true
      clearTimeout(timer)
      running.delete(child)
      try { deps.killTree(child.pid) } catch { /* best effort */ }
      setTimeout(() => { try { child.kill() } catch { /* gone */ } }, 2_000).unref?.()
      done({ ok: false, error })
    }
    running.set(child, () => stop('The MCP check was stopped.'))
    const timer = setTimeout(() => {
      stop('The MCP check took too long and was stopped.')
    }, limit)
  })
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
  if (!opts.repair && !opts.force && hit && now() - hit.at < DOCTOR_TTL_MS) return hit.p
  // One run per folder at a time: a Repair (or a forced check) waits for the one in flight.
  const before = lastRun.get(d) ?? Promise.resolve()
  const p = before.catch(() => undefined).then(() => runOnce(d, opts, deps, now))
  lastRun.set(d, p)
  void p.finally(() => { if (lastRun.get(d) === p) lastRun.delete(d) })
  // A repair changes the answer for both kinds of check.
  if (opts.repair) forgetMcpDoctor(d)
  cache.set(key, { at: now(), p })
  // A failed run is not worth remembering.
  void p.then((s) => { if (!s.ok && !s.unavailable && cache.get(key)?.p === p) cache.delete(key) })
  return p
}
