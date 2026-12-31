import { spawn, execFile, ChildProcess } from 'child_process'
import { execFileTimed } from './cliExec'
import { augmentPath } from './spawnEnv'
import { EventEmitter } from 'events'
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, mkdtempSync, statSync, openSync, readSync, closeSync, watch, FSWatcher, readdirSync, readlinkSync, realpathSync, rmSync } from 'fs'
import { join, basename, dirname, resolve, sep, delimiter as pathDelimiter } from 'path'
import { homedir, tmpdir, userInfo } from 'os'
import { app } from 'electron'
import { resolveCliJs, nodeRunner } from './cli'
import { collectSecrets, runSecretMcpAdd, scrubSecrets, serverCarriesSecrets } from './mcpSecretApply'
import { killTree, killTreeSettled } from './killTree'
import { operateStopSet } from './operateStop'
import { reapGrokLeader } from './leaderStop'
import { getAlwaysOpenSessions, getDefaultProvider } from './appSettings'
import { resolveOperateProvider } from './runnerDefaults'
import { listLocalOfficesAsync, getCustomWorkspaceRoot, isDefaultWorkspaceRoot, knownWorkspaceRoots, isSameOrInside, rebasePath, samePath } from './workspaceRoot'
import { parseBootTime, parseProcStat } from './runningAgents'
import { classifyHookActivity, lastTurnFailed, liveLoopActivity, unseenLoopActivity, STALE_MS, ORPHAN_PAUSE_MAX_AGE_MS, type Activity } from './hookActivity'
import { providerWaitFromHooks, waitDetail, type ProviderWait } from '../shared/providerOutage'
import { latestOutputSnapshot } from './tailRead'
import { TodoCountsCache, type TodoCounts } from './todoCounts'
import { todoFileFrom } from './todoStatus'
import { isWatchNoise } from './agentUpdateForwarder'
import { readdir as readdirAsync } from 'fs/promises'
import { deleteBlockedReason, protectedFolders, runsAttached, attachedModeUnknown, attachedOwnerOf, listAttached, folderKey, CORRUPT_MAP_ERROR } from './characterFolders'
import { removeWorkspaceFolder } from './folderRemoval'
import { ProcScanner, sameCandidates, matchCandidates, candidateMatches, parseLoopCmdline, type ProcCandidate, type ExtCandidate } from './procScan'
import { EXIT_ROOT_BUSY, ROOT_BUSY_MESSAGE, RESTART_EXIT_WAIT_MS, classifyLoopExit } from './loopExit'
import { loopLaunchEnv } from './loopLaunchEnv'
import { agentShellEnv } from './hookRuntime'
import { bundledCliVersionFromEntry, cachedHooksDoctorMode, countUnsafeHooks, probeHooksDoctorSupport, repairHooksAfterCliInstall, whenInstallOutput } from './hookDoctor'
import { buildPresenceIndex, identityPresence, folderEvidence, type FolderEvidence, type PresenceEntry, type PresenceInput } from './officePresenceIndex'
import { attachedFolderReason, leaderStopPlan } from './leaderShare'
import { claimTraceOutput, committedTraceFile, existingGrokTraceSiblings, finishGrokTraceFile, installTraceFile } from './grokTraceFile'

// How long start() waits for an in-flight `autodev leader-stop` (its 8s grace + slack).
const LEADER_REAP_WAIT_MS = 12_000

/** Desktop notice. Looked up at call time so test stubs that only export `app` still load. */
function showHookNotice(body: string): void {
  try {
    const electron = require('electron') as { Notification?: { isSupported?: () => boolean; new (opts: { title: string; body: string }): { show: () => void } } }
    const N = electron?.Notification
    if (!N) return
    if (typeof N.isSupported === 'function' && !N.isSupported()) return
    new N({ title: 'AutoDev hooks', body }).show()
  } catch { /* headless, or a test stub with no Notification */ }
}

/** One shared /proc scan: loose cwd-matched candidates + strict discovery set. */
type ProcScanResult = { at: number; extCandidates: ExtCandidate[]; loops: DiscoveredLoop[] }

// Activity is defined (and unit-tested) in the pure ./hookActivity module; re-export
// it here so existing `import { Activity } from './agentManager'` sites keep working.
export type { Activity }

export interface McpServerStatus {
  name: string
  kind: 'remote' | 'stdio'
  detail: string   // remote host or stdio command line — never secrets
  builtin: boolean
  enabled: boolean
  status: 'connected' | 'unreachable' | 'ready' | 'missing' | 'disabled'
  latencyMs?: number
  error?: string
}

/** One detectable creative app from `autodev mcp detect --json` (the CLI owns
 *  this shape; the app just renders it — see mcpDetect). */
export interface McpDetectApp {
  id: string
  name: string
  installed: boolean
  path: string | null
  source: string | null
  experimental: boolean
  server: Record<string, unknown>
  serverName: string
  prerequisites: Array<{ id: string; installed: boolean; installHint: string }>
  postSetup: string[]
  notes: string[]
  alreadyEnabled: boolean
}

/** A raw `.mcp.json` server entry (stdio and/or remote fields), as the CLI reads
 *  and writes it. Shared by the catalog server spec, the list entries and the
 *  Settings default-MCP seed. Never carries secrets beyond what the user wired. */
export interface McpJsonEntry {
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  type?: string
  enabled?: boolean
  alwaysLoad?: boolean
  _meta?: { managedBy?: string; name?: string; kind?: string }
}

/** One pickable server from `autodev mcp catalog --json` (the CLI owns this
 *  shape; the app just renders + applies it). */
export interface McpCatalogServer {
  id: string
  name: string
  kind: 'builtin' | 'common' | 'creative'
  transport: 'stdio' | 'http' | 'sse'
  server: McpJsonEntry
  description?: string
  experimental?: boolean
  requiresApp?: string
}

/** One entry from `autodev mcp list --json` (a raw entry plus its `name`). */
export interface McpListEntry extends McpJsonEntry {
  name: string
}

/** True if a bare runner (no path separators) resolves on PATH, or an explicit
 *  path exists. Synchronous PATH scan — no subprocess, no side effects.
 *
 *  Two adjustments so the check reflects what AGENTS actually see, not the app's
 *  bare GUI-launch PATH:
 *   - `autodev`: the app BUNDLES the CLI (resources/autodev-cli) and runs every
 *     loop through it, so the pixel-office MCP runner is always available even
 *     when `autodev` was never `npm i -g`'d onto the system PATH. A packaged app
 *     launched from a desktop icon has a minimal PATH and would otherwise report
 *     the office MCP as "missing runner" while it demonstrably works.
 *   - scan the AUGMENTED PATH (adds ~/.grok/bin, ~/.local/bin) — the same PATH the
 *     loop is spawned with — so `grok` and user-local installs resolve too. */
function runnerOnPath(cmd: string): boolean {
  if (!cmd) return false
  if (cmd.includes('/') || cmd.includes('\\')) { try { return existsSync(cmd) } catch { return false } }
  if (cmd === 'autodev' && resolveCliJs()) return true
  const dirs = augmentPath(process.env.PATH).split(pathDelimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : ['']
  for (const d of dirs) {
    for (const ext of exts) {
      try { if (existsSync(join(d, cmd + ext)) || existsSync(join(d, cmd + ext.toLowerCase()))) return true } catch { /* ignore */ }
    }
  }
  return false
}

/** MCP `initialize` handshake against a remote (http/sse) endpoint. A 200 means
 *  the server is reachable and speaking MCP; timeouts/other codes = unreachable. */
async function probeRemoteMcp(url: string, headers: Record<string, string>): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  const f = (globalThis as any).fetch as typeof fetch | undefined
  if (!f) return { ok: false, error: 'fetch unavailable' }
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'autodev-app', version: '1' } } })
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 6000)
  const t0 = Date.now()
  try {
    const r = await f(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body, signal: ctl.signal })
    const latencyMs = Date.now() - t0
    if (r.ok) return { ok: true, latencyMs }
    return { ok: false, latencyMs, error: `HTTP ${r.status}` }
  } catch (e: any) {
    return { ok: false, error: e?.name === 'AbortError' ? 'timeout' : (e?.message ?? 'network error') }
  } finally { clearTimeout(timer) }
}

/** The advertised-tools shape returned by mcpTools — just name + optional
 *  description, never arguments/schemas/secrets. */
export interface McpToolInfo { name: string; description?: string }
type McpToolsResult = { tools?: McpToolInfo[]; error?: string }

/** Normalise a JSON-RPC `tools/list` result into the public {name, description}
 *  shape, dropping anything without a string name. */
function parseToolsList(result: any): McpToolInfo[] {
  const raw = result?.tools
  if (!Array.isArray(raw)) return []
  return raw
    .filter((t: any) => t && typeof t.name === 'string')
    .map((t: any) => ({ name: t.name as string, description: typeof t.description === 'string' ? t.description : undefined }))
}

/** Extract the JSON-RPC envelope from an MCP HTTP response body, handling both
 *  `application/json` and `text/event-stream` (SSE `data:` frames). */
function extractRpcEnvelope(text: string, contentType: string): any | null {
  if ((contentType || '').toLowerCase().includes('text/event-stream')) {
    const datas = text
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean)
    for (let i = datas.length - 1; i >= 0; i--) {
      try { return JSON.parse(datas[i]) } catch { /* try the previous frame */ }
    }
    return null
  }
  try { return JSON.parse(text) } catch { return null }
}

/** `tools/list` against a REMOTE (http/sse) MCP endpoint: the same initialize
 *  handshake probeRemoteMcp does (shared body/headers), then a tools/list call
 *  carrying any `Mcp-Session-Id` the server handed back. ~15s budget. */
async function remoteMcpTools(url: string, headers: Record<string, string>): Promise<McpToolsResult> {
  const f = (globalThis as any).fetch as typeof fetch | undefined
  if (!f) return { error: 'fetch unavailable' }
  const base = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 15000)
  const rpc = (id: number, method: string, params?: unknown): string =>
    JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} })
  try {
    const initRes = await f(url, {
      method: 'POST',
      headers: base,
      body: rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'autodev-app', version: '1' } }),
      signal: ctl.signal
    })
    if (!initRes.ok) return { error: `HTTP ${initRes.status}` }
    const sessionId = initRes.headers.get('mcp-session-id') || initRes.headers.get('Mcp-Session-Id') || ''
    await initRes.text().catch(() => '') // drain the init body
    const withSession = sessionId ? { ...base, 'Mcp-Session-Id': sessionId } : base
    // Best-effort initialized notification (servers that ignore it are fine).
    try {
      await f(url, { method: 'POST', headers: withSession, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), signal: ctl.signal })
    } catch { /* ignore */ }
    const listRes = await f(url, { method: 'POST', headers: withSession, body: rpc(2, 'tools/list'), signal: ctl.signal })
    if (!listRes.ok) return { error: `HTTP ${listRes.status}` }
    const env = extractRpcEnvelope(await listRes.text(), listRes.headers.get('content-type') || '')
    if (env?.error) return { error: env.error?.message ?? 'tools/list failed' }
    if (!env?.result) return { error: 'server returned no tools/list result' }
    return { tools: parseToolsList(env.result) }
  } catch (e: any) {
    return { error: e?.name === 'AbortError' ? 'timeout' : (e?.message ?? 'network error') }
  } finally { clearTimeout(timer) }
}

/** `tools/list` against a STDIO MCP server: spawn `command [...args]` with the
 *  agent env (augmented PATH + the server's own env), speak newline-delimited
 *  JSON-RPC — initialize → notifications/initialized → tools/list — then reap the
 *  child. Mirrors the StdioMcpClient handshake in ../autodev-cli/src/mcpEmailTest.ts
 *  (reimplemented here; no cross-package import). ~15s budget; the child is always
 *  killed (stdin end + kill + killTree) on success/error/timeout. */
function stdioMcpTools(command: string, args: string[], env: Record<string, string>): Promise<McpToolsResult> {
  return new Promise<McpToolsResult>((resolve) => {
    let child: ChildProcess
    // The server's own env may set ELECTRON_RUN_AS_NODE for one Electron-backed
    // command. An inherited flag must not leak into every other server.
    const fullEnv = { ...agentShellEnv(process.env), ...env, PATH: augmentPath(process.env.PATH) }
    try {
      child = spawn(command, args, { env: fullEnv, shell: process.platform === 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (e: any) {
      resolve({ error: `spawn failed: ${e?.message ?? command}` }); return
    }
    let settled = false
    let buf = ''
    let stderr = ''
    const pending = new Map<number, (msg: any) => void>()
    const finish = (r: McpToolsResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.stdin?.end() } catch { /* ignore */ }
      try { child.kill() } catch { /* ignore */ }
      killTree(child.pid)
      resolve(r)
    }
    const timer = setTimeout(
      () => finish({ error: `timeout after 15s${stderr ? ` (stderr: ${stderr.trim().slice(-200)})` : ''}` }),
      15000
    )
    const send = (obj: unknown): void => { try { child.stdin?.write(JSON.stringify(obj) + '\n') } catch { /* ignore */ } }

    child.on('error', (e: any) => finish({ error: `spawn failed: ${e?.message ?? command}` }))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (c: string) => { stderr += c })
    child.on('close', () => { if (!settled) finish({ error: `process exited before tools/list${stderr ? `: ${stderr.trim().slice(-200)}` : ''}` }) })
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      buf += chunk
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        let msg: any
        try { msg = JSON.parse(line) } catch { continue }
        const id = msg?.id
        if (typeof id === 'number' && pending.has(id)) { const cb = pending.get(id)!; pending.delete(id); cb(msg) }
      }
    })

    // initialize → (on reply) notifications/initialized + tools/list → (on reply) resolve.
    pending.set(1, (initMsg) => {
      if (initMsg?.error) { finish({ error: `initialize failed: ${initMsg.error?.message ?? 'error'}` }); return }
      send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      pending.set(2, (listMsg) => {
        if (listMsg?.error) { finish({ error: `tools/list failed: ${listMsg.error?.message ?? 'error'}` }); return }
        finish({ tools: parseToolsList(listMsg?.result) })
      })
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    })
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'autodev-app', version: '1' } } })
  })
}

export interface AgentState {
  path: string
  name: string
  provider?: string
  /** Runner the loop actually uses: the folder's provider, or the default runner
   *  when it has none. Same value needsFreshBackend uses. */
  effectiveProvider?: string
  /** Settings always-open sessions. Off means there is no grok leader to drop. */
  alwaysOpenSessions?: boolean
  /** The persisted per-vendor model id ('' / undefined = provider default), read
   *  from `.autodev/settings.json` so the fleet can show the model at a glance
   *  without a `config get` per agent. */
  model?: string
  sessionName?: string
  wsUrl?: string
  running: boolean
  /** The loop running this workspace was started OUTSIDE this app — an external
   *  `autodev start` (CLI / another manager) matched by cwd, or (with no local
   *  loop) a character kept online in the office by a remote VM / mcp-operate
   *  bridge. The app must not spawn a duplicate or surface a stale local
   *  'crashed' for these — the live external loop supersedes it. */
  external?: boolean
  /** A loop for this workspace runs ON THIS COMPUTER (our own child, or a pid found
   *  by cwd). False while `running` is true means the office alone keeps it online:
   *  it runs somewhere else, and starting it here would make a second copy. */
  localLoop?: boolean
  /** Which computer the office's host report places it on. Absent = the office did
   *  not say (or this computer has no fingerprint): then nobody can tell. Loops the
   *  app did not start are only found on Linux for the same OS user, so `localLoop:
   *  false` alone is NOT "another computer". */
  runsOn?: 'here' | 'elsewhere'
  /** Connected as a live character in the pixel office (presence WS open) — true
   *  even when this app can see no LOCAL loop (e.g. an mcp-operate bridge or a
   *  loop running on a remote VM keeps the office character online). */
  online?: boolean
  activity: Activity
  tasks: { total: number; remaining: number; done: number }
  currentTask?: string
  lastOutput?: string
  error?: string
  /** Last child exit code when the loop stopped (non-zero ⇒ crashed). */
  exitCode?: number | null
  /** The office character's ENDPOINT/agent slug, parsed from the wsUrl
   *  `endpoint=<slug>` param — the ref the app uses to fetch its office chat. */
  officeAgentSlug?: string
  /** The office SLUG this character belongs to, resolved from the office
   *  presence poll (undefined until the office has been listed). A hint for the
   *  chat fetch; the fetch also scans offices when this is absent. */
  officeSlug?: string
  /** The numeric-ish office agent id, resolved from the presence poll. */
  officeAgentId?: string
  /** The office character's inline pixel-art sprite (`data:image/png…`), resolved
   *  from the presence poll — present only while the character is office-online, so
   *  the rail/fleet/detail can show its real face instead of the initials monogram. */
  officeAvatarUrl?: string
  /** The office character's identity color (e.g. '#00d4ff'), from the presence poll. */
  officeColor?: string
  /** The bound office character's CURRENT name in its office (presence poll). The
   *  folder and slug keep the name it was created with, so after a rename this is
   *  the only place the real name lives. Undefined when the office is not connected. */
  officeAgentName?: string
  /** What the FOLDER says about whose it is, with no office asked (FolderEvidence):
   *  its office (the workspace layout segment, or a stored binding's) and, for a
   *  stored binding, the character id. */
  folderOffice?: string
  folderAgentId?: string
  /** The bound office character is its office's team leader (presence poll; undefined for
   *  local, non-office agents — they have no leader). Lists sort it first + badge it. */
  isLeader?: boolean
  /** This tracked row is an office character being OPERATED locally — an
   *  interactive "Connect & operate" PTY running in an app-owned office scratch
   *  dir (`<workspace root>/<office>/<agent>`, see workspaceRoot.ts), NOT a normal loop workspace. The Agents tab
   *  guards the destructive folder-delete Remove for these and maps stop to
   *  closing the Operate session instead of spawning/killing a loop. Ephemeral:
   *  the row is registered when operate() runs and de-registered when the PTY exits. */
  officeOperate?: boolean
  /** When `activity === 'needs-auth'`, the human REASON the provider surfaced (the
   *  reauth_required hook's `message` — e.g. grok's "Not signed in… Please run: grok
   *  login"). Threaded through so the UI can render the exact instruction + a
   *  provider-specific sign-in action, not just the generic needs-auth STATE. */
  authMessage?: string
  /** The provider that raised the needs-auth (`grok-cli` / `grok-tui` / `claude…`),
   *  from the reauth_required hook payload — drives the provider-specific sign-in
   *  affordance (grok → `grok login`). Falls back to the workspace `provider`. */
  authProvider?: string
  /** Set (with `activity === 'provider-wait'`) while the loop waits out a provider
   *  outage — from its `provider_unavailable` hook lines (shared/providerOutage.ts). */
  providerWait?: ProviderWait
}

/** A same-host `autodev start <dir>` loop discovered by scanning THIS machine's
 *  processes (Part A of the "on another PC" fix). It is a locally-running office
 *  loop this app did NOT spawn and that is NOT in the agents registry — started
 *  from a terminal, `autodev office <slug>`, the app's own office-spawn, or running
 *  under another user. Carries just enough office identity for the renderer to
 *  positively mark the matching office character as LOCAL instead of falsely
 *  labelling it "on another PC". Linux-only (reads /proc). */
export interface DiscoveredLoop {
  /** The loop's workspace dir — the `start <dir>` arg from its cmdline, absolute. */
  path: string
  /** The office-agent SLUG the renderer compares to OfficeAgent.slug: the endpoint
   *  slug from the workspace wsUrl when its settings.json is readable, else the
   *  workspace dir BASENAME. The office spawn names the dir `safeSeg(agent.slug)`
   *  (identity for the slug charset), so basename === slug for realistic slugs —
   *  the reliable fallback when settings.json belongs to another user (unreadable). */
  officeAgentSlug?: string
  /** The office-agent id (compared to String(OfficeAgent.id)), resolved from live
   *  office presence by slug — undefined until the office is connected/polled, which
   *  is fine: a slug match alone already marks the character LOCAL. */
  officeAgentId?: string
  /** The office the loop's character belongs to, from office presence; undefined
   *  when presence could not place it (not connected yet, or no such character). */
  officeSlug?: string
  /** What the loop's folder itself says (FolderEvidence). */
  folderOffice?: string
  folderAgentId?: string
  /** The uid that OWNS the loop process (`stat('/proc/<pid>').uid`, with a
   *  `/proc/<pid>/status` `Uid:` fallback). Undefined only when the owner was
   *  unreadable — the renderer then treats the loop as current-account. */
  ownerUid?: number
  /** Display name for `ownerUid` — the current user via `os.userInfo()`, a foreign
   *  uid resolved from `/etc/passwd`, else `uid:<n>`. */
  ownerUser?: string
  /** True when `ownerUid` differs from the app's own uid — i.e. the loop runs under
   *  a DIFFERENT Linux account (its home/office dir is outside this app's reach).
   *  The loop still counts as same-host/local; this flag only drives DISPLAY
   *  grouping into a separate "other account" section. */
  foreign?: boolean
}

/** In-memory identity for a locally-operated office character (Change 1). Stored
 *  only while its Operate PTY is live — never persisted to the agents registry. */
interface OperateMeta {
  name?: string
  provider?: string
  officeSlug?: string
  officeAgentSlug?: string
  officeAgentId?: string
}

// Per-vendor `.autodev/settings.json` model key (mirrors the renderer's MODEL_KEY).
const MODEL_SETTING_KEY: Record<string, string> = {
  claude: 'claudeModel',
  opencode: 'opencodeModel',
  copilot: 'copilotModel',
  grok: 'grokModel',
  dummy: 'dummyModel'
}

/**
 * Manages a registry of agent workspaces: persists the list, reads each agent's
 * state from its `.autodev/*` files, and starts/stops the autonomous loop by
 * spawning the `autodev` CLI as a child process (one per running agent).
 */
/**
 * Every MCP entry of a workspace: the enabled ones from `.mcp.json` plus the
 * disabled ones the CLI keeps (with their credentials) in the owner-only
 * `.autodev/mcp-disabled.json` — disabled servers are never written to
 * `.mcp.json`, because Claude/grok would load them anyway. Disabled entries
 * come back tagged `enabled:false`. Throws if `.mcp.json` is unreadable JSON.
 */
function readWorkspaceMcpEntries(path: string): Record<string, any> {
  const p = join(path, '.mcp.json')
  const cfg = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {}
  const out: Record<string, any> = { ...(cfg?.mcpServers ?? {}) }
  try {
    const d = join(path, '.autodev', 'mcp-disabled.json')
    if (existsSync(d)) {
      const disabled = JSON.parse(readFileSync(d, 'utf8'))?.mcpServers ?? {}
      for (const [name, e] of Object.entries<any>(disabled)) {
        if (out[name] && out[name].enabled !== false) continue
        if (e && typeof e === 'object') out[name] = { ...e, enabled: false }
      }
    }
  } catch { /* a broken side store only hides disabled rows */ }
  return out
}

export class AgentManager extends EventEmitter {
  private _paths: string[] = []
  private _procs = new Map<string, ChildProcess>()
  private _watchers = new Map<string, FSWatcher>()
  /** Last child exit code per path (set on exit; non-zero ⇒ crashed). */
  private _lastExit = new Map<string, number | null>()
  /** State detected from the live stdout stream (reauth / rate-limit pauses). */
  private _streamState = new Map<string, { activity: Activity; error: string }>()
  /** Provider-outage wait read alongside the hooks activity by the CURRENT readState
   *  (cleared at its start, so a stopped loop or a stream pause never carries one). */
  private _hookWait = new Map<string, ProviderWait>()
  /**
   * Office presence index (see officePresenceIndex.ts): keyed by agent id, by
   * `<officeSlug>/<slug>`, and by bare slug only when no two offices share it —
   * slugs are per-office (many offices have a `lead`), so a bare-slug match could
   * hand one office's presence/isLeader to another office's agent. Pushed by the main process from the pixel-office
   * `listAgents` poll (setOfficeOnline). Lets readState() reflect an agent that
   * is ONLINE in the office but has no locally-detected `autodev start` loop —
   * e.g. an mcp-operate bridge or a loop on a remote VM — instead of falsely
   * painting it "Stopped". Empty when no office is connected (⇒ purely local truth).
   */
  private _officeOnline = new Map<string, PresenceEntry>()
  /**
   * Locally-operated office characters (Change 1), keyed by their office scratch
   * dir. Present ⇒ list()/readState() surface the character as a tracked, running
   * Agents-tab row for the life of its Operate PTY. In-memory ONLY: never written
   * to the agents registry (see _save), so it can't outlive the app that owns the
   * PTY — the scratch dir is ephemeral and its loop lifecycle is the PTY, not
   * `autodev start`.
   */
  private _operating = new Map<string, OperateMeta>()
  /** Live sessions the main process owns (leader PTYs, the user's own session)
   *  that are not in this registry. A reason string means that session still
   *  uses the folder, so stop() must not reap its grok leader. */
  private _extraFolderUser: ((folder: string) => string | null) | null = null
  private readonly _registryFile = join(app.getPath('userData'), 'agents.json')

  /**
   * Recognise the CLI's distinct pause/failure markers in a stdout line. These
   * pauses (reauth, rate-limit) are taskLoop-level, so they surface on the child
   * stream — not in hooks-events.jsonl. Returns the new state, 'clear' when the
   * loop announces it resumed, or null for an ordinary line.
   */
  private _detectStreamState(line: string): { activity: Activity; error: string } | 'clear' | null {
    if (/🔑 Authentication required|pausing loop until re-auth/i.test(line)) {
      return { activity: 'needs-auth', error: 'Provider login expired — re-authenticate to resume.' }
    }
    if (/⏸ Rate limit hit|⏩ Rate limit on/i.test(line)) {
      return { activity: 'rate-limited', error: 'Rate-limited by the provider — auto-resumes when the window clears.' }
    }
    if (/received — resuming paused loop|Rate limit period ended|Rate limit timer expired|resuming loop automatically/i.test(line)) {
      return 'clear'
    }
    return null
  }

  constructor() {
    super()
    this._load()
  }

  // --- registry ------------------------------------------------------------
  private _load(): void {
    try {
      if (existsSync(this._registryFile)) {
        const data = JSON.parse(readFileSync(this._registryFile, 'utf8'))
        if (Array.isArray(data?.paths)) this._paths = data.paths.filter((p: unknown) => typeof p === 'string')
      }
    } catch { /* start empty */ }
  }

  private _save(): void {
    try {
      mkdirSync(dirname(this._registryFile), { recursive: true })
      // Never persist locally-operated office characters: their tracked row is
      // ephemeral (bound to a live Operate PTY that dies with the app), so a
      // persisted entry would resurface on next launch as a stale, un-backed row.
      const persist = this._paths.filter((p) => !this._operating.has(p))
      writeFileSync(this._registryFile, JSON.stringify({ paths: persist }, null, 2), 'utf8')
    } catch { /* ignore */ }
  }

  list(): AgentState[] {
    return this._paths.map((p) => this.readState(p))
  }

  /** The tracked workspace paths, without the cost of a readState per path. */
  paths(): string[] {
    return this._paths.slice()
  }

  add(path: string): AgentState | { error: string } {
    if (!existsSync(join(path, '.autodev', 'settings.json')) && !existsSync(join(path, 'TODO.md'))) {
      return { error: 'Not an AutoDev workspace (no .autodev/settings.json or TODO.md). Use "Create agent" to init one.' }
    }
    if (!this._paths.includes(path)) {
      this._paths.push(path)
      this._save()
      this._watch(path)
    }
    return this.readState(path)
  }

  /**
   * Probe a folder before "Create agent": if it already has a
   * `.autodev/settings.json`, it's an existing agent — the caller must NOT
   * re-init it (that clobbers its provider/office binding), just connect it.
   */
  workspaceInfo(path: string): { exists: boolean; provider?: string; sessionName?: string } {
    const s = this._readJson(join(path, '.autodev', 'settings.json'))
    if (!s) return { exists: false }
    return { exists: true, provider: s.provider, sessionName: s.sessionName }
  }

  // --- office-operate tracking (Change 1) ----------------------------------
  /**
   * Office slugs that have a LOCAL workspace dir on THIS machine — a non-empty
   * `<root>/<slug>` under ANY known workspace root (the current root, legacy roots
   * still holding offices, and the default `~/.autodev-app/offices`; see
   * workspaceRoot.ts) — i.e. an office this app has already spawned or operated
   * here, so it has a genuine on-disk footprint. The office rail uses this to keep
   * "On this machine" truthful: offices are account-wide, so an OFFLINE account
   * office with no local dir (and no live/tracked loop) is NOT actually here — it's
   * merely spawnable here — and belongs in a separate rail section. Only non-empty
   * slug dirs count. Best-effort: [] when no root is readable.
   */
  async listLocalOfficeSlugs(): Promise<string[]> {
    // Async + time-boxed per root (an unplugged / unreachable network root must
    // never stall this polled call or the main process).
    try { return (await listLocalOfficesAsync()).map((o) => o.slug) } catch { return [] }
  }

  /**
   * Re-base every tracked path under `from` onto `to` after a workspace move (the
   * office folder now lives at `to`). Drops watchers/caches keyed by the old path,
   * persists the registry and re-watches the new paths. Returns how many changed.
   */
  remapPaths(from: string, to: string): number {
    // A loop child of ours keeps its OLD path in its exit-handler closure — re-keying
    // it would orphan state. The move stops everything first, so this is an invariant.
    for (const p of this._procs.keys()) {
      if (isSameOrInside(p, from)) throw new Error(`a loop is still running in ${p}`)
    }
    let n = 0
    this._paths = this._paths.map((p) => {
      const next = rebasePath(p, from, to)
      if (next === null) return p
      this._unwatch(p)
      this._extPidCache.delete(p)
      this._lastExit.delete(p)
      this._streamState.delete(p)
      const t = this._retryTimers.get(p)
      if (t) { clearTimeout(t); this._retryTimers.delete(p) }
      this._crashRetries.delete(p)
      this._spawnedAt.delete(p)
      this._intentionalStop.delete(p)
      const op = this._operating.get(p)
      if (op) { this._operating.delete(p); this._operating.set(next, op) }
      n++
      return next
    })
    if (n) {
      this._paths = [...new Set(this._paths)]
      this._scanCache = null
      this._save()
      for (const p of this._paths) this._watch(p)
      this.emit('changed')
    }
    return n
  }

  /** Drop the fs watchers for every tracked path under `dir` (a Windows directory
   *  watch handle can block renaming/deleting the folder during a workspace move).
   *  `resumeWatching()` re-arms them (idempotent). */
  suspendWatchingUnder(dir: string): void {
    for (const p of this._paths) {
      if (!isSameOrInside(p, dir)) continue
      const w = this._watchers.get(p)
      if (w) { try { w.close() } catch { /* ignore */ } this._watchers.delete(p) }
    }
  }

  resumeWatching(): void { for (const p of this._paths) this._watch(p) }

  // ── workspace-move guard ───────────────────────────────────────────────────
  /** Office dirs currently being moved. While a path is under one, nothing may
   *  start/stop/write into it (start, stop marker, messages, MCP, attachments,
   *  folder delete) — the copy/swap must see a quiet tree. */
  private _moving: string[] = []
  beginMove(dir: string): void { if (!this._moving.some((d) => isSameOrInside(d, dir) && isSameOrInside(dir, d))) this._moving.push(dir) }
  endMove(dir: string): void { this._moving = this._moving.filter((d) => !(isSameOrInside(d, dir) && isSameOrInside(dir, d))) }
  endAllMoves(): void { this._moving = [] }
  isMoving(path: string): boolean { return !!path && this._moving.some((d) => isSameOrInside(path, d)) }
  private static readonly MOVING_ERR = 'This agent’s folder is being moved to the new workspace folder — try again when that finishes.'

  /** Cancel pending crash-retry timers for EVERY tracked path under `dir` (not
   *  only running ones) so nothing auto-restarts into an office mid-move. */
  cancelRetriesUnder(dir: string): void {
    for (const p of this._paths) {
      if (!isSameOrInside(p, dir)) continue
      const t = this._retryTimers.get(p)
      if (t) { clearTimeout(t); this._retryTimers.delete(p) }
      this._crashRetries.delete(p)
    }
  }

  /** Local truth, bypassing the /proc caches: our own child OR an external
   *  `autodev start` loop whose cwd is this workspace. Used by the workspace move to
   *  wait until a stopped loop is really gone. */
  isRunningFresh(path: string): boolean {
    if (this._procs.has(path)) return true
    this._extPidCache.delete(path)
    return this._externalPids(path, true).length > 0
  }

  /** True when `path` is currently tracked as a locally-operated office character. */
  isOperating(path: string): boolean { return this._operating.has(path) }

  /**
   * Register a locally-operated office character as a tracked Agents-tab row
   * (Change 1). Called when "Connect & operate" prepares a scratch dir and is
   * about to launch its interactive PTY, so an operating character shows in the
   * fleet (Agents N → N+1) instead of being invisible. Idempotent — re-operating
   * the same character (same scratch dir) refreshes its identity, never dupes.
   * Reuses the SAME registry/list/watch machinery as add(), but does not require a
   * `.autodev` workspace on disk (the operate scratch dir has only `.mcp.json`) and
   * is not persisted (see _save). Returns the fresh state for an immediate push.
   */
  registerOperate(path: string, meta: OperateMeta): AgentState {
    const p = String(path ?? '')
    this._operating.set(p, { ...meta })
    if (!this._paths.includes(p)) this._paths.push(p)
    this._save()
    this._watch(p)
    this.emit('changed')
    return this.readState(p)
  }

  /**
   * De-register a locally-operated office character (Change 1) — called when its
   * Operate PTY exits (or the session is closed). Drops the tracked row so the
   * fleet reflects that it stopped operating (Agents N → N−1). No-op if not
   * tracked as an operate entry.
   */
  endOperate(path: string): void {
    const p = String(path ?? '')
    if (!this._operating.has(p)) return
    this._operating.delete(p)
    this._paths = this._paths.filter((x) => x !== p)
    this._unwatch(p)
    this._save()
    this.emit('changed')
  }

  remove(path: string): void {
    this.stop(path)
    this._operating.delete(path)
    this._paths = this._paths.filter((p) => p !== path)
    this._unwatch(path)
    this._save()
    this.emit('changed')
  }

  /**
   * Remove a workspace from the registry AND delete its folder from disk. Heavily
   * guarded so a stray/hostile path can never wipe an arbitrary directory:
   *   - refuses `/`, the home dir, and any shallow (< 2 segment) top-level path;
   *   - only deletes a path that IS a registered workspace OR plainly looks like
   *     one (contains a `.autodev` dir).
   * Unregisters first (which stops the loop + drops watchers), then rms the tree.
   */
  removeFolder(path: string): { ok: true; kept?: true; reason?: string } | { error: string } {
    const p = String(path ?? '').trim()
    if (!p) return { error: 'No path.' }
    if (this.isMoving(p)) return { error: AgentManager.MOVING_ERR }
    // SAFETY (Change 1): never folder-delete a locally-operated office character's
    // scratch dir out from under a live Operate session (close it instead).
    if (this._operating.has(p)) {
      return { error: 'This is an office character being operated — close its Operate session instead of deleting the folder.' }
    }
    // ALLOWLIST (folderRemoval.ts): a recursive delete only for a folder strictly
    // inside an AutoDev workspace root and nowhere near a folder a character is
    // (or was) attached to — everything else is stopped + untracked and KEPT.
    return removeWorkspaceFolder(p, {
      // + the CLI's own office root (`autodev office` default), which is AutoDev's too.
      ctx: { roots: [...knownWorkspaceRoots(), join(homedir(), '.autodev', 'offices')], attached: protectedFolders() },
      untrack: (x) => this.remove(x),
      rm: (real) => rmSync(real, { recursive: true, force: true }),
      // Second layer — the historic denylist.
      deny: (x) => {
        const resolved = resolve(x)
        const forbidden = new Set([resolve('/'), resolve(homedir())])
        if (resolved === '/' || forbidden.has(resolved) || resolved.split(sep).filter(Boolean).length < 2) return 'Refusing to delete a filesystem or home root.'
        if (knownWorkspaceRoots().some((r) => isSameOrInside(r, resolved))) return 'Refusing to delete the workspace folder itself.'
        const blocked = deleteBlockedReason(resolved)
        if (blocked) return blocked
        if (!this._paths.includes(x) && !existsSync(join(x, '.autodev'))) return 'Refusing to delete a folder that is not a registered AutoDev workspace.'
        return null
      }
    })
  }

  // A loop can be running for a workspace WITHOUT this app having spawned it —
  // e.g. it survived an app restart, or was started from a terminal. Detect it by
  // matching /proc/<pid>/cwd to the workspace (same predicate the deployer uses),
  // so the app reflects reality instead of showing a live agent as "Stopped".
  // Linux-only (no /proc elsewhere) and cached briefly so readState stays cheap.
  private _extPidCache = new Map<string, { pid: number | null; at: number }>()
  /** ONE shared, cached /proc scan that serves BOTH the per-cwd external-pid lookup
   *  (_externalPids → readState) AND same-host loop discovery (discoverLocalLoops →
   *  the office view). Before this, list() triggered an independent full /proc walk
   *  per agent (external-pid) PLUS a separate walk for discovery; now a single pass
   *  (gated by a short cache ≥ the renderer poll) feeds both, so a 5s office poll +
   *  a burst of agents:changed list() calls coalesce onto one scan.
   *  `extCandidates` = every `autodev … start` process with a READABLE cwd (the
   *  loose predicate _externalPids used); `loops` = the strict `…/autodev(.js) start
   *  <dir>` discovery set. */
  private _scanCache: ProcScanResult | null = null
  /** Monotonic scan sequence: a result is installed only if no newer scan landed. */
  private _scanSeq = 0
  private _scanCacheSeq = 0
  private _scanInflight: Promise<void> | null = null
  private _background = false
  /** Incremental /proc walker: remembers non-candidate pids so a steady-state scan
   *  only probes new pids + the few loop candidates (see procScan.ts). */
  private _procScannerInst: ProcScanner | null = null
  private get _procScanner(): ProcScanner {
    return (this._procScannerInst ??= new ProcScanner(
      {
        readdir: (d) => readdirSync(d),
        readdirAsync: (d) => readdirAsync(d),
        readFile: (p) => readFileSync(p, 'utf8'),
        readlink: (p) => readlinkSync(p)
      },
      AgentManager._RUNNER_COMMS
    ))
  }
  /** Shared-scan + per-path external-pid cache lifetime. Kept ≥ the renderer's
   *  local-loops poll interval (localLoopsService POLL_MS, currently 5s) so that an
   *  on-cadence poll does not force a fresh /proc walk every tick — the poll pauses
   *  entirely while the window is blurred/hidden, and within an active burst these
   *  caches coalesce repeated reads. Force-fresh callers (stop / restart takeover /
   *  wait-for-exit / dispose) pass `fresh=true` to bypass them. */
  private static readonly PROC_SCAN_CACHE_MS = 6000
  /** Scan TTL while the window is in the background (see setBackground). */
  private static readonly PROC_SCAN_BACKGROUND_MS = 30_000
  private static readonly EXT_PID_CACHE_MS = 6000
  /** comm (process name, ≤15 chars) prefixes that could run an `autodev … start`
   *  loop — a node/provider runner or a bare launcher. Used as a CHEAP pre-filter
   *  (a ~16-byte read) to skip reading the larger cmdline of unrelated processes.
   *  An unreadable comm is NOT skipped (fall through to the cmdline check) so a real
   *  loop is never dropped by the optimization. */
  private static readonly _RUNNER_COMMS: Set<string> = (() => {
    const s = new Set([
      'node', 'nodejs', 'autodev', 'grok', 'claude', 'bun', 'deno', 'electron',
      'opencode', 'copilot', 'sh', 'bash'
    ])
    // A loop the APP itself spawned via the Electron-as-node FALLBACK runner
    // (nodeRunner → process.execPath + ELECTRON_RUN_AS_NODE) has comm === this
    // executable's basename (dev: "electron"; packaged: the product binary name).
    // discoverLocalLoops must still catch such a loop that survived a restart, so
    // add that basename (and its kernel-truncated 15-char form) to the allow-list.
    try {
      const b = basename(process.execPath).toLowerCase()
      if (b) { s.add(b); s.add(b.slice(0, 15)) }
    } catch { /* keep the static set */ }
    return s
  })()
  /** uid→username map parsed ONCE from /etc/passwd (never shell out per-pid). Null
   *  until first needed; an unreadable /etc/passwd caches an empty map so we don't
   *  re-read it on every poll. */
  private _passwdCache: Map<number, string> | null = null
  /**
   * Attach-tail bookkeeping: the output file this app is currently streaming for
   * an EXTERNAL loop (one it did not spawn) and the byte offset already emitted.
   * Absence means "not attached" — the next tail seeds the Output pane, then only
   * appended bytes are streamed. Cleared when the loop stops or becomes our own
   * child (which streams via its own child.stdout instead).
   */
  private _extTail = new Map<string, { file: string; offset: number }>()
  // _latestOutput memo: path → the snapshot computed for (file, size, mtime).
  private _outSnap = new Map<string, { file: string; size: number; mtimeMs: number; text: string }>()
  /** TODO.md counts memoised on (size, mtime, ctime, ino) + the racy-git rule — see todoCounts.ts. */
  private _todo = new TodoCountsCache()
  /**
   * Workspaces whose `lastOutput` the renderer is showing (the Activity pane via
   * agentStore.useAgentLastOutput → IPC `agent:watchOutput`). readState only
   * carries the ~4 KB snapshot for these, so `agents:list` / `agent:updated` stop
   * shipping it for every agent. Nothing in main reads lastOutput off a state.
   */
  private _outputWatch = new Set<string>()
  /**
   * When stop() SIGINTs an external loop we record it here. A subsequent start()
   * for the same path within the window is a RESTART: the external loop is still
   * winding down, so start() force-kills it and waits for it to leave /proc before
   * re-scanning — otherwise it would see the dying pid and no-op ('alreadyRunning')
   * instead of taking the workspace over as its own child.
   */
  private _extStopping = new Map<string, number>()

  // ── Auto-restart-on-crash state ──────────────────────────────────────────
  // A spawned grok loop can exit abnormally (observed: code 130 / SIGINT right
  // after going idle) and then sits "Crashed" until the user clicks Restart —
  // which reliably brings it back. So do that automatically: on a CRASH exit
  // (non-zero, NOT a user stop, NOT app quit) re-`start()` the same loop, up to
  // MAX_CRASH_RETRIES times with a short backoff. A loop that stays healthy past
  // RETRY_RESET_MS earns its budget back, so only a fast crash-loop hits the cap.
  private static readonly MAX_CRASH_RETRIES = 3
  private static readonly RETRY_BACKOFF_MS = [2000, 4000, 8000]
  private static readonly RETRY_RESET_MS = 90_000
  private _spawnedAt = new Map<string, number>()
  private _crashRetries = new Map<string, number>()
  private _retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private _intentionalStop = new Set<string>()
  private _disposing = false

  private _externalPid(path: string, fresh = false): number | null {
    if (process.platform !== 'linux') return null
    const now = Date.now()
    if (!fresh) {
      const cached = this._extPidCache.get(path)
      if (cached && now - cached.at < AgentManager.EXT_PID_CACHE_MS) return cached.pid
    }
    const found = this._externalPids(path, fresh)[0] ?? null
    this._extPidCache.set(path, { pid: found, at: now })
    return found
  }

  /**
   * Every externally-started `autodev start` loop whose cwd IS this workspace.
   * Compares by realpath so a symlinked path (e.g. /home → /var/home) still
   * matches — a plain string compare there would miss the loop and make Stop a
   * silent no-op. Returns all matches so Stop can clear a duplicated loop too.
   */
  private _externalPids(path: string, fresh = false): number[] {
    if (process.platform !== 'linux') return []
    let target = path
    try { target = realpathSync(path) } catch { /* use raw */ }
    const pids: number[] = []
    // Served from the ONE shared /proc scan (cwd-matched candidates), so this no
    // longer walks /proc itself per workspace. Membership is identical to the old
    // inline walk: a pid is returned iff it is an `autodev … start` process whose
    // (realpath'd) cwd matches this workspace. `fresh` forces a rescan for the
    // stop / restart-takeover / wait-for-exit paths that must see /proc live.
    for (const c of this._scanProc(fresh).extCandidates) {
      if (candidateMatches(c, path, target)) pids.push(c.pid)
    }
    return pids
  }

  /**
   * ONE cached pass over /proc that yields everything the two consumers need:
   *  • extCandidates — every `autodev … start` process (loose predicate) WITH a
   *    readable cwd, carrying its raw + realpath'd cwd, so _externalPids can match
   *    by workspace without its own walk.
   *  • loops — the strict `…/autodev(.js) start <dir>` discovery set (Part A), with
   *    office identity + owner, deduped by realpath'd start-dir.
   * A cheap `/proc/<pid>/comm` pre-filter skips the (larger) cmdline read for any
   * process whose name can't be a loop runner — an unreadable comm falls through so
   * a real loop is never dropped. `fresh` bypasses the cache (force-fresh callers).
   * Linux-only; callers guard the platform before relying on the result.
   */
  private _scanProc(fresh = false): ProcScanResult {
    const now = Date.now()
    if (fresh || !this._scanCache) return this._scanProcSync()
    // Stale-while-revalidate: a non-fresh reader never blocks on a walk. When the
    // cache has aged past the TTL, serve it and refresh in the background (the
    // /proc listing runs off the main thread). If the refresh finds a different
    // set of loops, _applyScan pushes agentUpdated for every tracked workspace whose
    // external pid changed, so the UI corrects itself without waiting for a poll.
    const ttl = this._background ? AgentManager.PROC_SCAN_BACKGROUND_MS : AgentManager.PROC_SCAN_CACHE_MS
    if (now - this._scanCache.at >= ttl) this._refreshScanAsync()
    return this._scanCache
  }

  /** Synchronous scan: first use and force-fresh callers (stop / restart takeover /
   *  wait-for-exit / workspace move) that must see /proc as it is right now. */
  private _scanProcSync(): ProcScanResult {
    const seq = ++this._scanSeq
    const at = Date.now()
    const result = this._buildScan(process.platform === 'linux' ? this._procScanner.scan(at) : [], at)
    this._applyScan(result, seq)
    return result
  }

  private _refreshScanAsync(): void {
    if (this._scanInflight || this._disposing || process.platform !== 'linux') return
    const seq = ++this._scanSeq
    const at = Date.now()
    this._scanInflight = this._procScanner.scanAsync(at)
      .then((cands) => { if (!this._disposing) this._applyScan(this._buildScan(cands, at), seq) })
      .catch(() => { /* keep the last good scan */ })
      .finally(() => { this._scanInflight = null })
  }

  /** Install a scan result unless a NEWER scan already landed (a sync fresh scan can
   *  overtake an in-flight async one), then notify paths whose external pid moved. */
  private _applyScan(next: ProcScanResult, seq: number): void {
    if (seq < this._scanCacheSeq) return
    const prev = this._scanCache
    this._scanCache = next
    this._scanCacheSeq = seq
    if (!prev || sameCandidates(prev.extCandidates, next.extCandidates)) return
    // Loop set changed. Drop the per-path memo and push a fresh state for each
    // tracked workspace whose match changed (a loop started/stopped outside the app).
    this._extPidCache.clear()
    for (const p of this._paths) {
      let target = p
      try { target = realpathSync(p) } catch { /* use raw */ }
      const was = matchCandidates(prev.extCandidates, p, target)
      const now = matchCandidates(next.extCandidates, p, target)
      if (was === now) continue
      try { this.emit('agentUpdated', this.readState(p)) } catch { /* ignore */ }
    }
  }

  /** Turn raw /proc candidates into the two consumer views (see _scanCache). */
  private _buildScan(cands: ProcCandidate[], at: number): ProcScanResult {
    const extCandidates: Array<{ pid: number; cwd: string; cwdReal: string }> = []
    const byPath = new Map<string, DiscoveredLoop>()
    const selfUid = typeof process.getuid === 'function' ? process.getuid() : undefined
    for (const c of cands) {
      const ent = String(c.pid)
      // Strict shape: `…/autodev(.js) start [dir]` or (CLI ≥1.6.0) `…/autodev(.js)
      // harness serve|stdio [dir]` — both run the task loop and hold the workspace
      // root lock. The named dir is the workspace (relative → against the cwd).
      const parsed = parseLoopCmdline(c.cmdline)
      const argDir = parsed?.dir ? (c.cwd ? resolve(c.cwd, parsed.dir) : parsed.dir) : undefined
      // Loose (external-pid) membership: an autodev loop process (start / harness
      // serve|stdio) with a readable cwd. readState / stop / restart match these by
      // workspace cwd OR the workspace named on the command line (a harness host
      // started from elsewhere: `autodev harness serve <dir>`).
      if (c.cwd) {
        let cwdReal = c.cwd
        try { cwdReal = realpathSync(c.cwd) } catch { /* use raw */ }
        const cand: ExtCandidate = { pid: c.pid, cwd: c.cwd, cwdReal }
        if (argDir && argDir.startsWith('/')) {
          cand.dir = argDir
          try { cand.dirReal = realpathSync(argDir) } catch { cand.dirReal = argDir }
        }
        extCandidates.push(cand)
      }
      // Strict (discovery) membership: the parsed shape above; no dir argument =
      // the loop's own cwd (what the CLI uses), when readable.
      if (!parsed) continue
      const dir = argDir ?? c.cwd
      if (!dir) continue
      let abs = dir
      try { abs = realpathSync(dir) } catch { /* cross-user / gone — use raw */ }
      if (byPath.has(abs)) continue
      const settings = this._readJson(join(dir, '.autodev', 'settings.json'))
      const slug = this._endpointSlug(settings?.wsUrl) || settings?.agentId || basename(dir)
      const evidence = this._folderEvidence(dir)
      const presence = identityPresence(this._officeOnline, { evidence, settingsAgentId: settings?.agentId, slug })
      const ownerUid = this._procUid(ent)
      const owner: { ownerUid?: number; ownerUser?: string; foreign?: boolean } = {}
      if (ownerUid !== undefined) {
        owner.ownerUid = ownerUid
        owner.foreign = selfUid !== undefined && ownerUid !== selfUid
        owner.ownerUser = owner.foreign ? this._uidToUser(ownerUid) : userInfo().username
      }
      byPath.set(abs, {
        path: abs,
        officeAgentSlug: slug || undefined,
        officeAgentId: presence?.agentId,
        // The loop's office, when presence identified it (by id, or by slug inside the
        // folder's own office). Otherwise the renderer goes by the folder's own
        // evidence below — never by the slug alone.
        officeSlug: presence?.officeSlug,
        folderOffice: evidence.folderOffice,
        folderAgentId: evidence.folderAgentId,
        ...owner
      })
    }
    return { at, extCandidates, loops: [...byPath.values()] }
  }

  /** Window/presence hint from the main process: while nobody is looking (window
   *  hidden, minimized, unfocused, or the system idle) the shared /proc scan may age
   *  longer before a background refresh. Force-fresh callers are unaffected. */
  setBackground(background: boolean): void { this._background = !!background }

  /**
   * Discover same-host autodev loops that are NOT in the agents registry (Part A
   * of the "on another PC" fix). The registry only knows workspaces THIS app
   * spawned/operated/added, so a genuinely-local loop started another way (a
   * terminal `autodev office`, the app's own office-spawn, a deployer/VM agent on
   * this box, or an operated session whose registry row was dropped on restart) is
   * online-but-untracked and gets wrongly painted "on another PC". This scans
   * /proc for every `… autodev(.js) start <dir> …` process — INCLUDING ones under
   * other users, whose `/proc/<pid>/cwd` symlink is unreadable but whose `cmdline`
   * (and thus the `start <dir>` arg) is — and derives each loop's office identity
   * so the renderer can positively mark the matching character LOCAL.
   *
   * Correlation key = the office-agent SLUG. Preferred source: the endpoint slug
   * parsed from the workspace's `settings.json` wsUrl (the SAME `_endpointSlug`
   * the renderer compares to OfficeAgent.slug). Fallback when that file is
   * unreadable (a cross-user loop): the workspace dir BASENAME — the office spawn
   * names the dir `safeSeg(agent.slug)`, which is identity for the slug charset, so
   * basename === slug === endpoint slug === OfficeAgent.slug.
   *
   * Linux-only (reads /proc); every other platform returns [] so the renderer
   * degrades gracefully to the softened "online · not managed here" copy (Part B) —
   * no crash, no false "local". Cached briefly to keep the office poll cheap.
   */
  discoverLocalLoops(): DiscoveredLoop[] {
    if (process.platform !== 'linux') return []
    // Served from the ONE shared /proc scan (same cache the external-pid lookup
    // uses) so the office poll never triggers a dedicated second walk.
    return this._scanProc().loops
  }

  /**
   * The uid that owns `/proc/<pid>` — the loop process's real owner. Primary source
   * is `statSync('/proc/<pid>').uid`; if that throws (rare perms edge), fall back to
   * parsing the `Uid:` line of `/proc/<pid>/status` (first field = real uid).
   * Returns undefined when neither is readable — the caller then leaves the loop
   * untagged (treated as current-account).
   */
  private _procUid(pid: string): number | undefined {
    try {
      return statSync(`/proc/${pid}`).uid
    } catch { /* fall through to status parse */ }
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8')
      const m = status.match(/^Uid:\s*(\d+)/m)
      if (m) return Number(m[1])
    } catch { /* unreadable — undefined */ }
    return undefined
  }

  /**
   * Resolve a FOREIGN uid to a display username by parsing /etc/passwd ONCE (cached;
   * never shells out per-pid). Falls back to `uid:<n>` when the uid isn't present
   * (or /etc/passwd is unreadable). The current user's own name comes from
   * `os.userInfo()` at the call site, so this is only hit for other accounts.
   */
  private _uidToUser(uid: number): string {
    if (!this._passwdCache) {
      const map = new Map<number, string>()
      try {
        for (const line of readFileSync('/etc/passwd', 'utf8').split('\n')) {
          const parts = line.split(':')
          if (parts.length >= 3) {
            const u = Number(parts[2])
            if (Number.isFinite(u) && parts[0]) map.set(u, parts[0])
          }
        }
      } catch { /* unreadable — empty map, every lookup falls back to uid:<n> */ }
      this._passwdCache = map
    }
    return this._passwdCache.get(uid) ?? `uid:${uid}`
  }

  /**
   * Push the latest pixel-office presence (from the main process's office
   * listAgents poll). Rebuilds the id / office-scoped-slug / unique-slug index so a
   * workspace can be matched by whichever it carries. Returns whether anything actually changed
   * (so the caller can skip a redundant renderer refresh).
   */
  setOfficeOnline(entries: PresenceInput[]): boolean {
    const next = buildPresenceIndex(entries)
    // Cheap change-detection: same size + every key maps to the same online flag.
    let changed = next.size !== this._officeOnline.size
    if (!changed) {
      for (const [k, v] of next) {
        const prev = this._officeOnline.get(k)
        // A leader swap is a change too, so Fleet/Agents re-order + re-badge on this poll.
        // …and so is a rename: the rows show the character's current name.
        if (!prev || prev.online !== v.online || prev.status !== v.status || !!prev.isLeader !== !!v.isLeader || prev.name !== v.name || prev.hostPlace !== v.hostPlace || !!prev.signIn !== !!v.signIn || prev.signIn?.provider !== v.signIn?.provider) { changed = true; break }
      }
    }
    this._officeOnline = next
    return changed
  }

  /**
   * The office presence for a workspace, matched by the office endpoint slug
   * embedded in its wsUrl (`…&endpoint=<slug>`) or its settings `agentId`.
   * Undefined when no office is connected or this workspace isn't office-bound.
   */
  /**
   * Map an office character's `status` (idle|working|reading|waiting|active|offline)
   * to this app's Activity vocabulary, so an office-online agent's card/row shows
   * WORKING vs IDLE matching what pixel-office draws — not a flat "online". Anything
   * actively-doing (working/reading/active) reads as working; everything else idle.
   * ('needs-you' isn't in the local Activity set — office cards surface that via
   * their own tick heuristic — so a 'waiting' character reads as idle here.)
   */
  private _officeActivity(status?: string): Activity {
    const s = String(status ?? '').toLowerCase()
    if (s === 'working' || s === 'reading' || s === 'active') return 'working'
    return 'idle'
  }

  private _officePresence(wsUrl?: string, agentId?: string, path?: string): PresenceEntry | undefined {
    return identityPresence(this._officeOnline, { evidence: path ? this._folderEvidence(path) : {}, settingsAgentId: agentId, slug: this._endpointSlug(wsUrl) })
  }

  /** What the folder itself says about whose it is (workspace layout / stored binding). */
  private _folderEvidence(dir: string): FolderEvidence {
    let owner: { officeSlug: string; agentId: string } | null = null
    try { owner = attachedOwnerOf(dir) } catch { owner = null }
    return folderEvidence(dir, knownWorkspaceRoots(), owner, sep)
  }

  /** The office character's endpoint/agent slug from a wsUrl `endpoint=<slug>`. */
  private _endpointSlug(wsUrl?: string): string | undefined {
    if (!wsUrl) return undefined
    try { return new URL(wsUrl).searchParams.get('endpoint') ?? undefined }
    catch { const m = /[?&]endpoint=([^&]+)/.exec(wsUrl); return m ? decodeURIComponent(m[1]) : undefined }
  }

  // --- state reading -------------------------------------------------------
  /**
   * State for a locally-operated office character (Change 1). Its running truth is
   * the Operate PTY (owned by the renderer's term registry, torn down via
   * endOperate on exit), NOT an `autodev start` loop — so it is always `running`
   * while tracked and flagged `external` (not our spawned child) + `officeOperate`.
   * Identity comes from the operate meta; live office presence (matched by the
   * character's slug/id) supplies the avatar/color/activity when it is online.
   */
  private _readOperateState(path: string, op: OperateMeta): AgentState {
    // The operate meta is a stored binding (office + id): identity by id, or by slug
    // inside that office — never a bare slug.
    const presence = identityPresence(this._officeOnline, { evidence: { folderOffice: op.officeSlug, folderAgentId: op.officeAgentId }, slug: op.officeAgentSlug })
    const officeOnline = !!presence?.online
    const todo = this._readTodoCounts(this.todoFile(path))
    return {
      path,
      name: op.name || basename(path),
      provider: op.provider,
      ...this._runnerState(path, op.provider),
      running: true,
      external: true,
      // Operated in a terminal of this app: it is here.
      localLoop: true,
      online: officeOnline,
      officeOperate: true,
      // A fresh LOCAL 'working' hook wins immediately (the operate PTY writes its
      // own hooks-events.jsonl), so a task picked up in the operate pane lights up
      // without waiting for the office poll; else reflect the office's own status;
      // a connected-but-quiet pane reads as idle (live, awaiting the operator)
      // rather than a false "working".
      activity: this._localHookActivity(path) === 'working'
        ? 'working'
        : officeOnline ? this._officeActivity(presence?.status) : 'idle',
      tasks: { total: todo.total, remaining: todo.remaining, done: todo.done },
      currentTask: todo.currentTask,
      officeAgentSlug: op.officeAgentSlug,
      officeSlug: op.officeSlug ?? presence?.officeSlug,
      officeAgentId: op.officeAgentId ?? presence?.agentId,
      officeAvatarUrl: presence?.avatarUrl,
      officeColor: presence?.color,
      officeAgentName: presence?.name,
      isLeader: presence?.isLeader === true || undefined
    }
  }

  readState(path: string): AgentState {
    // Locally-operated office characters (Change 1) are tracked in-memory, not on
    // disk — short-circuit to their own reader before the loop/proc detection below
    // (which assumes a real workspace + `autodev start` loop).
    const op = this._operating.get(path)
    if (op) return this._readOperateState(path, op)
    this._hookWait.delete(path)
    const settings = this._readJson(join(path, '.autodev', 'settings.json')) ?? {}
    const todo = this._readTodoCounts(this.todoFile(path))
    const ownProc = this._procs.has(path)
    // "Running" is true when there's a LOCAL loop (our child or an external
    // `autodev start` matched by cwd) OR the character is live in the office. The
    // office branch catches agents kept online by something this app can't see
    // locally — an mcp-operate bridge or a loop on a remote VM.
    const externalPid = ownProc ? null : this._externalPid(path)
    const localRunning = ownProc || externalPid !== null
    // Identity (office, id, name, avatar, leader — and online) only from an id match
    // or a slug match inside the folder's OWN office; never from a bare slug.
    const evidence = this._folderEvidence(path)
    const presence = identityPresence(this._officeOnline, { evidence, settingsAgentId: settings.agentId, slug: this._endpointSlug(settings.wsUrl) })
    const officeOnline = !!presence?.online
    const running = localRunning || officeOnline
    // Running, but NOT by a child of ours: an external CLI loop owns the cwd, or
    // the character is only kept online remotely. Surface it as external so the UI
    // shows "running (external)" and we never treat a stale local crash as current.
    const external = !ownProc && (externalPid !== null || officeOnline)
    let activity: Activity
    let error: string | undefined
    let exitCode: number | null | undefined
    if (ownProc) {
      const ss = this._streamState.get(path)
      if (ss) {
        // A live reauth/rate-limit pause wins over the hooks read (the loop is
        // paused, so hooks look 'working' from the last pre-pause event).
        activity = ss.activity
        error = ss.error
      } else {
        activity = this._activityFromHooks(path)
        // An agent with NO remaining work (all tasks done) can't be "hung on a
        // task" — a quiet hooks file just means it finished and is idle-polling.
        // Only warn "stalled/hung" when there's actually work in flight.
        if (activity === 'stalled' && todo.remaining === 0) activity = 'idle'
        // grok-tui (headless) loops don't reliably write the local hooks file, so
        // a quiet local read goes stale-'idle'/'stalled' even while the loop is
        // actively resuming + outputting. The office presence status is REPORTED
        // BY THE LOOP over MCP and is authoritative that it's working — union it in
        // so a live office-'working' is never overridden by a silent local hooks
        // file. Definite local signals (needs-auth / rate-limited / crashed) below
        // still win because they aren't 'idle'/'stalled'.
        if ((activity === 'idle' || activity === 'stalled') && officeOnline && this._officeActivity(presence?.status) === 'working') {
          activity = 'working'
          error = undefined
        }
        if (activity === 'crashed') error = 'The run reported a failure (StopFailure) — likely a crash or watchdog timeout.'
        else if (activity === 'stalled') error = 'No activity for several minutes — the agent may be hung (e.g. a dead token or a wedged tool).'
        else if (activity === 'needs-auth') error = 'Provider login expired — re-authenticate to resume.'
        else if (activity === 'rate-limited') error = 'Rate-limited by the provider — auto-resumes when the window clears.'
      }
    } else if (externalPid !== null) {
      // An external loop (CLI or another manager) owns this workspace and its pid
      // is ALIVE — so a 'crashed'/'stalled' left in the hooks file by a previous
      // (our own) loop is STALE and must not show as the current state. Honor a
      // live auth/rate pause; then let the LOCAL hooks' fresh 'working' WIN (it's
      // the immediate ~1s signal, ahead of the 8s office presence poll), falling
      // back to the office's own status, then to idle when neither says working.
      const hookAct = this._activityFromHooks(path)
      if (hookAct === 'needs-auth') { activity = 'needs-auth'; error = 'Provider login expired — re-authenticate to resume.' }
      else if (hookAct === 'rate-limited') { activity = 'rate-limited'; error = 'Rate-limited by the provider — auto-resumes when the window clears.' }
      else if (hookAct === 'working') activity = 'working'
      else if (officeOnline) activity = this._officeActivity(presence?.status)
      else activity = 'idle'
    } else if (officeOnline) {
      // Live in the office (presence WS open) but no local loop we can detect —
      // reflect the office's own status rather than a false "Stopped". BUT if this
      // character does have a local hooks file (a registered operate agent, or a
      // loop this app can't see in /proc), let its FRESH local 'working' / pause
      // signal win immediately — the office presence poll is up to 8s behind. A
      // remote / mcp-operate character has no local hooks (null) → office status.
      // The office's own sign-in signal comes first, then a RECENT local pause
      // (see unseenLoopActivity); else the office's status.
      const runsHere = presence?.hostPlace === 'here'
      const unseen = unseenLoopActivity(this._localHookActivity(path, runsHere), !!presence?.signIn)
      if (unseen === 'needs-auth') { activity = 'needs-auth'; error = 'Provider login expired — re-authenticate to resume.' }
      else if (unseen === 'rate-limited') { activity = 'rate-limited'; error = 'Rate-limited by the provider — auto-resumes when the window clears.' }
      else if (unseen === 'working') activity = 'working'
      else activity = this._officeActivity(presence?.status)
      // This branch is the unseen loop (office says it is here, /proc cannot see
      // it), so the exit is never read below. A retry's second loop that the
      // workspace lock refused (exit 75) must still surface, or the retry waits
      // out its poll and says "Restarted". start() clears _lastExit, so a 75
      // from an earlier attempt cannot leak into the next one.
      if (this._lastExit.get(path) === EXIT_ROOT_BUSY) exitCode = EXIT_ROOT_BUSY
    } else {
      exitCode = this._lastExit.get(path)
      if (exitCode === EXIT_ROOT_BUSY) {
        // The loop refused to start: another autodev loop / harness holds this
        // workspace's root lock (one we can't see as a local pid — e.g. it just
        // exited, or runs under another user). Not a crash: a plain stop + why.
        activity = 'stopped'
        error = ROOT_BUSY_MESSAGE
      } else if (typeof exitCode === 'number' && exitCode !== 0) {
        activity = 'crashed'
        error = `Loop exited with code ${exitCode}.`
      } else {
        activity = 'stopped'
      }
    }
    // Provider outage (CLI ≥1.10.3): a live loop whose hooks say it is waiting for
    // its provider to recover is neither failed, working nor idle. Only set when the
    // hooks were read for a LIVE loop above (stopped / stream-paused ⇒ absent), and
    // never over a re-auth / rate-limit pause, which need the user.
    const providerWait = this._hookWait.get(path)
    if (providerWait && activity !== 'needs-auth' && activity !== 'rate-limited') {
      activity = 'provider-wait'
      error = waitDetail(providerWait)
    }
    // ATTACH: stream an external loop's persisted output into the Output tab. Runs
    // on the same watch/poll cadence that produced this readState — never a second
    // poller. No-op for our own child (streams via child.stdout) and stopped agents.
    this._tailExternal(path, settings.provider, ownProc, running)
    // Per-vendor model key, mirroring the renderer's MODEL_KEY map. Read from the
    // already-parsed settings so surfacing the model costs no extra CLI round-trip.
    const modelKey = MODEL_SETTING_KEY[(settings.provider || '').split('-')[0]] ?? 'claudeModel'
    const model = (settings[modelKey] || '').trim() || undefined
    // When the loop is paused for re-auth, thread the provider's OWN reason +
    // provider tag through so the UI can render the exact sign-in instruction and a
    // provider-specific action (grok → `grok login`). The reason (when present)
    // supersedes the generic error text set above.
    let authMessage: string | undefined
    let authProvider: string | undefined
    if (activity === 'needs-auth') {
      const d = this._reauthDetail(path)
      if (d?.message) { authMessage = d.message; error = d.message }
      // No loop here to have written the reason: the office names the provider.
      authProvider = (!localRunning && presence?.signIn?.provider) || d?.provider || presence?.signIn?.provider || settings.provider || undefined
    }
    return {
      path,
      name: settings.sessionName || basename(path),
      provider: settings.provider,
      ...this._runnerState(path),
      model,
      sessionName: settings.sessionName,
      wsUrl: settings.wsUrl,
      running,
      localLoop: localRunning,
      runsOn: presence?.hostPlace,
      online: officeOnline,
      activity,
      tasks: { total: todo.total, remaining: todo.remaining, done: todo.done },
      currentTask: todo.currentTask,
      // Only for workspaces the renderer's Activity pane is watching (setOutputWatch).
      ...(this._outputWatch.has(path) ? { lastOutput: this._latestOutput(path, settings.provider) } : {}),
      error,
      exitCode,
      external,
      // Office chat identity: the endpoint slug is always derivable from the wsUrl;
      // the resolved office slug + agent id only once the office has been polled.
      officeAgentSlug: this._endpointSlug(settings.wsUrl) || (settings.agentId || undefined),
      officeSlug: presence?.officeSlug,
      officeAgentId: presence?.agentId,
      // Only carry the real avatar while the character is office-online (presence is
      // undefined when offline), so an offline agent falls back to the monogram.
      officeAvatarUrl: presence?.avatarUrl,
      officeColor: presence?.color,
      officeAgentName: presence?.name,
      // What the folder itself says (see FolderEvidence): the renderer matches a
      // character to this folder on it when presence has not identified it.
      folderOffice: evidence.folderOffice,
      folderAgentId: evidence.folderAgentId,
      // The bound office character is its office's team leader (from the same presence poll).
      isLeader: presence?.isLeader === true || undefined,
      authMessage,
      authProvider,
      providerWait: activity === 'provider-wait' ? providerWait : undefined
    }
  }

  private _readJson(file: string): any {
    try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
  }

  /** TODO.md counts — one stat when unchanged (TodoCountsCache), a read + parse otherwise. */
  private _readTodoCounts(file: string): TodoCounts {
    return this._todo.get(file)
  }

  /**
   * Set the workspaces whose lastOutput the renderer wants (replaces the whole
   * set, so a reloaded renderer's first call resets it). Returns the current
   * snapshot for each watched path so the pane fills immediately.
   */
  setOutputWatch(paths: string[]): Record<string, string | undefined> {
    const next = new Set((Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && p))
    this._outputWatch = next
    const out: Record<string, string | undefined> = {}
    for (const p of next) {
      try {
        const op = this._operating.get(p)
        if (op) { out[p] = undefined; continue } // operate characters never carried lastOutput
        const settings = this._readJson(join(p, '.autodev', 'settings.json')) ?? {}
        out[p] = this._latestOutput(p, settings.provider)
      } catch { out[p] = undefined }
    }
    return out
  }

  /** Whether readState includes lastOutput for `path`. */
  isOutputWatched(path: string): boolean { return this._outputWatch.has(path) }

  /**
   * Read the tail of a workspace's hooks-events.jsonl and classify the agent's
   * LOCAL activity (via the pure classifyHookActivity). Returns null when there is
   * NO local hooks file — the caller then falls back to office presence, so a
   * remote / mcp-operate character (which has no local hooks) is never forced to a
   * bogus 'working'. This is the immediate, ~1s local signal that a task picked up
   * from pixel-office reflects in the app without waiting for the presence poll.
   */
  private _localHookActivity(path: string, runsHere = false): Activity | null {
    try {
      const file = join(path, '.autodev', 'hooks-events.jsonl')
      if (!existsSync(file)) return null
      // The jsonl is appended on every hook event, so its mtime is the last sign
      // of life — classifyHookActivity uses it to decay a quiet 'working' to idle
      // (turn ended) or, after minutes, to 'stalled' (a hang).
      const st = statSync(file)
      const text = this._readHooksTail(file, st.size)
      const now = Date.now()
      const since = this._loopStartedAt(path)
      const wait = providerWaitFromHooks(text, now, since)
      if (wait) this._hookWait.set(path, wait)
      else this._hookWait.delete(path)
      // No loop of ours and none found on this computer: an old sign-in pause in
      // the file is history (the character may now run elsewhere) — unless the
      // office places the loop on THIS computer. Then the pause is still its
      // state however old it is; /proc simply cannot see the process.
      const pauseMax = since === undefined && !runsHere ? ORPHAN_PAUSE_MAX_AGE_MS : undefined
      return classifyHookActivity(text, now, st.mtimeMs, since, pauseMax)
    } catch { return null }
  }

  /**
   * The last ~64KB of a hooks-events.jsonl, starting on a whole line.
   * hooks-events.jsonl is append-only and grows for the life of an autonomous
   * run; readState() reads it for every agent on the 5s poll + each watch tick.
   * Reading only the tail (the newest events are always near the end) keeps the
   * cost constant regardless of file size.
   */
  private _readHooksTail(file: string, size: number): string {
    const TAIL = 64 * 1024
    if (size <= TAIL) return readFileSync(file, 'utf8')
    let text: string
    const fd = openSync(file, 'r')
    try { const buf = Buffer.alloc(TAIL); readSync(fd, buf, 0, TAIL, size - TAIL); text = buf.toString('utf8') } finally { closeSync(fd) }
    const nl = text.indexOf('\n'); if (nl >= 0) text = text.slice(nl + 1) // drop the partial first line
    return text
  }

  /**
   * Should a Restart of `path` give it a fresh backend? True for a grok
   * workspace whose newest finished turn failed (see lastTurnFailed). Restart
   * normally keeps the warm grok leader so the new loop reattaches fast; when
   * that leader is the thing that is broken, every turn fails at once and
   * keeping it means Restart changes nothing.
   */
  needsFreshBackend(path: string): boolean {
    try {
      if (!this._isGrokWorkspace(path)) return false
      const file = join(path, '.autodev', 'hooks-events.jsonl')
      if (!existsSync(file)) return false
      return lastTurnFailed(this._readHooksTail(file, statSync(file).size))
    } catch { return false }
  }

  /** When the loop running in `path` started, as far as we know. */
  private _loopStartedAt(path: string): number | undefined {
    if (this._procs.has(path)) return this._spawnedAt.get(path)
    const pid = this._externalPid(path)
    if (pid === null) return undefined
    const hit = this._extStart.get(pid)
    if (hit !== undefined) return hit
    try {
      const boot = parseBootTime(readFileSync('/proc/stat', 'utf8'))
      const st = parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))
      if (boot === null || !st) return undefined
      if (this._extStart.size > 200) this._extStart.clear()
      // Whole seconds of boot time + clock ticks: allow it to be a second early.
      const at = boot * 1000 + st.startTicks * 10 - 1000
      this._extStart.set(pid, at)
      return at
    } catch { return undefined }
  }
  private _extStart = new Map<number, number>()

  /** Local activity of a workspace we KNOW has a live loop (see liveLoopActivity). */
  private _activityFromHooks(path: string): Activity {
    return liveLoopActivity(this._localHookActivity(path))
  }

  /**
   * The newest `reauth_required` hook's REASON + provider from a workspace's
   * hooks-events.jsonl — so a needs-auth AgentState can carry the exact provider
   * instruction ("Please run: grok login …") instead of a generic label. Scans the
   * tail newest-first (the paused loop emits it as its last event) and returns the
   * first reauth event's `message` + `provider`. Null when there is none. Pure
   * best-effort: any read/parse failure → null (the caller keeps the generic text).
   */
  private _reauthDetail(path: string): { message?: string; provider?: string } | null {
    try {
      const file = join(path, '.autodev', 'hooks-events.jsonl')
      if (!existsSync(file)) return null
      const st = statSync(file)
      const TAIL = 64 * 1024
      let text: string
      if (st.size > TAIL) {
        const fd = openSync(file, 'r')
        try { const buf = Buffer.alloc(TAIL); readSync(fd, buf, 0, TAIL, st.size - TAIL); text = buf.toString('utf8') } finally { closeSync(fd) }
        const nl = text.indexOf('\n'); if (nl >= 0) text = text.slice(nl + 1)
      } else {
        text = readFileSync(file, 'utf8')
      }
      const lines = text.trim().split('\n')
      for (let i = lines.length - 1; i >= 0; i--) {
        const raw = lines[i]
        if (!raw) continue
        let ev: any
        try { ev = JSON.parse(raw) } catch { continue }
        const name = ev.hook_event_name || ev.hook || ev.type
        const et = ev.event_type || ev.event
        if (name === 'reauth_required' || et === 'reauth_required') {
          const message = typeof ev.message === 'string' ? ev.message.trim() : undefined
          const provider = typeof ev.provider === 'string' ? ev.provider.trim() : undefined
          return { message: message || undefined, provider: provider || undefined }
        }
      }
    } catch { /* best effort */ }
    return null
  }

  /**
   * The CLI's current persisted-output file for a workspace: follow the
   * `<provider>.latest` pointer to `output/<provider>/<id>.txt`. grok-tui streams
   * a raw pane capture (`grok-tui/pane.raw`) instead of per-turn output files, so
   * fall back to that. Undefined until the loop has produced output. Shared by the
   * snapshot read (_latestOutput) and the live external tail (_tailExternal).
   */
  private _resolveOutputFile(path: string, provider?: string): string | undefined {
    if (!provider) return undefined
    try {
      const ptr = join(path, '.autodev', 'output', `${provider}.latest`)
      if (existsSync(ptr)) {
        const id = readFileSync(ptr, 'utf8').trim()
        const cand = join(path, '.autodev', 'output', provider, `${id}.txt`)
        if (existsSync(cand)) return cand
      }
      if (provider === 'grok-tui') {
        const pane = join(path, '.autodev', 'grok-tui', 'pane.raw')
        if (existsSync(pane)) return pane
      }
    } catch { /* ignore */ }
    return undefined
  }

  private _stripAnsi(s: string): string { return s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '') }

  /** Read bytes [start,end) of a file as UTF-8; '' on any error. */
  private _readSlice(file: string, start: number, end: number): string {
    const len = end - start
    if (len <= 0) return ''
    let fd: number | undefined
    try {
      fd = openSync(file, 'r')
      const buf = Buffer.alloc(len)
      const n = readSync(fd, buf, 0, len, start)
      return buf.toString('utf8', 0, n)
    } catch { return '' }
    finally { if (fd !== undefined) try { closeSync(fd) } catch { /* ignore */ } }
  }

  /**
   * The agent's latest-output snapshot (last 4,000 clean chars). Reads only the
   * TAIL of the output file (tailRead.ts) — it used to readFileSync the whole file
   * (often MBs) on every state refresh. Memoised per path on (file, size, mtime),
   * so an agent whose output hasn't moved costs one stat, not a read.
   */
  private _latestOutput(path: string, provider?: string): string | undefined {
    const outFile = this._resolveOutputFile(path, provider)
    if (!outFile) { this._outSnap.delete(path); return undefined }
    try {
      const st = statSync(outFile)
      const hit = this._outSnap.get(path)
      if (hit && hit.file === outFile && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.text
      const text = latestOutputSnapshot(outFile)
      this._outSnap.set(path, { file: outFile, size: st.size, mtimeMs: st.mtimeMs, text })
      return text
    } catch { this._outSnap.delete(path); return undefined }
  }

  /**
   * ATTACH: stream an EXTERNAL loop's persisted output into the same 'log' channel
   * the Output tab renders, so a loop this app did NOT spawn shows live output
   * instead of a blank pane. Driven from readState (the watch + 5s-poll cadence) —
   * NOT a second polling loop of its own. No-ops for our own child (it already
   * streams via child.stdout) and for a stopped agent, dropping the tail state in
   * both so a later external attach re-seeds. On first attach it seeds the pane
   * with the tail of the current file, then emits only newly-appended bytes; it
   * follows the `.latest` pointer to the next turn's file as ids roll over.
   */
  private _tailExternal(path: string, provider: string | undefined, ownProc: boolean, running: boolean): void {
    if (ownProc || !running) { this._extTail.delete(path); return }
    const file = this._resolveOutputFile(path, provider)
    if (!file) return
    let size: number
    try { size = statSync(file).size } catch { return }
    const prev = this._extTail.get(path)
    if (!prev) {
      // Fresh attach: seed with the tail of the current file so Output isn't blank,
      // then stream only appends after this point.
      const SEED = 8 * 1024
      const from = size > SEED ? size - SEED : 0
      let seed = this._readSlice(file, from, size)
      if (from > 0) seed = seed.replace(/^[^\n]*\n/, '') // drop the partial first line
      const clean = this._stripAnsi(seed)
      if (clean) this.emit('log', { path, line: clean })
      this._extTail.set(path, { file, offset: size })
      return
    }
    // A new turn rolled to a different output id, or the file was truncated in
    // place — restart from its top. Otherwise continue from the last offset.
    const offset = (prev.file !== file || size < prev.offset) ? 0 : prev.offset
    if (size > offset) {
      const clean = this._stripAnsi(this._readSlice(file, offset, size))
      if (clean) this.emit('log', { path, line: clean })
    }
    this._extTail.set(path, { file, offset: size })
  }

  // --- loop control --------------------------------------------------------
  async start(path: string, provider?: string, isRetry = false): Promise<{ ok: true; alreadyRunning?: boolean } | { error: string }> {
    // A corrupt folder map can't tell us whether this is one of the user's own
    // (attached) folders — never start it in normal mode on a guess.
    if (attachedModeUnknown(path, [...knownWorkspaceRoots(), join(homedir(), '.autodev', 'offices')])) {
      return { error: `${CORRUPT_MAP_ERROR} It can’t tell whether ${path} is one of your folders, so it won’t start a loop there until that file is fixed or removed.` }
    }
    if (this.isMoving(path)) return { error: AgentManager.MOVING_ERR }
    // A locally-operated office character (Change 1) is driven by its Operate PTY,
    // not an `autodev start` loop — never spawn a second loop in its scratch dir
    // (that would fight the operate session for the same office slug). It is always
    // "running" while tracked, so report alreadyRunning.
    if (this._operating.has(path)) return { ok: true, alreadyRunning: true }
    // RESTART overlap with our OWN child: restart is stop() → short gap → start(),
    // and the old loop can still be shutting down (SIGINT/SIGTERM, SIGKILL fallback
    // at 4s) while it holds the CLI's workspace root lock. Wait for it to actually
    // exit before spawning, while _intentionalStop still marks it as a user stop
    // (so its exit reads clean, not a crash). Without this the start no-op'd as
    // 'alreadyRunning' and the restart only happened via the crash auto-retry; with
    // CLI ≥1.6.0 an overlapping spawn would also sit out the ~4.5s lock wait.
    const stopping = this._procs.get(path)
    if (stopping && this._intentionalStop.has(path) && !isRetry) {
      await this._waitChildExit(stopping, RESTART_EXIT_WAIT_MS)
      if (this.isMoving(path)) return { error: AgentManager.MOVING_ERR }
    }
    // A full stop just reaped this workspace's grok leader (Restart with a fresh
    // backend): let that finish first, so the new loop starts its own leader
    // instead of adopting the one being killed. Bounded: leader-stop's grace is 8s.
    const reaping = this._leaderReaps.get(path)
    if (reaping) {
      await Promise.race([reaping, new Promise<void>((r) => setTimeout(r, LEADER_REAP_WAIT_MS).unref())])
      if (this.isMoving(path)) return { error: AgentManager.MOVING_ERR }
    }
    // A fresh (manual / spawn-office) start clears the crash-retry budget and any
    // pending "user stopped this" marker; an auto-retry preserves the budget.
    this._intentionalStop.delete(path)
    // Drop the persistent stay-stopped marker so an office supervisor is free to
    // keep this workspace online again (the loop's own start clears it too, but
    // doing it here first closes the window before the child has booted).
    this._clearUserStopped(path)
    const pendingRetry = this._retryTimers.get(path)
    if (pendingRetry) { clearTimeout(pendingRetry); this._retryTimers.delete(path) }
    if (!isRetry) this._crashRetries.delete(path)
    // Already running — our own child OR an external loop for this workspace.
    // The external check makes "Start all" a no-op for live agents instead of
    // spawning a duplicate loop that fights the first for the same office slug.
    // Bypass the 3s _externalPid cache here (delete then re-scan): a loop the user
    // just started elsewhere — a terminal `autodev start` or this app's own
    // survivor from a prior session — may not have been in the cached scan, and a
    // stale "not running" would let this spawn a duplicate. `alreadyRunning` lets
    // the UI say so instead of silently no-op'ing.
    this._extPidCache.delete(path)
    if (this._procs.has(path)) return { ok: true, alreadyRunning: true }
    // RESTART takeover: the renderer's restart is stop()+start(). stop() SIGINTs the
    // external loop but it takes a moment to wind its provider down, so at start()
    // time its pid is often still alive — which would no-op here as 'alreadyRunning'
    // and never let this app re-own the loop. When we JUST stopped this path, force
    // the lingering loop dead and wait for it to leave /proc before re-scanning, so
    // the restart reliably takes over as our own child. (A pid we did NOT just stop
    // is a genuine live external loop — leave the 'alreadyRunning' guard intact.)
    if (this._externalPid(path, true) !== null && this._recentlyStopped(path)) {
      await this._killExternalAndWait(path)
    }
    this._extPidCache.delete(path)
    if (this._externalPid(path, true) !== null) return { ok: true, alreadyRunning: true }
    this._extStopping.delete(path)
    const cliJs = resolveCliJs()
    if (!cliJs) return { error: 'autodev CLI not found. Set AUTODEV_CLI_JS or place autodev-cli beside the app.' }
    const { cmd, baseEnv, error: nodeError } = nodeRunner()
    if (nodeError || !cmd) return { error: nodeError || 'AutoDev needs Node.js 22.12 or newer to run its CLI.' }
    // Count unsafe hook commands before the CLI runs. If this start is what
    // writes them (there were none) and no real node exists, they are removed
    // below instead of being left pointed at the app binary.
    const unsafeHooksBefore = countUnsafeHooks(path, process.execPath)
    const args = [cliJs, 'start', path]
    // No runner given and the workspace has none of its own → the user's default
    // runner (Settings → Default runner & model), passed explicitly so the launch
    // never depends on the ~/.autodev/config.json mirror having landed. Same result
    // the CLI would resolve itself; unset default → no -p (CLI built-in, as before).
    // The MODEL is deliberately NOT passed: a --model flag would outrank the
    // workspace's own <family>Model — the CLI resolves the default model at run time.
    const runner = String(provider ?? '').trim() || (this._ownProvider(path) === null ? this._effectiveProvider(path) : '')
    if (runner) args.push('-p', runner)
    // Fresh start clears any prior crash/pause state so a restart reads clean.
    this._lastExit.delete(path)
    this._streamState.delete(path)
    // AUTODEV_EXIT_WITH_PARENT: the loop watches this process and exits if the app
    // dies, so closing/crashing the app never leaves a stale loop (+ its provider
    // subprocess) running. disposeAll() still SIGKILLs them on a clean quit; this
    // is the backstop for force-quit / crash where disposeAll can't run.
    //
    // AUTODEV_GROK_LEADER: "always-open sessions" (default ON). For a grok agent
    // this opts the CLI loop into its leader+keepalive daemon (gated OFF by default
    // in the CLI), which holds the grok session warm in a DETACHED process so a
    // loop restart re-attaches without a cold reload. The daemon is reaped by
    // `autodev leader-stop` on every full teardown (see stop/disposeAll), so it
    // never leaks. When the toggle is OFF (or non-grok) the var is absent → the
    // CLI's default no-leader behavior, byte-for-byte unchanged.
    // Same keys a card's Connect PTY sets (loopLaunchEnv), plus
    // AUTODEV_EXIT_WITH_PARENT: this child is parented to the app, so closing
    // the app must take the loop with it. The PTY path leaves that flag unset.
    // `unset` drops an inherited attached flag and, on a system Node, a stray
    // ELECTRON_RUN_AS_NODE. Keys the overlay sets are put back.
    const launch = loopLaunchEnv({
      leader: this._leaderMode(path, runner || provider),
      customWorkspaceRoot: isDefaultWorkspaceRoot() ? null : getCustomWorkspaceRoot(),
      attached: runsAttached(path),
      electronRunAsNode: !!(baseEnv as Record<string, string>).ELECTRON_RUN_AS_NODE,
      exitWithParent: true
    })
    const spawnEnv: Record<string, string | undefined> = { ...baseEnv, ...launch.env }
    for (const key of launch.unset) {
      if (!Object.prototype.hasOwnProperty.call(launch.env, key)) delete spawnEnv[key]
    }
    const child = spawn(cmd, args, { cwd: path, env: { ...spawnEnv, PATH: augmentPath((baseEnv as Record<string, string>).PATH ?? process.env.PATH) }, stdio: ['ignore', 'pipe', 'pipe'] })
    this._procs.set(path, child)
    this._spawnedAt.set(path, Date.now())
    const onData = (buf: Buffer) => {
      const s = buf.toString('utf8')
      this.emit('log', { path, line: s })
      // reauth / rate-limit pauses are taskLoop-level — they surface here, not in
      // hooks-events.jsonl — so scan the stream for the CLI's distinct markers.
      for (const line of s.split('\n')) {
        const d = this._detectStreamState(line)
        if (d === 'clear') { if (this._streamState.delete(path)) this.emit('agentUpdated', this.readState(path)) }
        else if (d) { this._streamState.set(path, d); this.emit('agentUpdated', this.readState(path)) }
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.on('exit', (code) => {
      this._procs.delete(path)
      this._streamState.delete(path)
      // USER-INITIATED stop (or app quit) is a CLEAN stop, NOT a crash — even though
      // killing the loop makes it exit non-zero (SIGINT⇒130 / SIGTERM⇒143). stop()
      // set _intentionalStop BEFORE the kill, so honor that intent here: record a
      // CLEAN exit (0) and reset the crash-retry budget so readState reads 'stopped'
      // (→ a plain "Stopped" badge + Start). Recording the raw 130/143 is exactly
      // what made a user Stop render as "INTERRUPTED — retries exhausted (2/2)" with
      // a Retry banner (model.ts keys that framing on exitCode 130/143). Only a
      // genuine UNEXPECTED exit (flag unset) keeps the real code → crash/interrupted.
      // The loop can also stop ITSELF on purpose: the CLI exits when the office
      // removes its character (`agent_removed`, CLI ≥1.4.226) and writes the same
      // `.autodev/stopped` marker. start() clears that marker before spawning, so
      // one present now was written during this run → a stop, not a crash; flag it
      // as intentional so _maybeAutoRestart doesn't respawn a removed character.
      const selfStopped = !this._intentionalStop.has(path) && !this._disposing && this.isUserStopped(path)
      if (selfStopped) this._intentionalStop.add(path)
      const userStopped = this._intentionalStop.has(path) || this._disposing
      this._lastExit.set(path, userStopped ? 0 : code)
      if (userStopped) this._crashRetries.delete(path)
      const busy = !userStopped && code === EXIT_ROOT_BUSY
      this.emit('log', { path, line: `\n[loop exited code=${code ?? '?'}${selfStopped ? ' (stopped by the office)' : userStopped ? ' (user stop)' : busy ? ' (already running in this workspace — another autodev loop or harness owns it)' : ''}]\n` })
      this.emit('changed')
      this._maybeAutoRestart(path, provider, code)
    })
    // Without this, an async spawn failure (e.g. ENOENT: the cwd was deleted, or
    // the node/cli binary is missing) emits 'error' with no 'exit' — the child
    // stays in _procs so the agent shows a stuck "running", and the unhandled
    // 'error' can crash the main process. Surface it and clear the entry.
    child.on('error', (err) => {
      this._procs.delete(path)
      this._streamState.delete(path)
      this._lastExit.set(path, 1)
      this.emit('log', { path, line: `\n[failed to start: ${err.message}]\n` })
      this.emit('changed')
    })
    this._watch(path)
    this.emit('changed')
    // No real node: an older CLI may still write hook commands that name this
    // app during its install step. Repair only after that step has finished
    // (the CLI says so, or the process exits). A CLI without the doctor is
    // reported and left unchanged.
    if (spawnEnv.AUTODEV_SKIP_HOOKS === '1') {
      const workspace = path
      const installed = whenInstallOutput((onChunk, onExit) => {
        const onData = (buf: Buffer): void => onChunk(buf.toString('utf8'))
        child.stdout?.on('data', onData)
        child.stderr?.on('data', onData)
        const stop = (): void => onExit()
        child.on('exit', stop)
        child.on('error', stop)
        return () => {
          child.stdout?.off('data', onData)
          child.stderr?.off('data', onData)
          child.off('exit', stop)
          child.off('error', stop)
        }
      })
      void repairHooksAfterCliInstall({
        dir: workspace,
        execPath: process.execPath,
        before: unsafeHooksBefore,
        installed,
        mode: () => cachedHooksDoctorMode(() => probeHooksDoctorSupport(
          (args) => this.runCli(args),
          bundledCliVersionFromEntry(resolveCliJs())
        )),
        fix: (dir) => this.runCli(['hooks', 'doctor', '--fix', dir], dir),
        notify: (body) => {
          this.emit('log', { path: workspace, line: `\n[hooks] ${body}\n` })
          showHookNotice(body)
        }
      })
    }
    return { ok: true }
  }

  /** Resolve once `child` has exited (or after `ms`, whichever comes first). */
  private _waitChildExit(child: ChildProcess, ms: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    return new Promise((settle) => {
      const done = (): void => { clearTimeout(t); child.off('exit', done); settle() }
      const t = setTimeout(done, ms)
      child.once('exit', done)
    })
  }

  /**
   * Auto-restart a loop that CRASHED — not one the user stopped and not on app
   * quit. Budget of MAX_CRASH_RETRIES, replenished once a loop stays healthy past
   * RETRY_RESET_MS, so a stable loop that dies hours later still gets fresh tries
   * while a spawn-time crash-loop stops after 3 and waits for a manual Restart.
   */
  private _maybeAutoRestart(path: string, provider: string | undefined, code: number | null): void {
    if (this._disposing || this._intentionalStop.has(path)) { this._intentionalStop.delete(path); return }
    const kind = classifyLoopExit(code)
    if (kind === 'clean') { this._crashRetries.delete(path); return }   // clean end — not a crash
    if (kind === 'root-busy') {
      // CLI ≥1.6.0 exit 75: another live loop / harness owns this workspace's root
      // lock and didn't let go within the CLI's wait. Retrying would only spawn a
      // duplicate that waits and exits 75 again — leave it to the current owner.
      this._crashRetries.delete(path)
      this.emit('log', { path, line: `\n[not restarting: ${ROOT_BUSY_MESSAGE}]\n` })
      return
    }

    const ranMs = Date.now() - (this._spawnedAt.get(path) ?? Date.now())
    if (ranMs > AgentManager.RETRY_RESET_MS) this._crashRetries.delete(path)

    const n = this._crashRetries.get(path) ?? 0
    if (n >= AgentManager.MAX_CRASH_RETRIES) {
      this.emit('log', { path, line: `\n[auto-restart: gave up after ${AgentManager.MAX_CRASH_RETRIES} attempts — click Restart to try again]\n` })
      return
    }
    this._crashRetries.set(path, n + 1)
    const delay = AgentManager.RETRY_BACKOFF_MS[n] ?? 8000
    this.emit('log', { path, line: `\n[auto-restart ${n + 1}/${AgentManager.MAX_CRASH_RETRIES} after crash (code=${code ?? '?'}) in ${Math.round(delay / 1000)}s…]\n` })
    const t = setTimeout(() => {
      this._retryTimers.delete(path)
      // Something changed while we waited — don't step on it.
      if (this._procs.has(path) || this._intentionalStop.has(path) || this._disposing) return
      if (this._externalPid(path) !== null) return   // a loop for this path is live elsewhere now
      void this.start(path, provider, true)
    }, delay)
    t.unref?.()
    this._retryTimers.set(path, t)
  }

  /**
   * Is this workspace a grok agent? Reads `.autodev/settings.json` `provider`
   * (grok-tui / grok-cli / grok), or trusts an explicit provider hint (the value
   * passed to start(), authoritative before settings.json is on disk). Only grok
   * agents use the leader+keepalive daemon, so this scopes every leader decision.
   */
  private _isGrokWorkspace(path: string, providerHint?: string): boolean {
    return this._effectiveProvider(path, providerHint).toLowerCase().startsWith('grok')
  }

  /**
   * The runner this workspace's loop actually launches on — the CLI's precedence
   * (autodev-cli core/runnerDefaults): explicit hint (the `-p` start() passes) >
   * the workspace's OWN `.autodev/settings.json` `provider` (present = explicit,
   * exactly like the CLI's hasExplicitSetting) > the user's default runner
   * (Settings → Default runner & model, a valid id only) > '' (the CLI built-in).
   * Without the default fallback a no-provider workspace would launch on a grok
   * default yet be treated as non-grok here (no leader env, wrong stop shape).
   */
  private _ownProvider(path: string): string | null {
    const s = this._readJson(join(path, '.autodev', 'settings.json'))
    return s && Object.prototype.hasOwnProperty.call(s, 'provider') ? String(s.provider ?? '').trim() : null
  }

  private _effectiveProvider(path: string, providerHint?: string): string {
    const hint = String(providerHint ?? '').trim()
    if (hint) return hint
    const own = this._ownProvider(path)
    if (own) return own
    return resolveOperateProvider('', getDefaultProvider())
  }

  /** Effective runner + the always-open flag, for the fleet menu and readState. */
  private _runnerState(path: string, providerHint?: string): { effectiveProvider?: string; alwaysOpenSessions: boolean } {
    const effective = this._effectiveProvider(path, providerHint).trim()
    return { effectiveProvider: effective || undefined, alwaysOpenSessions: getAlwaysOpenSessions() }
  }

  /**
   * Should this grok loop run in "always-open" (leader) mode? True iff the app
   * setting is ON AND the workspace is grok. Gates BOTH the `AUTODEV_GROK_LEADER`
   * env on spawn and the SIGTERM-only (keep-leader) kill behavior on stop, so the
   * toggle-OFF path keeps the current killProcessTree behavior verbatim.
   */
  private _leaderMode(path: string, providerHint?: string): boolean {
    return getAlwaysOpenSessions() && this._isGrokWorkspace(path, providerHint)
  }

  /**
   * Leader mode from the folder's settings as they are right now. Connect reads
   * this before operate() rewrites `.autodev/settings.json` provider, then passes
   * the result into releaseLockForOperate. Reading it again after that write
   * would tree-kill a warm grok leader (or spare a non-grok provider) based on
   * the session that has not started yet.
   */
  leaderModeFor(path: string): boolean {
    return this._leaderMode(path)
  }

  /**
   * Reap a grok agent's detached leader+keepalive backend (via `autodev
   * leader-stop`). Called on FULL teardown only (user stop / office stop / remove /
   * quit) — NOT on a keep-leader restart. A no-op when the workspace never spawned
   * a leader (no `.autodev/leader.json`), so it is safe to call for any grok
   * workspace even if the toggle was flipped off after the leader came up.
   */
  private _reapLeader(path: string, opts?: { detached?: boolean }): void {
    if (!this._isGrokWorkspace(path)) return
    // Remember the reap so a start() right after (Restart: stop → 400ms → start)
    // waits for it. `leader-stop` gives the old leader up to 8s to exit and then
    // unlinks <root>/.autodev/leader.json + the socket; a loop started inside that
    // window would adopt the dying leader, or lose its new leader's files.
    const p = reapGrokLeader(path, opts).finally(() => {
      if (this._leaderReaps.get(path) === p) this._leaderReaps.delete(path)
    })
    this._leaderReaps.set(path, p)
  }

  /** In-flight `leader-stop` reaps by workspace path (see _reapLeader). */
  private _leaderReaps = new Map<string, Promise<void>>()

  /**
   * Free `.autodev/harness.lock` before a card's Connect PTY starts.
   *
   * `stop()` only signals and returns; the CLI then waits and exits 75. This
   * signals the loop (our child or an external `autodev start`), waits for it
   * to leave, then SIGKILLs whatever is still holding the lock. Returns true
   * when a loop was actually stopped.
   *
   * Leader mode signals the loop pid only, so a warm always-open provider stays
   * up. Outside leader mode the provider child is stopped too: the CLI's
   * `kill-tree` (`taskkill /T /F` on Windows) is awaited while the loop pid is
   * still alive, then each descendant this platform can see is signaled. The
   * tree is read before either signal. `leaderModeAtStop` is that decision
   * taken before operate() rewrites the provider; omitted, it is read now.
   *
   * Does nothing when no loop is running (no `.autodev/stopped` marker) and
   * nothing while a move or an operate session already owns the folder. The
   * stay-stopped marker is cleared again so the PTY's CLI is allowed to start.
   */
  async releaseLockForOperate(path: string, leaderModeAtStop?: boolean): Promise<boolean> {
    if (this.isMoving(path) || this._operating.has(path)) return false
    this._extPidCache.delete(path)
    // A crash retry is not a live pid yet. Cancel it before deciding there is
    // nothing to stop, or it can spawn `autodev start` under the new PTY and
    // the pane exits 75. Setting the flag makes a callback that already passed
    // its timer check bail inside start().
    const pending = this._retryTimers.get(path)
    if (pending) { clearTimeout(pending); this._retryTimers.delete(path); this._intentionalStop.add(path) }
    this._crashRetries.delete(path)
    const child = this._procs.get(path)
    const external = this._externalPids(path, true).filter((pid) => pid !== child?.pid)
    if (!child && external.length === 0) {
      this._intentionalStop.delete(path)
      return false
    }
    const leaderMode = leaderModeAtStop ?? this._leaderMode(path)
    const loopPids = [...(child?.pid ? [child.pid] : []), ...external].filter((pid) => pid > 1)
    // Snapshot before any signal. Once the loop dies its provider reparents to
    // init and a later walk cannot find it. On Windows the snapshot is empty
    // (no /proc); the awaited tree reap is what reaches the provider there.
    const plan = operateStopSet(this._procNodes(), loopPids, leaderMode)
    this._intentionalStop.add(path)
    this._markUserStopped(path)
    let childStillAlive = false
    try {
      if (!leaderMode) {
        // Finish the tree reap before the loop pid is signaled. The next kill
        // on Windows is TerminateProcess, and taskkill /T does not follow
        // children that have already reparented.
        for (const pid of plan.treeKill) await killTreeSettled(pid)
        const loops = new Set(loopPids)
        for (const pid of plan.signal) {
          if (loops.has(pid)) continue
          try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
        }
      }
      if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        await this._waitChildExit(child, 1500)
        if (child.exitCode === null && child.signalCode === null) {
          // The loop pid only. In leader mode the provider was left out of
          // `plan` on purpose. Outside leader mode its pid was already signaled
          // above, while it was still a child of this loop.
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          await this._waitChildExit(child, 1000)
        }
        childStillAlive = child.exitCode === null && child.signalCode === null
      }
      if (external.length) {
        for (const pid of external) {
          try { process.kill(pid, 'SIGTERM') } catch { /* ignore */ }
        }
        this._extStopping.set(path, Date.now())
        const deadline = Date.now() + 1500
        while (Date.now() < deadline) {
          this._extPidCache.delete(path)
          const left = this._externalPids(path, true).filter((pid) => pid !== child?.pid)
          if (left.length === 0) break
          await new Promise((r) => setTimeout(r, 50))
        }
      }
      await this._killExternalAndWait(path)
    } finally {
      // The new CLI must be allowed to start even if a wait rejects.
      // A child that has not exited yet keeps the intentional-stop flag so its
      // late exit is not auto-restarted on top of the PTY. The exit handler
      // clears the flag.
      if (!childStillAlive) this._intentionalStop.delete(path)
      this._clearUserStopped(path)
    }
    return true
  }

  /** Main-process sessions (leader PTYs, a user's own session) that share a folder. */
  setExtraFolderUser(fn: ((folder: string) => string | null) | null): void {
    this._extraFolderUser = fn
  }

  /** Same folder after resolve, or after realpath when one side is a symlink. */
  private _sameFolder(a: string, b: string): boolean {
    if (samePath(a, b)) return true
    try { return samePath(realpathSync(a), realpathSync(b)) } catch { return false }
  }

  /**
   * Another registry row still running in this folder. The path being stopped
   * is not a sharer of itself, and a row already in an intentional stop is
   * winding down — the last stop of the folder is the one that may reap.
   */
  private _trackedSharer(path: string): string | null {
    for (const p of this._paths) {
      if (p === path || this._intentionalStop.has(p)) continue
      if (!this._sameFolder(p, path)) continue
      const op = this._operating.get(p)
      if (op) {
        const name = (op.name || '').trim() || basename(p)
        return `${name} still uses this folder`
      }
      if (this._procs.has(p) || this._externalPid(p) !== null) return `${basename(p)} still uses this folder`
    }
    return null
  }

  /** Two or more character-folder mappings of this folder, one of them running here. */
  private _attachedSharer(path: string): string | null {
    try {
      const key = folderKey(path)
      const owners = listAttached().filter((a) => folderKey(a.entry.path) === key)
      const settings = this._readJson(join(path, '.autodev', 'settings.json'))
      const selfId = typeof settings?.agentId === 'string' && settings.agentId.trim() ? settings.agentId.trim() : undefined
      return attachedFolderReason(selfId, owners.map((a) => ({
        id: a.agentId,
        name: a.entry.name,
        slug: a.entry.slug,
        officeSlug: a.officeSlug
      })), (owner) => identityPresence(this._officeOnline, {
        evidence: { folderOffice: owner.officeSlug, folderAgentId: owner.id },
        slug: owner.slug
      }))
    } catch { return null }
  }

  /**
   * A running character other than this stop that still uses the folder.
   * `leaderPtys: false` skips the main-process PTY callback — the operate stop
   * path's own PTY is still registered and must not count as someone else.
   */
  runningCharacterSharing(path: string, opts?: { leaderPtys?: boolean }): string | null {
    if (opts?.leaderPtys !== false) {
      const extra = this._extraFolderUser?.(path)
      if (extra) return extra
    }
    return this._trackedSharer(path) ?? this._attachedSharer(path)
  }

  /**
   * Restart vs user Stop, including a stuck grok backend and a shared folder.
   * `restart` is the caller's keepLeader flag (true for Restart). A stuck
   * backend would drop the leader; a sharer keeps it and the restart stays a
   * normal one. A user Stop still tears this loop down, but does not reap a
   * leader someone else is using.
   */
  leaderStopDecision(path: string, restart: boolean, opts?: { leaderPtys?: boolean }): { keepLeader: boolean; spareLeader: boolean; leaderMode: boolean } {
    const leaderMode = this._leaderMode(path)
    const shared = leaderMode ? this.runningCharacterSharing(path, opts) : null
    const freshBackend = restart && leaderMode && this.needsFreshBackend(path)
    const plan = leaderStopPlan({ restart, freshBackend, leaderMode, shared })
    if (plan.log) this.emit('log', { path, line: `\n[${plan.log}]\n` })
    return { keepLeader: plan.keepLeader, spareLeader: plan.spareLeader, leaderMode }
  }

  /**
   * Stop a loop. `opts.keepLeader` is set by RESTART (stop→gap→start): in
   * always-open mode it sends SIGTERM to JUST the loop process (not its tree) so
   * the detached leader/keepalive reparent to init and SURVIVE, letting the fresh
   * loop re-attach to the warm session; the leader is NOT reaped. A plain Stop (no
   * opts) is a FULL teardown: it also reaps the leader via `autodev leader-stop`,
   * unless another running character still uses this folder — then the loop is
   * torn down and the leader stays, and the reason is logged. A Restart whose
   * last turn failed drops the leader (fresh backend) unless that sharer exists,
   * in which case the restart stays a normal one.
   */
  stop(path: string, opts?: { keepLeader?: boolean }): void {
    // Mid-move the office is already fully stopped by the move itself; a stray stop
    // must not write markers into a tree that is being copied/swapped.
    if (this.isMoving(path)) return
    // A locally-operated office character (Change 1) has no `autodev start` loop to
    // stop — its lifecycle is the Operate PTY, killed by the office:operate/pty
    // wiring in the main process (which calls endOperate on exit). Do NOT write a
    // loop stop marker into the scratch dir or hunt for loop pids.
    if (this._operating.has(path)) return
    // Always-open (leader) mode changes the KILL shape: SIGTERM the loop only, keep
    // its detached leader/keepalive alive (they reparent to init), and reap the
    // leader by pid on a full teardown. Gated so the toggle-OFF / non-grok path is
    // byte-for-byte the previous killProcessTree behavior. A shared folder, and a
    // stuck-backend Restart, are decided here so a user Stop (keepLeader already
    // false) still kills this loop's descendants while leaving a shared leader up.
    const plan = this.leaderStopDecision(path, opts?.keepLeader === true)
    const keepLeader = plan.keepLeader
    const leaderMode = plan.leaderMode
    // Mark as a deliberate stop so the exit handler doesn't auto-restart it, and
    // cancel any pending retry from an earlier crash.
    this._intentionalStop.add(path)
    const pending = this._retryTimers.get(path)
    if (pending) { clearTimeout(pending); this._retryTimers.delete(path) }
    this._crashRetries.delete(path)
    // Persist a "stay stopped" marker in the workspace. Killing the loop is not
    // enough on its own: an `autodev office <slug>` supervisor re-lists the
    // roster ~every 15s and RESPAWNS any character that has gone offline — so a
    // stopped agent would silently come back. The marker is the shared signal
    // that tells that supervisor to skip this workspace until an explicit start.
    this._markUserStopped(path)
    const child = this._procs.get(path)
    if (child) {
      if (leaderMode) {
        // ALWAYS-OPEN: kill JUST the loop process, NOT its tree. The detached
        // leader/keepalive are still ppid-descendants at this instant, so a tree
        // reap (SIGKILL descendants / killTree) would take them down too. SIGTERM
        // lets the loop run its own exit reaper (which kills only the thin ACP
        // client); the leader/keepalive reparent to init and survive, so a fresh
        // loop re-attaches to the warm session. SIGKILL the LOOP ONLY as a last
        // resort if SIGTERM doesn't land. Then, unless this is a keep-leader
        // restart, reap the (now-orphaned) leader+keepalive by pid via leader-stop.
        // On a keep-leader RESTART we SIGTERM only the loop and leave its warm
        // session (leader/keepalive) alive. On a FULL teardown (user Stop) we ALSO
        // reap the loop's descendant tree: the in-flight grok TURN is a loop
        // descendant, and leaving it to run to its own boundary is why Stop looked
        // like it "kept working for minutes". Capture descendants BEFORE signaling
        // (they reparent to init the instant the loop dies).
        const dead = (!keepLeader && child.pid) ? this._withoutSparedLeader(path, plan.spareLeader, this._descendantPids([child.pid])) : []
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          for (const d of dead) { try { process.kill(d, 'SIGKILL') } catch { /* ignore */ } }
        }, 4000).unref()
        if (!keepLeader && !plan.spareLeader) this._reapLeader(path)
        return
      }
      // Snapshot the loop's descendant pids (provider subprocesses — grok tmux,
      // opencode serve, a claude child) BEFORE we signal it: once the loop dies
      // they reparent to init (ppid 1) and can no longer be found by walking the
      // process tree, so we must capture them now to SIGKILL as a fallback.
      const tree = child.pid ? this._descendantPids([child.pid]) : []
      try { child.kill('SIGINT') } catch { /* ignore */ }
      // Hard-kill fallback: the loop itself AND any child that outlived it, so
      // nothing survives to keep a provider session alive.
      setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        for (const d of tree) { try { process.kill(d, 'SIGKILL') } catch { /* ignore */ } }
        // Cross-platform tree reap. On Windows _descendantPids returns [] (no
        // /proc) so grok's child tree would survive the SIGKILL above and stay
        // LIVE/connected; the bundled CLI's `kill-tree` runs `taskkill /T /F` to
        // reap the loop + its grok subtree. Harmless/complementary on Linux.
        killTree(child.pid)
      }, 4000).unref()
      return
    }
    // No child of ours — stop every externally-started loop for this workspace
    // (there can be more than one after a messy restart) by pid: SIGINT for a
    // graceful provider shutdown, SIGKILL (loop + descendants) as a fallback.
    const pids = this._externalPids(path, true)
    this._extPidCache.delete(path)
    // Mark the path so an immediately-following start() (a restart) knows this
    // external loop is being torn down and force-kills any lingering pid instead
    // of no-op'ing on it. Cleared once a fresh loop actually spawns.
    if (pids.length) this._extStopping.set(path, Date.now())
    if (leaderMode) {
      // ALWAYS-OPEN, external loop: SIGTERM the loop pid(s) only (no descendant
      // reap that would take the detached leader with it), then reap the leader by
      // pid unless this is a keep-leader restart.
      // Full teardown (user Stop) also reaps the loops' descendant tree so the
      // in-flight grok turn dies now instead of running to its boundary (minutes);
      // a keep-leader restart preserves the warm session (no descendant reap).
      const dead = !keepLeader ? this._withoutSparedLeader(path, plan.spareLeader, this._descendantPids(pids)) : []
      for (const pid of pids) {
        this.emit('log', { path, line: `\n[stopping external loop pid=${pid}${keepLeader ? ' (keep-leader)' : ''}]\n` })
        try { process.kill(pid, 'SIGTERM') } catch { /* ignore */ }
      }
      if (dead.length) {
        setTimeout(() => {
          for (const pid of [...pids, ...dead]) { try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ } }
        }, 4000).unref()
      }
      if (!keepLeader && !plan.spareLeader) this._reapLeader(path)
      return
    }
    const tree = this._descendantPids(pids)
    for (const pid of pids) {
      this.emit('log', { path, line: `\n[stopping external loop pid=${pid}]\n` })
      try { process.kill(pid, 'SIGINT') } catch { /* ignore */ }
    }
    if (pids.length) {
      setTimeout(() => {
        for (const pid of [...pids, ...tree]) { try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ } }
      }, 4000).unref()
    }
  }

  /**
   * Drop the folder's grok leader + keepalive trees (pids from leader.json) from
   * a descendant reap. While the loop that spawned the leader is alive the leader
   * is still its ppid-descendant, so a full-teardown tree kill would take down
   * the leader a sharer is still using even though `_reapLeader` was skipped.
   */
  private _withoutSparedLeader(path: string, spare: boolean, pids: number[]): number[] {
    if (!spare || pids.length === 0) return pids
    const info = this._readJson(join(path, '.autodev', 'leader.json'))
    const roots = [info?.pid, info?.keepalivePid].filter((p): p is number => Number.isInteger(p) && p > 1)
    if (roots.length === 0) return pids
    const keep = new Set([...roots, ...this._descendantPids(roots)])
    return pids.filter((p) => !keep.has(p))
  }

  /** pid/ppid rows from /proc. Empty outside Linux (no /proc). */
  private _procNodes(): { pid: number; ppid: number }[] {
    if (process.platform !== 'linux') return []
    const nodes: { pid: number; ppid: number }[] = []
    try {
      for (const ent of readdirSync('/proc')) {
        if (!/^\d+$/.test(ent)) continue
        const pid = parseInt(ent, 10)
        if (!Number.isFinite(pid) || pid <= 1) continue
        let ppid = 0
        try {
          const stat = readFileSync(`/proc/${ent}/stat`, 'utf8')
          const rp = stat.lastIndexOf(')')
          ppid = parseInt(stat.slice(rp + 2).split(' ')[1] ?? '', 10)
        } catch { continue }
        if (!Number.isFinite(ppid)) continue
        nodes.push({ pid, ppid })
      }
    } catch { /* no /proc */ }
    return nodes
  }

  // Every descendant pid of `roots` (children, grandchildren, …) from /proc's
  // ppid links — used to tear down a loop's provider subprocesses along with it.
  // Linux-only (no /proc elsewhere); excludes the roots themselves.
  private _descendantPids(roots: number[]): number[] {
    if (process.platform !== 'linux' || roots.length === 0) return []
    const childrenOf = new Map<number, number[]>()
    try {
      for (const ent of readdirSync('/proc')) {
        if (!/^\d+$/.test(ent)) continue
        let ppid: number
        try {
          // /proc/<pid>/stat: `pid (comm) state ppid …`. comm can contain spaces
          // and parens, so parse fields AFTER the final ')': ppid is the 2nd.
          const stat = readFileSync(`/proc/${ent}/stat`, 'utf8')
          const rp = stat.lastIndexOf(')')
          const fields = stat.slice(rp + 2).split(' ')
          ppid = parseInt(fields[1], 10)
        } catch { continue }
        if (!Number.isFinite(ppid)) continue
        const arr = childrenOf.get(ppid) ?? []
        arr.push(parseInt(ent, 10))
        childrenOf.set(ppid, arr)
      }
    } catch { return [] }
    const out: number[] = []
    const seen = new Set<number>(roots)
    const queue = [...roots]
    while (queue.length) {
      const p = queue.shift() as number
      for (const c of childrenOf.get(p) ?? []) {
        if (seen.has(c)) continue
        seen.add(c); out.push(c); queue.push(c)
      }
    }
    return out
  }

  // ── User-stop marker (mirrors autodev-cli src/core/stopMarker.ts) ──────────
  // A `.autodev/stopped` file that tells an `autodev office` supervisor NOT to
  // auto-respawn this workspace. Written on Stop, cleared on Start.
  private _stopMarkerPath(path: string): string { return join(path, '.autodev', 'stopped') }

  /** The workspace carries the stay-stopped marker (app Stop, or the loop's own stop). */
  isUserStopped(path: string): boolean {
    try { return existsSync(this._stopMarkerPath(path)) } catch { return false }
  }

  private _markUserStopped(path: string): void {
    // Never resurrect a folder that's gone (e.g. an office that was just moved —
    // mkdir here would leave a ghost office at the old location).
    if (!existsSync(path) || this.isMoving(path)) return
    try {
      const p = this._stopMarkerPath(path)
      mkdirSync(join(path, '.autodev'), { recursive: true })
      writeFileSync(p, JSON.stringify({ stoppedAt: new Date().toISOString(), reason: 'app-stop' }) + '\n', 'utf8')
    } catch { /* best effort — a missing marker only risks a supervisor respawn */ }
  }

  private _clearUserStopped(path: string): void {
    try { rmSync(this._stopMarkerPath(path), { force: true }) } catch { /* best effort */ }
  }

  /** True if stop() SIGINTed an external loop for this path in the last 15s. */
  private _recentlyStopped(path: string): boolean {
    const t = this._extStopping.get(path)
    return t !== undefined && Date.now() - t < 15000
  }

  /**
   * Force every external loop for a path dead (SIGKILL) and wait — up to 3s,
   * re-scanning /proc every 50ms — for the pids to disappear, so a restart's
   * start() re-scan takes over instead of seeing the dying pid. Bypasses the
   * _externalPid cache on each check so it sees the process actually leave.
   */
  private async _killExternalAndWait(path: string): Promise<void> {
    for (const pid of this._externalPids(path, true)) {
      try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
    }
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      this._extPidCache.delete(path)
      if (this._externalPids(path, true).length === 0) return
      await new Promise((r) => setTimeout(r, 50))
    }
    this._extPidCache.delete(path)
  }

  isRunning(path: string): boolean { return this._procs.has(path) || this._externalPid(path) !== null }

  /** Cached per workspace on the settings file's mtime (readState runs on every poll). */
  private _todoFileCache = new Map<string, { mtimeMs: number; file: string }>()
  /**
   * The workspace's task queue file, resolved like the CLI: `.autodev/settings.json`
   * `todoPath` (relative to the workspace), else `.autodev/TODO.md` for an attached
   * folder (the user's own repo — their TODO.md is never the queue), else `TODO.md`.
   */
  todoFile(path: string): string {
    const sfile = join(path, '.autodev', 'settings.json')
    let mtimeMs = -1
    try { mtimeMs = statSync(sfile).mtimeMs } catch { /* none */ }
    const hit = this._todoFileCache.get(path)
    if (hit && hit.mtimeMs === mtimeMs) return hit.file
    let text: string | null = null
    try { text = readFileSync(sfile, 'utf8') } catch { /* none / unreadable */ }
    const file = todoFileFrom(path, text, runsAttached(path))
    this._todoFileCache.set(path, { mtimeMs, file })
    return file
  }

  /**
   * Send a message/task to the agent by appending it as a pending task to
   * TODO.md. A running loop picks it up on its next poll; a stopped agent acts
   * on it the next time it's started. (A task is a single `- [ ] …` line.)
   */
  sendMessage(path: string, text: string): { ok: true } | { error: string } {
    if (this.isMoving(path)) return { error: AgentManager.MOVING_ERR }
    const msg = String(text ?? '').replace(/\r?\n+/g, ' ').trim()
    if (!msg) return { error: 'Message is empty.' }
    if (!existsSync(join(path, '.autodev', 'settings.json')) && !existsSync(join(path, 'TODO.md'))) {
      return { error: 'Not an AutoDev workspace.' }
    }
    // The loop's real queue: `.autodev/settings.json` todoPath (an attached folder's
    // is `.autodev/TODO.md` — the user's own TODO.md is never the queue).
    const todoPath = this.todoFile(path)
    try {
      mkdirSync(dirname(todoPath), { recursive: true })
      // Atomic O_APPEND write: the running CLI loop concurrently rewrites TODO.md
      // (checking tasks off). A read-modify-write here would interleave with that
      // rewrite and could drop the queued line or resurrect a done task — so we
      // only ever append, which the loop's full rewrites can't clobber and which
      // can't clobber the loop's rewrites.
      const line = `- [ ] ${msg}\n`
      appendFileSync(todoPath, existsSync(todoPath) ? line : `# TODO\n\n## Tasks\n${line}`, 'utf8')
      // Refresh the UI's task counts. NOTE: index.ts bridges the 'agentUpdated'
      // event (see _watch); a colon-form name would have no listener and the
      // instant refresh would silently never fire (only the 5s poll would catch
      // up). Keep this name in sync with the watcher emit below.
      try { this.emit('agentUpdated', this.readState(path)) } catch { /* ignore */ }
      return { ok: true }
    } catch (e: any) {
      return { error: e?.message ?? 'Failed to write TODO.md' }
    }
  }

  /**
   * Save an attachment (a file the user picked, or a photo captured from the
   * webcam) INTO the agent's workspace so the agent can read it when acting on a
   * task — provider-agnostic: we save-to-workspace + reference the relative path
   * in the task line, never ship a multimodal payload to any provider.
   *
   * Writes `<path>/attachments/<safe-unique-name>` and returns the workspace-
   * relative path. The filename is sanitised down to `[A-Za-z0-9._-]` (all path
   * separators and leading dots removed, so `..`/absolute/`/`-bearing names can't
   * traverse) and the resolved destination is asserted to stay inside the
   * workspace's `attachments/` dir before any bytes are written.
   */
  saveAttachment(path: string, filename: string, dataBase64: string): { ok: true; relPath: string } | { error: string } {
    if (this.isMoving(path)) return { error: AgentManager.MOVING_ERR }
    if (!existsSync(join(path, '.autodev', 'settings.json')) && !existsSync(join(path, 'TODO.md'))) {
      return { error: 'Not an AutoDev workspace.' }
    }
    try {
      // An attached folder is the user's repo: attachments live under .autodev/.
      const relDir = runsAttached(path) ? join('.autodev', 'attachments') : 'attachments'
      const dir = join(path, relDir)
      mkdirSync(dir, { recursive: true })
      // Sanitise: keep only the base name, then only safe chars; strip leading
      // dots so a `..` (or `.hidden`) can never survive as a traversal/hidden file.
      const raw = basename(String(filename ?? '').replace(/\\/g, '/'))
      let safe = raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 120)
      if (!safe) safe = 'attachment'
      // Uniquify if the name is already taken (timestamp + counter suffix).
      let name = safe
      if (existsSync(join(dir, name))) {
        const dot = safe.lastIndexOf('.')
        const stem = dot > 0 ? safe.slice(0, dot) : safe
        const ext = dot > 0 ? safe.slice(dot) : ''
        let n = 0
        do { name = `${stem}-${Date.now()}${n ? `-${n}` : ''}${ext}`; n++ } while (existsSync(join(dir, name)))
      }
      const dest = join(dir, name)
      // Defence in depth: the resolved destination MUST stay inside attachments/.
      if (resolve(dest) !== resolve(dir, name) || !(resolve(dest) + '').startsWith(resolve(dir) + sep)) {
        return { error: 'Invalid attachment name.' }
      }
      const bytes = Buffer.from(String(dataBase64 ?? ''), 'base64')
      if (bytes.length === 0) return { error: 'Attachment is empty.' }
      if (bytes.length > 25 * 1024 * 1024) return { error: 'Attachment too large (max 25 MB).' }
      writeFileSync(dest, bytes)
      return { ok: true, relPath: `${relDir.replace(/\\/g, '/')}/${name}` }
    } catch (e: any) {
      return { error: e?.message ?? 'Failed to save attachment.' }
    }
  }

  /** Read the workspace's .mcp.json (raw) for editing. */
  readMcp(path: string): { content: string } | { error: string } {
    try {
      const p = join(path, '.mcp.json')
      return { content: existsSync(p) ? readFileSync(p, 'utf8') : '{\n  "mcpServers": {}\n}\n' }
    } catch (e: any) { return { error: e?.message ?? 'Failed to read .mcp.json' } }
  }

  /** Write the workspace's .mcp.json (validates JSON first). Restart to apply. */
  writeMcp(path: string, content: string): { ok: true } | { error: string } {
    if (this.isMoving(path)) return { error: AgentManager.MOVING_ERR }
    try { JSON.parse(content) } catch (e: any) { return { error: 'Invalid JSON: ' + (e?.message ?? '') } }
    try {
      writeFileSync(join(path, '.mcp.json'), content, 'utf8')
      return { ok: true }
    } catch (e: any) { return { error: e?.message ?? 'Failed to write .mcp.json' } }
  }

  /**
   * Parse the workspace's effective MCP servers (.mcp.json — the CLI writes the
   * office A2A server and built-ins here alongside user entries) and probe each
   * for LIVE connectivity, so the app can show whether an agent's MCP wiring
   * actually works, not just what's configured:
   *   - remote (http/sse, has `url`): POST an MCP `initialize` handshake with the
   *     configured headers; a 200 = connected, anything else = unreachable.
   *   - stdio (has `command`): the runner is resolved from PATH = ready, else
   *     missing (the server would fail to spawn).
   * Never returns secrets — only names/kind/host-or-command/status.
   */
  async mcpStatus(path: string): Promise<{ servers: McpServerStatus[] } | { error: string }> {
    let cfg: { mcpServers?: Record<string, any> }
    try { cfg = { mcpServers: readWorkspaceMcpEntries(path) } }
    catch (e: any) { return { error: e?.message ?? 'Failed to read .mcp.json' } }

    const entries = Object.entries(cfg.mcpServers ?? {})
    const servers = await Promise.all(entries.map(async ([name, e]: [string, any]): Promise<McpServerStatus> => {
      const remote = typeof e?.url === 'string' && e.url.length > 0
      const enabled = e?.enabled !== false
      const builtin = e?._meta?.kind === 'builtin'
      let detail = ''
      if (remote) { try { detail = new URL(e.url).host } catch { detail = '' } }
      else if (e?.command) { detail = [e.command, ...(e.args ?? [])].join(' ') }

      if (!enabled) return { name, kind: remote ? 'remote' : 'stdio', detail, builtin, enabled, status: 'disabled' }
      if (remote) {
        const r = await probeRemoteMcp(e.url, e.headers ?? {})
        return { name, kind: 'remote', detail, builtin, enabled, status: r.ok ? 'connected' : 'unreachable', latencyMs: r.latencyMs, error: r.error }
      }
      const ok = e?.command ? runnerOnPath(e.command) : false
      return { name, kind: 'stdio', detail, builtin, enabled, status: ok ? 'ready' : 'missing', error: ok ? undefined : `runner '${e?.command ?? '?'}' not on PATH` }
    }))
    servers.sort((a, b) => a.name.localeCompare(b.name))
    return { servers }
  }

  /**
   * List the tools a single configured MCP server ADVERTISES — the live
   * `tools/list` surface, so the app can show what an agent can actually call.
   * Reads `<path>/.mcp.json`, finds `mcpServers[name]`, then:
   *   - remote (has `url`): MCP initialize handshake + tools/list over HTTP/SSE.
   *   - stdio (has `command`): spawn the runner with the agent env and speak
   *     newline-delimited JSON-RPC (initialize → initialized → tools/list).
   * A disabled server is never spawned/probed. Never returns secrets — only each
   * tool's name + optional description. Failures surface as `{ error }`.
   */
  async mcpTools(path: string, name: string): Promise<McpToolsResult> {
    let cfg: { mcpServers?: Record<string, any> }
    try { cfg = { mcpServers: readWorkspaceMcpEntries(path) } }
    catch (e: any) { return { error: e?.message ?? 'Failed to read .mcp.json' } }

    const e = cfg.mcpServers?.[name]
    if (!e) return { error: `Server "${name}" not found in .mcp.json` }
    if (e?.enabled === false) return { error: 'Server is disabled.' }

    const remote = typeof e?.url === 'string' && e.url.length > 0
    if (remote) return remoteMcpTools(e.url, e.headers ?? {})
    if (!e?.command) return { error: `Server "${name}" has no command or url` }
    return stdioMcpTools(e.command, Array.isArray(e.args) ? e.args : [], e.env ?? {})
  }

  // --- CLI passthrough (init/config/connect/export/import/status) ----------
  /** `timeoutMs`: kill the CLI and answer with code 124 (EXIT_TIMED_OUT) when it takes longer. */
  runCli(args: string[], cwd?: string, timeoutMs?: number): Promise<{ stdout: string; stderr: string; code: number }> {
    const cliJs = resolveCliJs()
    if (!cliJs) return Promise.resolve({ stdout: '', stderr: 'autodev CLI not found', code: 1 })
    const { cmd, baseEnv, error: nodeError } = nodeRunner()
    if (nodeError || !cmd) return Promise.resolve({ stdout: '', stderr: nodeError || 'AutoDev needs Node.js 22.12 or newer to run its CLI.', code: 1 })
    return execFileTimed(cmd, [cliJs, ...args], { cwd, env: baseEnv, maxBuffer: 8 * 1024 * 1024, timeoutMs })
  }

  /**
   * Detect installed creative apps (Blender, GIMP) that can be wired as MCP
   * servers, via the bundled CLI's `autodev mcp detect --json`. The CLI is the
   * single source of truth for what's detectable, its server config, its
   * prerequisites and post-setup steps — the app never hand-rolls this. Returns
   * the parsed `{ apps: [...] }` object, or an `{ error }` shape the UI can show.
   */
  async mcpDetect(path: string): Promise<{ apps: McpDetectApp[] } | { error: string }> {
    const r = await this.runCli(['mcp', 'detect', path, '--json'], path)
    if (r.code !== 0) {
      return { error: (r.stderr || r.stdout || 'mcp detect failed').trim() }
    }
    try {
      const parsed = JSON.parse(r.stdout)
      const apps = Array.isArray(parsed?.apps) ? (parsed.apps as McpDetectApp[]) : []
      return { apps }
    } catch (e: any) {
      return { error: `Could not parse mcp detect output: ${e?.message ?? 'invalid JSON'}` }
    }
  }

  /**
   * Enable a detected creative app as an MCP server THROUGH the CLI — never via
   * writeMcp. `autodev mcp detect --enable <app>` writes the server into
   * .mcp.json AND propagates it to every provider (syncProjectMcpServers), which
   * a raw writeFileSync into .mcp.json would skip. For gimp an optional
   * `gimpClient` path is passed through as `--gimp-client`. On success returns the
   * CLI stdout (the post-setup guidance); on failure an `{ ok:false, error }`.
   */
  async mcpEnableApp(opts: { path: string; app: string; gimpClient?: string }): Promise<
    { ok: true; stdout: string } | { ok: false; error: string }
  > {
    const { path, app, gimpClient } = opts
    const args = ['mcp', 'detect', path, '--enable', app]
    if (app === 'gimp' && gimpClient) args.push('--gimp-client', gimpClient)
    const r = await this.runCli(args, path)
    if (r.code !== 0) {
      return { ok: false, error: (r.stderr || r.stdout || `Failed to enable ${app}`).trim() }
    }
    return { ok: true, stdout: (r.stdout || '').trim() }
  }

  // --- MCP catalog / list / apply (the layered MCP-management seam) ----------
  // Every mutation below routes through `autodev mcp <op>` (add/remove/enable/
  // disable), which propagates the change to every provider AND tags `_meta` —
  // the CLI is the single source of truth. This is deliberately NOT writeMcp
  // (that raw writeFileSync skips provider-sync + `_meta` + guards).

  /**
   * The pickable MCP catalog (`autodev mcp catalog --json`) — the single source
   * of truth for the app's default/bulk/per-agent pickers. Returns the parsed
   * `{ servers: [...] }`; on failure the caller can fall back to the generated
   * mcp-catalog.json shipped beside the bundled CLI (see main `mcp:catalog`).
   */
  async mcpCatalog(): Promise<{ servers: McpCatalogServer[] } | { error: string }> {
    const r = await this.runCli(['mcp', 'catalog', '--json'])
    if (r.code !== 0) return { error: (r.stderr || r.stdout || 'mcp catalog failed').trim() }
    try {
      const parsed = JSON.parse(r.stdout)
      const servers = Array.isArray(parsed?.servers) ? (parsed.servers as McpCatalogServer[]) : []
      return { servers }
    } catch (e: any) {
      return { error: `Could not parse mcp catalog output: ${e?.message ?? 'invalid JSON'}` }
    }
  }

  /** The workspace's effective MCP entries (`autodev mcp list --json`). */
  async mcpList(path: string): Promise<{ servers: McpListEntry[] } | { error: string }> {
    const r = await this.runCli(['mcp', 'list', path, '--json'], path)
    if (r.code !== 0) return { error: (r.stderr || r.stdout || 'mcp list failed').trim() }
    try {
      const parsed = JSON.parse(r.stdout)
      return { servers: Array.isArray(parsed) ? (parsed as McpListEntry[]) : [] }
    } catch (e: any) {
      return { error: `Could not parse mcp list output: ${e?.message ?? 'invalid JSON'}` }
    }
  }

  /**
   * Add a server whose spec carries a secret (remote headers, stdio env, or a
   * token in the url/args). The secret is not placed on the CLI command line.
   */
  private async applyMcpAddOffArgv(path: string, name: string, server: McpJsonEntry): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
    const cliJs = resolveCliJs()
    if (!cliJs) return { ok: false, error: 'autodev CLI not found' }
    const { cmd, baseEnv, error: nodeError } = nodeRunner()
    if (nodeError || !cmd) return { ok: false, error: nodeError || 'AutoDev needs Node.js 22.12 or newer to run its CLI.' }
    const secrets = collectSecrets(server)
    const applied = await runSecretMcpAdd({ cmd, baseEnv, cliJs, workspace: path, name, server })
    if (!applied.ok) return { ok: false, error: scrubSecrets(applied.error, secrets) }
    return { ok: true, stdout: applied.stdout }
  }

  /**
   * Apply one MCP mutation to a workspace THROUGH the CLI. `add` builds the argv
   * from a server spec (stdio via --command/--arg, remote via --url/--sse).
   * Header and env values are never argv — they ride in a 0600 temp file the
   * CLI saver reads (see mcpSecretApply). enable/disable/remove are name-only.
   * Dash-prefixed --arg values use the `--arg=value` single-token form (execFile
   * passes argv with no shell, so `--arg -y` would be mis-parsed as an option).
   * Error text is scrubbed before it can reach the renderer.
   */
  async mcpApply(opts: {
    path: string
    op: 'add' | 'remove' | 'enable' | 'disable'
    name: string
    server?: McpJsonEntry
  }): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
    const { path, op, name, server } = opts
    if (!path) return { ok: false, error: 'No workspace path' }
    if (!name) return { ok: false, error: 'No server name' }
    const secrets = collectSecrets(server)
    let args: string[]
    if (op === 'add') {
      const s = server ?? {}
      const url = typeof s.url === 'string' ? s.url.trim() : ''
      if (!url && !s.command) return { ok: false, error: `Server "${name}" has no command or url` }
      if (serverCarriesSecrets(s)) return this.applyMcpAddOffArgv(path, name, s)
      args = ['mcp', 'add', name, path]
      if (url) {
        args.push('--url', url)
        if (s.type === 'sse') args.push('--sse')
      } else {
        args.push('--command', s.command as string)
        for (const a of s.args ?? []) args.push(`--arg=${a}`)
      }
    } else if (op === 'remove') {
      args = ['mcp', 'remove', name, path]
    } else {
      args = ['mcp', op, name, path]
    }
    const r = await this.runCli(args, path)
    if (r.code !== 0) return { ok: false, error: scrubSecrets((r.stderr || r.stdout || `mcp ${op} failed`).trim(), secrets) }
    return { ok: true, stdout: scrubSecrets((r.stdout || '').trim(), secrets) }
  }

  // --- Per-agent trace export (TraceX) -------------------------------------
  // Provider-aware: grok agents export their NATIVE session trace via
  // `grok trace --local` (a self-contained .tar.gz), because grok owns its own
  // on-disk session store outside the autodev workspace. Every other provider
  // reuses the existing CLI `export` (agent backup zip) — that backup already
  // bundles the provider's captured session trace, so there's no second path to
  // maintain. copilot-sdk has no resumable on-disk trace (in-memory only), so we
  // still produce the backup but flag that its trace won't be in there.
  async exportTrace(path: string, output: string): Promise<{ ok: true; output: string; note?: string } | { error: string }> {
    const info = this.workspaceInfo(path)
    if (!info.exists) return { error: 'Not an AutoDev workspace (no .autodev/settings.json).' }
    // Claim the granted path before any tool opens it. A symlink already
    // planted there is refused; a missing path becomes a regular file so the
    // tool does not follow a link created after the IPC check.
    const claim = claimTraceOutput(output)
    if ('error' in claim) return claim
    const provider = info.provider || ''
    if (provider.startsWith('grok')) return this._exportGrokTrace(path, provider, output)
    // Non-grok: reuse the backup export — it captures the session trace.
    // Same as grok: the CLI writes a private file, then rename puts it at the
    // path the user chose. The CLI never opens that path, so a symlink planted
    // after the claim is replaced instead of followed.
    let scratch: string
    try { scratch = mkdtempSync(join(tmpdir(), 'autodev-export-')) } catch {
      return { error: 'Backup export failed' }
    }
    const staged = join(scratch, basename(resolve(output)) || 'trace.zip')
    let result: { ok: true; output: string } | { error: string } = { error: 'Backup export failed' }
    try {
      const r = await this.runCli(['export', path, '--output', staged])
      if (r.code !== 0) result = { error: r.stderr || 'Backup export failed' }
      else {
        const committed = committedTraceFile(staged)
        if ('error' in committed) result = committed
        else {
          try {
            installTraceFile(staged, output)
            result = { ok: true, output }
          } catch {
            result = { error: 'Backup export failed' }
          }
        }
      }
    } finally {
      try { rmSync(scratch, { recursive: true, force: true }) } catch { /* best effort */ }
    }
    if ('error' in result) return result
    const note = provider === 'copilot-sdk'
      ? 'copilot-sdk traces are in-memory only — backup captures workspace state but no resumable on-disk trace.'
      : undefined
    return { ok: true, output, note }
  }

  /** Locate the grok binary: PATH first, then $GROK_HOME/bin/grok (default ~/.grok). */
  private _grokBinary(): string | null {
    if (runnerOnPath('grok')) return 'grok'
    const bin = join(this._grokHome(), 'bin', 'grok')
    return existsSync(bin) ? bin : null
  }

  private _grokHome(): string {
    return process.env['GROK_HOME'] || join(process.env['HOME'] || homedir(), '.grok')
  }

  /**
   * Resolve the grok SESSION_ID for a workspace. grok-tui persists it to
   * `.autodev/session-state.json`; grok-cli is stateless (fresh session per run),
   * so we fall back to grok's own session store:
   *   $GROK_HOME/sessions/<encodeURIComponent(cwd)>/<uuid>/  — newest wins.
   * Returns null if the agent has never produced a grok session.
   */
  private _resolveGrokSessionId(path: string, provider: string): string | null {
    const st = this._readJson(join(path, '.autodev', 'session-state.json')) || {}
    const fromState = st['grok-tui'] || st['grok-cli'] || st['grok-acp'] || st[provider]
    if (typeof fromState === 'string' && fromState.trim()) return fromState.trim()
    // Grok keys its session dir by the URL-encoded workspace cwd (raw + realpath).
    const roots = new Set<string>([path])
    try { roots.add(realpathSync(path)) } catch { /* ignore */ }
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    let best: { id: string; mtime: number } | null = null
    for (const r of roots) {
      const dir = join(this._grokHome(), 'sessions', encodeURIComponent(r))
      if (!existsSync(dir)) continue
      try {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (!e.isDirectory() || !isUuid.test(e.name)) continue
          let m = 0
          try { m = statSync(join(dir, e.name)).mtimeMs } catch { /* ignore */ }
          if (!best || m > best.mtime) best = { id: e.name, mtime: m }
        }
      } catch { /* ignore */ }
    }
    return best?.id ?? null
  }

  private _exportGrokTrace(path: string, provider: string, output: string): Promise<{ ok: true; output: string; note?: string } | { error: string }> {
    return new Promise((resolve) => {
      const bin = this._grokBinary()
      if (!bin) return resolve({ error: 'grok CLI not found (looked on PATH and $GROK_HOME/bin/grok).' })
      const sid = this._resolveGrokSessionId(path, provider)
      if (!sid) return resolve({ error: 'No grok session for this workspace yet — start the agent once to create a grok session before exporting its trace.' })
      // grok writes in a private directory. It sometimes appends `.tar.gz`
      // (or strips `.zip` and appends it) beside that staged file. The file
      // the user chose is updated by rename, which replaces a symlink
      // instead of writing through it.
      const out = output
      let scratch: string
      try { scratch = mkdtempSync(join(tmpdir(), 'autodev-trace-')) } catch {
        return resolve({ error: 'grok trace file could not be verified.' })
      }
      const staged = join(scratch, basename(out) || 'trace.zip')
      const preexisting = existingGrokTraceSiblings(staged)
      const cleanup = (): void => { try { rmSync(scratch, { recursive: true, force: true }) } catch { /* best effort */ } }
      execFile(bin, ['trace', '--local', '--json', '-o', staged, sid], { cwd: path, env: agentShellEnv(process.env), maxBuffer: 8 * 1024 * 1024 }, (err, _stdout, stderr) => {
        if (err) { cleanup(); return resolve({ error: (stderr || (err as Error).message || 'grok trace failed').toString().trim() }) }
        const done = finishGrokTraceFile(staged, preexisting)
        if ('error' in done) { cleanup(); return resolve(done) }
        try { installTraceFile(staged, out) } catch {
          cleanup()
          return resolve({ error: 'grok trace file could not be verified.' })
        }
        cleanup()
        resolve({ ok: true, output: out })
      })
    })
  }

  // --- live updates --------------------------------------------------------
  private _watch(path: string): void {
    if (this._watchers.has(path)) return
    try {
      const dir = join(path, '.autodev')
      if (!existsSync(dir)) return
      let timer: NodeJS.Timeout | null = null
      const w = watch(dir, { persistent: false }, (_ev, filename) => {
        // Lock-file heartbeats (hook-forwarder.lock / ws-presence.lock, ~every
        // 25 s per loop) never change AgentState — skip the full sync readState
        // + IPC they used to trigger.
        if (isWatchNoise(filename)) return
        if (timer) return
        timer = setTimeout(() => { timer = null; this.emit('agentUpdated', this.readState(path)) }, 300)
      })
      this._watchers.set(path, w)
    } catch { /* ignore */ }
  }

  private _unwatch(path: string): void {
    const w = this._watchers.get(path)
    if (w) { try { w.close() } catch { /* ignore */ } this._watchers.delete(path) }
    this._extTail.delete(path); this._outSnap.delete(path)
    this._todo.forget(this.todoFile(path))
    this._extStopping.delete(path)
  }

  /** How many agent loops are running right now (for the quit-guard + tray). */
  runningCount(): number { return this._procs.size }

  disposeAll(): void {
    // Once only. before-quit can fire twice: a quit held for an update install
    // (autoUpdate.ts), a quit cancelled and retried. A second pass would re-spawn
    // the leader reapers and send external loops a second SIGINT, and the CLI
    // force-exits on a second SIGINT >500 ms after the first, skipping its
    // graceful teardown (office offline notice, persistent sessions).
    if (this._disposing) return
    // App is quitting: stop any pending auto-restart from resurrecting a loop.
    this._disposing = true
    for (const t of this._retryTimers.values()) { try { clearTimeout(t) } catch { /* ignore */ } }
    this._retryTimers.clear()
    // ALWAYS-OPEN no-leak on QUIT: reap every grok agent's detached leader+keepalive
    // by pid via `autodev leader-stop`. SIGKILLing our loop child (below) leaves the
    // DETACHED leader/keepalive alive (they reparent to init), so without this they
    // would outlive the app — a leak. The reaper is spawned DETACHED so it runs to
    // completion after the app exits. A no-op for a grok workspace that never spawned
    // a leader (no leader.json), so it is safe to fire for all of them.
    for (const p of this._paths) {
      try { this._reapLeader(p, { detached: true }) } catch { /* best-effort */ }
    }
    // Kill the loops WE spawned…
    for (const child of this._procs.values()) { try { child.kill('SIGKILL') } catch { /* ignore */ } }
    // …and any EXTERNAL `autodev start` loops for our registered workspaces —
    // survivors of a previous app session (e.g. a crash before AUTODEV_EXIT_WITH_
    // PARENT fired, or a terminal-started loop) that this session shows as running
    // but never owned. If left alive they outlive the app and, on the next launch,
    // bind the same office slug and evict the fresh loop every ~5s. SIGINT lets the
    // loop shut its provider down gracefully; it runs independently of our exit.
    for (const p of this._paths) {
      if (this._procs.has(p)) continue
      for (const pid of this._externalPids(p, true)) {
        try { process.kill(pid, 'SIGINT') } catch { /* ignore */ }
      }
    }
    for (const w of this._watchers.values()) { try { w.close() } catch { /* ignore */ } }
    this._procs.clear()
    this._watchers.clear()
    this._extPidCache.clear()
    this._extTail.clear(); this._outSnap.clear()
    this._todo.forget()
    this._extStopping.clear()
  }
}
