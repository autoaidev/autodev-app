/**
 * remoteRunArgs — the PURE half of "Run remotely" (Jira AUT-54): argv builders,
 * the spawn env, the 0600 task file, and the plan → consent helpers for
 * `autodev remote run` / `autodev login`. No electron import, so node --test can
 * lock the security invariants directly (test/remoteRunArgs.test.mts):
 *
 *   • NO SECRET IN ARGV. The pat_ token / password go to `autodev login` on STDIN
 *     (`--token-stdin` / `--password-stdin`); argv is visible to every local user
 *     via /proc/<pid>/cmdline and `ps`.
 *   • The TASK goes through a temp file (0600 in a 0700 dir), never argv: it can
 *     be long and may quote private context.
 *   • Every value flag is passed as ONE `--flag=value` token, so a value that
 *     starts with `-` can never be parsed as another option.
 *   • ELECTRON_RUN_AS_NODE is removed from the child env (an agent shell exports
 *     it; anything Electron-based the CLI starts would then exit silently) — EXCEPT
 *     when the CLI itself runs on Electron's own node (nodeRunner fallback), which
 *     needs it to act as node at all.
 *
 * The CLI contract (autodev-cli src/commands/remote.ts + src/remote/run.ts +
 * src/commands/login.ts) is the source of truth; the shapes below mirror it.
 */
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'fs'
import { join, dirname, isAbsolute } from 'path'
import { isSecureBaseUrl } from './officeSanitize'
import { tmpdir } from 'os'

export const REMOTE_PROVIDERS = ['claude', 'grok', 'opencode', 'copilot'] as const
export type RemoteProvider = (typeof REMOTE_PROVIDERS)[number]

/** App provider id (`grok-acp`, `claude-tui`, …) or a family → the CLI's remote family, or null. */
export function remoteProviderFamily(p: string | undefined | null): RemoteProvider | null {
  const s = String(p ?? '').trim().toLowerCase()
  if (!s) return null
  for (const f of REMOTE_PROVIDERS) if (s === f || s.startsWith(`${f}-`)) return f
  return null
}

/** What the renderer asks for. Everything but `path` + `task` is optional (CLI defaults). */
export interface RemoteRunRequest {
  /** The agent workspace / project folder (absolute). */
  path: string
  task?: string
  title?: string
  office?: string
  repo?: string
  base?: string
  provider?: string
  model?: string
  keepVm?: boolean
  maxMinutes?: number | string
}

/** `autodev remote run … --dry-run --json` (nothing is created). */
export interface RemotePlan {
  office?: string | null
  repo?: string
  base?: string
  provider?: string
  model?: string | null
  localState?: { mode?: string; summary?: string } | null
  forward?: {
    github?: { login?: string | null } | null
    provider?: { label?: string; file?: string } | null
    gitAuthor?: unknown
    defaults?: unknown
  } | null
  notes?: string[]
  consentNeeded?: string[]
  error?: string
}

/** The one final JSON object `autodev remote run --yes --json` prints on stdout. */
export interface RemoteRunResult {
  runId?: number | null
  office?: string
  status?: string
  outcome?: string | null
  branch?: string | null
  pullRequest?: { url?: string; [k: string]: unknown } | null
  error?: string | null
  exitCode?: number
}

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/

export interface NormalizedRemoteRequest {
  path: string
  title?: string
  office?: string
  repo?: string
  base?: string
  provider?: RemoteProvider
  model?: string
  keepVm?: boolean
  maxMinutes?: number
}

/** Validate + normalise a request; throws a user-facing Error on a bad field. */
export function normalizeRequest(r: RemoteRunRequest): NormalizedRemoteRequest {
  const path = String(r?.path ?? '')
  if (!path || !isAbsolute(path)) throw new Error('Pick a project folder first.')
  const out: NormalizedRemoteRequest = { path }
  const title = String(r.title ?? '').replace(/\s+/g, ' ').trim()
  if (title) out.title = title.slice(0, 200)
  const office = String(r.office ?? '').trim()
  if (office) {
    if (!SLUG_RE.test(office)) throw new Error(`"${office}" is not a valid office slug.`)
    out.office = office
  }
  const repo = String(r.repo ?? '').trim()
  if (repo) {
    if (/\s/.test(repo) || repo.startsWith('-') || repo.length > 300) throw new Error('GitHub repo must be a github.com URL (https://github.com/<owner>/<name>).')
    out.repo = repo
  }
  const base = String(r.base ?? '').trim()
  if (base) {
    if (!BRANCH_RE.test(base) || base.includes('..')) throw new Error(`"${base}" is not a valid branch name.`)
    out.base = base
  }
  const provider = String(r.provider ?? '').trim()
  if (provider) {
    const fam = remoteProviderFamily(provider)
    if (!fam) throw new Error(`"${provider}" can't run remotely (claude, grok, opencode or copilot).`)
    out.provider = fam
  }
  const model = String(r.model ?? '').trim()
  if (model) {
    if (!MODEL_RE.test(model)) throw new Error(`"${model}" is not a valid model id.`)
    out.model = model
  }
  if (r.keepVm) out.keepVm = true
  if (r.maxMinutes !== undefined && r.maxMinutes !== null && String(r.maxMinutes).trim() !== '') {
    const n = Number(r.maxMinutes)
    if (!Number.isInteger(n) || n <= 0 || n > 24 * 60) throw new Error('Max minutes must be a whole number between 1 and 1440.')
    out.maxMinutes = n
  }
  return out
}

/** Shared `remote run` argv (no task, no mode flag). */
function runArgsCore(cliJs: string, r: NormalizedRemoteRequest, taskFile: string): string[] {
  const a = [cliJs, 'remote', 'run', r.path, `--task-file=${taskFile}`]
  if (r.title) a.push(`--title=${r.title}`)
  if (r.office) a.push(`--office=${r.office}`)
  if (r.repo) a.push(`--repo=${r.repo}`)
  if (r.base) a.push(`--base=${r.base}`)
  if (r.provider) a.push(`--provider=${r.provider}`)
  if (r.model) a.push(`--model=${r.model}`)
  if (r.keepVm) a.push('--keep-vm')
  if (r.maxMinutes) a.push(`--max-minutes=${r.maxMinutes}`)
  return a
}

/** `autodev remote run <path> --task-file=… [opts] --dry-run --json` — the plan. */
export function buildPlanArgs(cliJs: string, req: RemoteRunRequest, taskFile: string): string[] {
  return [...runArgsCore(cliJs, normalizeRequest(req), taskFile), '--dry-run', '--json']
}

/** `autodev remote run <path> --task-file=… [opts] --yes --json --cancel-stdin` — the run.
 *  `--yes` only AFTER the app's native consent dialog (or a remembered consent).
 *  `--cancel-stdin`: Cancel writes a `cancel` line to the child's stdin, and stdin
 *  closing (app quit/crash) cancels too. Windows cannot deliver SIGINT/SIGTERM —
 *  `child.kill()` there is TerminateProcess and the VM would run to its hard limit. */
export const CANCEL_LINE = 'cancel\n'
export function buildRunArgs(cliJs: string, req: RemoteRunRequest, taskFile: string): string[] {
  return [...runArgsCore(cliJs, normalizeRequest(req), taskFile), '--yes', '--json', '--cancel-stdin']
}

export function buildStatusArgs(cliJs: string): string[] {
  return [cliJs, 'login', '--status', '--json']
}

export interface RemoteLoginRequest {
  url: string
  email?: string
  password?: string
  token?: string
  /**
   * Use the desktop app's saved personal token. The renderer sends this flag
   * only — the token is read in the main process and written to stdin.
   */
  useAppToken?: boolean
}

/**
 * Login argv for "Use this app's sign-in". `token` is the app's saved personal
 * token. It is the stdin payload only — never an argument.
 */
export function buildAppSessionLogin(cliJs: string, url: string, token: string): { args: string[]; stdin: string } {
  const saved = String(token ?? '').trim()
  if (!saved) throw new Error('Sign in to this app first — there’s no saved sign-in to pass along.')
  return buildLoginArgs(cliJs, { url, token: saved })
}

/** What main knows about the desktop app's own sign-in. Never sent to the renderer. */
export interface AppSessionForCli {
  /** The saved personal token (`pat_…`), or '' for a cookie session or a signed-out app. */
  token: string
  /** The office that issued it. */
  base: string
  /** The app holds the token in memory only (no keychain). */
  memoryOnly: boolean
  /** The app is signed in at all (a cookie session has no token to pass). */
  connected: boolean
}

/**
 * "Use this app's sign-in": the app's token may only go to the office that
 * issued it, over https (http only for localhost). The URL in the dialog is
 * renderer input, so it is checked against the app's own server, never trusted.
 * A token the app keeps in memory only is not handed to the CLI, which would
 * save it to ~/.autodev in plain text.
 */
export function appSessionLogin(cliJs: string, requestedUrl: string, s: AppSessionForCli): { args: string[]; stdin: string } {
  const token = String(s?.token ?? '').trim()
  if (!token) {
    throw new Error(s?.connected
      ? 'This app is signed in with an email and password, which can’t be passed along. Sign in with your browser in the app, or paste a token.'
      : 'Sign in to this app first — there’s no saved sign-in to pass along.')
  }
  const base = String(s.base ?? '').trim().replace(/\/+$/, '')
  if (!isSecureBaseUrl(base)) throw new Error('This app’s sign-in is not for a secure (https) server. Paste a token instead.')
  let want: URL
  try { want = new URL(String(requestedUrl ?? '').trim()) } catch { throw new Error('Enter your Pixel Office URL (https://…).') }
  const have = new URL(base)
  if (want.origin !== have.origin) {
    throw new Error(`This app is signed in to ${have.host}. Use that address, or paste a token for ${want.host}.`)
  }
  if (s.memoryOnly) {
    throw new Error('This computer has no secure keychain, so this app keeps its sign-in in memory only. The CLI would save it to disk. Paste a token instead.')
  }
  return buildAppSessionLogin(cliJs, base, token)
}

/** `autodev login` argv + the stdin payload. The secret is ONLY ever in `stdin`. */
export function buildLoginArgs(cliJs: string, req: RemoteLoginRequest): { args: string[]; stdin: string } {
  const url = String(req?.url ?? '').trim().replace(/\/+$/, '')
  let u: URL
  try { u = new URL(url) } catch { throw new Error('Enter your Pixel Office URL (https://…).') }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('The Pixel Office URL must start with https://')
  if (u.username || u.password) throw new Error('Put credentials in the fields, not in the URL.')
  const token = String(req.token ?? '').trim()
  if (token) {
    if (!/^pat_[A-Za-z0-9._-]{8,}$/.test(token)) throw new Error('That doesn’t look like a pat_ token.')
    return { args: [cliJs, 'login', `--url=${url}`, '--token-stdin', '--json'], stdin: `${token}\n` }
  }
  const email = String(req.email ?? '').trim()
  const password = String(req.password ?? '')
  if (!email || !password) throw new Error('Enter your email and password, or paste a pat_ token.')
  if (/\s/.test(email) || email.startsWith('-') || !email.includes('@')) throw new Error('Enter a valid email.')
  return { args: [cliJs, 'login', `--url=${url}`, `--email=${email}`, '--password-stdin', '--json'], stdin: `${password}\n` }
}

/**
 * The child env for the CLI. `electronNode` = the runner is Electron's own binary
 * (nodeRunner fallback), which needs ELECTRON_RUN_AS_NODE=1 to behave as node.
 * Otherwise the key is REMOVED (never inherited from an agent shell).
 */
export function remoteCliEnv(baseEnv: NodeJS.ProcessEnv, opts: { electronNode: boolean; path?: string }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  delete env.ELECTRON_RUN_AS_NODE
  if (opts.electronNode) env.ELECTRON_RUN_AS_NODE = '1'
  env.NO_COLOR = '1'
  env.FORCE_COLOR = '0'
  env.NODE_NO_WARNINGS = '1'
  // Never let gh / git block on a terminal prompt the app can't show.
  env.GH_PROMPT_DISABLED = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  if (opts.path) env.PATH = opts.path
  return env
}

/** Write the task to `<tmp>/autodev-remote-task-XXXX/task.md` (dir 0700, file 0600). */
export function writeTaskFile(task: string, root: string = tmpdir()): string {
  const dir = mkdtempSync(join(root, 'autodev-remote-task-'))
  try { chmodSync(dir, 0o700) } catch { /* best effort (win32) */ }
  const file = join(dir, 'task.md')
  writeFileSync(file, task, { mode: 0o600 })
  try { chmodSync(file, 0o600) } catch { /* best effort */ }
  return file
}

/** Remove a task file written by writeTaskFile (and its private dir). Never throws. */
export function removeTaskFile(file: string | null | undefined): void {
  if (!file) return
  try { rmSync(dirname(file), { recursive: true, force: true }) } catch { /* ignore */ }
}

/** The LAST stdout line that parses as a JSON object (the CLI prints exactly one). */
export function parseFinalJson<T = Record<string, unknown>>(stdout: string): T | null {
  const lines = String(stdout ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]
    if (!l.startsWith('{')) continue
    try {
      const o = JSON.parse(l)
      if (o && typeof o === 'object' && !Array.isArray(o)) return o as T
    } catch { /* not JSON */ }
  }
  return null
}

/** Strip ANSI escapes + CR so a progress line renders as plain text. */
export function cleanLine(s: string): string {
  // eslint-disable-next-line no-control-regex
  return String(s ?? '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '').trimEnd()
}

/** The CLI's "you're not signed in" failure → show the in-app sign-in. */
export function isNotLoggedIn(msg: string | null | undefined): boolean {
  return /not logged in|autodev login|401|unauthori[sz]ed/i.test(String(msg ?? ''))
}

/** The credential KINDS a plan forwards: 'github' and/or the provider family. */
export function consentKinds(plan: RemotePlan): string[] {
  const kinds: string[] = []
  if (plan?.forward?.github) kinds.push('github')
  const fam = remoteProviderFamily(plan?.provider)
  if (plan?.forward?.provider && fam) kinds.push(fam)
  return kinds
}

/**
 * Kinds this plan forwards that the user has NOT already allowed. Allowed = remembered
 * by the app (appSettings.remoteConsent) OR by the CLI (`autodev remote run` asked in a
 * terminal → ~/.autodev/remote.json; the plan's `consentNeeded` then omits the kind).
 */
export function missingConsent(plan: RemotePlan, given: Record<string, boolean>): string[] {
  const cliNeeds = Array.isArray(plan?.consentNeeded) ? plan.consentNeeded : null
  return consentKinds(plan).filter((k) => given?.[k] !== true && (!cliNeeds || cliNeeds.includes(k)))
}

/**
 * A dry-run plan succeeds even when the run could not start (the CLI records why in
 * `notes`): not signed in, or no office chosen. Returns the blocker, or null.
 */
export function planBlocker(plan: RemotePlan): { needsLogin?: boolean; needsOffice?: boolean; message: string } | null {
  const notes = Array.isArray(plan?.notes) ? plan.notes : []
  const login = notes.find((n) => /not logged in/i.test(n))
  if (login) return { needsLogin: true, message: 'Sign in to Pixel Office first.' }
  if (!plan?.office) return { needsOffice: true, message: 'Choose the Pixel Office office that runs this (Advanced → Office).' }
  return null
}

function show(v: unknown): string {
  if (v == null || v === '') return ''
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return v.map(show).filter(Boolean).join(', ')
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>
    if (typeof o.name === 'string' || typeof o.email === 'string') {
      return [o.name, o.email ? `<${o.email}>` : ''].filter(Boolean).join(' ')
    }
    return Object.entries(o).map(([k, x]) => `${k}: ${show(x)}`).filter((s) => !s.endsWith(': ')).join(', ')
  }
  return String(v)
}

/** Human lines for the native consent dialog: EXACTLY what the plan says is forwarded. */
export function describeForwarding(plan: RemotePlan): string[] {
  const f = plan?.forward ?? {}
  const lines: string[] = []
  if (f.github) lines.push(`• GitHub login (gh token) → the PR is pushed and opened as ${f.github.login ? `@${f.github.login}` : 'your GitHub user'}`)
  if (f.provider) lines.push(`• ${f.provider.label || plan.provider || 'Provider'} login file${f.provider.file ? ` (${f.provider.file})` : ''}`)
  const author = show(f.gitAuthor)
  if (author) lines.push(`• Git author: ${author}`)
  const defaults = show(f.defaults)
  if (defaults) lines.push(`• Your default runner/model: ${defaults}`)
  const ls = plan?.localState?.summary
  if (ls) lines.push(`• Local work: ${ls}`)
  return lines
}
