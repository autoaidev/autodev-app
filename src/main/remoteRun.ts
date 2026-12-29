/**
 * remoteRun — "Run remotely on a cloud VM" (Jira AUT-54), main-process side.
 *
 * The app never talks to Pixel Office or GitHub for this itself: it drives the
 * bundled CLI (`autodev login` / `autodev remote run`), which forwards the user's
 * LOCAL gh token + provider login to a fresh VM over SSH and has the PR opened as
 * the user. Argv/env/task-file invariants live in remoteRunArgs.ts (unit tested).
 *
 * IPC (preload: remoteStatus / remoteLogin / remotePlan / remoteStart / remoteCancel
 * / onRemoteProgress):
 *   remote:status        → `autodev login --status --json` (+ remembered consent kinds)
 *   remote:login         → `autodev login --url … --token-stdin` (app sign-in or a pasted token)
 *   remote:plan          → `autodev remote run … --dry-run --json` (nothing created)
 *   remote:start         → re-plans HERE (never trusts a renderer-sent plan), shows a
 *                          NATIVE consent dialog listing exactly what is forwarded
 *                          (first time per kind; "Don't ask again" remembers it in
 *                          appSettings), then runs `… --yes --json`, streaming stderr
 *                          lines as `remote:progress` {key, line}; resolves with the
 *                          CLI's final JSON.
 *   remote:cancel        → a `cancel` line on the run's stdin (`--cancel-stdin`; the CLI
 *                          POSTs cancel → VM torn down → exit 130). Not a signal: on
 *                          Windows kill() is TerminateProcess and skips the cancel.
 *   remote:resetConsent  → forget remembered consent.
 * disposeRemoteRuns() (before-quit) closes every live run's stdin; the run is spawned
 * detached, so the CLI outlives the app, cancels the run and exits 143.
 */
import { spawn, type ChildProcess } from 'child_process'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { ipcMain, dialog, BrowserWindow, type WebContents } from 'electron'
import { resolveCliJs, nodeRunner } from './cli'
import { augmentPath } from './spawnEnv'
import * as appSettings from './appSettings'
import {
  buildPlanArgs, buildRunArgs, buildStatusArgs, buildLoginArgs, appSessionLogin, remoteCliEnv, writeTaskFile, removeTaskFile,
  parseFinalJson, cleanLine, isNotLoggedIn, missingConsent, describeForwarding, planBlocker,
  CANCEL_LINE, type AppSessionForCli, type RemoteRunRequest, type RemoteLoginRequest, type RemotePlan, type RemoteRunResult
} from './remoteRunArgs'

interface CliOut { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

/** Live runs by the renderer's run key. */
const active = new Map<string, ChildProcess>()

/** The desktop app's own sign-in. Set when IPC is registered. The token is never logged. */
let appSessionSource: () => AppSessionForCli = () => ({ token: '', base: '', memoryOnly: false, connected: false })

const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/
const PREVIEW_TASK = 'Preview the remote run plan (no task yet).'

function cliRunner(): { cmd: string; cliJs: string; env: NodeJS.ProcessEnv } {
  const cliJs = resolveCliJs()
  if (!cliJs) throw new Error('The AutoDev CLI was not found (it ships with the app — reinstall, or set AUTODEV_CLI_JS).')
  const { cmd, baseEnv, error: nodeError } = nodeRunner()
  if (nodeError || !cmd) throw new Error(nodeError || 'AutoDev needs Node.js 22.12 or newer to run its CLI.')
  const env = remoteCliEnv(baseEnv, {
    electronNode: cmd === process.execPath,
    path: augmentPath((baseEnv as Record<string, string | undefined>).PATH ?? process.env.PATH)
  })
  return { cmd, cliJs, env }
}

/** Run the CLI once. `stdin` (a secret) is written then closed; it is never logged. */
function runCli(
  cmd: string,
  args: string[],
  opts: {
    cwd: string; env: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number; onLine?: (l: string) => void; onSpawn?: (c: ChildProcess) => void
    /** Keep stdin open as the `--cancel-stdin` control channel, and detach the child so an
     *  app quit/crash closes the pipe (→ the CLI cancels the run) instead of killing it first
     *  (Windows puts non-detached children in a kill-on-close job). */
    control?: boolean
  }
): Promise<CliOut> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let errBuf = ''
    let done = false
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      windowsHide: true,
      detached: !!opts.control,
      stdio: [opts.stdin !== undefined || opts.control ? 'pipe' : 'ignore', 'pipe', 'pipe']
    })
    if (opts.control) {
      child.stdin?.on('error', () => { /* child exited — reported via close */ })
      child.on('exit', () => { try { child.stdin?.destroy() } catch { /* gone */ } })
    }
    opts.onSpawn?.(child)
    const timer = opts.timeoutMs ? setTimeout(() => { try { child.kill('SIGTERM') } catch { /* gone */ } }, opts.timeoutMs) : null
    const finish = (r: CliOut): void => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      if (errBuf && opts.onLine) opts.onLine(cleanLine(errBuf))
      resolve(r)
    }
    child.stdout?.on('data', (b: Buffer) => { if (stdout.length < 1_000_000) stdout += b.toString('utf8') })
    child.stderr?.on('data', (b: Buffer) => {
      const s = b.toString('utf8')
      stderr = (stderr + s).slice(-20_000)
      if (!opts.onLine) return
      errBuf += s
      const parts = errBuf.split('\n')
      errBuf = parts.pop() ?? ''
      for (const p of parts) { const l = cleanLine(p); if (l.trim()) opts.onLine(l) }
    })
    child.on('error', (e) => finish({ code: -1, signal: null, stdout, stderr: `${stderr}\n${e.message}` }))
    child.on('close', (code, signal) => finish({ code, signal, stdout, stderr }))
    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* child exited early — reported via close */ })
      child.stdin.end(opts.stdin)
    }
  })
}

/** The most useful error text from a failed CLI call (its `error` JSON, else the stderr tail). */
function failureText(out: CliOut, json?: { error?: unknown } | null): string {
  if (json && typeof json.error === 'string' && json.error.trim()) return json.error.trim()
  const tail = cleanLine(out.stderr).split('\n').map((l) => l.replace(/^[✗⚠]\s*/, '').trim()).filter(Boolean)
  // commander's own errors ("error: unknown option '--dry-run'") mean the bundled CLI predates the feature.
  const unknown = tail.find((l) => /unknown (option|command)/i.test(l))
  if (unknown) return `This AutoDev CLI doesn’t support remote runs yet (${unknown}). Update the app.`
  return tail.slice(-3).join(' · ') || (out.signal ? `stopped (${out.signal})` : `failed (exit ${out.code})`)
}

async function status(): Promise<
  { ok: true; loggedIn: boolean; url: string | null; defaultOffice: string | null; consent: string[] } | { error: string; cliMissing?: boolean }
> {
  let r: ReturnType<typeof cliRunner>
  try { r = cliRunner() } catch (e) { return { error: (e as Error).message, cliMissing: true } }
  const out = await runCli(r.cmd, buildStatusArgs(r.cliJs), { cwd: homedir(), env: r.env, timeoutMs: 30_000 })
  const j = parseFinalJson<{ loggedIn?: boolean; url?: string | null; defaultOffice?: string | null; error?: string }>(out.stdout)
  if (!j || typeof j.loggedIn !== 'boolean') return { error: failureText(out, j) }
  return {
    ok: true,
    loggedIn: j.loggedIn,
    url: typeof j.url === 'string' ? j.url : null,
    defaultOffice: typeof j.defaultOffice === 'string' ? j.defaultOffice : null,
    consent: Object.keys(appSettings.getRemoteConsent())
  }
}

async function login(req: RemoteLoginRequest): Promise<Awaited<ReturnType<typeof status>>> {
  let r: ReturnType<typeof cliRunner>
  let built: ReturnType<typeof buildLoginArgs>
  try {
    r = cliRunner()
    // The renderer never sends the app's token. Main reads it, checks the URL is
    // the office that issued it, and the builder puts it on stdin, not argv.
    built = req?.useAppToken
      ? appSessionLogin(r.cliJs, String(req.url ?? ''), appSessionSource())
      : buildLoginArgs(r.cliJs, req)
  } catch (e) { return { error: (e as Error).message } }
  const out = await runCli(r.cmd, built.args, { cwd: homedir(), env: r.env, stdin: built.stdin, timeoutMs: 90_000 })
  const j = parseFinalJson<{ loggedIn?: boolean; error?: string }>(out.stdout)
  if (out.code !== 0 || j?.loggedIn === false) return { error: failureText(out, j) }
  return status()
}

async function plan(req: RemoteRunRequest): Promise<{ ok: true; plan: RemotePlan } | { error: string; needsLogin?: boolean }> {
  let r: ReturnType<typeof cliRunner>
  try { r = cliRunner() } catch (e) { return { error: (e as Error).message } }
  if (!req?.path || !existsSync(req.path)) return { error: 'That project folder no longer exists.' }
  let taskFile: string | null = null
  try {
    taskFile = writeTaskFile(String(req.task ?? '').trim() || PREVIEW_TASK)
    const args = buildPlanArgs(r.cliJs, req, taskFile)
    const out = await runCli(r.cmd, args, { cwd: req.path, env: r.env, timeoutMs: 180_000 })
    const j = parseFinalJson<RemotePlan>(out.stdout)
    if (out.code === 0 && j && !j.error && j.repo) return { ok: true, plan: j }
    const msg = failureText(out, j)
    return { error: msg, needsLogin: isNotLoggedIn(msg) }
  } catch (e) {
    return { error: (e as Error).message }
  } finally {
    removeTaskFile(taskFile)
  }
}

/** Native consent for the kinds not yet remembered. True = go ahead. */
async function confirmForwarding(sender: WebContents, p: RemotePlan): Promise<boolean> {
  const missing = missingConsent(p, appSettings.getRemoteConsent())
  if (!missing.length) return true
  const win = BrowserWindow.fromWebContents(sender)
  const detail = [
    `Office ${p.office ?? '?'} · ${p.repo ?? '?'} (base ${p.base ?? '?'}) · ${p.provider ?? ''}${p.model ? ` · ${p.model}` : ''}`,
    '',
    'Sent to the cloud VM over SSH only — never stored by Pixel Office, deleted with the VM:',
    ...describeForwarding(p),
    ...(p.notes?.length ? ['', ...p.notes.map((n) => `Note: ${n}`)] : [])
  ].join('\n')
  const opts = {
    type: 'question' as const,
    buttons: ['Cancel', 'Forward and start'],
    defaultId: 1,
    cancelId: 0,
    message: `Forward your ${missing.join(' + ')} login to a cloud VM for this run?`,
    detail,
    checkboxLabel: 'Don’t ask again for these logins',
    checkboxChecked: true
  }
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
  if (r.response !== 1) return false
  if (r.checkboxChecked) appSettings.setRemoteConsent(missing)
  return true
}

type StartResult =
  | { ok: true; result: RemoteRunResult }
  | { error: string; result?: RemoteRunResult | null; needsLogin?: boolean; declined?: boolean; cancelled?: boolean }

async function start(sender: WebContents, key: string, req: RemoteRunRequest): Promise<StartResult> {
  if (!KEY_RE.test(String(key ?? ''))) return { error: 'invalid run key' }
  if (active.has(key)) return { error: 'This run is already in progress.' }
  const task = String(req?.task ?? '').trim()
  if (!task) return { error: 'Describe the task for the remote agent first.' }
  const send = (line: string): void => { if (!sender.isDestroyed()) sender.send('remote:progress', { key, line }) }

  // Re-plan here: the consent dialog must describe what THIS run will forward.
  send('Checking the plan…')
  const pl = await plan({ ...req, task })
  if (!('ok' in pl)) return { error: pl.error, needsLogin: pl.needsLogin }
  const blocker = planBlocker(pl.plan)
  if (blocker) return { error: blocker.message, needsLogin: blocker.needsLogin }
  if (!(await confirmForwarding(sender, pl.plan))) return { error: 'Cancelled — nothing was sent and no VM was created.', declined: true }

  let r: ReturnType<typeof cliRunner>
  let taskFile: string | null = null
  try {
    r = cliRunner()
    taskFile = writeTaskFile(task)
    const args = buildRunArgs(r.cliJs, { ...req, task }, taskFile)
    const out = await runCli(r.cmd, args, {
      cwd: req.path,
      env: r.env,
      onLine: send,
      control: true,
      onSpawn: (c) => { active.set(key, c) }
    })
    const j = parseFinalJson<RemoteRunResult>(out.stdout)
    const cancelled = out.code === 130 || out.code === 143 || out.signal === 'SIGINT' || out.signal === 'SIGTERM' || j?.status === 'cancelled'
    if (out.code === 0 && j) return { ok: true, result: j }
    if (cancelled) return { error: 'Cancelled — the VM is being torn down.', cancelled: true, result: j }
    const msg = failureText(out, j)
    return { error: msg, result: j, needsLogin: isNotLoggedIn(msg) }
  } catch (e) {
    return { error: (e as Error).message }
  } finally {
    active.delete(key)
    removeTaskFile(taskFile)
  }
}

/** Ask the CLI to cancel through its stdin control channel (works on every OS). */
function sendCancel(c: ChildProcess): boolean {
  const s = c.stdin
  if (!s || s.destroyed || !s.writable) return false
  try { s.write(CANCEL_LINE); return true } catch { return false }
}

function cancel(key: string): boolean {
  const c = active.get(key)
  if (!c || c.exitCode !== null) return false
  // POSIX fallback only: on Windows kill() is TerminateProcess and would skip the cancel.
  if (!sendCancel(c) && (process.platform === 'win32' || !safeKill(c, 'SIGINT'))) return false
  // The CLI cancels once (≤10s) then exits; a wedged child is force-killed later.
  const t = setTimeout(() => { if (c.exitCode === null && c.signalCode === null) { try { c.kill('SIGKILL') } catch { /* gone */ } } }, 30_000)
  t.unref?.()
  return true
}

function safeKill(c: ChildProcess, sig: NodeJS.Signals): boolean {
  try { return c.kill(sig) } catch { return false }
}

/** App quit: close every live run's stdin — the detached CLI cancels the remote run and
 *  exits 143 on its own after the app is gone. Never kill() here: on Windows that is
 *  TerminateProcess and the VM would keep running until its hard limit. */
export function disposeRemoteRuns(): void {
  for (const c of active.values()) {
    if (c.stdin && !c.stdin.destroyed) { try { c.stdin.end() } catch { /* gone */ } }
    else if (process.platform !== 'win32') safeKill(c, 'SIGTERM')
  }
  active.clear()
}

export function registerRemoteRunIpc(opts?: { appSession?: () => AppSessionForCli }): void {
  if (opts?.appSession) appSessionSource = opts.appSession
  ipcMain.handle('remote:status', () => status())
  ipcMain.handle('remote:login', (_e, req: RemoteLoginRequest) => login(req))
  ipcMain.handle('remote:plan', (_e, req: RemoteRunRequest) => plan(req))
  ipcMain.handle('remote:start', (e, key: string, req: RemoteRunRequest) => start(e.sender, key, req))
  ipcMain.handle('remote:cancel', (_e, key: string) => cancel(key))
  ipcMain.handle('remote:resetConsent', () => Object.keys(appSettings.setRemoteConsent([], { reset: true })))
}
