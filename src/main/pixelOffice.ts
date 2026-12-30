import { steerAnswerOf, type SteerAnswer } from '../shared/steerAnswer'
import type { DirectPtyLaunch } from '../shared/ptyLaunch'
import { SIGNED_OUT_MID_SEND } from '../shared/officeSession'
import { SSO_BROWSER_SIGN_IN, isSsoRenewalBody, passwordLoginFailure, renewalOf, type SignInRenewal } from '../shared/ssoAuth'
import { toAutodevProvider, resolveSpawnProvider, resolveOperateProvider } from './runnerDefaults'
import { app, safeStorage, ipcMain } from 'electron'
import { join, resolve, sep } from 'path'
import { homedir } from 'os'
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, chmodSync, unlinkSync, renameSync, rmSync, readdirSync, statSync, realpathSync } from 'fs'
import { Jar } from './cookieJar'
import { resolveCliJs, nodeRunner, ensureCliShim } from './cli'
import { HOOK_NODE_ENV, mcpBridgeLaunch, mcpCommandNode } from './hookRuntime'
import { resolveBinOnPath } from './spawnEnv'
import { isValidSessionId, safeSeg, safeMcpUrl, safeWsUrl, isSecureBaseUrl } from './officeSanitize'
import { officeAuthHeaders, type AccountGrant } from './oauthPkce'
import { revokeOAuthToken } from './oauthRevoke'
import { humanizeFetchError } from './netError'
import { machineHereOf, hostPlaceOf, officeSignInOf, machineSelf, type MachineHere, type HostPlace, type OfficeSignIn } from './machineIdentity'
// NOTE: appSettings imports DEFAULT_OFFICE_BASE from this module; the dependency
// is only ever used inside function bodies (never at module top level) on both
// sides, so the cycle resolves before either is called.
import { getOfficeBaseUrl, getCozempicAutoInit, getResetSessionEveryNTurns, getSkillSyncByDefault, getMcpSyncByDefault, getDefaultProvider, getAlwaysOpenSessions } from './appSettings'
import { markGrokFolderTrusted } from './grokTrust'
import { removeCozempicHooks } from './cozempicClean'
import { buildOperateCommand, buildLoopOperateLaunch, isLoopProvider, attachedOperateCommand } from './operateCommand'
import { loopLaunchEnv } from './loopLaunchEnv'
import { isOfficeAgentPresent } from './officePresence'
import { applyOwnSession, type OwnSessionInfo, type OwnSessionPresence, type ReportResult, type SessionReport } from './ownSessionPresence'
import { resolveAgentDir, resolveOfficeDir, ensureAgentDir, logoutPlan, rebasePath, validateAttachFolder, allConfiguredRoots, isDefaultWorkspaceRoot, getCustomWorkspaceRoot } from './workspaceRoot'
import { applyConnectConsent, clearPendingTurnOff, refuse, retryTurnOff, setConsent, turnOff, turnOn, wakeDecision, wakeHere, wakeLocal, type WakeDeps, type WakeLocal } from './sessionWake'
import { characterFolderFor, sessionOperateRefusal, recordConnectionSwitch, recordKeyStored, attachedOwnerOf, ensureGitExclude, gitIgnoreModeFor, recordCharacterConnection, isProtectedFolder, listAttached, folderKey, characterFoldersState, CORRUPT_MAP_ERROR, deleteBlockedReason, ensureAutodevExcluded, autodevGitStatus, isSessionOperated, setCharacterFolder, clearCharacterFolder, runsAttached, type CharacterFolderEntry } from './characterFolders'
import { forgetMcpDoctor } from './mcpDoctor'
import { upsertMcpServer, ensureCharacterConnection, releaseOfficeConnection, keyHash, editableUnlessTracked, keyedServerIn, isReusedConnection, keylessOfficeEntry, officeLauncher, migrateOfficeEntries, ourHttpOfficeServer, isOperateEntryFor, parseMcpText, serversOf } from './mcpJsonEdit'
import { cliKnowsWake, tryOfficeBridge } from './cliShim'
import { connectionState, switchNamedHttpToOperate, switchToHttp, switchToOperate, type ConnectionState, type SwitchDeps, type SwitchResult } from './officeConnectionSwitch'
import { DELIVERY_COPY } from '../shared/deliveryCopy'
import { readLogoutPending, writeLogoutPending, clearLogoutPending } from './logoutPending'
import { normalizeEnsureLeader, ensureLeaderError, normalizeGenerateLeader, setLeaderRequest, normalizeSetLeader, setLeaderError, type EnsureLeaderResult, type EnsureLeaderOutcome, type SetLeaderResult } from './officeLeader'
import { LeaderGuard, leaderIdOf, pinLeaderRows } from '../shared/leaderGuard'
import { officeAgentProviderWait, type ProviderWait } from '../shared/providerOutage'
import { isCloudOfficeRow, isCloudRefusal, CLOUD_SKIP_REASON } from '../shared/cloudAgent'
import { normalizeCloudOptions, type CloudTeammateOptions, type CloudPayload } from '../shared/cloudTeammate'
import { normalizeCloudAgentsAccount, type CloudAgentsAccount, type CloudAgentsFetch, type CloudAgentsPrefs, type CloudAgentsSave } from '../shared/cloudAgentsAccount'
import { LookupCache, EventsDelta, HeadLru, mapPool, sweepRosters, mergeNewestWindow, nextWindowSize, fetchRoomMessages } from './officeEventsCache'
import { CookiePersister, removeStaleTemps, type TokenSnapshot } from './tokenPersist'
import { postMultipart } from './startHttp'
import { electronUploadEnv, handleStartUpload, postStartLaunch, type StartExchange } from './startIpc'
import { defaultLimits, interpretStartBody, isPreflight, startPathAllowed, unwrapData, type StartExchangeResult, type UploadLimits } from '../shared/startFlow'

/**
 * Does `.autodev/settings.json` in `dir` already hold an office key (`autodev connect`
 * writes `serverApiKey` there)? Read-only. A missing or unreadable file is not a key.
 * Connect & resume and the folder dialog both use this — neither may replace that key.
 */
export function folderHasOfficeKey(dir: string): boolean {
  try {
    const s = JSON.parse(readFileSync(join(dir, '.autodev', 'settings.json'), 'utf8')) as Record<string, unknown>
    return !!s && typeof s === 'object' && !Array.isArray(s) && typeof s.serverApiKey === 'string' && s.serverApiKey.length > 0
  } catch { return false }
}

/** Shown when a folder already belongs to a character. Says how to disconnect it first. */
export const BOUND_FOLDER_ERROR =
  'This folder is already connected to another character (its .autodev/settings.json holds that character’s key), so its sessions already act as it. Disconnect it first — in that character’s settings, set the folder back to the default — then connect this folder as a new character.'

/**
 * The folder dialog: a folder that already holds an office key is refused, unless
 * it is already this character’s folder (re-saving their own settings must keep
 * working). Null means go ahead. A new character has no id yet, so any key is foreign.
 */
export function boundFolderRefusal(dir: string, self?: { officeSlug: string; agentId: string }): string | null {
  if (!folderHasOfficeKey(dir)) return null
  const id = String(self?.agentId ?? '').trim()
  if (id) {
    const own = attachedOwnerOf(dir)
    if (own && own.officeSlug === String(self?.officeSlug ?? '').trim().toLowerCase() && own.agentId === id) return null
  }
  return BOUND_FOLDER_ERROR
}

/** Concise main-process tracing for the pixel-office flow. Always on (low
 *  volume) so the "can't see my agents" path is diagnosable from app logs. */
function dbg(...a: unknown[]): void {
  console.log('[pixel-office]', ...a)
}

/** A distinct marker so callers/renderer can tell a dead network from an HTTP
 *  4xx/5xx or an auth failure. */
const TIMEOUT_MSG = 'Network timeout — check your connection'

/** `/api/auth/me` was 5xx, 429, or unreachable during re-auth. The saved token stays. */
const AUTH_RETRY_MSG = 'Could not verify the sign-in — try again.'

/**
 * fetch with a hard timeout (Node/undici's default body timeout is ~300s, so a
 * connected-then-stalled request would otherwise hang ~5 min and leave the UI on
 * a spinner that never resolves). Aborts after `ms` and maps the abort to a
 * distinct, user-legible message.
 */
async function fetchT(url: string, init: RequestInit = {}, ms = 12_000): Promise<Response> {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), ms)
  try {
    return await fetch(url, { ...init, signal: ctrl.signal })
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw new Error(TIMEOUT_MSG)
    throw humanizeFetchError(e, url)
  } finally {
    clearTimeout(t)
  }
}

/** As fetchT, but retries an idempotent GET with exponential backoff on network
 *  failure/timeout (never on an HTTP status — a 4xx/5xx is a real answer). */
async function fetchRetry(url: string, init: RequestInit = {}, ms = 12_000, tries = 3): Promise<Response> {
  let last: unknown
  for (let i = 0; i < tries; i++) {
    try { return await fetchT(url, init, ms) } catch (e) {
      last = e
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 300 * 2 ** i))
    }
  }
  throw last
}

/**
 * Connects to a remote pixel-office (Laravel, session auth) so the app can list
 * the user's office agents and OPERATE any of them: it fetches the agent's
 * office-MCP credentials and drops a `.mcp.json` into a scratch workspace, so a
 * spawned `claude` session drives that character live (via the mcp-operate
 * bridge).
 *
 * Auth: the login flow yields durable cookies — pixel-office logs in with
 * `Auth::attempt(…, remember: true)`, so the response carries a long-lived
 * `remember_web` token cookie. We persist the cookie jar (the "remote token")
 * rather than the password, and re-verify it on launch via /api/auth/me. When
 * it's expired the user just logs in again.
 */

/** Why a loop wasn't started in a folder whose conversation the user has (or may have) open. */
export const LOOP_WOULD_JOIN = 'Not started: your own session has, or may have, the conversation open that this agent would continue. Two copies at once lose messages. Close that session first.'

/** How old the view of the user's own sessions may be when a roster is read. */
const OWN_SESSION_FRESH_MS = 3000

export interface OfficeWake { state: 'off' | 'on' | 'stopped' | 'blocked'; listening: boolean; heldUntil?: string }
function wakeOf(w: unknown): OfficeWake | undefined {
  const x = w as { state?: unknown; listening?: unknown; heldUntil?: unknown } | null | undefined
  if (!x || typeof x !== 'object' || !['off', 'on', 'stopped', 'blocked'].includes(String(x.state))) return undefined
  const held = typeof x.heldUntil === 'string' && !Number.isNaN(Date.parse(x.heldUntil)) ? { heldUntil: x.heldUntil } : {}
  return { state: x.state as OfficeWake['state'], listening: x.listening === true, ...held }
}

export interface OfficeAgent {
  office: string; officeSlug: string; id: string; name: string; slug: string; status?: string; online: boolean
  /** Agent's configured provider family or -cli/-tui/-sdk variant (Agent::toApiArray 'provider'). */
  provider?: string
  /** Friendly model label if the office knows one yet (Agent::toApiArray 'model'). */
  model?: string
  /** The pixel-art sprite index (0..6) this character is drawn with in the office
   *  (Agent::toApiArray 'avatarIndex'). Maps to /assets/characters/char_<idx>.png. */
  avatarIndex?: number
  /** The character's chosen identity color (Agent::toApiArray 'color'), e.g. '#00d4ff'. */
  color?: string
  /** The character's chosen emoji face (Agent::toApiArray 'emoji'). */
  emoji?: string
  /** A ready-to-render `data:image/png;base64,…` of this character's pixel-art
   *  sprite sheet, fetched + cached main-side (the renderer CSP forbids remote
   *  images, so we inline it). Undefined when the sprite couldn't be fetched. */
  avatarUrl?: string
  /** True when this character is the office's team leader (rows carry `isLeader`). */
  isLeader?: boolean
  /** Runs on its own cloud VM (shared/cloudAgent isCloudOfficeRow): never started here. */
  cloud?: boolean
  /** The character's role in the team (agents.role, e.g. "Backend engineer"). */
  role?: string
  /** What happens to a message for it, as the office says (Agent::reach): a loop takes it,
   *  its own session is woken, that session sees it at its next check, or it is offline.
   *  Absent from offices that don't say. */
  reach?: 'loop' | 'wake' | 'check' | 'offline'
  /** May office messages start turns in its session, as the office sees it (Agent::wakeState)?
   *  Absent from offices without it: then the app shows no switch. */
  wake?: OfficeWake
  /** Set for a character run by the user's OWN session on this computer (attached
   *  folder): `online` / `status` then come from that session, not from the office.
   *  Also set (setUp: false) while the user's session runs in a character's default
   *  folder, where starting an agent would be a second one. */
  ownSession?: OwnSessionInfo
  /** Set when the office says this character last ran on THIS computer (salted
   *  machine hash match, see machineIdentity.ts); `sameUser` false = another OS account. */
  machineHere?: MachineHere
  /** Which computer it runs on per the office's host report; absent = cannot tell. */
  hostPlace?: HostPlace
  /** The office says it waits for a provider sign-in (attention 'needs-auth' / signIn). */
  signIn?: OfficeSignIn
  /** The office says this character is waiting out a provider outage (e.g. Grok
   *  down) — mapped from the raw row by shared/providerOutage officeAgentProviderWait. */
  providerWait?: ProviderWait
}

/** One row of an agent's in-office conversation, normalized from the office
 *  message feed AND the agent's narration hook events into a single chat shape. */
export interface OfficeMessage {
  id: string
  /** Who the bubble is attributed to (drives left/right + accent). */
  role: 'user' | 'assistant' | 'a2a' | 'system'
  /** Small caption above the bubble ('You', the agent name, '⚡ Steer', …). */
  author: string
  text: string
  /** The source message type / hook eventType, for finer styling. */
  kind: string
  /** Epoch ms — the feed is sorted ascending (newest at the bottom). */
  at: number
  /** Epoch ms the receiver confirmed the message (a steer / A2A row); absent until then. */
  deliveredAt?: number
}
/** One compact row of an office character's SERVER-SIDE hook_events stream — the
 *  authoritative activity feed the pixel-office web "Events" tab renders (tool
 *  calls, narration, status, task start/complete). Read-only; newest-first. */
export interface OfficeEvent {
  id: string
  /** Epoch ms (parsed from the row's ISO `createdAt`). */
  at: number
  /** The normalized event name, e.g. 'tool_start' | 'tool_end' | 'notification'
   *  | 'agent_message' | 'task_start' | 'task_complete'. */
  evt: string
  /** The tool this event is about, when any (e.g. 'Bash', 'Edit'). */
  tool?: string
  /** A short human summary line — prose message when present, else a tool/status label. */
  text: string
  /** Tool-call input/args, when the row carries them (for the expandable detail). */
  toolInput?: unknown
  /** Tool-call output/result, when the row carries it (for the expandable detail). */
  toolOutput?: unknown
  /** The full raw hook row (already secret-redacted server-side) for the raw-JSON
   *  toggle in the expandable event detail. */
  raw?: Record<string, unknown>
}

/** Accept {data:[...]}, {data:{agents:[...]}}, {agents:[...]} or a bare array. */
function rosterArray(ags: any): any[] {
  return Array.isArray(ags?.data) ? ags.data
    : Array.isArray(ags?.data?.agents) ? ags.data.agents
    : Array.isArray(ags?.agents) ? ags.agents
    : Array.isArray(ags) ? ags : []
}

/**
 * Pull the expandable DETAIL (tool args/input, tool output, and the full raw hook
 * row) out of a `/api/hooks/events` row, so the events panel can reveal a tool
 * call's specifics + raw JSON on click. Server field names vary by provider/hook
 * version, so we probe the common aliases. The feed is already secret-redacted on
 * ingest (pixel-office SecretRedactor + CLI redaction), so the raw row is safe to
 * surface.
 */
function hookRowDetail(ev: any): { toolInput?: unknown; toolOutput?: unknown; raw: Record<string, unknown> } {
  // Returns the FIRST present key AND its name, so `raw` can drop exactly that field.
  const pick = (...keys: string[]): [unknown, string | null] => {
    for (const k of keys) {
      const v = ev?.[k]
      if (v !== undefined && v !== null && v !== '') return [v, k]
    }
    return [undefined, null]
  }
  const [toolInput, inKey] = pick('toolInput', 'tool_input', 'input', 'args', 'arguments', 'params', 'parameters')
  const [toolOutput, outKey] = pick('toolResponse', 'tool_response', 'toolOutput', 'tool_output', 'output', 'result', 'response')
  // SIZE-BOUNDED copies (0.3.129 CPU/memory fix): the renderer polls 200 of these every
  // 4s and used to receive each tool payload up to 3× (input, output, and again inside
  // the whole raw row), uncapped. Cap each value and the raw copy; the lifted fields
  // are replaced by a marker in raw instead of being duplicated.
  const raw: Record<string, unknown> = {}
  if (ev && typeof ev === 'object') {
    let budget = HOOK_RAW_MAX
    for (const [k, v] of Object.entries(ev as Record<string, unknown>)) {
      if (k === inKey || k === outKey) { raw[k] = '[shown above]'; continue }
      const c = capHookValue(v, Math.min(HOOK_DETAIL_MAX, Math.max(200, budget)))
      raw[k] = c
      budget -= typeof c === 'string' ? c.length : safeLen(c)
      if (budget <= 0) { raw['…'] = '[raw event truncated]'; break }
    }
  }
  return { toolInput: capHookValue(toolInput), toolOutput: capHookValue(toolOutput), raw }
}

/** Per-value / whole-raw ceilings (chars) for hook-event detail sent to the renderer. */
const HOOK_DETAIL_MAX = 8000
const HOOK_RAW_MAX = 16000
function safeLen(v: unknown): number {
  try { return (JSON.stringify(v) ?? '').length } catch { return 0 }
}
/** Small values pass through; oversized ones become a truncated string with a marker. */
function capHookValue(v: unknown, max = HOOK_DETAIL_MAX): unknown {
  if (v == null || (typeof v !== 'string' && typeof v !== 'object')) return v
  let s: string
  if (typeof v === 'string') s = v
  else { try { s = JSON.stringify(v) ?? '' } catch { return '[unserializable]' } }
  return s.length > max ? `${s.slice(0, max)}\n… [truncated ${(s.length - max).toLocaleString()} chars]` : v
}

/** One usage/limit window for a provider credential, flattened from the
 *  deployer's cached `meta.usage.windows` (see KeyUsage). The renderer draws each
 *  as a progress bar. */
export interface KeyUsageLimit {
  /** Human window label, e.g. 'Session (5h)', 'Weekly', 'Credit'. */
  label: string
  /** Amount consumed (openrouter dollars); absent for %-only Claude windows. */
  used?: number
  /** The window's cap; absent when the provider reports only a percentage / is unlimited. */
  limit?: number
  /** ISO8601 when this window resets, when the provider reports one. */
  resetAt?: string | null
  /** 0-100 utilization the deployer already computed (higher = closer to the cap). */
  pct?: number
  /** Bar severity hint from the deployer ('normal'|'warning'|'critical'). */
  severity?: string
}

/** Per-account provider key usage, normalized from the connected pixel-office's
 *  deployer credential vault. One entry per credential that exposes a reading. */
export interface KeyUsage {
  /** Provider family ('claude'|'openrouter'|'copilot'|…). */
  provider: string
  /** The credential's display label from the vault. */
  label?: string
  /** The raw secret kind ('claude_token'|'openrouter'|…). */
  kind?: string
  /** One row per usage/limit window. */
  limits: KeyUsageLimit[]
  /** ISO8601 credential expiry (secret.valid_until), when known. */
  expiresAt?: string | null
  /** A soft error the deployer attached ('reauth_required'|'rate_limited'); UI degrades. */
  error?: string | null
  /** True when the provider reports no spend cap (openrouter unlimited key). */
  unlimited?: boolean
}

interface Persisted {
  baseUrl: string
  email: string
  cookies: [string, string][]
  /** Personal API token from one-click OAuth (scope account). Bearer, not a cookie. */
  pat?: string
  userName?: string
  wsUrl?: string
}

export const DEFAULT_OFFICE_BASE = 'https://app.pixeloffice.org'

/** Shown when the OS keychain cannot seal a personal token, so it is not written to disk. */
export const PAT_MEMORY_ONLY_NOTICE = 'This computer has no secure keychain, so this sign-in stays in memory only. You will need to connect again the next time AutoDev starts.'

/**
 * Build the `.mcp.json` "pixel-office" stdio server entry. Prefer the CLI that
 * ships WITH the app (resolveCliJs → bundled/pinned vendor copy) run under the
 * same node the app uses for the agent loop, so a spawned `claude` session does
 * NOT fetch-and-run the latest `autodev-cli` from the public npm registry at
 * spawn time (supply-chain + offline + flaky-network hazard). Falls back to
 * `npx` only when no bundled CLI is found (strictly no worse than before).
 */
function officeMcpServer(key: string, url: string, fileBrowser = false): Record<string, unknown> {
  // The mcp-operate bridge exposes the Files/file-browser capability when passed
  // `--file-browser` (same flag the Create/Connect flows use), so every agent
  // wired with fileBrowser on gets the office's file-browser panel.
  const fb = fileBrowser ? ['--file-browser'] : []
  const cli = resolveCliJs()
  if (cli) {
    const { cmd, baseEnv, error: nodeError } = nodeRunner()
    if (nodeError) {
      // Do not point the office entry at a Node that would crash the CLI.
      return { type: 'stdio', command: 'node', args: ['-e', `console.error(${JSON.stringify(nodeError)}); process.exit(1)`] }
    }
    // A real node when the CLI runner is one. The app binary is never the
    // command on Windows; elsewhere it is used only with ELECTRON_RUN_AS_NODE
    // on this one process, not inherited from the app. An older hook node is
    // not used for the bridge: it cannot load the CLI.
    const electron = baseEnv.ELECTRON_RUN_AS_NODE === '1'
    const hookNode = typeof baseEnv[HOOK_NODE_ENV] === 'string' ? baseEnv[HOOK_NODE_ENV] : null
    const node = mcpCommandNode({
      platform: process.platform,
      execPath: process.execPath,
      runnerCmd: electron ? '' : cmd,
      electronRuntime: electron,
      hookNode
    })
    const launch = mcpBridgeLaunch({
      platform: process.platform,
      execPath: process.execPath,
      node,
      cliJs: cli,
      cliArgs: ['mcp-operate', '--key', key, '--url', url, ...fb]
    })
    return { type: 'stdio', command: launch.command, args: launch.args, env: launch.env }
  }
  return { type: 'stdio', ...officeLauncher(['mcp-operate', '--key', key, '--url', url, ...fb]) }
}

/** Office entries an older app wrote with the ~/.autodev/bin/autodev shim (or a bare
 *  `npx autodev-cli`) → `npx -y autodev-cli@latest`, same arguments. Never throws. */
export function migrateFolderEntries(dir: string): void {
  try {
    const r = migrateOfficeEntries(dir)
    if (r.migrated.length) { dbg('office entries →', 'autodev-cli@latest', 'in', dir, r.migrated.join(', ')); forgetMcpDoctor(dir) }
    for (const e of r.errors) dbg('office entry migration:', e)
  } catch (e) { dbg('office entry migration failed:', String((e as Error)?.message ?? e)) }
}

/**
 * A friendly provider name + install hint for the missing-CLI pre-check, keyed by
 * the interactive binary the Operate pane launches. Lets a missing provider read as
 * "Grok CLI not found on PATH — install it…" instead of a cryptic spawn error.
 */
const PROVIDER_BIN_INFO: Record<string, { label: string; install: string }> = {
  grok: { label: 'Grok CLI', install: 'install grok and make sure it is on your PATH' },
  claude: { label: 'Claude Code CLI', install: 'install `claude` (npm i -g @anthropic-ai/claude-code) and sign in' },
  opencode: { label: 'OpenCode CLI', install: 'install `opencode` and make sure it is on your PATH' },
  copilot: { label: 'GitHub Copilot CLI', install: 'install `copilot` and make sure it is on your PATH' }
}

/** Why `command` can't run here (its program isn't installed / on PATH), or null. */
export function missingProviderBin(command: string): string | null {
  const bin = command.trim().split(/\s+/)[0] || ''
  if (!bin || resolveBinOnPath(bin)) return null
  const info = PROVIDER_BIN_INFO[bin.toLowerCase()]
  const hint = info ? ` — ${info.install}, then try again` : ' — install it and make sure it is on your PATH, then try again'
  return `${info?.label ?? `${bin} CLI`} not found on PATH${hint}.`
}

/** Map an office agent's provider (family name OR a -cli/-tui/-sdk variant) to
 *  the interactive CLI command to launch in its wired scratch cwd. Exact variants
 *  first, then family-prefix fallbacks; default 'claude'. */
function providerCommand(provider?: string): string {
  const p = String(provider ?? '').toLowerCase()
  const exact: Record<string, string> = {
    'grok-tui': 'grok --always-approve',
    'claude-cli': 'claude',
    'opencode-cli': 'opencode',
    'copilot-cli': 'copilot'
  }
  if (exact[p]) return exact[p]
  if (p.startsWith('grok')) return 'grok --always-approve'
  if (p.startsWith('opencode')) return 'opencode'
  if (p.startsWith('copilot')) return 'copilot'
  if (p.startsWith('claude')) return 'claude'
  return 'claude' // default
}

/**
 * The 4 non-disableable core built-in MCP servers, mirroring the CLI's
 * `DEFAULT_MCP_SERVERS` (autodev-cli src/mcpManager.ts) exactly. grok reads
 * `.mcp.json` DIRECTLY (not the `.grok/config.toml` the loop fans servers into),
 * so an office scratch dir that carries only `pixel-office` leaves grok without
 * memory / sequential-thinking / playwright / computer-use — the reported bug.
 * Seeding them here gives grok all four immediately.
 */
const BUILTIN_MCP_SERVERS: Record<string, { command: string; args: string[] }> = {
  memory: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
  playwright: { command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
  'sequential-thinking': { command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking'] },
  'computer-use-mcp': { command: 'npx', args: ['-y', 'computer-use-mcp'] }
}

/** One built-in `.mcp.json` entry in the CLI's exact shape (command/args +
 *  alwaysLoad + `_meta.kind:'builtin'`) so an app write and a CLI sync don't
 *  fight — matches replaceProjectBuiltinMcp's output in autodev-cli. */
function builtinMcpEntry(name: string, spec: { command: string; args: string[] }): Record<string, unknown> {
  return { command: spec.command, args: spec.args, alwaysLoad: true, _meta: { managedBy: 'autoaidev', name, kind: 'builtin' } }
}

/** Add every core built-in that isn't already present to a `.mcp.json` mcpServers
 *  map. Add-only (idempotent): never clobbers a builtin the user/loop customized. */
function seedBuiltinMcp(mcpServers: Record<string, any>): void {
  for (const [name, spec] of Object.entries(BUILTIN_MCP_SERVERS)) {
    if (!mcpServers[name]) mcpServers[name] = builtinMcpEntry(name, spec)
  }
}

/**
 * Write the office scratch dir's `.mcp.json` owner-only (0600) — it carries a live
 * office API key. MERGE, not overwrite: refresh the `pixel-office` operate server
 * AND seed the 4 core built-ins (memory/playwright/sequential-thinking/computer-use)
 * so grok has them immediately, while preserving any servers already in the file.
 * Idempotent — re-running operate never dupes and keeps user-added entries.
 */
function writeMcpJson(dir: string, key: string, url: string): void {
  const file = join(dir, '.mcp.json')
  let root: Record<string, any> = {}
  try { const p = JSON.parse(readFileSync(file, 'utf8')); if (p && typeof p === 'object') root = p } catch { /* none/invalid → start fresh */ }
  if (!root.mcpServers || typeof root.mcpServers !== 'object') root.mcpServers = {}
  root.mcpServers['pixel-office'] = officeMcpServer(key, url)
  seedBuiltinMcp(root.mcpServers)
  writeFileSync(file, JSON.stringify(root, null, 2), { mode: 0o600 })
  try { chmodSync(file, 0o600) } catch { /* best effort */ }
}

/**
 * Merge the `pixel-office` server into an EXISTING `<dir>/.mcp.json` without
 * discarding any servers the user already configured. Used for connectSession,
 * which wires the user's REAL project cwd (not an app-owned scratch dir) — a
 * blind overwrite there would clobber the user's own MCP config. Kept 0600 since
 * the merged file still carries the live office API key.
 */
function mergeMcpJson(dir: string, key: string, url: string, server = 'pixel-office', fileBrowser = false): { ok: true } | { error: string } {
  // mcpJsonEdit.upsertMcpServer: merge (other servers, order, JSONC comments kept),
  // atomic + owner-only, and an unparseable file is left untouched (error returned).
  const r = upsertMcpServer(join(dir, '.mcp.json'), server, officeMcpServer(key, url, fileBrowser))
  if ('error' in r) dbg('mergeMcpJson:', r.error)
  return r
}

/**
 * Ensure each entry is present in `<dir>/.gitignore` so app-written secrets/config
 * (the office-key-bearing `.mcp.json`, the local trust settings) can't be
 * accidentally git-committed from the user's real repo. Best-effort, append-only.
 */
function ensureGitignored(dir: string, entries: string[]): void {
  try {
    const gi = join(dir, '.gitignore')
    let cur = ''
    try { cur = readFileSync(gi, 'utf8') } catch { /* none yet */ }
    const have = new Set(cur.split(/\r?\n/).map((l) => l.trim()))
    const add = entries.filter((e) => !have.has(e))
    if (!add.length) return
    appendFileSync(gi, (cur && !cur.endsWith('\n') ? '\n' : '') + add.join('\n') + '\n')
  } catch { /* best effort */ }
}

/** The settings that put the CLI in attached (low-footprint) mode for a user's
 *  own folder; the office file browser stays OFF unless already chosen. */
function attachedSettingsPatch(cur: Record<string, unknown>, entry: Pick<CharacterFolderEntry, 'gitExclude'>): Record<string, unknown> {
  return {
    attachedFolder: true,
    gitIgnoreMode: gitIgnoreModeFor(entry),
    // The loop's queue lives under .autodev/ (same as the CLI's attached default) —
    // the user's own TODO.md is never the work queue; the app's task box follows it.
    todoPath: '.autodev/TODO.md',
    autoStartLoop: false,
    hooksEnabled: true,
    ...(Object.prototype.hasOwnProperty.call(cur, 'enableFileBrowser') ? {} : { enableFileBrowser: false })
  }
}

/**
 * Pre-approve the project-scoped `.mcp.json` so the spawned `claude` doesn't sit
 * on the in-TUI "untrusted MCP server — approve?" prompt (project servers are
 * Pending until approved). Without this the office-MCP server never starts and
 * the character never comes online. `enableAllProjectMcpServers` is scoped to
 * this scratch cwd's local settings, so it can't affect the user's real projects.
 */
function writeMcpTrust(dir: string): void {
  try {
    const cdir = join(dir, '.claude')
    mkdirSync(cdir, { recursive: true, mode: 0o700 })
    writeFileSync(join(cdir, 'settings.local.json'), JSON.stringify({ enableAllProjectMcpServers: true }, null, 2), { mode: 0o600 })
  } catch { /* best effort — falls back to the manual trust prompt */ }
}

/**
 * Pre-approve ONLY the named project MCP server (default `pixel-office`) in
 * `<dir>/.claude/settings.local.json`, merging into any existing local settings.
 * Unlike `writeMcpTrust`'s blanket `enableAllProjectMcpServers`, this scoped
 * allow-list does NOT auto-trust every other project-scoped `.mcp.json` server —
 * critical when wiring a user's REAL repo (connectSession), where a hostile
 * pre-existing MCP server would otherwise execute unprompted on `claude --resume`.
 */
/**
 * Pre-accept Claude Code's per-folder trust prompt for an APP-OWNED scratch cwd
 * by seeding `projects[cwd].hasTrustDialogAccepted=true` in `~/.claude.json`.
 * Without it, the first `claude` launch in a freshly-created operate dir blocks on
 * the full-screen "Do you trust the files in this folder?" dialog — so the first
 * Operate per agent hangs while the UI already claims the character is
 * MCP-connected. `hasTrustDialogAccepted` is Claude Code's real per-project key.
 *
 * Only ever call this for dirs WE created under a workspace root (workspaceRoot.ts). Fails
 * safe: if an existing ~/.claude.json can't be parsed we ABORT rather than risk
 * overwriting the user's real global config, and the write is atomic (tmp+rename)
 * so a concurrent `claude` never observes a partial file.
 */
function markFolderTrusted(cwd: string): void {
  const file = join(homedir(), '.claude.json')
  // The atomic tmp+rename below prevents a torn READ, but not a lost UPDATE: this
  // shared global file (Claude Code's OAuth tokens, every project's trust flag,
  // history) is rewritten frequently by other claude processes, and a blind rename
  // of our read-plus-one-key snapshot would silently clobber any change written
  // between our read and the rename. Guard with a compare-and-swap: re-read the
  // file immediately before publishing and, if it changed under us, discard our
  // stale snapshot and retry from a fresh read (bounded). markFolderTrusted is
  // fully synchronous, so the app's own concurrent operate() calls can't interleave
  // here — only cross-process writers race us, and the CAS catches them.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      let raw: string | null = null
      if (existsSync(file)) {
        try { raw = readFileSync(file, 'utf8') } catch { return /* unreadable — don't risk clobbering */ }
      }
      let root: Record<string, any>
      if (raw != null) {
        try { root = JSON.parse(raw) } catch { return /* don't clobber a real-but-unparseable config */ }
        if (!root || typeof root !== 'object') return
      } else {
        root = {}
      }
      if (!root.projects || typeof root.projects !== 'object') root.projects = {}
      const cur = (root.projects[cwd] && typeof root.projects[cwd] === 'object') ? root.projects[cwd] : {}
      if (cur.hasTrustDialogAccepted === true) return // already trusted — leave the global file untouched
      cur.hasTrustDialogAccepted = true
      root.projects[cwd] = cur
      const tmp = `${file}.autodev-${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(root, null, 2))
      // CAS check: if the on-disk file no longer matches what we read, another
      // process wrote it — our snapshot is stale, so drop the temp and retry.
      let now: string | null = null
      if (existsSync(file)) { try { now = readFileSync(file, 'utf8') } catch { now = null } }
      if (now !== raw) { try { unlinkSync(tmp) } catch { /* */ }; continue }
      renameSync(tmp, file)
      return
    } catch { return /* best effort — falls back to the manual trust prompt */ }
  }
  // Persistently contended: give up rather than risk a clobber; the first `claude`
  // launch simply shows the folder-trust prompt once.
}

// markGrokFolderTrusted lives in ./grokTrust (electron-free, unit-tested). It
// TOML-escapes the double-quoted `[folders."<path>"]` key — critical on Windows,
// where a raw `C:\Users\…` path would inject invalid TOML escapes (\U,\u,\a,…)
// and make grok's whole trust store unparseable — and repairs a store already
// corrupted by the old raw-path write.

/** Returns true when `server` was newly added to the allow-list. An existing but
 *  unparseable settings file is never overwritten (false). */
function writeScopedMcpTrust(dir: string, server = 'pixel-office'): boolean {
  try {
    const cdir = join(dir, '.claude')
    mkdirSync(cdir, { recursive: true, mode: 0o700 })
    const file = join(cdir, 'settings.local.json')
    let s: Record<string, any> = {}
    if (existsSync(file)) {
      try { const p = JSON.parse(readFileSync(file, 'utf8')); if (p && typeof p === 'object' && !Array.isArray(p)) s = p; else return false } catch { return false }
    }
    const cur: string[] = Array.isArray(s.enabledMcpjsonServers) ? s.enabledMcpjsonServers : []
    if (cur.includes(server)) return false
    cur.push(server)
    s.enabledMcpjsonServers = cur
    writeFileSync(file, JSON.stringify(s, null, 2), { mode: 0o600 })
    try { chmodSync(file, 0o600) } catch { /* best effort */ }
    return true
  } catch { return false /* best effort — falls back to the manual trust prompt */ }
}

/** Result of one roster sweep (see PixelOfficeClient.listAgentsDetailed). */
interface SweepResult {
  agents: OfficeAgent[]
  rosters: Map<string, OfficeAgent[]>
  /** LeaderGuard mark taken when the sweep STARTED (a leader change after it makes
   *  this sweep's leader flags stale — see setOfficeLeader). */
  leaderAt?: number
}
/** Hard ceiling on a cached sweep's age; callers ask for fresher via maxAgeMs. */
const SWEEP_TTL_MS = 15_000
/** Default staleness a caller accepts (renderer list poll / presence poll ≈ 8 s cadence). */
export const SWEEP_SHARE_MS = 7_000
/** Roster GETs in flight at once during a sweep. */
const ROSTER_POOL = 6
/** A failed roster may reuse the last good one for presence for this long. */
const ROSTER_CARRY_MS = 60_000
/** Trailing debounce for persisting a plain session-cookie rotation. */
const SESSION_SAVE_DEBOUNCE_MS = 10_000
/** A hook-events head older than this since its last FULL page is re-fetched whole. */
const HOOK_FULL_REFRESH_MS = 5 * 60_000
/** Consumers polling the same feed within this window share one request. */
const HOOK_SHARE_MS = 1_500
/** Office-wide hook rows the Room's narration is read from. */
const ROOM_HOOK_DEPTH = 300
/** Seconds the Room's message cursor is backed off each poll (see roomFeed). */
const ROOM_CURSOR_OVERLAP_S = 10
/** Hook-event heads kept (office-wide + per-character feeds the live views poll). */
const HOOK_HEAD_CACHE = 16

/** One cached newest-first `/api/hooks/events` head (raw server rows). */
interface HookHead {
  rows: any[]
  /** Page depth the head was filled to (a deeper request re-fetches whole). */
  depth: number
  hasMore: boolean
  total: number
  /** `total` came from the server (an exact count), not a fallback. */
  totalExact: boolean
  fullAt: number
  at: number
  /** Newest-window size the next refresh asks for (nextWindowSize). */
  window: number
}

/** Office message row → chat row (shared by the per-agent chat and the Room feed). */
function messageRowToChat(m: any, agentName: string): OfficeMessage | null {
  const type = String(m?.type ?? 'status')
  if (type === 'choice') return null // interactive wizard, not a chat line
  const text = String(m?.text ?? '').trim()
  if (!text) return null
  const role: OfficeMessage['role'] =
    (type === 'a2a' || type === 'a2a_instant') ? 'a2a'
    : (type === 'user' || type === 'user_input' || type === 'steer') ? 'user'
    : (type === 'status' || type === 'checkin' || type === 'ask') ? 'system'
    : 'assistant'
  const author =
    type === 'a2a_instant' ? '⚡ A2A'
    : role === 'a2a' ? '📨 A2A'
    : type === 'steer' ? '⚡ Steer'
    : role === 'user' ? 'You'
    : agentName
  // When the receiver confirmed it (agent-directed rows only; absent = sent, not confirmed).
  const deliveredAt = typeof m?.deliveredAt === 'string' ? Date.parse(m.deliveredAt) || 0 : 0
  return { id: `m-${m.id}`, role, author, text, kind: type, at: Date.parse(m.createdAt) || 0, ...(deliveredAt ? { deliveredAt } : {}) }
}

const NARRATION = new Set(['agent_message', 'notification', 'user_prompt_expansion'])
/** Narration hook event → chat row (the agent's own prose + user prompts), else null. */
function hookRowToChat(ev: any, agentName: string): OfficeMessage | null {
  const etype = String(ev?.eventType ?? '')
  const at = Date.parse(ev?.createdAt) || 0
  if (etype === 'user_prompt_submit') {
    const text = String(ev.message ?? ev.rawPayload?.prompt ?? '').trim()
    return text ? { id: `h-${ev.id}`, role: 'user', author: 'You', text, kind: etype, at } : null
  }
  if (NARRATION.has(etype)) {
    const text = String(ev.message ?? ev.reasoning ?? '').trim()
    return text ? { id: `h-${ev.id}`, role: 'assistant', author: agentName, text, kind: etype, at } : null
  }
  return null
}

/** Pixel-art sprite sheet index the office draws `avatarIndex` with (mod 7), or undefined. */
function spriteIndexOf(avatarIndex: unknown): number | undefined {
  if (typeof avatarIndex !== 'number' || !Number.isFinite(avatarIndex)) return undefined
  return ((Math.trunc(avatarIndex) % 7) + 7) % 7 // office wraps avatarIndex mod CHAR_COUNT (=7)
}

/**
 * Pixel Office answers `GET /api/auth/me` with `{ success: true, data: { user: null } }`
 * (and sometimes `{ success: true, user: null }`) for a missing, garbage, or revoked
 * session. `success` alone is not a sign-in. A user object under `data` wins; when
 * `data` is absent, a top-level `user` counts.
 */
export function authMeHasUser(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false
  const rec = body as { data?: unknown; user?: unknown }
  if (rec.data && typeof rec.data === 'object') return (rec.data as { user?: unknown }).user != null
  return rec.user != null
}

/**
 * Body of `/api/auth/me`. A 200 HTML page (a proxy or the SPA) is not JSON:
 * that is unparseable, not a revocation. Only a parsed object can revoke.
 */
async function readMeBody(r: Response): Promise<{ parsed: true; value: unknown } | { parsed: false }> {
  try {
    return { parsed: true, value: await r.json() }
  } catch {
    return { parsed: false }
  }
}

export class PixelOfficeClient {
  private jar = new Jar()
  private base = ''
  private _authed = false
  /**
   * Why the last saved sign-in was refused (401 sso_reauth / token_expired), so the
   * sign-in screen can say why. Reported by status() only while signed out.
   */
  private _renewal: SignInRenewal | null = null
  /** Bumped on every logout/login: a request that STARTED under an older epoch must
   *  never re-authenticate or re-save the token (an in-flight office action can't
   *  resurrect the signed-out account). */
  private _epoch = 0
  /**
   * 30 s lookup cache for the office LIST and per-office ROSTERS used only to
   * RESOLVE slugs → ids and agent ids → names (events / messages polls). Fresh
   * fetches by listAgents()/offices() refresh it for free. Keys carry the sign-in
   * epoch + server + account, so a sign-out or account switch never reuses them.
   */
  private _lookups = new LookupCache<any[]>({ ttlMs: 30_000 })
  /** Per-feed "rows already sent" memory for the delta events IPC (eventsFeed). */
  private _evDelta = new EventsDelta<OfficeEvent & { agentId?: string; agentName?: string }>(
    (r) => `${r.at}|${r.evt}|${r.tool ?? ''}|${r.agentName ?? ''}|${r.text}`
  )
  private _lk(k: string): string { return `${this._epoch}|${this.base}|${this._email}|${k}` }
  /** The account's office list for lookups (≤30 s old unless `maxAgeMs` says fresher). */
  private _cachedOffices(maxAgeMs?: number): Promise<any[]> {
    return this._lookups.get(this._lk('offices'), async () => (await this.getJson('/api/offices'))?.data?.offices ?? [], maxAgeMs)
  }
  /** One office's roster for lookups (≤30 s old unless `maxAgeMs` says fresher). */
  private _cachedRoster(officeSlug: string, maxAgeMs?: number): Promise<any[]> {
    return this._lookups.get(this._lk(`roster:${String(officeSlug).toLowerCase()}`),
      async () => rosterArray(await this.getJson(`/api/offices/${encodeURIComponent(officeSlug)}/agents`)), maxAgeMs)
  }
  private _email = ''
  /** Personal API token (`pat_…`) from OAuth scope=account. When set, admin calls
   *  send Authorization: Bearer and never the session cookie or CSRF header. */
  private _pat = ''
  /**
   * One in-flight `/api/auth/me` per sign-in epoch. A 401 on any GET/POST/PUT/PATCH/DELETE
   * shares this, so concurrent polls on a dead session re-authenticate once.
   * `waiters` is how many callers are on that call (tests assert single-flight).
   */
  private _reauthFlight: { epoch: number; promise: Promise<boolean>; waiters: number } | null = null
  /** True when `_pat` is held only in this process because safeStorage cannot seal it. */
  private _patMemoryOnly = false
  private _userName = ''
  private _wsUrl = ''
  private readonly _cfg = join(app.getPath('userData'), 'pixel-office.json')
  /**
   * Credential persistence (round-3 item 4). A rotated session/XSRF cookie is
   * written at most once per SESSION_SAVE_DEBOUNCE_MS (trailing); a change to the
   * durable part (remember_web_*) is written at once. Both are async (fs/promises,
   * off the main thread, no fsync); flushToken() on quit writes synchronously;
   * clear() on sign-out also voids an async write still in flight. See tokenPersist.ts.
   */
  private readonly _tokenWriter = new CookiePersister({ file: this._cfg, snapshot: () => this._tokenSnapshot(), delayMs: SESSION_SAVE_DEBOUNCE_MS, mode: 0o600 })
  /**
   * The shared roster SWEEP (round-3 item 1): one /api/offices + every office's
   * roster, fetched with bounded parallelism and single-flighted, so main's presence
   * poll, the renderer's office list and a boot-time burst share ONE sweep. Callers
   * say how stale a result they accept (maxAgeMs ≤ the TTL).
   */
  private _sweeps = new LookupCache<SweepResult>({ ttlMs: SWEEP_TTL_MS, maxEntries: 4 })
  /** What this computer sees of the characters run by the user's own session (wired in
   *  main/index.ts); their rows take `online` / `status` from it. */
  ownSessions: Pick<OwnSessionPresence, 'refresh' | 'view' | 'consider'> | null = null
  /** The default folder of a character nothing of ours runs in (null = it runs, has its
   *  own folder, or was never started here). */
  idleDefaultFolder: ((officeSlug: string, agentId: string, agentSlug: string) => string | null) | null = null
  /** Leader changes made from this app: a sweep requested before one settled must
   *  not flip the ★ back (shared/leaderGuard.ts). */
  private _leaderGuard = new LeaderGuard()
  /** Last SUCCESSFUL roster per office (lower-cased slug): a transient roster failure
   *  reuses it for PRESENCE (never for the hosted reconcile — see listAgentsDetailed). */
  private _lastGoodRoster = new Map<string, { at: number; agents: OfficeAgent[] }>()
  /** In-flight sprite fetches, so a parallel sweep asks for each sheet once. */
  private readonly _spriteInflight = new Map<number, Promise<string | undefined>>()
  /**
   * Newest-first heads of `/api/hooks/events` feeds (key: lookup key + officeId +
   * agentId, '' = whole office), refreshed by a SMALL newest window that must
   * overlap what we hold (else a full page). Round-3 item 2; see _hookPage.
   */
  private _hookHeads = new HeadLru<HookHead>(HOOK_HEAD_CACHE)
  private _hookInflight = new Map<string, Promise<HookHead>>()
  /** Room feed: per-feed "narration rows already sent" (same token contract as eventsFeed). */
  private _roomDelta = new EventsDelta<OfficeMessage & { agentId: string }>((r) => `${r.at}|${r.kind ?? ''}|${r.role}|${r.text}`)
  /** Per office id: until when the office-wide messages route is known missing (404 on
   *  an older server) → per-character /api/messages meanwhile. */
  private _roomLegacyUntil = new Map<string, number>()
  // Every dir a live office API key was written into (operate scratch dirs AND the
  // user's REAL project cwds from connectSession). Tracked so logout() can strip
  // those keys back out — the offices scratch root rm alone never reaches a
  // connectSession dir, which lives in an arbitrary git repo.
  private readonly _manifest = join(app.getPath('userData'), 'provisioned.json')
  // A sign-out whose workspace half is still owed (persisted: survives quit/crash).
  private readonly _logoutPending = join(app.getPath('userData'), 'logout-pending.json')

  /** Put a folder that gets an office key on record for sign-out. False = it isn't. */
  private recordProvisioned(dir: string): boolean {
    try {
      let list: string[] = []
      try { const p = JSON.parse(readFileSync(this._manifest, 'utf8')); if (Array.isArray(p)) list = p.filter((x) => typeof x === 'string') } catch { /* none/invalid */ }
      if (!list.includes(dir)) {
        list.push(dir)
        writeFileSync(this._manifest, JSON.stringify(list, null, 2), { mode: 0o600 })
        try { chmodSync(this._manifest, 0o600) } catch { /* best effort */ }
      }
      return true
    } catch { return false }
  }

  /**
   * Strip ONLY the `pixel-office` MCP server (and its scoped trust) that we wrote
   * into `dir` — leaving any servers/settings the user configured themselves
   * untouched. Removes the still-valid office API key that mergeMcpJson/writeMcpJson
   * left in `dir/.mcp.json`.
   */
  /** Things a sign-out couldn't clean up itself (e.g. an office key in a TRACKED
   *  .mcp.json) — shown to the user once (takeSignOutNotes). */
  private _signOutNotes: string[] = []
  takeSignOutNotes(): string[] { const n = this._signOutNotes; this._signOutNotes = []; return n }

  private deprovisionDir(dir: string): void {
    // A user's own folder a character is (or was) attached to: strip ONLY the
    // office entries AutoDev added there — a pre-existing `pixel-office-*` entry
    // (e.g. another character the user connected by hand) is theirs and stays.
    if (isProtectedFolder(dir)) {
      // …and unbind it (strip the key / binding / autoStartLoop, AutoDev hooks).
      // Sign-out removes keys: an unknown git status (no git, "dubious ownership")
      // counts as editable — only a file git says is TRACKED is left alone, and
      // then the user is told exactly what to remove (takeSignOutNotes).
      const signOut = { stripAllKeyed: true, isTracked: editableUnlessTracked() }
      const owners = listAttached().filter((a) => folderKey(a.entry.path) === folderKey(dir))
      // A user's own entry a character REUSES is never removed — not by its own
      // pass, nor by another character's strip-all pass in the same folder. Each
      // owner's pass reports an entry still holding its key (the note never has the key).
      const reused = owners.filter((a) => isReusedConnection(a.entry))
      const keep = { names: reused.map((a) => a.entry.mcpServer ?? '').filter(Boolean), keyHashes: reused.map((a) => a.entry.keyHash ?? '').filter(Boolean) }
      const results = owners.length ? owners.map((a) => releaseOfficeConnection(dir, a.entry, { ...signOut, keep })) : [releaseOfficeConnection(dir, {}, signOut)]
      for (const r of results) for (const m of [...r.manual, ...r.errors]) if (!this._signOutNotes.includes(`${dir}: ${m}`)) this._signOutNotes.push(`${dir}: ${m}`)
      return
    }
    try {
      const mcp = join(dir, '.mcp.json')
      if (existsSync(mcp)) {
        let root: Record<string, any> | null = {}
        try { const p = JSON.parse(readFileSync(mcp, 'utf8')); root = (p && typeof p === 'object') ? p : null } catch { root = null }
        // Strip every office server WE wrote — the single `pixel-office` from
        // operate/connectSession AND the per-agent `pixel-office-<slug>` entries the
        // single-shared-folder spawn merges in — each carries a live office API key.
        if (root && root.mcpServers && typeof root.mcpServers === 'object') {
          const ours = Object.keys(root.mcpServers).filter((k) => k === 'pixel-office' || k.startsWith('pixel-office-'))
          if (ours.length > 0) {
            for (const k of ours) delete root.mcpServers[k]
            const onlyOurs = Object.keys(root.mcpServers).length === 0 && Object.keys(root).length === 1
            if (onlyOurs) {
              // The file only ever held our key-bearing server(s) — remove it entirely.
              try { unlinkSync(mcp) } catch { /* */ }
            } else {
              writeFileSync(mcp, JSON.stringify(root, null, 2), { mode: 0o600 })
              try { chmodSync(mcp, 0o600) } catch { /* */ }
            }
          }
        }
      }
    } catch { /* best effort */ }
    try {
      const sf = join(dir, '.claude', 'settings.local.json')
      if (existsSync(sf)) {
        let s: Record<string, any> = {}
        try { const p = JSON.parse(readFileSync(sf, 'utf8')); if (p && typeof p === 'object') s = p; else return } catch { return }
        let changed = false
        if (Array.isArray(s.enabledMcpjsonServers)) {
          const kept = s.enabledMcpjsonServers.filter((x: string) => x !== 'pixel-office' && !String(x).startsWith('pixel-office-'))
          if (kept.length !== s.enabledMcpjsonServers.length) { s.enabledMcpjsonServers = kept; changed = true }
        }
        if (changed) { writeFileSync(sf, JSON.stringify(s, null, 2), { mode: 0o600 }); try { chmodSync(sf, 0o600) } catch { /* */ } }
      }
    } catch { /* best effort */ }
  }

  private loadConfig(): Persisted | null {
    try {
      if (!existsSync(this._cfg)) return null
      const raw = readFileSync(this._cfg, 'utf8')
      const obj = JSON.parse(raw) as Persisted & { enc?: string }
      // Encrypted-at-rest form: decrypt the OS-keychain-sealed payload. Falls
      // through to the legacy plaintext shape for tokens saved before this.
      if (typeof obj.enc === 'string') {
        try {
          const clear = safeStorage.decryptString(Buffer.from(obj.enc, 'base64'))
          return JSON.parse(clear) as Persisted
        } catch { return null }
      }
      return obj
    } catch { /* */ }
    return null
  }
  /** Persist the sign-in NOW (login / re-auth / a durable cookie changed). */
  private saveToken(): void {
    this._tokenWriter.saveNow()
  }

  /**
   * Persist a rotated cookie jar: at once when its DURABLE part (remember_web_*,
   * anything but the rotating session/XSRF pair) changed, else trailing-debounced —
   * a lost session rotation is harmless, the remember cookie re-auths.
   */
  private saveTokenSoon(): void {
    this._tokenWriter.rotated(this.jar.dump())
  }

  /** Write a pending (debounced or still in-flight) sign-in update synchronously — app quit. */
  flushToken(): void {
    this._tokenWriter.flush()
  }

  /** OS keychain can seal a secret. A throw counts as unavailable. */
  private _canSealPat(): boolean {
    try { return safeStorage.isEncryptionAvailable() } catch { return false }
  }

  /** The office did not accept this personal token. Drop it and report signed out. */
  private rejectPat(serverError?: unknown): string {
    const pat = this._pat
    const text = typeof serverError === 'string' ? serverError : ''
    this._pat = ''
    this._authed = false
    this._patMemoryOnly = false
    this.forgetPatFile()
    if (!text || (pat && text.includes(pat))) return 'The personal token was rejected, so AutoDev is not connected.'
    return text
  }

  /** Drop the on-disk sign-in so a plaintext personal token cannot linger. */
  private forgetPatFile(): void {
    this._tokenWriter.clear()
    try { if (existsSync(this._cfg)) unlinkSync(this._cfg) } catch { /* already gone */ }
    removeStaleTemps(this._cfg)
  }

  /** The saved file is the legacy plaintext shape and it carries a personal token. */
  private configHoldsPlaintextPat(): boolean {
    try {
      if (!existsSync(this._cfg)) return false
      const obj = JSON.parse(readFileSync(this._cfg, 'utf8')) as { enc?: unknown; pat?: unknown }
      return typeof obj.enc !== 'string' && typeof obj.pat === 'string' && obj.pat.length > 0
    } catch { return false }
  }

  private _tokenSnapshot(): TokenSnapshot | null {
    // The persisted cookie jar contains the durable `remember_web` token
    // (password-equivalent). Seal it with Electron safeStorage (OS keychain) when
    // available so a copied file is useless off-machine. A personal token (`pat_`)
    // is NEVER written in plaintext: without the keychain it stays in memory for
    // this launch only. Cookie-only sessions keep the owner-only (0600) fallback.
    // The persister writes atomically (0600 temp → rename). A late write after
    // sign-out must never re-create the file.
    if (!this._authed || !this.base) return null
    if (this._pat && !this._canSealPat()) return null
    try {
      const cookies = this.jar.dump()
      const payload = JSON.stringify({
        baseUrl: this.base,
        email: this._email,
        cookies,
        ...(this._pat ? { pat: this._pat, userName: this._userName, wsUrl: this._wsUrl } : {})
      })
      let toWrite: string
      try {
        if (!safeStorage.isEncryptionAvailable()) {
          if (this._pat) return null
          toWrite = payload
        } else {
          toWrite = JSON.stringify({ enc: safeStorage.encryptString(payload).toString('base64') })
        }
      } catch {
        if (this._pat) return null
        toWrite = payload
      }
      // A sealed file is `{ enc }`. Anything else must not carry the personal token.
      if (this._pat && !toWrite.includes('"enc"')) return null
      return { data: toWrite, entries: cookies }
    } catch { return null }
  }

  /**
   * Ask the office to revoke this sign-in's personal token (`POST /oauth/revoke`)
   * before the local copy is cleared. No pat (email/password session) is a no-op.
   * Returns an error string when the server did not confirm, else null.
   */
  async revokePersonalToken(): Promise<string | null> {
    const pat = this._pat
    const base = this.base
    if (!pat || !base) return null
    const r = await revokeOAuthToken(base, pat)
    return 'error' in r ? r.error : null
  }

  /** The saved personal token (`pat_…`), or '' for a cookie session or a signed-out app. */
  savedPersonalToken(): string {
    const t = this._pat
    return /^pat_[A-Za-z0-9._-]{8,}$/.test(t) ? t : ''
  }

  /** The app's own sign-in for "Use this app's sign-in" in Run remotely. Main process only. */
  appSessionForCli(): { token: string; base: string; memoryOnly: boolean; connected: boolean } {
    return { token: this.savedPersonalToken(), base: this.base, memoryOnly: this._patMemoryOnly, connected: this._authed }
  }

  /**
   * Drop a saved sign-in the server will not accept again. A personal token's
   * file goes with it. A cookie session only drops the in-memory sign-in, the
   * same as any other definite 401 — the cookie file stays for a later /me.
   */
  private dropSavedToken(ep: number): void {
    if (ep !== this._epoch) return
    if (this._pat) this.rejectPat()
    else { this._authed = false; this._pat = '' }
  }

  /**
   * A 401 whose JSON body is `sso_reauth` or `token_expired` cannot be healed
   * by /api/auth/me. Clear the saved token and ask for a browser sign-in.
   * An unparseable body is not that signal — the caller keeps the existing
   * 401 path. 5xx never reaches here.
   */
  private async rejectIfSsoRenewal(r: Response, ep: number, staleMessage: string): Promise<void> {
    if (r.status !== 401) return
    const body = await readMeBody(r)
    if (ep !== this._epoch) throw new Error(staleMessage)
    if (!body.parsed || !isSsoRenewalBody(body.value)) return
    this._renewal = renewalOf(body.value)
    this.dropSavedToken(ep)
    throw new Error(SSO_BROWSER_SIGN_IN)
  }

  async login(baseUrl: string, email: string, password: string): Promise<{ ok: true; user: unknown } | { error: string; errorCode?: string; idpName?: string | null }> {
    const base = String(baseUrl ?? '').replace(/\/+$/, '')
    // The Server URL is free-text. Refuse to POST the password + persist the
    // durable remember_web token over plain http (harvestable by any passive/MITM
    // observer on the LAN) — require https, tolerating http only for a loopback
    // dev office. Fail BEFORE touching the live session: assigning this.base first
    // would send the current pat or cookie to that host on the next poll.
    if (!isSecureBaseUrl(base)) {
      return { error: 'Server URL must use https:// (http is only allowed for localhost).' }
    }
    this.base = base
    this.jar = new Jar()
    this._pat = ''
    this._userName = ''
    this._wsUrl = ''
    this._authed = false
    this._renewal = null
    this._email = email
    const ep = ++this._epoch
    try {
      const r1 = await fetchRetry(`${this.base}/api/csrf-token`, { headers: { Accept: 'application/json' } })
      if (ep !== this._epoch) return { error: 'Signed out while signing in.' }
      this.jar.store(r1)
      const r2 = await fetchT(`${this.base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-XSRF-TOKEN': this.jar.xsrf(), Cookie: this.jar.header() },
        body: JSON.stringify({ email, password }),
        // A 307 would replay the password at Location. Refuse to follow it.
        redirect: 'error'
      })
      if (ep !== this._epoch) return { error: 'Signed out while signing in.' }
      this.jar.store(r2)
      const body = await readMeBody(r2)
      const j = (body.parsed ? body.value : {}) as { success?: boolean; error?: string; data?: { user?: unknown } }
      if (!r2.ok || !j.success) {
        dbg('login failed', r2.status, j.error, 'cookies:', this.jar.size())
        const mapped = passwordLoginFailure(r2.status, body.parsed ? body.value : null, body.parsed)
        return mapped.errorCode
          ? { error: mapped.error, errorCode: mapped.errorCode, idpName: mapped.idpName ?? null }
          : { error: mapped.error }
      }
      if (ep !== this._epoch) return { error: 'Signed out while signing in.' }
      this._authed = true
      this.saveToken() // persist the durable cookie/token, not the password
      dbg('login ok', this._email, 'cookies:', this.jar.size())
      return { ok: true, user: j.data?.user }
    } catch (e) { dbg('login error', e); return { error: String((e as Error)?.message ?? e) } }
  }

  /** Reuse the stored token cookies from a previous login (called on launch). */
  async autoConnect(): Promise<boolean> {
    removeStaleTemps(this._cfg) // a crash mid-write (launch) — the real file is intact
    const c = this.loadConfig()
    if (!c?.baseUrl) { dbg('autoConnect: no stored token'); return false }
    // Never replay a durable token over cleartext http (a legacy/tampered config
    // could carry an insecure base) — that would leak the remember_web cookie or the pat.
    if (!isSecureBaseUrl(c.baseUrl)) { dbg('autoConnect: insecure base rejected', c.baseUrl); return false }
    if (c.pat) return this.autoConnectPat(c, this.configHoldsPlaintextPat())
    if (!c.cookies?.length) { dbg('autoConnect: no stored token'); return false }
    this._pat = ''
    this.base = c.baseUrl
    this._email = c.email
    this.jar = new Jar()
    this.jar.load(c.cookies)
    const ep = ++this._epoch
    try {
      const r = await fetchRetry(`${this.base}/api/auth/me`, { headers: { Accept: 'application/json', Cookie: this.jar.header() } })
      if (ep !== this._epoch) return false // signed out meanwhile
      this.jar.store(r) // capture any session/remember cookie rotated by /me
      const j = (await r.json().catch(() => ({}))) as { success?: boolean }
      if (ep !== this._epoch) return false
      // A dead remember_web cookie is `{ success: true }` with no user, same as reauth.
      this._authed = !!(r.ok && j.success === true && authMeHasUser(j))
      // A launch-time 401 sso_reauth is the most common way to meet it: say why.
      this._renewal = this._authed || r.status !== 401 ? null : renewalOf(j)
      if (this._authed) this.saveToken() // refresh rotated cookies
      dbg('autoConnect', this._authed ? 'ok' : `failed (${r.status})`, this._email)
      return this._authed
    } catch (e) { dbg('autoConnect error', e); return false }
  }

  /** Restore a one-click personal token (`pat_…`) and confirm it still authenticates. */
  private async autoConnectPat(c: Persisted, plaintextPat: boolean): Promise<boolean> {
    if (!c.pat || !/^pat_[A-Za-z0-9._-]{8,}$/.test(c.pat)) { dbg('autoConnect: pat rejected'); return false }
    this.base = c.baseUrl
    this._email = c.email
    this._userName = c.userName ?? ''
    this._wsUrl = c.wsUrl ?? ''
    this._pat = c.pat
    this.jar = new Jar()
    const ep = ++this._epoch
    try {
      const r = await fetchRetry(`${this.base}/api/auth/me`, {
        headers: officeAuthHeaders({ pat: this._pat, cookie: '', xsrf: '', write: false }),
        redirect: 'error'
      })
      if (ep !== this._epoch) return false
      const j = (await r.json().catch(() => ({}))) as { success?: boolean; data?: { user?: { email?: string; name?: string } } }
      if (ep !== this._epoch) return false
      // success with data.user null is what a revoked or unknown pat_ gets back.
      this._authed = !!(r.ok && j.success && authMeHasUser(j))
      this._renewal = this._authed || r.status !== 401 ? null : renewalOf(j)
      if (this._authed) {
        if (typeof j.data?.user?.email === 'string' && j.data.user.email) this._email = j.data.user.email
        if (typeof j.data?.user?.name === 'string' && j.data.user.name) this._userName = j.data.user.name
        // A legacy plaintext pat_ is loaded once, then removed from disk. With a
        // keychain, the next save seals it. Without one, it stays in memory only.
        if (plaintextPat && !this._canSealPat()) {
          this._patMemoryOnly = true
          this.forgetPatFile()
        } else {
          this._patMemoryOnly = false
          this.saveToken()
        }
      } else if (ep === this._epoch) this.rejectPat()
      dbg('autoConnect pat', this._authed ? 'ok' : `failed (${r.status})`)
      return this._authed
    } catch (e) {
      dbg('autoConnect pat error', e)
      if (ep === this._epoch) this._pat = ''
      return false
    }
  }

  /**
   * Finish one-click OAuth (scope account). `access_token` is a personal API token
   * (pat_…, named on the server "AutoDev desktop on <device name>"). Admin calls
   * send it as Bearer. The sign-in is persisted only after /api/auth/me accepts it.
   */
  async adoptAccountToken(grant: AccountGrant): Promise<{ ok: true; user: unknown; notice?: string } | { error: string }> {
    if (!isSecureBaseUrl(grant.api_url)) return { error: 'The office returned an API URL this app will not use.' }
    this.base = grant.api_url.replace(/\/+$/, '')
    this.jar = new Jar()
    this._pat = grant.access_token
    this._userName = grant.user.name
    this._wsUrl = grant.ws_url
    this._email = ''
    this._authed = false
    this._renewal = null
    const ep = ++this._epoch
    try {
      const r = await fetchRetry(`${this.base}/api/auth/me`, {
        headers: officeAuthHeaders({ pat: this._pat, cookie: '', xsrf: '', write: false }),
        redirect: 'error'
      })
      if (ep !== this._epoch) return { error: 'Signed out while signing in.' }
      const j = (await r.json().catch(() => ({}))) as { success?: boolean; error?: string; data?: { user?: { email?: string; name?: string } } }
      if (ep !== this._epoch) return { error: 'Signed out while signing in.' }
      if (!r.ok || !j.success || !authMeHasUser(j)) {
        return { error: this.rejectPat(j.error) }
      }
      if (typeof j.data?.user?.email === 'string') this._email = j.data.user.email
      if (typeof j.data?.user?.name === 'string' && j.data.user.name) this._userName = j.data.user.name
      this._authed = true
      if (!this._canSealPat()) {
        this._patMemoryOnly = true
        this.forgetPatFile()
        return { ok: true, user: j.data?.user, notice: PAT_MEMORY_ONLY_NOTICE }
      }
      this._patMemoryOnly = false
      this.saveToken()
      return { ok: true, user: j.data?.user }
    } catch (e) {
      if (ep === this._epoch) this._pat = ''
      return { error: String((e as Error)?.message ?? e) }
    }
  }

  /**
   * Sign out. The AUTH part (token file, cookie jar, stripping office keys from
   * every provisioned dir) always runs immediately; `deferDir(dir)` = true keeps a
   * dir's key strip for later (a workspace move is copying it right now) — those
   * stay in the manifest for `purgeWorkspaces()`. Pass `purge:false` to skip the
   * workspace-folder purge (the caller runs `purgeWorkspaces()` once the move ends).
   */
  logout(opts: { deferDir?: (dir: string) => boolean; purge?: boolean } = {}): void {
    this._epoch++
    this._authed = false
    this._renewal = null
    this._pat = ''
    this._patMemoryOnly = false
    this._userName = ''
    this._wsUrl = ''
    // A pending debounced cookie save — or an async write already in flight — must
    // never re-create the token file we are about to delete (clear() voids both;
    // _tokenSnapshot also refuses while signed out).
    this._tokenWriter.clear()
    this.jar = new Jar()
    this._lookups.invalidate()
    this._sweeps.invalidate()
    this._leaderGuard.clear()
    this._lastGoodRoster.clear()
    this._hookHeads.clear()
    this._evDelta.reset()
    this._roomDelta.reset()
    this._roomLegacyUntil.clear()
    // Remove the token file entirely rather than leaving a stale (readable) one —
    // and any temp copy a crashed atomic write left beside it.
    try { if (existsSync(this._cfg)) unlinkSync(this._cfg) } catch { /* */ }
    removeStaleTemps(this._cfg)
    this.dropAllWakes()
    // operate()/connectSession() write each agent's live office API key in
    // plaintext into a `.mcp.json` (it must be readable by the spawned claude).
    // connectSession() writes into the caller's REAL project cwd — an arbitrary git
    // repo NOT under any workspace root — so walk the provisioned manifest and strip
    // our office server (+ scoped trust) out of every recorded dir.
    try {
      let dirs: string[] = []
      try { const p = JSON.parse(readFileSync(this._manifest, 'utf8')); if (Array.isArray(p)) dirs = p.filter((x) => typeof x === 'string') } catch { /* none */ }
      const deferred: string[] = []
      for (const d of dirs) {
        if (opts.deferDir?.(d)) deferred.push(d)
        else this.deprovisionDir(d)
      }
      if (deferred.length) {
        writeFileSync(this._manifest, JSON.stringify(deferred, null, 2), { mode: 0o600 })
        try { chmodSync(this._manifest, 0o600) } catch { /* best effort */ }
      } else {
        try { if (existsSync(this._manifest)) unlinkSync(this._manifest) } catch { /* */ }
      }
      // Persist the debt BEFORE returning, so a quit/crash can't lose it.
      if (opts.purge === false) writeLogoutPending(this._logoutPending, deferred)
    } catch { /* best effort */ }
    if (opts.purge !== false) this.purgeWorkspaces()
  }

  /** A sign-out's workspace clean-up is still owed (persisted). */
  hasPendingPurge(): boolean { return readLogoutPending(this._logoutPending) !== null }

  /**
   * Account switch while a purge is owed: strip the OLD account's office keys from
   * every deferred dir right now (they must never survive into the new session),
   * then drop the debt. The default-root folder purge is skipped on purpose — the
   * user is signing back in and may want those workspaces.
   */
  stripDeferredKeys(): void {
    const pending = readLogoutPending(this._logoutPending)
    if (!pending) return
    for (const d of pending.dirs) this.deprovisionDir(d)
    // …and every marked office agent dir in the roots (keys written by paths that
    // never reached the manifest) — keys only, nothing is deleted.
    try { for (const d of logoutPlan().deprovision) this.deprovisionDir(d) } catch { /* best effort */ }
    try {
      let list: string[] = []
      try { const p = JSON.parse(readFileSync(this._manifest, 'utf8')); if (Array.isArray(p)) list = p.filter((x) => typeof x === 'string') } catch { /* none */ }
      const left = list.filter((d) => !pending.dirs.includes(d))
      if (left.length) writeFileSync(this._manifest, JSON.stringify(left, null, 2), { mode: 0o600 })
      else if (existsSync(this._manifest)) unlinkSync(this._manifest)
    } catch { /* best effort */ }
    clearLogoutPending(this._logoutPending)
  }

  /**
   * The workspace-folder half of logout: strip keys from any still-recorded dirs,
   * then — default root: purge its office dirs (historic behavior); any OTHER root:
   * never delete anything, only strip the office keys from recognized (marked)
   * office agent dirs; move leftovers (`.X.autodev-moving` / `.X.autodev-old`, they
   * hold keys too) are removed only when they sit directly in a root ever used.
   */
  purgeWorkspaces(): void {
    try {
      let dirs: string[] = []
      try { const p = JSON.parse(readFileSync(this._manifest, 'utf8')); if (Array.isArray(p)) dirs = p.filter((x) => typeof x === 'string') } catch { /* none */ }
      for (const d of dirs) this.deprovisionDir(d)
      try { if (existsSync(this._manifest)) unlinkSync(this._manifest) } catch { /* */ }
    } catch { /* best effort */ }
    const pending = readLogoutPending(this._logoutPending)
    for (const d of pending?.dirs ?? []) this.deprovisionDir(d)
    const plan = logoutPlan()
    for (const d of plan.deprovision) this.deprovisionDir(d)
    for (const d of plan.purge) {
      // Never a folder that is / holds / sits in one of the user's own folders.
      if (deleteBlockedReason(d) !== null) { dbg('purge: kept (user folder)', d); continue }
      try { rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ }
    }
    clearLogoutPending(this._logoutPending)
  }

  /** Re-base provisioned-manifest entries under `from` onto `to` after a workspace
   *  move, so logout still strips the office keys from the moved dirs. */
  remapProvisioned(from: string, to: string): void {
    try {
      let list: string[] = []
      try { const p = JSON.parse(readFileSync(this._manifest, 'utf8')); if (Array.isArray(p)) list = p.filter((x) => typeof x === 'string') } catch { return }
      let changed = false
      const next = list.map((d) => {
        const r = rebasePath(d, from, to) // case-insensitive on Windows
        if (r === null) return d
        changed = true
        return r
      })
      if (!changed) return
      writeFileSync(this._manifest, JSON.stringify([...new Set(next)], null, 2), { mode: 0o600 })
      try { chmodSync(this._manifest, 0o600) } catch { /* best effort */ }
    } catch { /* best effort */ }
  }

  /** Pre-accept the Claude + grok folder-trust prompts for an app-owned workspace
   *  dir (used after a workspace move re-homes an agent dir). */
  trustAppOwnedDir(dir: string): void {
    markFolderTrusted(dir)
    markGrokFolderTrusted(dir)
  }

  /**
   * Absorb any rotated cookies from a response into the jar and, if the durable
   * credential actually changed while we're authenticated, persist it to disk.
   * Laravel's `remember_web` re-auth rotates the session cookie via `Set-Cookie`
   * on ANY authenticated request — including the read-only GETs that make up the
   * 8s agents poll. Dropping that refreshed cookie (getJson previously never
   * stored it) means the next poll replays a server-invalidated session → 401 →
   * premature forced logout, long before the remember-token actually expires.
   */
  private absorbCookies(before: string, r: Response, ep: number): void {
    // A response to a request from an older session (signed out / switched since)
    // must not touch the current jar or re-save a token.
    if (ep !== this._epoch) return
    // A personal token does not use the session jar. Absorbing Set-Cookie off a
    // Bearer response would mix the next password-less call with a cookie session.
    if (this._pat) return
    this.jar.store(r)
    if (this._authed && this.jar.header() !== before) this.saveTokenSoon()
  }

  /**
   * Re-verify the durable `remember_web` token via /api/auth/me. Laravel re-auths
   * the remembered user and rotates a fresh session cookie, which we absorb. This
   * is the same self-heal the GET path relies on (the renderer retries via
   * officeAutoConnect on a 401); postJson calls it inline so a POST can recover
   * from a routine session-cookie rotation instead of dead-ending. Returns whether
   * we're authenticated again. A transient /me (5xx, 429, network, or a body that
   * is not JSON — an HTML error page included) throws AUTH_RETRY_MSG and keeps
   * the saved token. A personal token is cleared only on a definite 401/403, or
   * a parsed `{ success: true }` whose `data.user` is missing. Anything else
   * unparseable is not a revocation.
   */
  private reauth(): Promise<boolean> {
    const epoch = this._epoch
    const inflight = this._reauthFlight
    if (inflight && inflight.epoch === epoch) {
      inflight.waiters++
      return inflight.promise
    }
    const flight: { epoch: number; promise: Promise<boolean>; waiters: number } = {
      epoch,
      promise: Promise.resolve(false),
      waiters: 1
    }
    flight.promise = this.reauthOnce().finally(() => {
      if (this._reauthFlight === flight) this._reauthFlight = null
    })
    this._reauthFlight = flight
    return flight.promise
  }

  private async reauthOnce(): Promise<boolean> {
    const ep = this._epoch
    try {
      if (this._pat) {
        if (!this.base) return false
        // Bind the probe to the session that started it. A sign-in switch during
        // the await must not send this /me at the new server with the new token.
        const pat = this._pat
        const base = this.base
        const r = await fetchRetry(`${base}/api/auth/me`, {
          headers: officeAuthHeaders({ pat, cookie: '', xsrf: '', write: false }),
          redirect: 'error'
        })
        if (ep !== this._epoch) return false
        const body = await readMeBody(r)
        if (ep !== this._epoch) return false
        // An HTML page (or any non-JSON) on a 200 is not proof the token was
        // revoked. Only a parsed success:true with no user is. 401/403 stay
        // definite even when the body will not parse.
        if (!body.parsed) {
          if (r.status === 401 || r.status === 403) {
            if (ep === this._epoch) this.rejectPat()
            return false
          }
          throw new Error(AUTH_RETRY_MSG)
        }
        const j = body.value as { success?: boolean; data?: { user?: unknown } }
        const ok = !!(r.ok && j.success === true && authMeHasUser(j))
        if (ok) { this._authed = true; return true }
        if (r.status === 401 || r.status === 403) {
          if (ep === this._epoch) this.rejectPat()
          return false
        }
        if (r.ok && j.success === true && !authMeHasUser(j)) {
          if (ep === this._epoch) this.rejectPat()
          return false
        }
        // 5xx, 429, and a 2xx that is not "success: true, no user" keep the token.
        throw new Error(AUTH_RETRY_MSG)
      }
      if (!this.base || this.jar.size() === 0) return false // signed out — nothing to re-auth
      const before = this.jar.header()
      const base = this.base
      const r = await fetchRetry(`${base}/api/auth/me`, { headers: { Accept: 'application/json', Cookie: before } })
      if (ep !== this._epoch) return false
      const body = await readMeBody(r)
      // Parse before touching the jar. A switch during the body read must not
      // fold this response's Set-Cookie into the session that replaced us.
      if (ep !== this._epoch) return false
      // Same rule as a personal token: an unparseable body is a transient
      // failure (keep the cookie session), except a definite 401/403.
      if (!body.parsed) {
        if (r.status === 401 || r.status === 403) return false
        throw new Error(AUTH_RETRY_MSG)
      }
      this.jar.store(r)
      const j = body.value as { success?: boolean }
      // Same rule as a personal token: `{ success: true }` with no user is a dead
      // session (what Pixel Office sends for a revoked remember_web cookie). It
      // must not count as signed back in. The cookie file stays so autoConnect
      // can try /me again; only the in-memory sign-in is dropped.
      const ok = !!(r.ok && j.success === true && authMeHasUser(j))
      if (ok) { this._authed = true; this.saveToken(); return true }
      if (r.ok && j.success === true && !authMeHasUser(j)) {
        if (ep === this._epoch) this._authed = false
        return false
      }
      if (r.status === 401 || r.status === 403 || r.ok) return false
      throw new Error(AUTH_RETRY_MSG)
    } catch (e) {
      // The newer session is not this probe's to fail. Network errors and the
      // retry thrown above keep the token when this epoch is still current.
      if (ep !== this._epoch) return false
      dbg(e)
      if ((e as Error)?.message === AUTH_RETRY_MSG) throw e
      throw new Error(AUTH_RETRY_MSG)
    }
  }

  // The office draws every character from one of 7 pixel-art sprite SHEETS served
  // as public static assets (/assets/characters/char_0.png … char_6.png). The
  // renderer's CSP is `img-src 'self' data:`, so it can't load them cross-origin;
  // we fetch each sheet ONCE main-side and hand the renderer an inline data: URI it
  // CAN render. Keyed by the sprite index; a failed fetch caches nothing so a later
  // poll retries. Sheets are ~4–14KB each, 7 total — negligible + stable.
  private readonly _spriteCache = new Map<number, string>()
  private async spriteDataUrl(avatarIndex: unknown): Promise<string | undefined> {
    const idx = spriteIndexOf(avatarIndex)
    if (idx === undefined) return undefined
    const hit = this._spriteCache.get(idx)
    if (hit) return hit
    if (!this.base) return undefined
    const pending = this._spriteInflight.get(idx)
    if (pending) return pending
    const p = (async (): Promise<string | undefined> => {
      // Prefer the square head-and-shoulders portrait (pixel-office ≥ af35849,
      // scripts/generate-portraits.mjs); an older server lacks it, so fall back to
      // the sheet, which AgentAvatar crops. A missing file can come back as the
      // SPA's 200 text/html, so only a real PNG counts.
      for (const path of [`/assets/characters/portrait/char_${idx}.png`, `/assets/characters/char_${idx}.png`]) {
        try {
          const r = await fetchT(`${this.base}${path}`, { headers: { Accept: 'image/png' } }, 8_000)
          if (!r.ok) continue
          const buf = Buffer.from(await r.arrayBuffer())
          if (buf.length < 24 || buf.length > 512_000) continue // sanity bound
          if (buf.readUInt32BE(0) !== 0x89504e47) continue // not a PNG
          const uri = `data:image/png;base64,${buf.toString('base64')}`
          this._spriteCache.set(idx, uri)
          return uri
        } catch { /* try the next source */ }
      }
      return undefined
    })().finally(() => { this._spriteInflight.delete(idx) })
    this._spriteInflight.set(idx, p)
    return p
  }

  /**
   * The sprite sheets (data: URIs) for the given indices — the renderer's one-time
   * avatar lookup. The office:agents IPC carries only `avatarSprite` (the index);
   * shipping the ~4–14 KB base64 sheet inline on every row of every 8 s poll was
   * ~1.3 MB per call. Unknown / unfetchable indices are simply absent.
   */
  async sprites(indices: unknown[]): Promise<Record<number, string>> {
    const out: Record<number, string> = {}
    const want = [...new Set((Array.isArray(indices) ? indices : []).map(spriteIndexOf).filter((i): i is number => i !== undefined))]
    await Promise.all(want.map(async (i) => { const u = await this.spriteDataUrl(i); if (u) out[i] = u }))
    return out
  }

  private async getJson(path: string): Promise<any> {
    const once = async (): Promise<{ r: Response; before: string; ep: number }> => {
      const before = this.jar.header()
      const ep = this._epoch
      const r = await fetchRetry(`${this.base}${path}`, {
        headers: officeAuthHeaders({ pat: this._pat, cookie: before, xsrf: '', write: false }),
        ...(this._pat ? { redirect: 'error' as const } : {})
      })
      return { r, before, ep }
    }
    let { r, before, ep } = await once()
    // A rotated session cookie 401s a GET the same way a POST does. Re-auth once
    // (remember_web or pat_) and retry before telling the UI to sign in again.
    // reauth() is single-flight: every concurrent 401 waits on one /api/auth/me.
    // `ep` is the epoch at send time. A 401 that lands after a sign-out or account
    // switch is stale: do not re-auth, do not retry against the new server, and
    // do not clear the new session. A transient /me throws and keeps the token.
    if (r.status === 401 && ep === this._epoch) {
      // sso_reauth / token_expired: do not ask /me to refresh a sign-in the
      // server has already said must be renewed in the browser. An unparseable
      // 401 is not that signal and falls through to the /me re-auth below.
      await this.rejectIfSsoRenewal(r, ep, 'Session expired — reconnect.')
      const again = await this.reauth()
      if (ep !== this._epoch) throw new Error('Session expired — reconnect.')
      // The semicolon-leading assignment must stay inside the block. A bare
      // `if (again) ;({ ... })` is an empty if, and the retry would always run.
      if (again) {
        ;({ r, before, ep } = await once())
        // /me can succeed and the retried call can still say the SSO session
        // must be renewed. Classify that 401 too — a plain 401 falls through.
        if (r.status === 401 && ep === this._epoch) {
          await this.rejectIfSsoRenewal(r, ep, 'Session expired — reconnect.')
        }
      }
    } else if (r.status === 401) {
      throw new Error('Session expired — reconnect.')
    }
    if (r.status === 401) {
      // This 401 still belongs to the current session (a definite rejection, or
      // the retry 401'd too). Drop the in-memory token. A personal token's file
      // was already removed by reauth on 401/403; a cookie session's file stays
      // so autoConnect can try /api/auth/me again.
      if (ep === this._epoch) { this._authed = false; this._pat = '' }
      throw new Error('Session expired — reconnect.')
    }
    if (!r.ok) throw new Error(`${path} → ${r.status}`)
    this.absorbCookies(before, r, ep)
    return r.json()
  }

  /** One write attempt. Epoch, server and credentials are the ones at send time,
   *  so a session switch while the response is in flight cannot retarget it. */
  private async doSend(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<{ r: Response; ep: number }> {
    const before = this.jar.header()
    const ep = this._epoch
    const base = this.base
    const pat = this._pat
    const xsrf = this.jar.xsrf()
    const json = body !== undefined
    const r = await fetchT(`${base}${path}`, {
      method,
      headers: officeAuthHeaders({ pat, cookie: before, xsrf, write: true, json }),
      ...(json ? { body: JSON.stringify(body) } : {}),
      ...(pat ? { redirect: 'error' as const } : {})
    })
    this.absorbCookies(before, r, ep)
    return { r, ep }
  }

  /** One POST attempt with the jar's current CSRF token + cookies. */
  private doPost(path: string, body: unknown): Promise<{ r: Response; ep: number }> {
    return this.doSend('POST', path, body)
  }

  /** One DELETE attempt with the jar's current CSRF token + cookies. */
  private doDelete(path: string): Promise<{ r: Response; ep: number }> {
    return this.doSend('DELETE', path)
  }

  /** One PUT attempt with the jar's current CSRF token + cookies. */
  private doPut(path: string, body: unknown): Promise<{ r: Response; ep: number }> {
    return this.doSend('PUT', path, body)
  }

  /** One PATCH attempt with the jar's current CSRF token + cookies. */
  private doPatch(path: string, body: unknown): Promise<{ r: Response; ep: number }> {
    return this.doSend('PATCH', path, body)
  }

  /**
   * 419 (stale CSRF) + 401 (session) self-heal for a write. `ep` is the epoch
   * captured when that attempt was sent, the same way getJson records it.
   * A 401 or 419 that arrives after a sign-out or account switch is not retried
   * and does not clear the new session: the old caller is signed-out/stale.
   * Throws only on a dead session or a transient /me; other statuses are returned
   * so the caller can read the error body.
   */
  private async healWrite(send: () => Promise<{ r: Response; ep: number }>): Promise<Response> {
    let { r, ep } = await send()
    // A Laravel 419 ("Page Expired") is a stale/mismatched XSRF token, NOT a dead
    // session. Silently GET a fresh CSRF token once and retry — otherwise
    // Make-app / Connect-to-office / Generate-team / the cloud-agent switches
    // dead-end on an opaque "419" with no self-heal (e.g. after a durable-token
    // re-auth rotated the session cookie). Never refresh CSRF on a newer session.
    if (!this._pat && r.status === 419 && ep === this._epoch) {
      try {
        const before = this.jar.header()
        const csrfEp = this._epoch
        const base = this.base
        const cr = await fetchRetry(`${base}/api/csrf-token`, { headers: { Accept: 'application/json', Cookie: before } })
        this.absorbCookies(before, cr, csrfEp)
      } catch { /* keep the original 419 below */ }
      if (ep === this._epoch) ({ r, ep } = await send())
    }
    // A 401 (vs 419) is an unauthenticated session, but the durable remember_web
    // token can silently restore it. Re-auth via /api/auth/me once, then retry,
    // before surfacing "Session expired". The retry uses the same epoch: a switch
    // that landed while this write was in flight must not resend it.
    if (r.status === 401 && ep === this._epoch) {
      await this.rejectIfSsoRenewal(r, ep, SIGNED_OUT_MID_SEND)
      const again = await this.reauth()
      if (ep !== this._epoch) throw new Error(SIGNED_OUT_MID_SEND)
      if (again && ep === this._epoch) {
        ;({ r, ep } = await send())
        if (r.status === 401 && ep === this._epoch) {
          await this.rejectIfSsoRenewal(r, ep, SIGNED_OUT_MID_SEND)
        }
      }
    } else if ((r.status === 401 || r.status === 419) && ep !== this._epoch) {
      throw new Error(SIGNED_OUT_MID_SEND)
    }
    if (r.status === 401 || r.status === 419) {
      // The retry's epoch is the one captured when that retry was sent. A switch
      // while the retry was in flight must not be reported as "this session
      // expired" — that sentence makes the UI drop the sign-in that replaced it.
      if (ep !== this._epoch) throw new Error(SIGNED_OUT_MID_SEND)
      this._authed = false
      this._pat = ''
      throw new Error('Session expired — reconnect.')
    }
    return r
  }

  /** PATCH mirror of postJson: same 419 (stale CSRF) + 401 (session) self-heal. */
  private async patchJson(path: string, body: unknown): Promise<any> {
    const r = await this.healWrite(() => this.doPatch(path, body))
    if (!r.ok) throw new Error(`${path} → ${r.status}`)
    if (!/\/(steer|session-presence)$/.test(path)) this._afterWrite() // a roster/office may have changed
    return r.json().catch(() => ({}))
  }

  /** DELETE mirror of postJson: same 419 (stale CSRF) + 401 (session) self-heal. */
  private async deleteJson(path: string): Promise<any> {
    const r = await this.healWrite(() => this.doDelete(path))
    if (!r.ok) throw new Error(`${path} → ${r.status}`)
    if (!/\/(steer|session-presence)$/.test(path)) this._afterWrite() // a roster/office may have changed
    return r.json().catch(() => ({}))
  }

  private async postJson(path: string, body: unknown): Promise<any> {
    const r = await this.postHealed(path, body)
    if (!r.ok) throw new Error(`${path} → ${r.status}`)
    if (!/\/(steer|session-presence)$/.test(path)) this._afterWrite() // a roster/office may have changed
    return r.json()
  }

  /** POST or PUT with the 419 (stale CSRF) + 401 (session) self-heal; returns the
   *  response whatever its status (throws only on a dead session), so a caller can
   *  read an error body. */
  private sendHealed(method: 'POST' | 'PUT', path: string, body: unknown): Promise<Response> {
    return this.healWrite(() => method === 'PUT' ? this.doPut(path, body) : this.doPost(path, body))
  }

  private postHealed(path: string, body: unknown): Promise<Response> {
    return this.sendHealed('POST', path, body)
  }

  private putHealed(path: string, body: unknown): Promise<Response> {
    return this.sendHealed('PUT', path, body)
  }

  /**
   * What "Where it runs" may offer for an office (`GET /api/offices/{slug}/cloud-teammates/options`):
   * the owner's remote/ephemeral opt-in, limits and entitlement — never a secret. null =
   * not available (older server 404, no access, offline) → the dialog stays Local-only.
   * Cached 30 s per office; a create clears it.
   */
  async cloudTeammateOptions(officeSlug: string): Promise<CloudTeammateOptions | null> {
    if (!this._authed || !officeSlug) return null
    const hit = this._cloudOpts.get(officeSlug)
    if (hit && Date.now() - hit.at < 30_000) return hit.value
    try {
      const value = normalizeCloudOptions(await this.getJson(`/api/offices/${encodeURIComponent(officeSlug)}/cloud-teammates/options`))
      this._cloudOpts.set(officeSlug, { at: Date.now(), value })
      return value
    } catch (e) {
      dbg('cloudTeammateOptions', e)
      return null
    }
  }

  private _cloudOpts = new Map<string, { at: number; value: CloudTeammateOptions | null }>()

  /**
   * Create a remote/ephemeral character on its own cloud VM (`POST /api/offices/{slug}/cloud-teammates`).
   * The office creates the character AND its VM; nothing is started here. Errors come
   * back as the server's sentence (403/422 `{error, code}`).
   */
  async createCloudTeammate(officeSlug: string, body: CloudPayload): Promise<
    { ok: true; agent: Record<string, unknown>; taskId: string | null; message: string } | { error: string; code?: string }
  > {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    if (!officeSlug) return { error: 'Pick an office first.' }
    try {
      const r = await this.postHealed(`/api/offices/${encodeURIComponent(officeSlug)}/cloud-teammates`, body)
      const j = (await r.json().catch(() => ({}))) as Record<string, any>
      this._cloudOpts.delete(officeSlug)
      if (!r.ok || j?.success === false) {
        const msg = typeof j?.error === 'string' && j.error ? j.error : typeof j?.message === 'string' && j.message ? j.message
          : r.status === 404 ? 'This office server doesn’t support cloud agents yet.' : `The office refused (HTTP ${r.status}).`
        return { error: msg, ...(typeof j?.code === 'string' ? { code: j.code } : {}) }
      }
      this._afterWrite()
      const d = (j?.data ?? {}) as Record<string, any>
      const agent = d.agent && typeof d.agent === 'object' ? (d.agent as Record<string, unknown>) : {}
      if (agent.id == null) return { error: 'The office did not return the new character.' }
      return { ok: true, agent, taskId: d.taskId != null ? String(d.taskId) : null, message: typeof d.message === 'string' ? d.message : '' }
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) }
    }
  }

  /**
   * The signed-in account's remote/ephemeral preference and included time
   * (`GET /api/account/cloud-agents`). Not signed in → `signed-out` (no request).
   * 404/405 → `unsupported` (older server: both kinds stay available, no credit).
   * Anything else fails soft as `error`.
   */
  async cloudAgents(): Promise<CloudAgentsFetch> {
    if (!this._authed) return { state: 'signed-out' }
    try {
      const account = normalizeCloudAgentsAccount(await this.getJson('/api/account/cloud-agents'))
      if (!account) return { state: 'error', message: 'Pixel Office returned an unexpected cloud-agents response.' }
      return { state: 'ok', account }
    } catch (e) {
      const msg = String((e as Error)?.message ?? e)
      if (/→ 404\b/.test(msg) || /→ 405\b/.test(msg)) return { state: 'unsupported' }
      if (/Session expired|Not connected/.test(msg)) return { state: 'signed-out' }
      dbg('cloudAgents', e)
      return { state: 'error', message: msg }
    }
  }

  /**
   * Save the account preference (`PUT /api/account/cloud-agents`). Both switches
   * go together. The response is the same shape as GET.
   */
  async setCloudAgents(body: CloudAgentsPrefs): Promise<CloudAgentsSave> {
    if (!this._authed) return { error: 'Sign in to Pixel Office first.' }
    if (typeof body?.remote_enabled !== 'boolean' || typeof body?.ephemeral_enabled !== 'boolean') {
      return { error: 'Both remote and ephemeral preferences are required.' }
    }
    try {
      const r = await this.putHealed('/api/account/cloud-agents', {
        remote_enabled: body.remote_enabled,
        ephemeral_enabled: body.ephemeral_enabled
      })
      const j = (await r.json().catch(() => ({}))) as Record<string, unknown>
      if (!r.ok) {
        const err = typeof j.error === 'string' && j.error ? j.error
          : typeof j.message === 'string' && j.message ? j.message
            : r.status === 404 || r.status === 405 ? "Your Pixel Office doesn't report cloud-agent settings yet."
              : `Couldn’t save (${r.status}).`
        return { error: err }
      }
      const account: CloudAgentsAccount | null = normalizeCloudAgentsAccount(j)
      if (!account) return { error: 'Pixel Office returned an unexpected cloud-agents response.' }
      return { ok: true, account }
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) }
    }
  }

  /** The user's offices (for the connect-session picker + the office-rail sort).
   *  Carries the office's recency signal (`lastActivityAt` — the max agent activity
   *  the list endpoint computes via withMax) and its counts so the rail can sort by
   *  most-recently-active without a second round-trip. */
  async offices(): Promise<
    Array<{
      slug: string
      id: number
      name: string
      lastActivityAt?: string | null
      createdAt?: string | null
      agentsCount?: number | null
      onlineAgentsCount?: number | null
      /** Saved "include a team leader" preference (null = never chosen). */
      withLeader?: boolean | null
      /** The user's role in the office: 'owner' may change the leader, 'member'
       *  (a shared office) may not. null = an older server that doesn't say. */
      role?: 'owner' | 'member' | null
      /** The office's team leader (agent id), null = none. */
      leaderAgentId?: string | null
      /** false = the server's office rows have no `leaderAgentId` field at all (an
       *  older pixel-office without team leaders): hide the leader controls. */
      leaderSupported?: boolean
    }>
  > {
    if (!this._authed) throw new Error('Not connected to a pixel-office.')
    // Shared with the roster sweep and the renderer's list poll: one /api/offices per
    // few seconds however many callers ask (writes invalidate it — see _afterWrite).
    const list = await this._cachedOffices(SWEEP_SHARE_MS)
    return list.map((o: any) => ({
      slug: o.slug,
      id: o.id,
      name: o.name,
      lastActivityAt: o.lastActivityAt ?? null,
      createdAt: o.createdAt ?? null,
      agentsCount: typeof o.agentsCount === 'number' ? o.agentsCount : null,
      onlineAgentsCount: typeof o.onlineAgentsCount === 'number' ? o.onlineAgentsCount : null,
      withLeader: typeof o.withLeader === 'boolean' ? o.withLeader : null,
      role: o.role === 'owner' || o.role === 'member' ? o.role : null,
      leaderAgentId: o.leaderAgentId != null && o.leaderAgentId !== '' ? String(o.leaderAgentId) : null,
      // Missing ≠ null: null is "no leader", a missing key is "no leader feature".
      leaderSupported: !!o && typeof o === 'object' && 'leaderAgentId' in o
    }))
  }

  /**
   * Mint a fresh signed setup URL for a chosen office character — the exact same
   * temporary-signed `/api/cli/setup/<token>` URL the office UI's "Connect this
   * agent" modal shows for pasting into `autodev connect --setup-url`. Reads it
   * from the owner-only credentials endpoint (which also re-arms the single-use
   * setup guard), so the picker can feed it straight into the CLI connect path
   * without the user copy-pasting anything.
   */
  async setupUrl(officeSlug: string, agentId: string): Promise<{ ok: true; setupUrl: string } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    try {
      const data = (await this.getJson(`/api/offices/${encodeURIComponent(officeSlug)}/agents/${encodeURIComponent(agentId)}/credentials`))?.data ?? {}
      const url = data.setupUrl as string | undefined
      if (!url) return { error: 'The office did not return a setup URL for this character.' }
      return { ok: true, setupUrl: url }
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) }
    }
  }

  /** Signed in to an office (no request). */
  isConnected(): boolean { return this._authed }

  async listAgents(opts?: { maxAgeMs?: number }): Promise<OfficeAgent[]> {
    return (await this.listAgentsDetailed(opts)).agents
  }

  /**
   * The renderer's office list (IPC office:agents): the shared sweep, with each
   * row's inline sprite replaced by `avatarSprite` (its sheet index) — the renderer
   * fetches each of the 7 sheets ONCE via sprites() and caches it. `fresh` = a
   * user-initiated refresh (no reuse of a recent sweep).
   */
  async agentsForRenderer(fresh = false): Promise<Array<Omit<OfficeAgent, 'avatarUrl'> & { avatarSprite?: number }>> {
    const agents = await this.listAgents({ maxAgeMs: fresh ? 0 : SWEEP_SHARE_MS })
    return agents.map(({ avatarUrl, ...a }) => (avatarUrl ? { ...a, avatarSprite: spriteIndexOf(a.avatarIndex) } : a))
  }

  /** Forget cached office/roster lookups after a write (create/rename/delete…), so the
   *  next list shows it at once instead of after the sweep's share window. */
  private _afterWrite(): void {
    this._sweeps.invalidate()
    this._lookups.invalidate(this._lk('offices'))
  }

  /**
   * listAgents plus WHICH offices' rosters were fetched successfully this time
   * (`rosters`, keyed by lower-cased office slug). An office whose roster request
   * failed is absent from `rosters` — the hosted-office reconcile must never act on
   * it — while its agents stay in `agents` from the last good roster (≤60 s old), so
   * one transient failure doesn't flip that office's presence offline.
   *
   * Single-flight + shared: concurrent callers join one sweep, and a sweep younger
   * than `maxAgeMs` (default SWEEP_SHARE_MS) is reused — so main's presence poll and
   * the renderer's list poll cost one sweep, not two. Rosters are fetched ROSTER_POOL
   * at a time (was strictly sequential: 31 offices ≈ 1.9 s).
   */
  async listAgentsDetailed(opts?: { maxAgeMs?: number }): Promise<SweepResult> {
    if (!this._authed) throw new Error('Not connected to a pixel-office.')
    const r = await this._sweeps.get(this._lk('sweep'), () => this._sweep(), opts?.maxAgeMs ?? SWEEP_SHARE_MS)
    // A leader change made here after this sweep started: show the changed leader,
    // not the sweep's stale flag. Offices whose roster was carried over (not fetched
    // this time) only show the pin; a fresh roster may retire it.
    const agents = pinLeaderRows(this._leaderGuard, r.agents, r.leaderAt ?? -1, (slug) => r.rosters.has(String(slug).toLowerCase()))
    return agents === r.agents ? r : { ...r, agents }
  }

  private async _sweep(): Promise<SweepResult> {
    const ep = this._epoch
    const leaderAt = this._leaderGuard.mark()
    const rosters = new Map<string, OfficeAgent[]>()
    const offices = await this._cachedOffices(SWEEP_SHARE_MS)
    dbg('listAgents: offices', offices.length)
    if (!offices.length) return { agents: [], rosters }
    const { agents: out, rosters: got, errors } = await sweepRosters(offices, (o: any) => this._fetchRoster(o), {
      pool: ROSTER_POOL,
      lastGood: this._lastGoodRoster,
      now: Date.now(),
      carryMs: ROSTER_CARRY_MS,
      record: () => ep === this._epoch,
      // A 401 here means the session died mid-list — surface it, don't hide it.
      isFatal: (e) => !!(e as Error)?.message?.includes('expired')
    })
    for (const [k, v] of got) rosters.set(k, v)
    dbg('listAgents: agents', out.length, errors.length ? `errors=${errors.length}` : '')
    // Never present a silent empty list when every office actually errored —
    // that misleading "No agents" state is the reported bug.
    if (!out.length && errors.length) throw new Error(`Couldn't load agents — ${errors.join('; ')}`)
    return { agents: out, rosters, leaderAt }
  }

  /** One office's roster, mapped to OfficeAgent rows (+ whether the shape was recognised). */
  private async _fetchRoster(o: any): Promise<{ agents: OfficeAgent[]; wellFormed: boolean }> {
    const ags = await this.getJson(`/api/offices/${encodeURIComponent(o.slug)}/agents`)
    // Accept {data:[...]}, {data:{agents:[...]}} or a bare array.
    const arr: any[] = rosterArray(ags)
    this._lookups.set(this._lk(`roster:${String(o.slug).toLowerCase()}`), arr)
    // Only a recognised roster shape counts as a successful fetch.
    const wellFormed = Array.isArray(ags) || Array.isArray(ags?.data) || Array.isArray(ags?.data?.agents) || Array.isArray(ags?.agents)
    const agents: OfficeAgent[] = []
    if (this.ownSessions) {
      this.ownSessions.consider(o.slug, arr.flatMap((a) => {
        const folder = this.idleDefaultFolder?.(o.slug, String(a.id), String(a.slug || a.id))
        return folder ? [{ officeSlug: String(o.slug), agentId: String(a.id), folder }] : []
      }))
      // Bounded: on a very busy machine the list comes with the last known answer.
      await Promise.race([this.ownSessions.refresh(OWN_SESSION_FRESH_MS), new Promise((r) => setTimeout(r, 1500))])
    }
    for (const a of arr) {
      const avatarIndex = typeof a.avatarIndex === 'number' ? a.avatarIndex : undefined
      agents.push(applyOwnSession({
        office: o.name, officeSlug: o.slug, id: a.id, name: String(a.name ?? a.slug ?? 'Agent'), slug: a.slug,
        // Presence is online over EITHER transport: a WebSocket (loop/spawn +
        // the mcp-operate bridge) OR a pure office-MCP poll (an operate-mode TUI
        // whose only office link is its .mcp.json). The old `isConnected ?? online`
        // saw only the WS flag, so a genuinely-working operate agent (presence:
        // 'mcp', isConnected:false) read OFFLINE — the shared root cause of the
        // stuck "connecting…"/OFFLINE badge. See officePresence.ts.
        status: a.status, online: isOfficeAgentPresent(a), provider: a.provider, model: a.model,
        avatarIndex, color: a.color, emoji: a.emoji,
        // The pixel-art sprite (CSP-safe data: URI, one shared string per sheet) for
        // office-bound local agents in main; the renderer IPC swaps it for its index.
        avatarUrl: await this.spriteDataUrl(avatarIndex),
        isLeader: a.isLeader === true,
        ...(isCloudOfficeRow(a) ? { cloud: true } : {}),
        role: typeof a.role === 'string' && a.role.trim() ? a.role.trim().slice(0, 120) : undefined,
        reach: ['loop', 'wake', 'check', 'offline'].includes(a.reach) ? a.reach : undefined,
        wake: wakeOf(a.wake),
        machineHere: machineHereOf(a.host, machineSelf()),
        hostPlace: hostPlaceOf(a.host, machineSelf()),
        signIn: officeSignInOf(a),
        providerWait: officeAgentProviderWait(a, Date.now()) ?? undefined
      }, this.ownSessions?.view(o.slug, String(a.id)) ?? null))
    }
    return { agents, wellFormed }
  }

  /**
   * Rosters of just these offices (lower-cased slug → agents), SUCCESSFUL fetches
   * only — the hosted-office reconcile while the window is hidden, without paying
   * for a sweep of every office.
   */
  async rostersFor(slugs: string[]): Promise<Map<string, OfficeAgent[]>> {
    const rosters = new Map<string, OfficeAgent[]>()
    if (!this._authed || !slugs.length) return rosters
    const want = new Set(slugs.map((x) => String(x).toLowerCase()))
    const offices = (await this._cachedOffices(SWEEP_SHARE_MS)).filter((o: any) => want.has(String(o.slug).toLowerCase()))
    const results = await mapPool(offices, ROSTER_POOL, (o: any) => this._fetchRoster(o))
    results.forEach((r, i) => { if (r.ok && r.value.wellFormed) rosters.set(String(offices[i].slug).toLowerCase(), r.value.agents) })
    return rosters
  }

  /** Prepare a scratch workspace with this agent's office-MCP wired, so a PTY
   *  running `claude` there operates the character. Returns the cwd to spawn in. */
  /**
   * Create a new office character (agent row) in an office — the in-app equivalent
   * of the office UI's "+ Agent". Returns the minted id/slug so the caller can
   * immediately Operate it. Mirrors the shape connectSession already posts.
   */
  async createCharacter(
    officeId: number,
    name: string,
    opts?: { avatarIndex?: number; color?: string; emoji?: string; folder?: string }
  ): Promise<{ ok: true; id: string; slug: string; name: string } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    const nm = String(name ?? '').replace(/[^\w .-]+/g, '').trim().slice(0, 20)
    if (!nm) return { error: 'Give the character a name.' }
    if (!officeId) return { error: 'Pick an office.' }
    // Clamp appearance to safe shapes (sprite index 0..6, #rrggbb hex, one emoji glyph);
    // any invalid/absent value falls back to the historical defaults so the row always
    // creates. Provider/model are NOT set here — the caller PATCHes them after create.
    const rawIdx = Number(opts?.avatarIndex)
    const avatarIndex = Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx <= 6 ? rawIdx : 0
    const color = /^#[0-9a-fA-F]{6}$/.test(String(opts?.color ?? '')) ? String(opts!.color) : '#00d4ff'
    const emoji = String(opts?.emoji ?? '').trim().slice(0, 8) || '🤖'
    // The folder dialog passes the chosen folder. A key already there belongs to
    // another character — refuse BEFORE the office creates anyone, and write nothing.
    const folder = typeof opts?.folder === 'string' ? opts.folder.trim() : ''
    if (folder && folderHasOfficeKey(folder)) return { error: BOUND_FOLDER_ERROR }
    try {
      const created = (await this.postJson('/api/agents', { name: nm, officeId, avatarIndex, color, emoji }))?.data ?? {}
      if (!created.id) return { error: 'The office did not return a new character.' }
      return { ok: true, id: String(created.id), slug: String(created.slug ?? ''), name: nm }
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) }
    }
  }

  /**
   * Deliver an INSTANT message (steer) to an office character — live over its WS,
   * mid-turn if the agent supports it. Unlike the local-agent composer (which only
   * appends a TODO task), this hits the office's real steer endpoint so a connected
   * character reacts right away. A steer has no server-side queue: if the character
   * is offline it evaporates, which the caller should surface.
   */
  async steer(agentId: string, text: string): Promise<SteerAnswer | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    const msg = String(text ?? '').replace(/\r?\n+/g, ' ').trim()
    if (!msg) return { error: 'Message is empty.' }
    try {
      // The office says whether a live socket took it, or it became a task the
      // character picks up when it next asks for its tasks (TaskController::steer).
      const r = await this.postJson(`/api/agents/${encodeURIComponent(agentId)}/steer`, { text: msg })
      return steerAnswerOf(r?.data)
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) }
    }
  }

  /** Tell the office which of the user's own sessions run here, all in one request.
   *  Presence only: it delivers, acks and logs nothing (pixel-office
   *  SessionPresenceController). `app` tells two computers' reports apart. */
  async reportSessionPresence(app: string, sessions: SessionReport[]): Promise<ReportResult | 'unsupported'> {
    if (!this._authed) throw new Error('Not connected to a pixel-office.')
    try {
      return ((await this.postJson('/api/session-presence', { app, sessions }))?.data?.results ?? {}) as ReportResult
    } catch (e) {
      if (/→ (404|405)$/.test(String((e as Error)?.message ?? e))) return 'unsupported'
      throw e
    }
  }

  /** Whether the office's last known roster has this character. */
  onRoster(officeSlug: string, agentId: string): boolean {
    return !!this._lastGoodRoster.get(String(officeSlug).toLowerCase())?.agents.some((a) => String(a.id) === String(agentId))
  }

  /**
   * One-click PERMANENT SyntheticMem memory for an office character. The app can't
   * hold SyntheticMem's server-only master key, so it asks the connected
   * pixel-office to MINT a permanent agent key on the character's behalf:
   *   POST {base}/api/agents/synthetic-mem/provision
   *   Authorization: Bearer <that character's own office api_key>
   * The agent api_key is fetched from the owner-only credentials endpoint (the same
   * source operate()/ensureWorkspace() already read), so the renderer never has to
   * hold it. Responses:
   *   • 200 → { ok, key, mcpUrl, permanent }  (a permanent `agt_` key + MCP URL)
   *   • 409 → { disabled:true }  (SyntheticMem not enabled on this server — the
   *            caller falls back to the free 24h demo-key flow)
   *   • 401 → { error }  (the character's office key was rejected)
   * The minted key is returned ONLY so the caller can wire the server through the
   * CLI seam; it is never logged.
   */
  async syntheticMemProvision(
    officeSlug: string,
    agentId: string
  ): Promise<{ ok: true; key: string; mcpUrl: string; permanent: boolean } | { disabled: true } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    let apiKey: string | undefined
    try {
      const creds = (await this.getJson(`/api/offices/${encodeURIComponent(officeSlug)}/agents/${encodeURIComponent(agentId)}/credentials`))?.data ?? {}
      apiKey = creds.apiKey as string | undefined
    } catch (e) {
      return { error: `Couldn't fetch this character's office key — ${String((e as Error)?.message ?? e)}` }
    }
    if (!apiKey) return { error: 'No office key for this character — it may lack office-MCP access.' }
    try {
      // Authenticated with the AGENT key (Bearer), not the session cookie — so no
      // CSRF/cookie dance; a dedicated fetch keeps the agent key off the shared jar.
      const r = await fetchT(`${this.base}/api/agents/synthetic-mem/provision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
        body: '{}'
      })
      if (r.status === 409) return { disabled: true }
      if (r.status === 401) return { error: 'This character’s office key was rejected (401) — reconnect it to the office.' }
      const j = (await r.json().catch(() => ({}))) as { key?: string; mcp_url?: string; permanent?: boolean; disabled?: boolean; error?: string }
      // Some servers answer "disabled" with a 200 body rather than a 409.
      if (j && j.disabled) return { disabled: true }
      if (!r.ok) return { error: j.error || `Memory provisioning failed (${r.status})` }
      const key = typeof j.key === 'string' ? j.key.trim() : ''
      if (!key) return { error: 'The office did not return a memory key.' }
      // The MCP URL lives on SyntheticMem's own origin (not the office origin), so
      // the same-origin safeMcpUrl check can't be used — require https and fall back
      // to the public endpoint otherwise, so a bad value can't downgrade the link.
      const mcpUrl = typeof j.mcp_url === 'string' && isSecureBaseUrl(j.mcp_url) ? j.mcp_url : 'https://syntheticmem.com/api/mcp'
      return { ok: true, key, mcpUrl, permanent: j.permanent !== false }
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) }
    }
  }

  /**
   * Fetch an office character's conversation for the in-app Chat tab. The local
   * app only knows the agent's ENDPOINT SLUG (from its wsUrl `endpoint=<slug>`) —
   * not the numeric office-agent id the message/hook APIs key on — so resolve the
   * agent (and its office) first, matching `agentRef` against each office agent's
   * id OR slug. `officeSlug` is an optional hint; when it doesn't resolve we scan
   * every office the user owns.
   *
   * Two server feeds are merged into one chat story, mirroring the web
   * AgentChatTab: `/api/messages?agentId=` (steers, A2A, status/celebrate bubbles)
   * and `/api/hooks/events` narration (the agent's own `agent_message`/
   * `notification` prose + `user_prompt_submit`). Returns the resolved `agentId`
   * so the Chat composer can steer the right character.
   */
  async messages(officeSlug: string, agentRef: string): Promise<{ ok: true; agentId: string; agentName: string; messages: OfficeMessage[] } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    const ref = String(agentRef ?? '').toLowerCase()
    if (!ref) return { error: 'This agent is not linked to an office.' }
    try {
      const offices = await this._cachedOffices()
      if (!offices.length) return { error: 'No offices found for this account.' }
      // Prefer the hinted office, then fall back to scanning all of them (cached
      // lookups; a miss re-fetches fresh before giving up).
      const matched = await this._resolveAgentRef(officeSlug, agentRef)
      if (!matched) return { error: 'This agent could not be found in any of your offices.' }
      const { officeId, agentId, agentName } = matched
      // Both feeds in parallel; either failing degrades gracefully to the other.
      // The narration comes from the shared newest-first hook head (a small newest
      // window per poll, not the full 120-row / ~1 MB page every 4 s).
      const [feed, hooks] = await Promise.all([
        this.getJson(`/api/messages?agentId=${encodeURIComponent(agentId)}`).catch(() => ({ data: [] })),
        this._hookPage(officeId, agentId, 120)
      ])
      const out: OfficeMessage[] = []
      // 1. Office message feed — steers / A2A / status bubbles.
      for (const m of (Array.isArray(feed?.data) ? feed.data : [])) {
        const row = messageRowToChat(m, agentName)
        if (row) out.push(row)
      }
      // 2. Narration hook events — the agent's own prose + user prompts.
      for (const ev of hooks.rows) {
        const row = hookRowToChat(ev, agentName)
        if (row) out.push(row)
      }
      // Oldest → newest; a stable id tiebreak keeps same-timestamp rows deterministic.
      out.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
      // Collapse consecutive assistant bubbles with identical text (grok/opencode
      // resend cumulative narration snapshots) so the feed doesn't stutter.
      const deduped: OfficeMessage[] = []
      for (const row of out) {
        const prev = deduped[deduped.length - 1]
        if (prev && prev.role === row.role && prev.text === row.text) continue
        deduped.push(row)
      }
      return { ok: true, agentId, agentName, messages: deduped }
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) }
    }
  }

  /**
   * Resolve a local agent ref (its office-agent id OR endpoint slug) to the
   * numeric office id + agent id + display name, scanning the user's offices
   * (hinted `officeSlug` first). Shared by the agent-events reader; mirrors the
   * resolution `messages()` does inline. Rethrows a session-expiry so the caller
   * surfaces it; returns null when the agent is in none of the user's offices.
   */
  /**
   * Resolve an office SLUG → its numeric `officeId` (and its agent roster, as a
   * `agentId → name` map for labeling office-wide events). Mirrors the office-id
   * resolution `_resolveAgentRef` does, but for the whole office rather than one
   * agent. Returns null when the slug matches no accessible office.
   */
  private async _resolveOfficeId(officeSlug: string): Promise<{ officeId: number; names: Map<string, string> } | null> {
    const slug = String(officeSlug ?? '').toLowerCase()
    if (!slug) return null
    const find = (list: any[]): any => list.find((x: any) => String(x.slug).toLowerCase() === slug)
    // Cached (≤30 s) — a miss (an office created since) re-fetches once, fresh.
    const o = find(await this._cachedOffices()) ?? find(await this._cachedOffices(0))
    if (!o) return null
    const names = new Map<string, string>()
    try {
      for (const a of await this._cachedRoster(o.slug)) names.set(String(a.id), String(a.name ?? a.slug ?? 'Agent'))
    } catch (e) {
      if ((e as Error)?.message?.includes('expired')) throw e
      /* roster lookup is best-effort — events still render with fallback labels */
    }
    return { officeId: o.id, names }
  }

  /** An event named an agent the cached roster doesn't know (a character added
   *  since): let the NEXT lookup re-fetch the roster — at most every 10 s, so a
   *  deleted character's old events can't turn every poll into a roster fetch. */
  private _rosterMiss(officeSlug: string): void {
    const key = this._lk(`roster:${String(officeSlug).toLowerCase()}`)
    if (this._lookups.age(key) > 10_000) this._lookups.invalidate(key)
  }

  /**
   * The newest `limit` rows of a `/api/hooks/events` feed (office-wide when
   * `agentId` is ''), newest-first, from a cached head kept fresh by a SMALL newest
   * window (round-3 item 2: full pages were 0.7–1.4 MB every 4 s per feed). The
   * window must overlap the head or come back short; otherwise — or when the head is
   * shallower than asked, or HOOK_FULL_REFRESH_MS old — a full page is fetched, so no
   * row can ever be skipped. Concurrent / back-to-back callers of the same feed
   * (Events rail, card latest-line, chat, Room) share one request. A failed fetch
   * serves the last head (or nothing), like the old `.catch(() => ({ data: [] }))`.
   */
  private async _hookPage(officeId: number | string, agentId: string, limit: number, insert = true): Promise<{ rows: any[]; hasMore: boolean; total: number; nextBefore: number | null }> {
    const depth = Math.max(1, Math.min(500, Math.trunc(Number(limit)) || 200))
    const key = this._lk(`hooks:${officeId}|${agentId}`)
    const slice = (h: HookHead | undefined): { rows: any[]; hasMore: boolean; total: number; nextBefore: number | null } => {
      const rows = h ? h.rows.slice(0, depth) : []
      const last = rows[rows.length - 1]
      const total = h ? Math.max(h.total, rows.length) : 0
      return { rows, hasMore: !!h && (h.hasMore || h.rows.length > rows.length || total > rows.length), total, nextBefore: last ? Number(last.id) : null }
    }
    const pending = this._hookInflight.get(key)
    if (pending) await pending.catch(() => undefined)
    const cur = this._hookHeads.get(key)
    if (cur && cur.depth >= depth && Date.now() - cur.at < HOOK_SHARE_MS) return slice(cur)
    const again = this._hookInflight.get(key)
    if (again) {
      const h = await again.catch(() => undefined)
      if (h && h.depth >= depth) return slice(h)
    }
    const p = this._refreshHookHead(key, officeId, agentId, Math.max(depth, cur?.depth ?? 0), cur, insert)
      .finally(() => { if (this._hookInflight.get(key) === p) this._hookInflight.delete(key) })
    this._hookInflight.set(key, p)
    try { return slice(await p) } catch { return slice(this._hookHeads.get(key)) }
  }

  /** `insert: false` — a one-off read: refresh a held head, never add one (HeadLru). */
  private async _refreshHookHead(key: string, officeId: number | string, agentId: string, depth: number, cur: HookHead | undefined, insert = true): Promise<HookHead> {
    const ep = this._epoch
    const base = `/api/hooks/events?office_id=${encodeURIComponent(String(officeId))}${agentId ? `&agent_id=${encodeURIComponent(agentId)}` : ''}&order=desc`
    const totalOf = (raw: any, fallback: number): number => (typeof raw?.total === 'number' ? raw.total : fallback)
    const full = async (): Promise<HookHead> => {
      const raw = await this.getJson(`${base}&limit=${depth}`)
      const rows: any[] = Array.isArray(raw?.data) ? raw.data : []
      const now = Date.now()
      return { rows, depth, hasMore: !!raw?.hasMore, total: totalOf(raw, rows.length), totalExact: typeof raw?.total === 'number', fullAt: now, at: now, window: nextWindowSize(0) }
    }
    // After a full page, size the next window by how many rows were NEW since the
    // head we had — a busy feed (> the window per poll) must not loop window→full.
    const fullAfter = async (): Promise<HookHead> => {
      const h = await full()
      if (cur?.rows.length) {
        const knownMax = Math.max(...cur.rows.map((r) => Number(r.id)))
        h.window = nextWindowSize(h.rows.filter((r) => Number(r.id) > knownMax).length)
      }
      return h
    }
    let h: HookHead
    if (!cur || !cur.rows.length || cur.depth < depth || Date.now() - cur.fullAt > HOOK_FULL_REFRESH_MS) {
      h = await fullAfter()
    } else {
      const w = cur.window
      const raw = await this.getJson(`${base}&limit=${w}`)
      const win: any[] = Array.isArray(raw?.data) ? raw.data : []
      // Exact totals (same filter, before/after) also catch rows below the window.
      const m = mergeNewestWindow(cur.rows, win, w, cur.depth, cur.totalExact && typeof raw?.total === 'number' ? { prev: cur.total, now: raw.total } : undefined)
      if (m.gap) h = await fullAfter()
      else {
        h = {
          rows: m.rows, depth: cur.depth, hasMore: cur.hasMore || m.trimmed, total: totalOf(raw, cur.total), totalExact: typeof raw?.total === 'number',
          fullAt: cur.fullAt, at: Date.now(), window: nextWindowSize(m.added)
        }
      }
    }
    if (ep === this._epoch) this._hookHeads.set(key, h, insert)
    return h
  }

  private async _resolveAgentRef(officeSlug: string, agentRef: string): Promise<{ officeId: number; agentId: string; agentName: string } | null> {
    const ref = String(agentRef ?? '').toLowerCase()
    if (!ref) return null
    // Pass 1 uses the 30 s lookup cache; only a miss (a character / office created
    // since) pays for a fresh scan.
    for (const maxAge of [undefined, 0] as const) {
      const offices = await this._cachedOffices(maxAge)
      if (!offices.length) return null
      const ordered = officeSlug
        ? [...offices].sort((a: any, b: any) =>
            (String(b.slug).toLowerCase() === officeSlug.toLowerCase() ? 1 : 0) -
            (String(a.slug).toLowerCase() === officeSlug.toLowerCase() ? 1 : 0))
        : offices
      for (const o of ordered) {
        try {
          const arr = await this._cachedRoster(o.slug, maxAge)
          const a = arr.find((x) => String(x.id).toLowerCase() === ref || String(x.slug).toLowerCase() === ref)
          if (a) return { officeId: o.id, agentId: String(a.id), agentName: String(a.name ?? a.slug ?? 'Agent') }
        } catch (e) {
          if ((e as Error)?.message?.includes('expired')) throw e
          /* skip an office we couldn't list — keep scanning */
        }
      }
    }
    return null
  }

  /**
   * Fetch the focused office character's recent SERVER-SIDE hook events — the same
   * authoritative feed the web "Events" tab renders (`GET /api/hooks/events`
   * filtered by `office_id` + `agent_id`, newest-first). Unlike the local
   * `.autodev/hooks-events.jsonl`, this is written by the OFFICE regardless of
   * provider (grok-tui headless loops don't reliably write the local file), so the
   * app can SHOW what a working agent is actually doing instead of trusting a
   * heuristic badge. Read-only + resilient: resolves the agent like messages()
   * does, returns a compact newest-first list.
   */
  async agentEvents(officeSlug: string, agentRef: string, limit = 200, before?: number): Promise<{ ok: true; agentId: string; agentName: string; events: OfficeEvent[]; nextBefore: number | null; hasMore: boolean; total: number } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    if (!String(agentRef ?? '').trim()) return { error: 'This agent is not linked to an office.' }
    try {
      const matched = await this._resolveAgentRef(officeSlug, agentRef)
      if (!matched) return { error: 'This agent could not be found in any of your offices.' }
      const { officeId, agentId, agentName } = matched
      // Server clamps to 500; default to a deep first page so the panel matches the
      // pixel-office web depth immediately (older pages walk back via `before`).
      const lim = Math.max(1, Math.min(500, Math.trunc(Number(limit)) || 200))
      const beforeParam = Number.isFinite(before) && (before as number) > 0 ? `&before=${Math.trunc(before as number)}` : ''
      // The live head (no `before`) comes from the shared newest-window cache;
      // older pages go straight to the server.
      const raw: any = beforeParam
        ? await this.getJson(
          `/api/hooks/events?office_id=${encodeURIComponent(String(officeId))}&agent_id=${encodeURIComponent(agentId)}&limit=${lim}&order=desc${beforeParam}`
        ).catch(() => ({ data: [] }))
        : await this._hookPage(officeId, agentId, lim).then((h) => ({ data: h.rows, nextBefore: h.nextBefore, hasMore: h.hasMore, total: h.total }))
      const rows: any[] = Array.isArray(raw?.data) ? raw.data : []
      const events: OfficeEvent[] = []
      for (const ev of rows) {
        const evt = String(ev.eventType ?? '').trim()
        if (!evt) continue
        const tool = String(ev.toolName ?? '').trim() || undefined
        const msg = String(ev.message ?? ev.reasoning ?? '').replace(/\s+/g, ' ').trim()
        // Prose message wins as the label; else a compact tool/status descriptor.
        const text = (msg || (tool ? `${evt} · ${tool}` : evt)).slice(0, 400)
        events.push({ id: `e-${ev.id}`, at: Date.parse(ev.createdAt) || 0, evt, tool, text, ...hookRowDetail(ev) })
      }
      // The server returns newest-first (order=desc); enforce it defensively.
      events.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
      const nextBefore = typeof raw?.nextBefore === 'number' ? raw.nextBefore : null
      const hasMore = !!raw?.hasMore
      const total = typeof raw?.total === 'number' ? raw.total : events.length
      return { ok: true, agentId, agentName, events, nextBefore, hasMore, total }
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) }
    }
  }

  /**
   * The LIVE head of an events feed — the whole office (`agentRef` empty) or one
   * character — for the shared renderer poll (services/officeEventsFeed). Same
   * rows as officeEvents()/agentEvents(), but a caller presenting the `token` of
   * its previous response gets only rows that are NEW or CHANGED since then
   * (`delta: true`); any other token gets the full page. Paging older rows
   * (`before`) stays on officeEvents()/agentEvents().
   */
  async eventsFeed(officeSlug: string, agentRef: string, limit = 200, token?: string | null): Promise<{ ok: true; events: Array<OfficeEvent & { agentId?: string; agentName?: string }>; nextBefore: number | null; hasMore: boolean; total: number; token: string; delta: boolean } | { error: string }> {
    const ref = String(agentRef ?? '').trim()
    const r = ref ? await this.agentEvents(officeSlug, ref, limit) : await this.officeEvents(officeSlug, limit)
    if (!('ok' in r)) return r
    const feed = `${this._lk('')}${String(officeSlug).toLowerCase()}|${ref.toLowerCase()}|${limit}`
    const d = this._evDelta.diff(feed, token, r.events)
    return { ok: true, events: d.rows, nextBefore: r.nextBefore, hasMore: r.hasMore, total: r.total, token: d.token, delta: d.delta }
  }

  /**
   * The office ROOM feed (round-3 item 5) — ONE office-wide poll instead of a
   * messages + 120-row hook-events poll per character every 4 s.
   *   • messages: the caller passes the `after` it got last time. null (first load,
   *     reload, evicted room) SEEDS from each character's newest rows and returns the
   *     newest seeded row's cursor; a cursor reads the office-scoped ascending feed
   *     `/api/offices/{id}/replay/messages` forward from it (never from null — that
   *     route starts at the OLDEST row; an empty seed reads it from now − 1 h via
   *     `from=`). A server without that route falls back to
   *     per-character `/api/messages` (cursor stays null) for 5 min before retrying.
   *     See fetchRoomMessages.
   *   • narration: the office-wide hook head (_hookPage, shared with the Events rail /
   *     card latest-line) mapped to chat rows; `token` works like eventsFeed — the
   *     current token gets only new/changed rows, any other token the full set.
   * Rows carry `agentId`; the renderer maps them onto the room's characters.
   */
  async roomFeed(officeSlug: string, after?: string | null, token?: string | null): Promise<
    | { ok: true; messages: Array<OfficeMessage & { agentId: string }>; after: string | null; narration: Array<OfficeMessage & { agentId: string }>; token: string; delta: boolean }
    | { error: string }
  > {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    if (!String(officeSlug ?? '').trim()) return { error: 'No office is open.' }
    try {
      const matched = await this._resolveOfficeId(officeSlug)
      if (!matched) return { error: 'This office could not be found.' }
      const { officeId, names } = matched
      const nameOf = (id: string): string => names.get(id) || 'Agent'
      const tag = (row: OfficeMessage | null, agentId: string): (OfficeMessage & { agentId: string }) | null => (row ? { ...row, agentId } : null)

      const msgsP = (async (): Promise<{ rows: Array<OfficeMessage & { agentId: string }>; after: string | null }> => {
        const rows: Array<OfficeMessage & { agentId: string }> = []
        const push = (m: any): void => {
          const agentId = String(m?.agentId ?? m?.agent_id ?? '').trim()
          if (!agentId) return // per-character feeds never carried office-level rows
          const r = tag(messageRowToChat(m, nameOf(agentId)), agentId)
          if (r) rows.push(r)
        }
        const legacyKey = String(officeId)
        const isFatal = (e: unknown): boolean => !!(e as Error)?.message?.includes('expired')
        const r = await fetchRoomMessages({
          after: after ? String(after) : null,
          agentIds: [...names.keys()],
          pool: ROSTER_POOL,
          overlapS: ROOM_CURSOR_OVERLAP_S,
          maxPages: 4,
          getNewest: (id) => this.getJson(`/api/messages?agentId=${encodeURIComponent(id)}`),
          getReplayPage: (cursor, fromIso) => this.getJson(`/api/offices/${encodeURIComponent(String(officeId))}/replay/messages?limit=500${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}${fromIso ? `&from=${encodeURIComponent(fromIso)}` : ''}`),
          legacy: {
            blocked: () => Date.now() < (this._roomLegacyUntil.get(legacyKey) ?? 0),
            block: () => { this._roomLegacyUntil.set(legacyKey, Date.now() + 5 * 60_000) }
          },
          isFatal,
          // Only a missing route (older server) switches to per-character polling;
          // a transient 5xx / timeout just fails this poll.
          isMissingRoute: (e) => / → 404$/.test(String((e as Error)?.message ?? ''))
        })
        for (const m of r.raw) push(m)
        return { rows, after: r.after }
      })()

      // A FULL load (no valid token: Room just opened / reload / after an error) also
      // reads each character's own 120-row head ONCE — the depth the per-character
      // chat had — so a quiet character's narration isn't crowded out of the
      // office-wide head by busy ones. Live polls then use the office head only.
      const full = !token || !this._roomDelta.has(`room|${this._lk('')}${String(officeSlug).toLowerCase()}`, token)
      const perAgent = full
        // insert=false: one head per character must not evict the live heads (HeadLru).
        ? mapPool([...names.keys()], ROSTER_POOL, (id) => this._hookPage(officeId, id, 120, false))
        : Promise.resolve([])
      const [msgs, hooks, agentHeads] = await Promise.all([msgsP, this._hookPage(officeId, '', ROOM_HOOK_DEPTH), perAgent])
      const narration: Array<OfficeMessage & { agentId: string }> = []
      const seen = new Set<string>()
      const addHook = (ev: any): void => {
        const agentId = String(ev?.agentId ?? ev?.agent_id ?? '').trim()
        if (!agentId || seen.has(`${agentId}|${ev?.id}`)) return
        seen.add(`${agentId}|${ev?.id}`)
        const r = tag(hookRowToChat(ev, nameOf(agentId)), agentId)
        if (r) narration.push(r)
      }
      for (const ev of hooks.rows) addHook(ev)
      for (const h of agentHeads) if (h.ok) for (const ev of h.value.rows) addHook(ev)
      const feed = `room|${this._lk('')}${String(officeSlug).toLowerCase()}`
      const d = this._roomDelta.diff(feed, token, narration)
      return { ok: true, messages: msgs.rows, after: msgs.after, narration: d.rows, token: d.token, delta: d.delta }
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) }
    }
  }

  /**
   * Fetch the WHOLE office's recent hook events — every agent's stream, newest-first,
   * with each row labeled by its agent NAME (like the pixel-office web "Hook Events"
   * All tab / Room stream). Same authoritative feed as `agentEvents`, but filtered by
   * `office_id` ONLY (no `agent_id`), then each event's `agent_id` is mapped to a name
   * from the office roster (resolved once and cached for the batch). Read-only +
   * resilient; fails soft to `{ error }`.
   */
  async officeEvents(officeSlug: string, limit = 200, before?: number): Promise<{ ok: true; events: Array<OfficeEvent & { agentId: string; agentName: string }>; nextBefore: number | null; hasMore: boolean; total: number } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    if (!String(officeSlug ?? '').trim()) return { error: 'No office is open.' }
    try {
      const matched = await this._resolveOfficeId(officeSlug)
      if (!matched) return { error: 'This office could not be found.' }
      const { officeId, names } = matched
      let rosterMiss = false
      const lim = Math.max(1, Math.min(500, Math.trunc(Number(limit)) || 200))
      const beforeParam = Number.isFinite(before) && (before as number) > 0 ? `&before=${Math.trunc(before as number)}` : ''
      const raw: any = beforeParam
        ? await this.getJson(
          `/api/hooks/events?office_id=${encodeURIComponent(String(officeId))}&limit=${lim}&order=desc${beforeParam}`
        ).catch(() => ({ data: [] }))
        : await this._hookPage(officeId, '', lim).then((h) => ({ data: h.rows, nextBefore: h.nextBefore, hasMore: h.hasMore, total: h.total }))
      const rows: any[] = Array.isArray(raw?.data) ? raw.data : []
      const events: Array<OfficeEvent & { agentId: string; agentName: string }> = []
      for (const ev of rows) {
        const evt = String(ev.eventType ?? '').trim()
        if (!evt) continue
        const tool = String(ev.toolName ?? '').trim() || undefined
        const msg = String(ev.message ?? ev.reasoning ?? '').replace(/\s+/g, ' ').trim()
        const text = (msg || (tool ? `${evt} · ${tool}` : evt)).slice(0, 400)
        const agentId = String(ev.agentId ?? ev.agent_id ?? '').trim()
        const agentName = names.get(agentId) || 'Agent'
        if (agentId && !names.has(agentId)) rosterMiss = true
        events.push({ id: `e-${ev.id}`, at: Date.parse(ev.createdAt) || 0, evt, tool, text, agentId, agentName, ...hookRowDetail(ev) })
      }
      events.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
      if (rosterMiss) this._rosterMiss(officeSlug)
      const nextBefore = typeof raw?.nextBefore === 'number' ? raw.nextBefore : null
      const hasMore = !!raw?.hasMore
      const total = typeof raw?.total === 'number' ? raw.total : events.length
      return { ok: true, events, nextBefore, hasMore, total }
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) }
    }
  }

  /**
   * Resolve the raw-TUI launch command for an Operate pane so it RESUMES the
   * agent's existing session instead of starting a blank one (the Operate path is
   * separate from the loop, so without this a "Connect & operate" always opened a
   * fresh chat and lost all prior context).
   *
   * grok resumes via `--continue` (NOT `--resume <id>`): a per-turn re-launch with
   * an id WE computed is fragile — a stale id or a cwd-encoding/realpath mismatch
   * makes grok error on resume and silently fall back to a FRESH, stateless session
   * (the observed post-turn-1 stall: a blank session with only the system prompt +
   * skill reminders, no task, so grok idles forever). `grok --continue` lets grok
   * resolve the newest session for the real cwd itself, immune to our id drift. The
   * command shape lives in the pure, unit-tested `buildOperateCommand`; here we only
   * supply the session-PRESENCE boolean it needs.
   *
   * POISON/EMPTY GUARD: the raw Operate pane has no poison self-heal, so we only
   * treat grok as resumable when a `chat_history.jsonl` exists and is non-empty —
   * a first connect on a fresh scratch dir legitimately has no session → bare.
   */
  private resolveOperateCommand(dir: string, provider: string, fresh = false): string {
    const hasResumableGrokSession =
      String(provider ?? '').toLowerCase().startsWith('grok') && this.newestGrokSession(dir) !== null
    return buildOperateCommand(provider, hasResumableGrokSession, fresh)
  }

  /**
   * Newest grok session UUID for a workspace dir whose chat_history.jsonl is present
   * and non-empty, or null. grok keys its store by the URL-encoded cwd (raw AND
   * realpath — the scratch dir can resolve through a symlink), newest mtime wins.
   */
  private newestGrokSession(dir: string): string | null {
    const grokHome = process.env['GROK_HOME'] || join(homedir(), '.grok')
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    const roots = new Set<string>([dir])
    try { roots.add(realpathSync(dir)) } catch { /* ignore */ }
    let best: { id: string; mtime: number } | null = null
    for (const r of roots) {
      const base = join(grokHome, 'sessions', encodeURIComponent(r))
      if (!existsSync(base)) continue
      try {
        for (const e of readdirSync(base, { withFileTypes: true })) {
          if (!e.isDirectory() || !isUuid.test(e.name)) continue
          const sessionDir = join(base, e.name)
          // Poison/empty guard: skip sessions with no usable transcript.
          const hist = join(sessionDir, 'chat_history.jsonl')
          try { if (!existsSync(hist) || statSync(hist).size === 0) continue } catch { continue }
          let m = 0
          try { m = statSync(sessionDir).mtimeMs } catch { /* ignore */ }
          if (!best || m > best.mtime) best = { id: e.name, mtime: m }
        }
      } catch { /* ignore */ }
    }
    return best?.id ?? null
  }

  /** `separate`: the user chose an agent of its own next to their session → a new
   *  conversation. `conversationInUse` is asked last, right before the command is handed
   *  out, for a character in its default folder: unless 'no', the folder's conversation
   *  isn't continued, and `note` says why a new one was started. `loopWouldJoin`: the same
   *  for a runner that is a loop, which can't start a new one and is refused. */
  async operate(
    officeSlug: string, agentId: string, agentSlug: string, provider = '',
    opts: { separate?: boolean; conversationInUse?: (dir: string, provider: string) => Promise<'yes' | 'no' | 'unknown'>; loopWouldJoin?: (dir: string, provider: string) => Promise<boolean> } = {}
  ): Promise<{ ok: true; cwd: string; mcpUrl: string; command: string; launch?: DirectPtyLaunch; note?: string } | { error: string }> {
    const refused = sessionOperateRefusal(officeSlug, agentId, agentSlug)
    if (refused) return { error: refused }
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    // A character with no runner of its own operates on the user's default runner
    // (Settings → Default runner & model); unset → '' = the historic claude TUI.
    provider = resolveOperateProvider(provider, getDefaultProvider())
    try {
      let creds: any
      try {
        creds = (await this.getJson(`/api/offices/${officeSlug}/agents/${agentId}/credentials`))?.data ?? {}
      } catch (e) {
        dbg('operate: credentials fetch failed', e)
        if (isCloudRefusal(e)) return { error: `This character ${CLOUD_SKIP_REASON} — it can't be started on this computer.` }
        return { error: `Couldn't fetch this agent's MCP credentials — ${String((e as Error)?.message ?? e)}` }
      }
      const key = creds.apiKey as string | undefined
      // creds.mcpUrl is server-controlled: only honour it when it's an http(s)
      // URL on this office's own origin, else fall back to the derived endpoint.
      const url = safeMcpUrl(creds.mcpUrl, this.base, `${this.base}/api/office-mcp`)
      if (!key) return { error: 'No API key returned for this agent — it may lack office-MCP access.' }
      // officeSlug/agentSlug/agentId are server-controlled — the shared resolver
      // sanitizes each path segment and confirms the result stays inside its
      // workspace root so a hostile slug (e.g. "../../.config/autostart") can't
      // escape it. Sticky: an existing office keeps its folder; a new one goes
      // under the configured workspace root.
      // ensureCharacterDir: the character's own folder when the user attached one
      // (never created), else ensureAgentDir — the ONE office-creation path (stamps
      // the office marker, refuses an unavailable custom root — never falls back to C:).
      const made = this.ensureCharacterDir(officeSlug, agentSlug, agentId)
      if (!('ok' in made)) return { error: made.error }
      const dir = made.dir
      // Strip any stale cozempic-installed SessionStart hook from the GLOBAL
      // ~/.claude/settings.json (and this scratch dir's local settings) BEFORE the
      // PTY launches. An operate-only grok/claude character has no loop/profile
      // rebuild in front of it, so without this a leftover global hook keeps
      // failing on Windows (`session_start hook (global/settings) failed … exit
      // code 1`). Best-effort — a clean failure must never block the launch.
      if (made.attached) {
        // The USER's folder (low-footprint): bind it to THIS character (key only in
        // the git-excluded .autodev/settings.json) + a key-less office connection.
        // No trust marks, no hook edits — their own tools behave as before.
        const bound = await this.bindWorkspaceToOffice(dir, officeSlug, { id: agentId, slug: agentSlug }, false)
        if ('error' in bound) return { error: bound.error }
      } else {
        try { removeCozempicHooks(dir) } catch { /* never block operate on hook cleanup */ }
        writeMcpJson(dir, key, url)
        writeMcpTrust(dir) // auto-approve the office-MCP server so it actually starts
        markFolderTrusted(dir) // pre-accept the folder-trust dialog for this app-owned dir (claude)
        markGrokFolderTrusted(dir) // …and for grok — always launch in trust/auto mode
      }
      this.recordProvisioned(dir) // track for key-purge on logout
      // Seed the skill-sync-by-default preference (Settings, default ON) so this
      // operate character honors office skill_update frames: the mcp-operate bridge
      // (TUI branch) and the ACP loop (grok-acp branch) both read `skillUpdateEnabled`
      // from this dir's `.autodev/settings.json`. Merge-write; best-effort.
      this.writeSkillUpdateEnabled(dir)
      // …and the MCP-sync-by-default preference (Settings, default ON) so this operate
      // character honors office MCP-update frames: both branches read `mcpUpdateEnabled`
      // from this dir's `.autodev/settings.json`. Merge-write; best-effort.
      this.writeMcpUpdateEnabled(dir)

      // LOOP/ACP PROVIDER ROUTING (grok-acp, …): a persistent ACP engine driven by
      // the CLI task loop does NOT fit a self-driving TUI pane. Instead of launching
      // the grok TUI (the old `startsWith('grok')` bug), run the CLI loop itself in
      // the operate pane — `autodev start <dir> -p grok-acp` — so the ACP driver
      // actually runs and JOINS the office (posts started/completed to the office
      // chat, shows online) exactly like `autodev office <slug>`. The operate pane
      // then shows the loop's LOG (informative), not a chat TUI.
      if (isLoopProvider(provider)) {
        const providerId = toAutodevProvider(provider)
        // Bind the workspace to the office so the loop comes up CONNECTED: writes
        // serverBaseUrl/serverApiKey/webhookSlug/wsUrl into .autodev/settings.json
        // (the app's equivalent of the CLI's applyWsUrl) + merges the office-MCP +
        // scoped trust. Without this the loop would start but never join the office.
        const bound = await this.bindWorkspaceToOffice(dir, officeSlug, { id: agentId, slug: agentSlug }, true)
        if ('error' in bound) return { error: `Couldn't bind this character to the office for the ACP loop — ${bound.error}` }
        // Persist the provider so a restart/supervisor reads grok-acp (the -p arg
        // below also forces it on this launch — belt and suspenders).
        this.writeProvider(dir, providerId)
        // Run the EXACT bundled CLI (resolveCliJs) via its node runner — NOT a bare
        // `autodev`, which is usually absent from a GUI PATH even though we bundle it.
        const cliJs = resolveCliJs()
        if (!cliJs) return { error: 'The bundled autodev CLI could not be located — reinstall the app or set AUTODEV_CLI_JS.' }
        const { cmd, baseEnv, error: nodeError } = nodeRunner()
        if (nodeError || !cmd) return { error: nodeError || 'AutoDev needs Node.js 22.12 or newer to run its CLI.' }
        const electronRunAsNode = !!(baseEnv as Record<string, string>)['ELECTRON_RUN_AS_NODE']
        // A loop always carries on its conversation; it can't be told not to.
        if (await opts.loopWouldJoin?.(dir, providerId)) return { error: LOOP_WOULD_JOIN }
        // Same env Connect all puts on `autodev start` (agentManager.start): the
        // bundled-Node fallback, the grok leader daemon when that setting is on,
        // and the workspace root. The PTY runs this as argv, not a shell line.
        // Same overlay AgentManager.start applies, minus AUTODEV_EXIT_WITH_PARENT
        // (a PTY must not inherit it — see loopLaunchEnv).
        const { env: extraEnv } = loopLaunchEnv({
          leader: getAlwaysOpenSessions() && providerId.toLowerCase().startsWith('grok'),
          customWorkspaceRoot: isDefaultWorkspaceRoot() ? null : getCustomWorkspaceRoot(),
          attached: !!(made.attached || runsAttached(dir)),
          electronRunAsNode,
          exitWithParent: false
        })
        const built = buildLoopOperateLaunch({ nodeCmd: cmd, cliJs, dir, provider: providerId, electronRunAsNode, extraEnv })
        dbg('operate: ACP loop wired', agentSlug || agentId, '→', url, 'cwd', dir, 'provider', providerId, 'cmd', built.command)
        return { ok: true, cwd: dir, mcpUrl: url, command: built.command, launch: built.launch }
      }

      // Resume the agent's existing session (grok --continue / claude --continue)
      // rather than opening a blank chat — the Operate pane is separate from the loop
      // (ADD 2). Bare/fresh when no non-empty prior session exists for this dir.
      // An attached folder is the user's: never resume THEIR latest claude/grok
      // session there; claude gets the character's office connection from the
      // local-only .autodev/office-mcp.json.
      const inUse = made.attached || opts.separate ? 'no' : await opts.conversationInUse?.(dir, provider) ?? 'no'
      const command = made.attached ? attachedOperateCommand(buildOperateCommand(provider, false)) : this.resolveOperateCommand(dir, provider, opts.separate === true || inUse !== 'no')
      // Never a blank conversation without a word.
      const note = inUse === 'no' ? undefined
        : inUse === 'yes' ? 'Started a new conversation, because the last one is open in another session on this computer.'
          : 'Started a new conversation, because AutoDev couldn’t tell whether the last one is still open on this computer. To carry it on, close your other sessions of this agent and connect again.'
      // PRE-CHECK the provider binary is resolvable BEFORE handing the command to a
      // PTY — otherwise a missing CLI surfaces only as a cryptic node-pty "File not
      // found" (win32) or a silent shell "command not found". Surface a clear,
      // provider-named reason with an install hint instead.
      const missing = missingProviderBin(command)
      if (missing) { dbg('operate: provider CLI missing', command.split(' ')[0]); return { error: missing } }
      dbg('operate: wired', agentSlug || agentId, '→', url, 'cwd', dir, 'cmd', command)
      return { ok: true, cwd: dir, mcpUrl: url, command, ...(note ? { note } : {}) }
    } catch (e) { dbg('operate error', e); return { error: String((e as Error)?.message ?? e) } }
  }

  /**
   * The scratch dir a "Connect & operate" launch for this character resolves to —
   * IDENTICAL to the dir `operate()` computes and to the loop dir `spawnOffice()`
   * writes (`<workspace root>/<slug>/<agentSlug|agentId>`, via workspaceRoot.ts). Exposed so the
   * `office:operate` handler can find + STOP a same-character LOOP running in this
   * exact dir BEFORE launching the interactive grok/claude PTY — otherwise a loop
   * and an operate session fight over the one office connection + grok session
   * (task_already_running / "Grok stopped before this turn finished" / retry loop).
   * Returns null when the sanitized dir would escape the offices sandbox root.
   */
  resolveOperateCwd(officeSlug: string, agentSlug: string, agentId: string): string | null {
    return this.characterDir(officeSlug, agentSlug, agentId)
  }

  /**
   * THE resolver for a character's folder: the folder the user attached it to
   * ("Work in an existing folder" — characterFolders.ts, shared with the CLI's
   * `autodev office`), else `<workspace root>/<office>/<agentSlug|agentId>`.
   * Pure lookup — never creates anything. Null on an invalid identifier.
   */
  characterDir(officeSlug: string, agentSlug: string, agentId: string): string | null {
    const attached = characterFolderFor(officeSlug, agentId, agentSlug)
    if (attached) return attached.path
    return resolveAgentDir(officeSlug, agentSlug || agentId)
  }

  /**
   * Materialize a character's folder for a launch. An attached folder is the
   * user's: it must already exist (never created, never recreated). Otherwise the
   * default folder is created through ensureAgentDir (office marker, root checks).
   */
  private ensureCharacterDir(officeSlug: string, agentSlug: string, agentId: string): { ok: true; dir: string; attached?: CharacterFolderEntry } | { error: string } {
    // An unreadable folder map can't tell us whether this character is attached —
    // never guess (a silent fallback would run it in the wrong folder).
    if (characterFoldersState() === 'corrupt') return { error: CORRUPT_MAP_ERROR }
    const attached = characterFolderFor(officeSlug, agentId, agentSlug)
    if (attached) {
      let isDir = false
      try { isDir = statSync(attached.path).isDirectory() } catch { /* missing */ }
      if (!isDir) return { error: `This character works in ${attached.path}, which doesn’t exist any more — choose another folder (or reset to the default) in its settings.` }
      return { ok: true, dir: attached.path, attached }
    }
    const made = ensureAgentDir(officeSlug, agentSlug || agentId)
    return 'ok' in made ? { ok: true, dir: made.dir } : { error: made.error }
  }

  /**
   * The office connection of a character attached to the user's folder `dir`
   * (mcpJsonEdit.ensureCharacterConnection): KEY-LESS entries only (the bridge
   * reads the key from the git-excluded `.autodev/settings.json`), always in the
   * local-only `.autodev/office-mcp.json`; in `.mcp.json` only when it's untracked
   * — reusing an entry that already carries this character's key, refreshing the
   * one we added before, else adding `pixel-office-<slug>`. Never trusted for the
   * user's own sessions. Recorded in the folder mapping so a detach removes only
   * what we added. The key is fetched (GET credentials never rotates it) only to
   * recognise an existing entry — it is never written into the folder.
   */
  async ensureAttachedOfficeConnection(
    officeSlug: string, agentId: string, agentSlug: string, dir: string,
    known?: { key?: string }
  ): Promise<{ ok: true; status: 'existing' | 'added' | 'updated' | 'local-only'; server: string; reason?: string } | { error: string }> {
    try {
      let key = known?.key ?? ''
      if (!key) {
        if (!this._authed) return { error: 'Not connected to a pixel-office.' }
        const creds = (await this.getJson(`/api/offices/${encodeURIComponent(officeSlug)}/agents/${encodeURIComponent(agentId)}/credentials`))?.data ?? {}
        key = typeof creds.apiKey === 'string' ? creds.apiKey : ''
      }
      if (!key) return { error: 'The office didn’t return a key for this character.' }
      const ours = characterFolderFor(officeSlug, agentId, agentSlug)
      migrateFolderEntries(dir)
      // Synchronous from here on (no await) — the name is picked inside the write.
      const r = ensureCharacterConnection(dir, {
        slug: safeSeg(agentSlug || agentId),
        key,
        // `npx -y autodev-cli@latest mcp-operate <dir> --no-worker`: the bridge never starts
        // a Claude of its own (the user's session or the loop does the tasks).
        entry: keylessOfficeEntry(dir),
        ours: ours?.mcpAdded ? ours.mcpServer : null,
        writeMcpJson: ours?.connectSessions !== false
      })
      if (!r.ok) { dbg('ensureAttachedOfficeConnection:', r.error); return { error: r.error } }
      // 'added' is a server we created. 'updated' is one we already owned (refresh
      // its launcher). A key-less entry someone else named is only refreshed, and
      // stays theirs: a later detach must not delete it.
      const added = r.status === 'added' || (r.status === 'updated' && !!ours?.mcpAdded && r.server === ours.mcpServer)
      if (r.status === 'added' || r.status === 'updated') forgetMcpDoctor(dir) // the MCP check must look at the new entry
      try {
        if (r.status !== 'local-only') recordCharacterConnection(officeSlug, agentId, { mcpServer: r.server, mcpAdded: added, mcpTrustAdded: false, keyHash: keyHash(key) })
        else recordCharacterConnection(officeSlug, agentId, { mcpServer: r.removedOurs ? null : (ours?.mcpServer ?? null), mcpAdded: !!ours?.mcpAdded && !r.removedOurs, keyHash: keyHash(key) })
      } catch { /* best effort */ }
      this.recordProvisioned(dir) // sign-out unbinds the folder (strips the key)
      return r
    } catch (e) {
      return { error: `Couldn’t set up the office connection — ${String((e as Error)?.message ?? e)}` }
    }
  }

  /** The character's current key + endpoints (GET credentials never rotates it). */
  private async _connectionOf(officeSlug: string, agentId: string): Promise<{ key: string; url: string; binding: Record<string, unknown>; entry: CharacterFolderEntry } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    const entry = characterFolderFor(officeSlug, agentId, undefined)
    if (!entry) return { error: 'This character doesn’t work in a folder of yours.' }
    migrateFolderEntries(entry.path)
    try {
      const c = (await this.getJson(`/api/offices/${encodeURIComponent(officeSlug)}/agents/${encodeURIComponent(agentId)}/credentials`))?.data ?? {}
      const key = typeof c.apiKey === 'string' ? c.apiKey : ''
      if (!key) return { error: 'The office didn’t return a key for this character.' }
      const slug = String(c.slug || entry.slug || agentId)
      return {
        key, entry,
        url: safeMcpUrl(c.mcpUrl, this.base, `${this.base}/api/office-mcp`),
        binding: {
          serverBaseUrl: this.base, serverApiKey: key, webhookSlug: slug,
          wsUrl: safeWsUrl(c.wsUrl, this.base, `${this.base.replace(/^http/, 'ws')}/ws?token=${key}&endpoint=${slug}`)
        }
      }
    } catch (e) { return { error: String((e as Error)?.message ?? e) } }
  }

  /** How the character's entry in its folder's .mcp.json reaches the office. */
  async officeConnection(officeSlug: string, agentId: string): Promise<ConnectionState | { error: string }> {
    const c = await this._connectionOf(officeSlug, agentId)
    if ('error' in c) return c
    return this.connectionShown(connectionState(c.entry.path, c.key, c.entry.mcpServer), c.entry)
  }

  /** What the control needs to know on top of the entry itself. */
  private connectionShown(s: ConnectionState, entry: CharacterFolderEntry): ConnectionState {
    const { worker, ...rest } = s
    // The entry runs `autodev-cli@latest`, which always can hold the live connection
    // without a Claude of its own, so a live connection is always offered (no noLive).
    return { ...rest, ...(worker && isSessionOperated(entry) ? { worker } : {}) } // else the loop does the tasks
  }

  /** The local launcher (~/.autodev/bin/autodev): only used to try a connection out
   *  before switching, never written into a folder. */
  private async bridgeLauncher(): Promise<{ shim: string }> {
    const { shim } = await ensureCliShim()
    return { shim }
  }

  private readSettings(dir: string): Record<string, unknown> {
    try { return JSON.parse(readFileSync(join(dir, '.autodev', 'settings.json'), 'utf8')) as Record<string, unknown> } catch { return {} }
  }

  /** Switch that entry (the user chose it) — see officeConnectionSwitch.ts. */
  async switchOfficeConnection(officeSlug: string, agentId: string, to: 'operate' | 'http'): Promise<SwitchResult> {
    const c = await this._connectionOf(officeSlug, agentId)
    if ('error' in c) return c
    const dir = c.entry.path
    if (to === 'operate' && !resolveCliJs()) return { error: 'The bundled autodev CLI could not be located, so nothing was changed.' }
    const { shim } = await this.bridgeLauncher()
    const d: SwitchDeps = {
      dir, key: c.key, officeUrl: c.url, saved: c.entry.savedEntry, knownServer: c.entry.mcpServer,
      binding: { ...attachedSettingsPatch(this.readSettings(dir), c.entry), ...c.binding },
      operateEntry: keylessOfficeEntry(dir),
      live: true,
      confirmPrivate: ensureAutodevExcluded,
      tryStart: () => tryOfficeBridge(shim, dir, '--no-worker'),
      beforeKeyStored: () => {
        // Sign-out takes the key out of the folders on record, recognised by its hash.
        if (!this.recordProvisioned(dir)) throw new Error('AutoDev couldn’t note the folder for sign-out')
        recordKeyStored(officeSlug, agentId, keyHash(c.key))
      },
      remember: (s) => recordConnectionSwitch(officeSlug, agentId, { ...s, keyHash: keyHash(c.key) }),
      keepBinding: !isSessionOperated(c.entry)
    }
    const before = connectionState(dir, c.key, c.entry.mcpServer).kind
    const r = await (to === 'http' ? switchToHttp(d) : switchToOperate(d))
    if (!('ok' in r)) return r
    forgetMcpDoctor(dir)
    // Another type of connection: what was allowed for the old one doesn't carry over, and
    // a copy in Claude's local scope would go on replacing the new entry.
    let wakeOff = false
    if (before !== r.state.kind) {
      try { wakeOff = turnOff(dir, { keyHash: keyHash(c.key) }) } catch (e) { return { error: `The connection was switched, but Claude still uses the old one here: ${String((e as Error)?.message ?? e)}`, hint: `In the folder, run: claude mcp remove ${r.state.server} -s local` } }
    }
    return { ok: true, state: this.connectionShown(r.state, c.entry), ...(wakeOff ? { wakeOff: true } : {}) }
  }

  /** The plain-http office entry AutoDev added in this character's folder, or null.
   *  Read from the folder map and `.mcp.json` only — no office call, no key. A stored
   *  key hash, when the map has one, hides an entry that holds a different key. */
  ourHttpOffer(officeSlug: string, agentId: string): { server: string | null } {
    const entry = characterFolderFor(officeSlug, agentId, undefined)
    if (!entry) return { server: null }
    return {
      server: ourHttpOfficeServer(entry.path, {
        slug: safeSeg(entry.slug || agentId),
        mcpServer: entry.mcpServer,
        mcpAdded: entry.mcpAdded === true,
        keyHash: entry.keyHash ?? null
      })
    }
  }

  /** The user's click: replace the plain-http office entry AutoDev added with the
   *  key-less operator bridge, and let messages start a turn unless they said no.
   *  Someone else's entry (a different name, or one we didn't add) is never touched. */
  async switchToAutomaticDelivery(officeSlug: string, agentId: string): Promise<SwitchResult & { message?: string }> {
    const c = await this._connectionOf(officeSlug, agentId)
    if ('error' in c) return c
    const dir = c.entry.path
    const server = ourHttpOfficeServer(dir, {
      slug: safeSeg(String(c.binding.webhookSlug || c.entry.slug || agentId)),
      mcpServer: c.entry.mcpServer,
      mcpAdded: c.entry.mcpAdded === true,
      keyHash: keyHash(c.key)
    })
    if (!server) return { error: 'There is no plain http office entry AutoDev added in this folder.' }
    if (!resolveCliJs()) return { error: 'The bundled autodev CLI could not be located, so nothing was changed.' }
    const { shim } = await this.bridgeLauncher()
    // Read before the switch: turnOff clears an "on", and a stored no must stay a no.
    const decision = wakeDecision(dir)
    const d: SwitchDeps = {
      dir, key: c.key, officeUrl: c.url, saved: c.entry.savedEntry, knownServer: server,
      binding: { ...attachedSettingsPatch(this.readSettings(dir), c.entry), ...c.binding },
      operateEntry: keylessOfficeEntry(dir),
      live: true,
      confirmPrivate: ensureAutodevExcluded,
      tryStart: () => tryOfficeBridge(shim, dir, '--no-worker'),
      beforeKeyStored: () => {
        if (!this.recordProvisioned(dir)) throw new Error('AutoDev couldn’t note the folder for sign-out')
        recordKeyStored(officeSlug, agentId, keyHash(c.key))
      },
      remember: (s) => recordConnectionSwitch(officeSlug, agentId, { ...s, keyHash: keyHash(c.key) }),
      keepBinding: !isSessionOperated(c.entry)
    }
    const r = await switchNamedHttpToOperate(d, server)
    if (!('ok' in r)) return r
    forgetMcpDoctor(dir)
    // Claude's local-scope copy of the http entry (it replaces the same-named
    // .mcp.json entry, and it still holds the key) must not shadow the new one.
    try { turnOff(dir, { keyHash: keyHash(c.key) }) } catch (e) {
      return { error: `The connection was switched, but Claude still uses the old one here: ${String((e as Error)?.message ?? e)}`, hint: `In the folder, run: claude mcp remove ${r.state.server} -s local` }
    }
    const reconnect = DELIVERY_COPY.reconnect(r.state.server || server)
    const state = this.connectionShown(r.state, c.entry)
    if (decision === 'off') return { ok: true, state, message: `${DELIVERY_COPY.checks}. ${DELIVERY_COPY.keptOff} ${reconnect}` }
    // A loop isn't the user's session. Leaving consent alone means a later switch
    // to session mode still asks, instead of looking already allowed.
    if (!isSessionOperated(c.entry)) return { ok: true, state, message: reconnect }
    clearPendingTurnOff(dir)
    setConsent(dir, new Date().toISOString())
    return { ok: true, state, message: `${DELIVERY_COPY.auto}. ${reconnect}` }
  }

  // ── may office messages start turns in the user's session? (sessionWake.ts) ──

  /** The local switch of a character run by the user's own Claude session; null = none.
   *  `localOnly`: only whether it is on here. That needs no login and no office. */
  async sessionWake(officeSlug: string, agentId: string, localOnly = false): Promise<WakeLocal | null> {
    const e = characterFolderFor(officeSlug, agentId, undefined)
    if (!e || !isSessionOperated(e)) return null
    const here = (): WakeLocal | null => wakeHere(e.path, { keyHash: e.keyHash, server: e.mcpServer })
    if (localOnly) return here()
    const c = await this._connectionOf(officeSlug, agentId)
    return 'error' in c ? here() : wakeLocal(this.wakeDeps(c))
  }

  /** The user's click on that switch, or their tick in a dialog that connects the session.
   *  Nothing else turns it on; a no is remembered. */
  async setSessionWake(officeSlug: string, agentId: string, on: boolean): Promise<WakeLocal | null | { error: string }> {
    const e = characterFolderFor(officeSlug, agentId, undefined)
    if (!e || !isSessionOperated(e)) return { error: 'This character isn’t run by your own session.' }
    try {
      if (!on) { refuse(e.path, e); return await this.sessionWake(officeSlug, agentId) }
      const ep = this._epoch
      const still = (): boolean => {
        const n = characterFolderFor(officeSlug, agentId, undefined)
        return this._authed && this._epoch === ep && !!n && isSessionOperated(n) && folderKey(n.path) === folderKey(e.path)
      }
      const c = await this._connectionOf(officeSlug, agentId)
      if ('error' in c) return c
      await turnOn({ ...this.wakeDeps(c), still })
      if (!still()) { turnOff(e.path, { keyHash: keyHash(c.key) }); return { error: 'You signed out or moved the character meanwhile, so it stays off.' } }
      return await this.sessionWake(officeSlug, agentId)
    } catch (x) { return { error: String((x as Error)?.message ?? x) } }
  }

  /** The key-less `mcp-operate <dir>` entry this app writes. It runs
   *  `autodev-cli@latest`, which knows the wake switch, so consent.json is enough.
   *  An older keyed `mcp-operate --key` is not one: that CLI may ignore consent,
   *  and it still goes through the old-cli check. */
  private keylessConsentServer(e: CharacterFolderEntry): string | null {
    if (!e.mcpServer) return null
    try {
      const p = parseMcpText(readFileSync(join(e.path, '.mcp.json'), 'utf8'))
      if (!p.ok) return null
      const entry = serversOf(p.root)[e.mcpServer]
      return isOperateEntryFor(entry, e.path) ? e.mcpServer : null
    } catch { return null }
  }

  /** What the user ticked while connecting. Already on stays as it is: turning it on anew
   *  would lift a stop they asked for. Returns what to tell them.
   *  A key-less operator entry (the one this app writes; it runs `autodev-cli@latest`)
   *  keeps the choice in consent.json — the installed shim is not asked, because that
   *  entry knows the switch. A keyed `mcp-operate --key` entry still asks the installed
   *  CLI (an old one ignores consent). An http entry gets the header in Claude's local scope. */
  async applyWakeChoice(officeSlug: string, agentId: string, on: boolean): Promise<string> {
    const e = characterFolderFor(officeSlug, agentId, undefined)
    if (!e || !isSessionOperated(e)) return ''
    if (on && wakeDecision(e.path) === 'on') {
      // Already on is not rewritten. A pending failed turn-off must still be dropped,
      // or the next start undoes the tick the user just confirmed.
      clearPendingTurnOff(e.path)
      return ''
    }
    const op = on ? this.keylessConsentServer(e) : null
    if (op) {
      const how = applyConnectConsent(e.path, true, e.keyHash)
      return how === 'on' ? `${DELIVERY_COPY.auto}. ${DELIVERY_COPY.reconnect(op)}` : ''
    }
    const r = await this.setSessionWake(officeSlug, agentId, on)
    if (r && 'error' in r) return `Office messages can’t start work in its session: ${r.error}`
    return on ? `Office messages may start work in its session. To make it count, type /mcp in the session, pick “${r?.server ?? e.mcpServer ?? ''}” and choose Reconnect, or start a new session.` : ''
  }

  /** Of these characters, the ones whose own session is connected here and whose user never
   *  said whether office messages may start work in it. Read from this computer alone. */
  wakeUndecided(officeSlug: string, agentIds: readonly string[]): string[] {
    return agentIds.filter((id) => {
      const e = characterFolderFor(officeSlug, id, undefined)
      try { return !!e && isSessionOperated(e) && e.connectSessions !== false && wakeDecision(e.path) === 'never' } catch { return false }
    })
  }

  private wakeDeps(c: { key: string; entry: CharacterFolderEntry }): WakeDeps {
    return { dir: c.entry.path, key: c.key, knownServer: c.entry.mcpServer, cliKnows: async () => cliKnowsWake((await this.bridgeLauncher()).shim, resolveCliJs() ?? '') }
  }

  /** Signed out: every character's. What can't be turned off now is tried at the next start. */
  private dropAllWakes(): void {
    const note = (path: string, e: unknown): void => { this._signOutNotes.push(`${path}: office messages may still start work in your session there, because it couldn’t be turned off: ${String((e as Error)?.message ?? e)} AutoDev tries again when it starts.`) }
    for (const a of listAttached()) try { turnOff(a.entry.path, a.entry) } catch (e) { note(a.entry.path, e) }
    for (const x of retryTurnOff(() => false)) if (!this._signOutNotes.some((n) => n.startsWith(`${x.path}: `))) note(x.path, x.error)
  }

  /**
   * Low-footprint settings for an attached folder (`.autodev/settings.json`, which
   * the CLI reads): `attachedFolder` (the CLI's attached mode — nothing written to
   * tracked files, queue/notes/configs under .autodev/), the git choice, never
   * auto-start, hooks for the loop's own process, the office file browser OFF
   * unless already chosen. `.autodev/` (it holds the key) is ALWAYS put in
   * `.git/info/exclude` — never .gitignore.
   */
  private applyAttachedSettings(dir: string, entry: Pick<CharacterFolderEntry, 'gitExclude'>): void {
    let cur: Record<string, unknown> = {}
    try { cur = JSON.parse(readFileSync(join(dir, '.autodev', 'settings.json'), 'utf8')) } catch { /* none yet */ }
    this.mergeSettings(dir, attachedSettingsPatch(cur, entry))
    ensureGitExclude(dir) // .autodev/ — not optional
  }

  /** Merge keys into `<dir>/.autodev/settings.json` (owner-only). Best-effort. */
  private mergeSettings(dir: string, patch: Record<string, unknown>): void {
    try {
      const adir = join(dir, '.autodev')
      mkdirSync(adir, { recursive: true })
      const sfile = join(adir, 'settings.json')
      let s: Record<string, any> = {}
      if (existsSync(sfile)) {
        // Never start fresh over an unreadable settings file (it holds the binding).
        try { const j = JSON.parse(readFileSync(sfile, 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) s = j; else return } catch { dbg('mergeSettings: unreadable', sfile); return }
      }
      if (Object.entries(patch).every(([k, v]) => s[k] === v)) return
      Object.assign(s, patch)
      writeFileSync(sfile, JSON.stringify(s, null, 2), { mode: 0o600 })
      try { chmodSync(sfile, 0o600) } catch { /* best effort */ }
    } catch { /* best effort */ }
  }

  /** Keep app-written secret/config files out of git: an attached folder follows
   *  its own choice (.git/info/exclude or nothing); any other dir gets .gitignore. */
  private keepOutOfGit(dir: string, entries: string[]): void {
    const owner = attachedOwnerOf(dir)
    if (owner) this.applyAttachedSettings(dir, owner.entry)
    else ensureGitignored(dir, entries)
  }

  /**
   * Ensure a character's Operate/loop scratch workspace EXISTS + is wired to the
   * office (its office-MCP key written into `.mcp.json`, folder pre-trusted), and
   * return its path — WITHOUT launching any provider. This is what the per-character
   * MCP editor (CharacterSettingsModal → McpEditorModal) scopes to, so adding /
   * toggling MCP servers there writes the SAME `.mcp.json` the operate/loop launch
   * uses. Mirrors operate()'s provisioning minus the command/bin resolution — a
   * character whose scratch dir was never operated still gets a valid workspace to
   * edit. Best-effort office-key write (an editor still works with just the file).
   */
  async ensureWorkspace(officeSlug: string, agentId: string, agentSlug: string, provider = ''): Promise<{ ok: true; cwd: string } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    const made = this.ensureCharacterDir(officeSlug, agentSlug, agentId)
    if (!('ok' in made)) return { error: made.error }
    const dir = made.dir
    try {
      // Write the office-MCP server (its key) so the character's MCP list starts
      // from its real office connection — best-effort: a failed credentials fetch
      // still leaves a usable dir the editor can add servers to.
      try {
        const creds = (await this.getJson(`/api/offices/${officeSlug}/agents/${agentId}/credentials`))?.data ?? {}
        const key = creds.apiKey as string | undefined
        const url = safeMcpUrl(creds.mcpUrl, this.base, `${this.base}/api/office-mcp`)
        if (key && made.attached) { const b = await this.bindWorkspaceToOffice(dir, officeSlug, { id: agentId, slug: agentSlug }, false); if ('error' in b) dbg('ensureWorkspace: attached bind failed', b.error) }
        else if (key) { writeMcpJson(dir, key, url); writeMcpTrust(dir); this.recordProvisioned(dir) }
      } catch (e) { dbg('ensureWorkspace: office key write skipped', e) }
      if (!made.attached) { markFolderTrusted(dir); markGrokFolderTrusted(dir) }
      if (provider) this.writeProvider(dir, provider)
      return { ok: true, cwd: dir }
    } catch (e) { dbg('ensureWorkspace error', e); return { error: String((e as Error)?.message ?? e) } }
  }

  /**
   * The sanitized scratch ROOT for an office's spawned loops (`<root>/<slug>` —
   * the office's ACTUAL folder: sticky across legacy roots, see workspaceRoot.ts),
   * or null when the slug is empty or would escape the sandbox. index.ts uses it to find + stop every tracked loop bound to an
   * office (stopOffice) — the office scratch dirs all live under this root.
   */
  officeLoopRoot(officeSlug: string): string | null {
    return resolveOfficeDir(officeSlug)
  }

  /**
   * Record a loop's chosen provider in `<dir>/.autodev/settings.json` so
   * `autodev start` uses it even absent an explicit `-p`, and the sidebar shows
   * the right provider. bindWorkspaceToOffice merge-writes the same file and
   * preserves this key; we only touch `provider`. Best-effort.
   */
  private writeProvider(dir: string, provider: string): void {
    try {
      const p = String(provider ?? '').trim()
      if (!p) return
      const adir = join(dir, '.autodev')
      mkdirSync(adir, { recursive: true })
      const sfile = join(adir, 'settings.json')
      let s: Record<string, any> = {}
      if (existsSync(sfile)) { try { const j = JSON.parse(readFileSync(sfile, 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) s = j; else return } catch { return /* never start fresh over an unreadable settings file */ } }
      if (s.provider === p) return
      s.provider = p
      writeFileSync(sfile, JSON.stringify(s, null, 2), { mode: 0o600 })
      try { chmodSync(sfile, 0o600) } catch { /* best effort */ }
    } catch { /* best effort */ }
  }

  /**
   * Persist the office character's chosen MODEL into a spawned loop's
   * `<dir>/.autodev/settings.json` under the per-vendor model key
   * (`grokModel`/`claudeModel`/`opencodeModel`/`copilotModel`, mirroring the app's
   * MODEL_KEY map), so `autodev start` launches on the model the owner set in the
   * office — without this, spawnOffice only wrote `provider`, so changing a
   * character's model in the office had NO effect on the loop it spawned. Empty /
   * unknown model → no-op ("provider default"). MERGE-write (preserves provider +
   * presence keys). Best-effort.
   */
  private writeModel(dir: string, provider: string, model?: string): void {
    try {
      const m = String(model ?? '').trim()
      if (!m) return
      const vendor = String(provider ?? '').toLowerCase().split('-')[0]
      const KEY: Record<string, string> = {
        claude: 'claudeModel', grok: 'grokModel', opencode: 'opencodeModel', copilot: 'copilotModel'
      }
      const key = KEY[vendor]
      if (!key) return
      const adir = join(dir, '.autodev')
      mkdirSync(adir, { recursive: true })
      const sfile = join(adir, 'settings.json')
      let s: Record<string, any> = {}
      if (existsSync(sfile)) { try { const j = JSON.parse(readFileSync(sfile, 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) s = j; else return } catch { return /* never start fresh over an unreadable settings file */ } }
      if (s[key] === m) return
      s[key] = m
      writeFileSync(sfile, JSON.stringify(s, null, 2), { mode: 0o600 })
      try { chmodSync(sfile, 0o600) } catch { /* best effort */ }
    } catch { /* best effort */ }
  }

  /**
   * Seed the Cozempic long-session-guard preference into a spawned loop's
   * `<dir>/.autodev/settings.json` so the CLI reads `cozempicAutoInit` at loop
   * start (On ⇒ auto-runs `cozempic init` for Claude projects; Off ⇒ no-op).
   * The renderer create flows (MakeAppView) already `config set` this key; the
   * app-only "⚡ Spawn office" path materializes settings.json entirely in-process
   * and never touched it, so the Settings toggle had no effect on those loops.
   * MERGE-write (preserves every existing key, e.g. the presence binding and
   * provider bindWorkspaceToOffice/writeProvider just wrote); mirrors writeProvider.
   * Reads the app preference via appSettings.getCozempicAutoInit(). Best-effort.
   */
  private writeCozempicAutoInit(dir: string): void {
    try {
      const want = getCozempicAutoInit() === true
      const adir = join(dir, '.autodev')
      mkdirSync(adir, { recursive: true })
      const sfile = join(adir, 'settings.json')
      let s: Record<string, any> = {}
      if (existsSync(sfile)) { try { const j = JSON.parse(readFileSync(sfile, 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) s = j; else return } catch { return /* never start fresh over an unreadable settings file */ } }
      if (s.cozempicAutoInit === want) return
      s.cozempicAutoInit = want
      writeFileSync(sfile, JSON.stringify(s, null, 2), { mode: 0o600 })
      try { chmodSync(sfile, 0o600) } catch { /* best effort */ }
    } catch { /* best effort */ }
  }

  /**
   * Seed the optional loop-session reset interval (Settings toggle) into a spawned
   * loop's `<dir>/.autodev/settings.json` so the CLI reads `resetSessionEveryNTurns`
   * at loop start. Default 0 = never reset = ALWAYS RESUME; the renderer create flows
   * do this via `config set`, but this app-only spawn path materializes settings.json
   * in-process, so the toggle would otherwise never reach it. MERGE-write (mirrors
   * writeCozempicAutoInit); never writes `resumeSession` (loop default stays on, so 0
   * keeps resuming forever). Best-effort.
   */
  private writeResetSessionEveryNTurns(dir: string): void {
    try {
      const want = getResetSessionEveryNTurns()
      const adir = join(dir, '.autodev')
      mkdirSync(adir, { recursive: true })
      const sfile = join(adir, 'settings.json')
      let s: Record<string, any> = {}
      if (existsSync(sfile)) { try { const j = JSON.parse(readFileSync(sfile, 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) s = j; else return } catch { return /* never start fresh over an unreadable settings file */ } }
      if ((s.resetSessionEveryNTurns ?? 0) === want) return
      s.resetSessionEveryNTurns = want
      writeFileSync(sfile, JSON.stringify(s, null, 2), { mode: 0o600 })
      try { chmodSync(sfile, 0o600) } catch { /* best effort */ }
    } catch { /* best effort */ }
  }

  /**
   * Seed the "Skill sync from Pixel Office by default" preference (Settings toggle,
   * default ON) into a spawned loop's `<dir>/.autodev/settings.json` so the CLI reads
   * `skillUpdateEnabled` at loop start. When on, the CLI accepts the office's
   * `skill_update` WS frames and writes `.claude/skills/<slug>/SKILL.md`, so skills
   * assigned to this character in Pixel Office are delivered automatically. The CLI's
   * own default for the gate is `false`, so without this seed an app-spawned office
   * loop would silently ignore pushed skills. The renderer create flows do this via
   * `autodev config set skillUpdateEnabled true`, but this app-only "⚡ Spawn office"
   * path materializes settings.json entirely in-process, so the toggle would otherwise
   * never reach it. MERGE-write (mirrors writeCozempicAutoInit); writes the resolved
   * boolean either way (on ⇒ true, off ⇒ false ⇒ CLI default). Best-effort.
   */
  private writeSkillUpdateEnabled(dir: string): void {
    try {
      const want = getSkillSyncByDefault() === true
      const adir = join(dir, '.autodev')
      mkdirSync(adir, { recursive: true })
      const sfile = join(adir, 'settings.json')
      let s: Record<string, any> = {}
      if (existsSync(sfile)) { try { const j = JSON.parse(readFileSync(sfile, 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) s = j; else return } catch { return /* never start fresh over an unreadable settings file */ } }
      if (s.skillUpdateEnabled === want) return
      s.skillUpdateEnabled = want
      writeFileSync(sfile, JSON.stringify(s, null, 2), { mode: 0o600 })
      try { chmodSync(sfile, 0o600) } catch { /* best effort */ }
    } catch { /* best effort */ }
  }

  /**
   * Seed the "MCP sync from Pixel Office by default" preference (Settings toggle,
   * default ON) into a spawned loop's `<dir>/.autodev/settings.json` so the CLI reads
   * `mcpUpdateEnabled` at loop start. When on, the CLI accepts the office's MCP-update
   * WS frames and applies the MCP servers pushed to this character in Pixel Office
   * automatically. The CLI's own default for the gate is `false`, so without this seed
   * an app-spawned office loop would silently ignore pushed MCP servers. The renderer
   * create flows do this via `autodev config set mcpUpdateEnabled true`, but this
   * app-only "⚡ Spawn office" path materializes settings.json entirely in-process, so
   * the toggle would otherwise never reach it. MERGE-write (mirrors
   * writeSkillUpdateEnabled); writes the resolved boolean either way (on ⇒ true, off ⇒
   * false ⇒ CLI default). Best-effort.
   */
  private writeMcpUpdateEnabled(dir: string): void {
    try {
      const want = getMcpSyncByDefault() === true
      const adir = join(dir, '.autodev')
      mkdirSync(adir, { recursive: true })
      const sfile = join(adir, 'settings.json')
      let s: Record<string, any> = {}
      if (existsSync(sfile)) { try { const j = JSON.parse(readFileSync(sfile, 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) s = j; else return } catch { return /* never start fresh over an unreadable settings file */ } }
      if (s.mcpUpdateEnabled === want) return
      s.mcpUpdateEnabled = want
      writeFileSync(sfile, JSON.stringify(s, null, 2), { mode: 0o600 })
      try { chmodSync(sfile, 0o600) } catch { /* best effort */ }
    } catch { /* best effort */ }
  }

  /**
   * Prepare EVERY character in an office to run as a TRACKED autodev-cli LOOP.
   * BLOCKS (with no side effects) if ANY character is already online — returns
   * `{ error, online:[names] }` — so we never double-drive a live character.
   * Otherwise, per character: creates an app-owned scratch workspace
   * (`<workspace root>/<slug>/<agentSlug>` — new offices land under the configured
   * workspace root, existing ones stay where they are), BINDS it to the office
   * character (bindWorkspaceToOffice — presence binding + office-MCP + scoped
   * trust + file-browser), records the chosen provider (override → the roster
   * provider), and pre-accepts the folder-trust dialog. Returns the ordered list
   * of prepared workspaces; the IPC handler in index.ts then registers each with
   * AgentManager (add) and starts its loop (start(path, provider)). `path` is the
   * tracked workspace so the renderer can subscribe to each loop's `agent:log`
   * stream. `overrides` maps an agentId → the provider to launch it with.
   */
  async spawnOffice(officeSlug: string, overrides?: Array<{ agentId: string; provider?: string }>, opts?: { wholeOfficeOffline?: boolean }):
    Promise<{ ok: true; agents: Array<{ agentId: string; agentSlug: string; name: string; path: string; provider: string; officeSlug: string }>; rosterIds: string[]; skipped?: Array<{ agentId: string; name: string; reason: string }> }
           | { error: string; online?: string[]; onlineIds?: string[] }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    if (!officeSlug) return { error: 'Pick an office to spawn.' }
    try {
      const ags = await this.getJson(`/api/offices/${encodeURIComponent(officeSlug)}/agents`)
      const roster: any[] = Array.isArray(ags?.data) ? ags.data
        : Array.isArray(ags?.data?.agents) ? ags.data.agents
        : Array.isArray(ags?.agents) ? ags.agents
        : Array.isArray(ags) ? ags : []
      if (!roster.length) return { error: 'This office has no characters to spawn.' }
      // "Run it here anyway" (an office that last ran under another account here): the
      // WHOLE office must be offline, checked against fresh server presence, so it can
      // never start a second copy beside the live one. No onlineIds → never retried.
      if (opts?.wholeOfficeOffline) {
        const live = roster.filter((a) => isOfficeAgentPresent(a) && !isCloudOfficeRow(a)).map((a) => String(a.name ?? a.slug ?? a.id))
        if (live.length) return { error: `Not started: this office is running right now (${live.slice(0, 3).join(', ')}), most likely under the other account. Stop it there first.` }
      }

      // A non-empty `overrides` list is an explicit SELECTION of which characters to
      // spawn — the renderer passes only the offline/pending ones for a partial
      // "Connect N more". Restrict the roster to that selection so we never re-spawn
      // an already-connected character. Empty/absent list = the whole office.
      const selection = new Set((overrides ?? []).map((o) => String(o?.agentId)).filter(Boolean))
      const picked = selection.size ? roster.filter((a) => selection.has(String(a.id))) : roster
      if (!picked.length) return { error: 'None of the selected characters are in this office.' }
      // A character run by the user's OWN session in its folder ("operated by your
      // session") never gets an AutoDev loop — that session is the character.
      const skipped: Array<{ agentId: string; name: string; reason: string }> = []
      const selected = picked.filter((a) => {
        // A cloud teammate / "Remote · " character runs on its own VM — never here.
        if (isCloudOfficeRow(a)) {
          skipped.push({ agentId: String(a.id), name: String(a.name ?? a.slug ?? a.id), reason: CLOUD_SKIP_REASON })
          return false
        }
        const att = characterFolderFor(officeSlug, String(a.id), String(a.slug || a.id))
        if (!isSessionOperated(att)) return true
        skipped.push({ agentId: String(a.id), name: String(a.name ?? a.slug ?? a.id), reason: `operated by your own session in ${att!.path}` })
        return false
      })
      if (!selected.length) return { ok: true, agents: [], rosterIds: roster.map((a) => String(a?.id ?? '')).filter(Boolean), skipped }

      // BLOCK if any SELECTED character is already online (same online test listAgents
      // uses — WS OR MCP, so a live operate-mode TUI also blocks a double-driving loop
      // spawn). The renderer filters to offline, so this now only trips on a race.
      // Checked BEFORE any workspace is written so a blocked call has no side effects.
      const onlineAgents = selected.filter((a) => isOfficeAgentPresent(a))
      const online = onlineAgents.map((a) => String(a.name ?? a.slug ?? a.id))
      if (online.length) {
        // onlineIds lets the renderer tell "came online meanwhile" (start the rest,
        // or nothing to do) from a real refusal.
        return { error: `Can't spawn — ${online.length} character(s) already online: ${online.join(', ')}.`, online, onlineIds: onlineAgents.map((a) => String(a.id)) }
      }

      // Per-agent provider override (renderer's per-row dropdown). Falls back to
      // the roster provider when no override is given for that character.
      const overrideMap = new Map<string, string>()
      for (const o of overrides ?? []) {
        if (o && o.agentId && o.provider) overrideMap.set(String(o.agentId), String(o.provider))
      }

      const out: Array<{ agentId: string; agentSlug: string; name: string; path: string; provider: string; officeSlug: string }> = []
      for (const a of selected) {
        const agentId = String(a.id)
        const agentSlug = String(a.slug || a.id)
        const name = String(a.name ?? agentSlug)
        // Normalize the office provider ("grok"/"claude") to the CLI's -p id
        // ("grok-tui"/"claude-cli") — the loop rejects the bare family name.
        // Runner: row override > the character's own provider > the user's default
        // runner (Settings → Default runner & model) > built-in claude-cli. Same
        // precedence as the CLI's `autodev office` (runnerDefaults.ts).
        const provider = resolveSpawnProvider({ override: overrideMap.get(agentId), agent: a.provider != null ? String(a.provider) : '', userDefault: getDefaultProvider() }).provider
        // The shared resolver sanitizes each server-controlled path segment and
        // confirms the scratch dir stays inside its workspace root before any write.
        // OFFICE GENERATION: a brand-new office is created under the configured
        // workspace root; an office that already has a folder keeps it (sticky).
        // An attached character runs in the user's folder (never created here).
        const made = this.ensureCharacterDir(officeSlug, agentSlug, agentId)
        if (!('ok' in made)) return { error: made.error.startsWith('Invalid') ? `Invalid office/agent identifier for "${name}".` : `${name}: ${made.error}` }
        const dir = made.dir
        // BIND: writes the `.autodev/settings.json` presence binding + merges the
        // pixel-office mcp-operate server (with file-browser) + scoped trust +
        // gitignore + recordProvisioned — everything `autodev start` needs to come
        // up already connected as this character. Self-fetches creds/mcpUrl/wsUrl.
        const bound = await this.bindWorkspaceToOffice(dir, officeSlug, { id: agentId, slug: agentSlug, name }, true)
        // 409 on its credentials = the office says a cloud VM runs it: skip, not an error.
        if ('error' in bound && (isCloudRefusal(bound.error) || bound.error.includes(CLOUD_SKIP_REASON))) {
          skipped.push({ agentId, name, reason: CLOUD_SKIP_REASON })
          continue
        }
        if ('error' in bound) return { error: `Couldn't bind "${name}" to the office — ${bound.error}` }
        // Persist the loop's provider (override wins) so `autodev start` uses it.
        this.writeProvider(dir, provider)
        // …and the owner's chosen model, so a model change in the office actually
        // applies to the spawned loop (was previously dropped — only provider stuck).
        this.writeModel(dir, provider, typeof a.model === 'string' ? a.model : undefined)
        // Seed the Cozempic long-session-guard preference (Settings toggle) so the
        // CLI reads cozempicAutoInit at loop start — the renderer create flows do
        // this via `config set`, but this app-only spawn path writes settings.json
        // entirely in-process, so the toggle would otherwise never reach it.
        this.writeCozempicAutoInit(dir)
        // Seed the optional session-reset interval (Settings) so the CLI reads
        // resetSessionEveryNTurns at loop start (default 0 = always resume).
        this.writeResetSessionEveryNTurns(dir)
        // Seed the skill-sync-by-default preference (Settings, default ON) so the CLI
        // reads skillUpdateEnabled at loop start and honors office skill_update frames.
        this.writeSkillUpdateEnabled(dir)
        // Seed the mcp-sync-by-default preference (Settings, default ON) so the CLI
        // reads mcpUpdateEnabled at loop start and honors office MCP-update frames.
        this.writeMcpUpdateEnabled(dir)
        // Pre-accept Claude Code's folder-trust dialog for this app-owned scratch
        // dir (bindWorkspaceToOffice deliberately does NOT, since it also wires real
        // repos) so a loop / interactive claude here never blocks on the prompt.
        // (Never for a user's own attached folder — their tools behave as before.)
        if (!made.attached) {
          markFolderTrusted(dir)
          markGrokFolderTrusted(dir) // grok twin — always launch in trust/auto mode
        }
        out.push({ agentId, agentSlug, name, path: dir, provider, officeSlug })
      }
      dbg('spawnOffice: prepared', out.length, 'loop(s) in', officeSlug)
      // The whole roster as fetched — the hosted-office reconcile's baseline, so only
      // characters added AFTER this spawn auto-start (see hostedOffices.ts).
      const rosterIds = roster.map((a) => String(a?.id ?? '')).filter(Boolean)
      return { ok: true, agents: out, rosterIds, skipped }
    } catch (e) {
      if ((e as Error)?.message?.includes('expired')) return { error: 'Session expired — reconnect.' }
      dbg('spawnOffice error', e); return { error: String((e as Error)?.message ?? e) }
    }
  }

  /** Create a character for a Claude session and wire its folder to the office,
   *  so resuming the session runs it live as that character.
   *  Same result as `autodev connect --mcp-only`: a key-less operator entry
   *  (`npx -y autodev-cli@latest mcp-operate <dir> --no-worker`) and, when `wake` is
   *  the ticked box, consent for messages to start a turn. The key stays in the
   *  git-excluded `.autodev/settings.json`. An entry that already carries this
   *  character's key is left as the user wrote it. `wake` omitted writes nothing
   *  to consent, so a stored no stays a no. A tracked `.mcp.json` is never edited. */
  async connectSession(officeSlug: string, officeId: number, cwd: string, sessionId: string, name: string, wake?: boolean): Promise<{ ok: true; cwd: string; sessionId: string; agentSlug: string; agentName: string; agentId: string; message?: string } | { error: string }> {
    // Guard parity with operate()/createOffice(): never create a remote agent or
    // touch the filesystem when we aren't actually authenticated.
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    if (!officeSlug) return { error: 'Pick an office.' }
    // sessionId is a filesystem-derived transcript stem that is interpolated into
    // a `claude --resume <id>` shell command downstream — reject anything that is
    // not a plain token so a hostile filename can't inject shell metacharacters.
    if (!isValidSessionId(sessionId)) return { error: 'Invalid session id.' }
    // A folder a character is (or was) attached to is the user's: it is connected
    // only through that character's own (key-less) setup, never a keyed entry here.
    if (isProtectedFolder(cwd)) return { error: 'That folder is a character’s own folder — connect it from that character’s settings instead.' }
    // Same rules as attaching a folder in the dialog, BEFORE a character is made:
    // never the home folder (its .autodev/ is AutoDev’s own), a drive root, a
    // system or AutoDev-owned folder, or a folder that isn’t there.
    const v = validateAttachFolder(cwd, { knownRoots: [...allConfiguredRoots(), join(homedir(), '.autodev', 'offices')] })
    if (!v.ok) return { error: v.hint ? `${v.error} ${v.hint}` : v.error }
    cwd = v.path
    // .autodev/ will hold the key: git must be confirmed to ignore it first, so a
    // refusal leaves nothing behind (no character, no folder mapping).
    const ex = ensureAutodevExcluded(cwd)
    if ('error' in ex) return { error: ex.hint ? `${ex.error} ${ex.hint}` : ex.error }
    // Already bound (e.g. `autodev connect --mcp-only` in a terminal): that folder's
    // sessions ARE that character. Binding a new one here would replace its key
    // without a word, and a failure would note the user's own binding for sign-out.
    if (folderHasOfficeKey(cwd)) return { error: BOUND_FOLDER_ERROR }
    let attachedId = ''
    try {
      const nm = (name || 'session').replace(/[^\w .-]+/g, '').slice(0, 20) || 'session'
      const created = await this.postJson('/api/agents', { name: nm, officeId, avatarIndex: 0, color: '#00d4ff', emoji: '🎬' })
      const d = created?.data ?? created
      const key = d?.apiKey as string | undefined
      const slug = (d?.slug as string) || nm
      const id = d?.id != null ? String(d.id) : ''
      if (!key || !id) return { error: 'Agent created but no API key returned.' }
      // The user's real project. Session mode: the key-less operator entry (or the
      // entry they already have). Nothing here is gitignored and the repo is not
      // blanket-trusted — that is for app-owned scratch dirs.
      setCharacterFolder(officeSlug, { id, slug, name: nm }, cwd, { mode: 'session', connectSessions: true })
      attachedId = id
      const bound = await this.bindWorkspaceToOffice(cwd, officeSlug, { id, slug, name: nm }, false)
      if ('error' in bound) {
        this.abandonFailedSession(officeSlug, id, cwd)
        attachedId = ''
        return { error: bound.error }
      }
      attachedId = ''
      const conn = bound.connection
      if (conn && 'error' in conn) {
        // The key is already in .autodev/settings.json. abandonFailedSession notes
        // the folder so sign-out strips it.
        this.abandonFailedSession(officeSlug, id, cwd)
        return { error: conn.error }
      }
      let message = ''
      if (conn && conn.status === 'local-only') message = conn.reason ?? 'Your .mcp.json is tracked by git, so AutoDev didn’t change it.'
      const server = conn && 'server' in conn ? conn.server : ''
      if (typeof wake === 'boolean') {
        try {
          if (keyedServerIn(cwd, key)) {
            const said = await this.applyWakeChoice(officeSlug, id, wake)
            if (said) message = [message, said].filter(Boolean).join(' ')
          } else {
            const how = applyConnectConsent(cwd, wake, keyHash(key))
            const localOnly = conn?.status === 'local-only'
            // A tracked file has the operator entry only under .autodev/. Consent
            // still follows the tick, but the session is not connected until the
            // server is in .mcp.json.
            if (how === 'on' && server && !localOnly) message = [message, `${DELIVERY_COPY.auto}. ${DELIVERY_COPY.reconnect(server)}`].filter(Boolean).join(' ')
            else if (how === 'on' && localOnly) message = [message, `${DELIVERY_COPY.auto} once that server is in the file. ${DELIVERY_COPY.reconnectGeneric}`].filter(Boolean).join(' ')
          }
        } catch (e) {
          message = [message, `Office messages can’t start work in its session: ${String((e as Error)?.message ?? e)}`].filter(Boolean).join(' ')
        }
      }
      return { ok: true, cwd, sessionId, agentSlug: slug, agentName: nm, agentId: id, ...(message ? { message } : {}) }
    } catch (e) {
      if (attachedId) this.abandonFailedSession(officeSlug, attachedId, cwd)
      return { error: String((e as Error)?.message ?? e) }
    }
  }

  /** A connect that did not finish. A key that already landed in
   *  `.autodev/settings.json` is noted for sign-out, and the folder stays
   *  protected so that strip runs. A failure before any key does not lock the folder. */
  private abandonFailedSession(officeSlug: string, agentId: string, dir: string): void {
    const keyed = folderHasOfficeKey(dir)
    if (keyed) this.recordProvisioned(dir)
    try { clearCharacterFolder(officeSlug, agentId, undefined, keyed ? {} : { release: false }) } catch { /* the error the caller returns is the one to show */ }
  }

  /**
   * Folder dialog: point `agent` at `dir` and bind it. A folder that already holds
   * another character’s office key is refused before the mapping is written and
   * before `bindWorkspaceToOffice` (which would replace that key, and may create
   * a character when the id is not on the roster). Re-saving the character’s own
   * folder is unchanged.
   */
  async attachCharacterFolder(
    officeSlug: string,
    agent: { id: string; slug?: string; name?: string },
    dir: string,
    opts: { gitExclude?: boolean; mode?: 'session' | 'loop'; connectSessions?: boolean } = {},
    /** Runs after the folder is mapped and before the key is written (stop the old loop). */
    between?: () => void
  ): Promise<{ ok: true; slug: string; name: string; connection?: Awaited<ReturnType<PixelOfficeClient['ensureAttachedOfficeConnection']>> } | { error: string }> {
    const id = String(agent.id ?? '').trim()
    const blocked = await this.boundRefusalFor(dir, { officeSlug, agentId: id })
    if (blocked) return { error: blocked }
    setCharacterFolder(officeSlug, { id, slug: agent.slug, name: agent.name }, dir, {
      gitExclude: opts.gitExclude !== false,
      ...(opts.mode ? { mode: opts.mode } : {}),
      ...(typeof opts.connectSessions === 'boolean' ? { connectSessions: opts.connectSessions } : {})
    })
    // Same moment as before: the previous loop stops after the map is written and
    // before the key is. A throw here still skips the bind (the handler reports it).
    between?.()
    return this.bindWorkspaceToOffice(dir, officeSlug, { id, slug: agent.slug, name: agent.name }, false)
  }

  /**
   * boundFolderRefusal, plus: the key in `.autodev/settings.json` IS this character's
   * own (e.g. `autodev connect --setup-url` for this same character, or a key a
   * failed detach left behind). That folder is not "another character's". Compared
   * by fingerprint against the character's current key (GET credentials never
   * rotates it); a failed lookup keeps the refusal. A key for another office or
   * character never matches.
   */
  async boundRefusalFor(dir: string, self?: { officeSlug: string; agentId: string }): Promise<string | null> {
    const r = boundFolderRefusal(dir, self)
    const id = String(self?.agentId ?? '').trim()
    if (!r || !id || !self?.officeSlug || !this._authed) return r
    try {
      const s = JSON.parse(readFileSync(join(dir, '.autodev', 'settings.json'), 'utf8')) as Record<string, unknown>
      const here = typeof s?.serverApiKey === 'string' ? s.serverApiKey : ''
      if (!here) return r
      const creds = (await this.getJson(`/api/offices/${encodeURIComponent(self.officeSlug)}/agents/${encodeURIComponent(id)}/credentials`))?.data ?? {}
      const mine = typeof creds.apiKey === 'string' ? creds.apiKey : ''
      return mine && keyHash(mine) === keyHash(here) ? null : r
    } catch { return r }
  }

  /** Create a new office (the "make app" flow: describe → office). */
  async createOffice(name: string, description: string, withLeader?: boolean): Promise<{ ok: true; office: { slug: string; id: number; name: string } } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    try {
      // `withLeader` only stores the office's preference (no agents are created);
      // older servers ignore the key.
      const r = await this.postJson('/api/offices', typeof withLeader === 'boolean' ? { name, description, withLeader } : { name, description })
      const o = r?.data?.office ?? r?.office
      if (!o?.slug) return { error: 'Office created but no slug returned.' }
      return { ok: true, office: { slug: o.slug, id: o.id, name: o.name } }
    } catch (e) { return { error: String((e as Error)?.message ?? e) } }
  }

  /** Owner's office-template catalog (PHP/SQL web app, Game Studio, …) used to seed
   *  AI team-generation. Same owner-session auth as `offices()` — resolves to the
   *  user-configured base when no session is live. Tolerant of either an envelope
   *  (`{ data:[…] }`) or a bare `{ templates:[…] }` shape; returns a normalized list
   *  (or `{ error }`) so the renderer can quietly fall back to the free-text funnel. */
  async officeTemplates(): Promise<{ templates: Array<{ id: string; name: string; description?: string; icon?: string; default_count?: number; roles: Array<{ title: string; personality?: string; skills: string[] }> }> } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    try {
      const r = await this.getJson('/api/office-templates')
      const raw = (Array.isArray(r?.data) ? r.data : Array.isArray(r?.templates) ? r.templates : []) as Array<Record<string, any>>
      const templates = raw.map((t) => ({
        id: String(t.id ?? ''),
        name: String(t.name ?? ''),
        description: t.description != null ? String(t.description) : undefined,
        icon: t.icon != null ? String(t.icon) : undefined,
        default_count: Number.isFinite(Number(t.default_count)) ? Number(t.default_count) : undefined,
        roles: Array.isArray(t.roles) ? t.roles.map((role: any) => ({
          title: String(role?.title ?? ''),
          personality: role?.personality != null ? String(role.personality) : undefined,
          skills: Array.isArray(role?.skills) ? role.skills.map((s: any) => String(s)) : []
        })) : []
      })).filter((t) => t.id && t.name)
      return { templates }
    } catch (e) { return { error: String((e as Error)?.message ?? e) } }
  }

  /** AI-generate a complementary team of agents for an office (Kimi via ollama).
   *  Each created character comes back with its office `id`/`slug`, which the
   *  single-shared-folder spawn needs to fetch per-agent MCP credentials, plus the
   *  template-assigned `personality`/`skills` so the funnel can surface them.
   *
   *  `opts.templateId` switches the office endpoint to template-mode (roles come
   *  from the template) with `opts.adjustments` as free-text tweaks; with no opts
   *  it posts the free-text purpose exactly as before. `prompt`/`purpose` are sent
   *  together for forward/backward compatibility with the endpoint field rename. */
  async generateTeam(officeId: number, prompt: string, count: number, opts?: { templateId?: string; adjustments?: string; withLeader?: boolean }): Promise<{ ok: true; agents: Array<{ id?: string; slug?: string; name: string; role?: string; emoji: string; color: string; personality?: string; skills?: string[]; isLeader?: boolean }>; leader?: { agentId: string | null; outcome: EnsureLeaderOutcome } } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    try {
      const body: Record<string, unknown> = { officeId, count }
      // Keep `prompt` (legacy field) and mirror it to `purpose` (new field) so the
      // call works whether the endpoint has shipped the rename yet or not.
      if (prompt) { body.prompt = prompt; body.purpose = prompt }
      const templateId = opts?.templateId?.trim()
      if (templateId) {
        body.templateId = templateId
        const adjustments = (opts?.adjustments ?? '').trim()
        if (adjustments) body.adjustments = adjustments
      }
      // Team leader (optional): the server picks/creates one after creating the
      // team and reports it as `data.leader`; a created "Lead" is appended to agents.
      if (typeof opts?.withLeader === 'boolean') body.withLeader = opts.withLeader
      const r = await this.postJson('/api/agents/generate', body)
      const raw = (r?.data?.agents ?? r?.agents ?? []) as Array<Record<string, any>>
      const agents = raw.map((a) => ({
        id: a.id != null ? String(a.id) : undefined,
        slug: a.slug != null ? String(a.slug) : undefined,
        name: String(a.name ?? ''), role: a.role, emoji: a.emoji, color: a.color,
        personality: a.personality != null ? String(a.personality) : undefined,
        skills: Array.isArray(a.skills) ? a.skills.map((s: any) => String(s)) : undefined,
        isLeader: a.isLeader === true ? true : undefined
      }))
      const leader = normalizeGenerateLeader(r?.data ?? r)
      return leader ? { ok: true, agents, leader } : { ok: true, agents }
    } catch (e) { return { error: String((e as Error)?.message ?? e) } }
  }

  /**
   * Make sure the office has a team leader (`POST /api/offices/{slug}/leader/ensure`,
   * remember:true). An existing leader is always kept; otherwise the server picks the
   * best-suited character or adds a dedicated "Lead". Called BEFORE spawnOffice so a
   * newly created Lead gets a terminal too. Never throws: 403 / 404 (older server) /
   * network failures come back as `{ error }` with a short note.
   */
  async ensureOfficeLeader(officeSlug: string): Promise<EnsureLeaderResult> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    if (!officeSlug) return { error: 'Pick an office first.' }
    try {
      const r = await this.postJson(`/api/offices/${encodeURIComponent(officeSlug)}/leader/ensure`, { remember: true })
      return normalizeEnsureLeader(r)
    } catch (e) {
      dbg('ensureOfficeLeader error', e)
      return ensureLeaderError(String((e as Error)?.message ?? e))
    }
  }

  /**
   * Make `agentId` the office's team leader, or clear it (null) —
   * `PATCH /api/offices/{slug}` { leaderAgentId }. Owner-only on the server (403
   * otherwise); 422 when the agent isn't in the office. The server tells the old and
   * new leader's live loops itself, so nothing is restarted here. The change is
   * pinned at once, so a roster sweep already in flight can't put the old ★ back.
   * Never throws.
   */
  async setOfficeLeader(officeSlug: string, agentId: string | null): Promise<SetLeaderResult> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    const { path, body } = setLeaderRequest(officeSlug, agentId)
    if (!String(officeSlug ?? '').trim()) return { error: 'Pick an office first.' }
    // The leader shown before (from the last good roster) is what an error rolls back to.
    const known = this._lastGoodRoster.get(String(officeSlug).trim().toLowerCase())?.agents
    const ticket = this._leaderGuard.begin(officeSlug, body.leaderAgentId, known ? leaderIdOf(known) : undefined)
    try {
      const out = normalizeSetLeader(await this.patchJson(path, body), body.leaderAgentId)
      this._leaderGuard.settle(ticket, 'ok' in out ? { ok: true, leaderId: out.leaderAgentId } : { ok: false })
      return out
    } catch (e) {
      this._leaderGuard.settle(ticket, { ok: false })
      dbg('setOfficeLeader error', e)
      return setLeaderError(String((e as Error)?.message ?? e))
    }
  }

  /**
   * SINGLE-SHARED-FOLDER spawn: wire ONE project `folder` to N office characters
   * via a single `folder/.mcp.json` holding one `pixel-office-<agentSlug>` server
   * per agent — instead of the default one-workspace-per-agent path. Each server
   * carries that character's live office-MCP key/URL (fetched from its credentials
   * endpoint), so a `claude` launched in `folder` can drive every character.
   *
   * Characters are already created (the generate-team step made them); `agents`
   * carries each one's office `id`/`slug`/`name`, resolved against the office's
   * live roster so a renamed roster box still maps to the right character. Merges
   * (never overwrites) so entries accumulate, gitignores the key-bearing files,
   * and records `folder` for key-purge on logout.
   */
  async writeSharedMcp(folder: string, officeSlug: string, agents: Array<{ id?: string; slug?: string; name?: string }>, fileBrowser = false):
    Promise<{ ok: true; folder: string; wired: number; servers: string[]; missing: string[] } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    const dir = String(folder ?? '').trim()
    if (!dir) return { error: 'Pick a folder to wire the agents into.' }
    if (!officeSlug) return { error: 'The single-shared-folder mode needs an office.' }
    if (!Array.isArray(agents) || !agents.length) return { error: 'No agents to wire.' }
    try {
      // Resolve the office's live roster once so id/slug/name all map to a character
      // (a renamed roster box keeps the original id/slug from generate time).
      let roster: any[] = []
      try {
        const ags = await this.getJson(`/api/offices/${encodeURIComponent(officeSlug)}/agents`)
        roster = Array.isArray(ags?.data) ? ags.data
          : Array.isArray(ags?.data?.agents) ? ags.data.agents
          : Array.isArray(ags?.agents) ? ags.agents
          : Array.isArray(ags) ? ags : []
      } catch (e) {
        return { error: `Couldn't list the office characters — ${String((e as Error)?.message ?? e)}` }
      }
      mkdirSync(dir, { recursive: true })
      ensureGitignored(dir, ['.mcp.json', '.claude/settings.local.json'])
      const servers: string[] = []
      const missing: string[] = []
      for (const want of agents) {
        const id = want.id ? String(want.id) : ''
        const slug = want.slug ? String(want.slug) : ''
        const nm = want.name ? String(want.name).toLowerCase() : ''
        const ch = roster.find((x) =>
          (id && String(x.id) === id) ||
          (slug && String(x.slug) === slug) ||
          (nm && String(x.name ?? '').toLowerCase() === nm))
        if (!ch) { missing.push(want.name || slug || id || '?'); continue }
        let creds: any
        try { creds = (await this.getJson(`/api/offices/${encodeURIComponent(officeSlug)}/agents/${encodeURIComponent(String(ch.id))}/credentials`))?.data ?? {} }
        catch { missing.push(String(ch.name ?? ch.slug ?? ch.id)); continue }
        const key = creds.apiKey as string | undefined
        const url = safeMcpUrl(creds.mcpUrl, this.base, `${this.base}/api/office-mcp`)
        if (!key) { missing.push(String(ch.name ?? ch.slug ?? ch.id)); continue }
        const server = `pixel-office-${safeSeg(String(ch.slug || ch.id))}`
        mergeMcpJson(dir, key, url, server, fileBrowser)   // accumulate — one entry per character (+file-browser when on)
        writeScopedMcpTrust(dir, server)      // approve THIS server so it starts
        this.recordProvisioned(dir)           // track for key-purge on logout
        servers.push(server)
      }
      if (!servers.length) return { error: `No agents could be wired${missing.length ? ` (unmatched: ${missing.join(', ')})` : ''}.` }
      dbg('writeSharedMcp: wired', servers.length, 'server(s) into', dir, missing.length ? `missing=${missing.length}` : '')
      return { ok: true, folder: dir, wired: servers.length, servers, missing }
    } catch (e) { dbg('writeSharedMcp error', e); return { error: String((e as Error)?.message ?? e) } }
  }

  /**
   * Create a fresh office character via `POST /api/agents` (mirrors
   * AgentController::store: server mints the slug + api_key). Used by
   * bindWorkspaceToOffice when no roster match exists so connect-to-office can
   * (re)create a deleted/never-created character instead of dead-ending, and by
   * the sidebar quick-add. Returns the new character's id/slug/apiKey.
   */
  async createOfficeAgent(officeSlug: string, name: string):
    Promise<{ ok: true; id: string; slug: string; apiKey: string; name: string } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    const nm = String(name ?? '').replace(/<[^>]*>/g, '').trim() || 'Agent'
    if (!officeSlug) return { error: 'Pick an office to create the character in.' }
    try {
      const office = (await this.offices()).find((o) => o.slug === officeSlug)
      if (!office) return { error: `Office "${officeSlug}" not found.` }
      const res = await this.postJson('/api/agents', {
        name: nm.slice(0, 20), officeId: office.id, avatarIndex: 0, color: '#00d4ff', emoji: '🎬',
      })
      const d = res?.data ?? {}
      if (!d.id || !d.apiKey) return { error: 'The office did not return a new character id + key.' }
      return { ok: true, id: String(d.id), slug: String(d.slug ?? ''), apiKey: String(d.apiKey), name: nm }
    } catch (e) { return { error: String((e as Error)?.message ?? e) } }
  }

  /**
   * Bind an EXISTING local workspace `cwd` to an office character — the core
   * primitive both the Spawn flow (fresh per-agent workspaces) and the
   * Connect-to-office action (already-spawned agents) build on. A correctly
   * office-connected agent has BOTH a `.autodev/settings.json` presence binding
   * (serverBaseUrl / serverApiKey / webhookSlug / wsUrl) AND the `pixel-office`
   * mcp-operate server in `.mcp.json`; this writes both, MERGING each so no
   * existing keys/servers are clobbered. The character is matched against the
   * office roster by id, then slug, then name (lowercased). A loop
   * started/restarted in `cwd` afterwards comes up already connected.
   */
  async bindWorkspaceToOffice(cwd: string, officeSlug: string, want: { id?: string; slug?: string; name?: string }, fileBrowser = false):
    Promise<{ ok: true; slug: string; name: string; connection?: Awaited<ReturnType<PixelOfficeClient['ensureAttachedOfficeConnection']>> } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    const dir = String(cwd ?? '').trim()
    if (!dir) return { error: 'No workspace folder to bind.' }
    if (!officeSlug) return { error: 'Pick an office to bind to.' }
    try {
      // Resolve the office's live roster so id/slug/name all map to a character.
      let roster: any[] = []
      try {
        const ags = await this.getJson(`/api/offices/${encodeURIComponent(officeSlug)}/agents`)
        roster = Array.isArray(ags?.data) ? ags.data
          : Array.isArray(ags?.data?.agents) ? ags.data.agents
          : Array.isArray(ags?.agents) ? ags.agents
          : Array.isArray(ags) ? ags : []
      } catch (e) {
        return { error: `Couldn't list the office characters — ${String((e as Error)?.message ?? e)}` }
      }
      const id = want.id ? String(want.id) : ''
      const slug = want.slug ? String(want.slug) : ''
      const nm = want.name ? String(want.name).toLowerCase() : ''
      let ch: any = roster.find((x) =>
        (id && String(x.id) === id) ||
        (slug && String(x.slug) === slug) ||
        (nm && String(x.name ?? '').toLowerCase() === nm))
      let creds: any = null
      if (ch && isCloudOfficeRow(ch)) return { error: `"${String(ch.name ?? ch.slug ?? ch.id)}" ${CLOUD_SKIP_REASON} — it can't be started on this computer.` }
      if (!ch) {
        // No character with this id/slug/name in the office (e.g. it was deleted
        // from the pixel office). Recreate it via the API so connect-to-office is a
        // true "(re)create + bind" instead of a dead end — the fix for "deleted the
        // team, now they won't recreate". Requires a name/slug to create it under.
        if (!want.name && !want.slug) return { error: `No office character matches "${want.id || '?'}"` }
        const created = await this.createOfficeAgent(officeSlug, want.name || want.slug || '')
        if ('error' in created) return { error: `Couldn't (re)create a character for "${want.name || want.slug || '?'}" — ${created.error}` }
        ch = { id: created.id, slug: created.slug, name: created.name }
        creds = { apiKey: created.apiKey, slug: created.slug }
      }
      if (!creds) {
        try { creds = (await this.getJson(`/api/offices/${encodeURIComponent(officeSlug)}/agents/${encodeURIComponent(String(ch.id))}/credentials`))?.data ?? {} }
        catch (e) { return { error: `Couldn't fetch this character's MCP credentials — ${String((e as Error)?.message ?? e)}` } }
      }
      const key = creds.apiKey as string | undefined
      if (!key) return { error: 'No API key returned for that character — it may lack office-MCP access.' }
      const base = this.base
      const wsBase = base.replace(/^http/, 'ws')
      const chSlug = String(ch.slug || creds.slug || slug || ch.id)
      const url = safeMcpUrl(creds.mcpUrl, base, `${base}/api/office-mcp`)
      // Prefer the office's own authoritative wsUrl (its WS path may be configured),
      // but only when it's a ws/wss URL whose host matches the connected office base
      // (mirrors safeMcpUrl); otherwise fall back to the documented
      // `${wsBase}/ws?token=…&endpoint=…` derivation so a malicious office response
      // can't repoint the presence socket at an attacker endpoint.
      const wsUrl = safeWsUrl(creds.wsUrl, base, `${wsBase}/ws?token=${key}&endpoint=${chSlug}`)
      // MERGE-write the presence binding into `.autodev/settings.json` — preserve
      // every existing key (provider, sessionName, …), set only the 4 presence fields.
      // A folder a character is attached to may only ever be bound to THAT
      // character (same office + agent id) — never another character's key.
      const own = attachedOwnerOf(dir)
      if (own && (own.officeSlug !== String(officeSlug).trim().toLowerCase() || own.agentId !== String(ch.id))) {
        return { error: `${dir} is ${own.entry.name || own.entry.slug || 'another character'}’s own folder — it can’t be connected as a different character.` }
      }
      if (own && isSessionOperated(own.entry)) {
        const reused = keyedServerIn(dir, key)
        if (reused) return this.bindSessionReuse(dir, own, key, reused, chSlug, String(ch.name ?? chSlug))
      }
      const adir = join(dir, '.autodev')
      mkdirSync(adir, { recursive: true })
      const sfile = join(adir, 'settings.json')
      let s: Record<string, any> = {}
      if (existsSync(sfile)) {
        try { const p = JSON.parse(readFileSync(sfile, 'utf8')); if (p && typeof p === 'object' && !Array.isArray(p)) s = p; else return { error: `${sfile} isn’t a JSON object — fix it, then try again.` } }
        catch { return { error: `${sfile} isn’t valid JSON — fix it, then try again.` } }
      }
      if (own) {
        // Attached (fail closed): the folder is marked attached IN THE SAME WRITE
        // that adds the key, and only once git is confirmed to ignore .autodev/.
        const ex = ensureAutodevExcluded(dir)
        if ('error' in ex) return { error: ex.hint ? `${ex.error} ${ex.hint}` : ex.error }
        Object.assign(s, attachedSettingsPatch(s, own.entry))
      }
      s.serverBaseUrl = base
      s.serverApiKey = key
      s.webhookSlug = chSlug
      s.wsUrl = wsUrl
      writeFileSync(sfile, JSON.stringify(s, null, 2), { mode: 0o600 })
      try { chmodSync(sfile, 0o600) } catch { /* best effort */ }
      // Wire the office-MCP server + scoped trust (mirrors connectSession's real-repo path).
      this.keepOutOfGit(dir, ['.mcp.json', '.claude/settings.local.json'])
      let connection: Awaited<ReturnType<PixelOfficeClient['ensureAttachedOfficeConnection']>> | undefined
      if (own) {
        // A character's own folder (the user's): reuse its existing office
        // connection or add a KEY-LESS one — never a second, generic entry for it.
        connection = await this.ensureAttachedOfficeConnection(own.officeSlug, own.agentId, own.entry.slug ?? chSlug, dir, { key })
      } else {
        mergeMcpJson(dir, key, url, undefined, fileBrowser)
        writeScopedMcpTrust(dir)
        this.recordProvisioned(dir)
      }
      dbg('bindWorkspaceToOffice: bound', chSlug, '→', dir)
      return { ok: true, slug: chSlug, name: String(ch.name ?? chSlug), ...(connection ? { connection } : {}) }
    } catch (e) { dbg('bindWorkspaceToOffice error', e); return { error: String((e as Error)?.message ?? e) } }
  }

  /**
   * Session mode, and the user's own session in `dir` already reaches the office
   * with THIS character's key (a `.mcp.json` entry carrying it — an http
   * `Authorization: Bearer agt_…` or an `mcp-operate --key` entry, matched by key
   * fingerprint). No AutoDev loop runs here, so nothing needs the key on disk: it
   * is NOT written into `.autodev/settings.json`, no `.autodev/office-mcp.json` is
   * written, and git needn't confirm the exclude for this to work. A key an older
   * bind left in an UNTRACKED settings.json is removed (ignored or not); a TRACKED
   * one is never edited — the result says to rotate that key. The entry is the
   * user's: recorded as reused (mcpAdded:false), so neither a detach nor a
   * sign-out ever removes it (they say it still holds the key instead).
   */
  private bindSessionReuse(dir: string, own: { officeSlug: string; agentId: string }, key: string, server: string, chSlug: string, name: string):
    { ok: true; slug: string; name: string; connection: { ok: true; status: 'existing'; server: string; reason?: string } } {
    ensureGitExclude(dir) // best effort — keeps any later .autodev/ file out of git
    let reason: string | undefined
    const sfile = join(dir, '.autodev', 'settings.json')
    if (existsSync(sfile)) {
      try {
        const s = JSON.parse(readFileSync(sfile, 'utf8')) as Record<string, unknown>
        if (s && typeof s === 'object' && !Array.isArray(s) && ('serverApiKey' in s || (typeof s.wsUrl === 'string' && /[?&]token=/.test(s.wsUrl)))) {
          const st = autodevGitStatus(dir)
          const tracked = st.kind === 'unknown' || (st.kind === 'repo' && st.privateTracked.some((p) => p.toLowerCase() === '.autodev/settings.json'))
          if (tracked) {
            reason = `Your git repository tracks .autodev/settings.json and it holds an office key — AutoDev won’t edit a tracked file. Remove the key from it, and rotate ${name}’s key in the office if it was ever committed.`
          } else {
            delete s.serverApiKey
            if (typeof s.wsUrl === 'string' && /[?&]token=/.test(s.wsUrl)) delete s.wsUrl
            writeFileSync(sfile, JSON.stringify(s, null, 2), { mode: 0o600 })
          }
        }
      } catch { /* unreadable — leave it alone */ }
    }
    try { recordCharacterConnection(own.officeSlug, own.agentId, { mcpServer: server, mcpAdded: false, mcpTrustAdded: false, keyHash: keyHash(key) }) } catch { /* best effort */ }
    dbg('bindWorkspaceToOffice: session reuses', server, 'in', dir, '(no key written)')
    return { ok: true, slug: chSlug, name, connection: { ok: true, status: 'existing', server, ...(reason ? { reason } : {}) } }
  }

  /**
   * The office key of a character, but only to recognise an existing `.mcp.json`
   * entry of it in `dir` (GET credentials never rotates the key). The server
   * name, or null when there is none / the office can't be asked.
   */
  async keyedSessionEntry(dir: string, officeSlug: string, agentId: string): Promise<string | null> {
    if (!this._authed || !officeSlug || !agentId) return null
    try {
      const creds = (await this.getJson(`/api/offices/${encodeURIComponent(officeSlug)}/agents/${encodeURIComponent(agentId)}/credentials`))?.data ?? {}
      return typeof creds.apiKey === 'string' ? keyedServerIn(dir, creds.apiKey) : null
    } catch { return null }
  }

  /**
   * Update an office character's owner-editable settings — provider family, model,
   * display name, file-browser toggle — via the flat, owner-scoped
   * `PATCH /api/agents/{id}` (AgentController::update). This is the SINGLE source of
   * truth for a character's provider: it persists in the office DB, drives the card
   * badge on the next poll, AND is what spawnOffice/operate read to launch the loop
   * with the right `-p` id — so the identity (name/slug/key) is untouched while the
   * engine changes ("provider-portable identity"). Only the keys present in `patch`
   * are sent; the server whitelists + validates each.
   */
  async updateCharacter(
    agentId: string,
    patch: { provider?: string; model?: string; name?: string; fileBrowserEnabled?: boolean }
  ): Promise<{ ok: true; provider?: string; model?: string; name?: string } | { error: string }> {
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    const id = String(agentId ?? '').trim()
    if (!id) return { error: 'No office character id to update.' }
    const body: Record<string, unknown> = {}
    if (patch.provider !== undefined) body.provider = String(patch.provider).toLowerCase()
    if (patch.model !== undefined) body.model = String(patch.model)
    if (patch.name !== undefined) body.name = String(patch.name)
    if (patch.fileBrowserEnabled !== undefined) body.fileBrowserEnabled = !!patch.fileBrowserEnabled
    if (Object.keys(body).length === 0) return { error: 'Nothing to update.' }
    try {
      const data = (await this.patchJson(`/api/agents/${encodeURIComponent(id)}`, body))?.data ?? {}
      dbg('updateCharacter: updated', id, Object.keys(body).join(','))
      return { ok: true, provider: data.provider, model: data.model, name: data.name }
    } catch (e) { return { error: String((e as Error)?.message ?? e) } }
  }

  /**
   * Delete an office character (agent row) from the pixel office. The owner-scoped
   * route is the flat `DELETE /api/agents/{id}` (AgentController::destroy) — the
   * office slug is only needed to resolve the id, which the caller already has, so
   * it's accepted for signature symmetry but not required by the endpoint.
   */
  async deleteOfficeAgent(officeSlug: string, agentId: string): Promise<{ ok: true } | { error: string }> {
    void officeSlug // signature symmetry; the destroy route is not office-scoped
    if (!this._authed) return { error: 'Not connected to a pixel-office.' }
    const id = String(agentId ?? '').trim()
    if (!id) return { error: 'No office character id to delete.' }
    try {
      await this.deleteJson(`/api/agents/${encodeURIComponent(id)}`)
      dbg('deleteOfficeAgent: deleted', id)
      return { ok: true }
    } catch (e) { return { error: String((e as Error)?.message ?? e) } }
  }

  /**
   * Lightweight reachability probe for a candidate Server URL, used by the
   * "Test connection" affordance BEFORE any credential is entered. Hits the
   * unauthenticated /api/csrf-token endpoint every pixel-office exposes; a 2xx
   * means the URL is a live office server. It NEVER sends or persists a
   * credential and NEVER mutates this client's own base/session, so probing an
   * arbitrary URL can't disturb a live login.
   */
  async ping(baseUrl: string): Promise<{ ok: true } | { error: string }> {
    const b = (baseUrl || '').trim().replace(/\/+$/, '')
    if (!b) return { error: 'Enter a Server URL first.' }
    let u: URL
    try { u = new URL(b) } catch { return { error: 'That doesn’t look like a URL.' } }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      return { error: 'Server URL must start with http:// or https://' }
    }
    if (!isSecureBaseUrl(b)) {
      return { error: 'Server URL must use https:// (http is only allowed for localhost).' }
    }
    try {
      const r = await fetchT(`${b}/api/csrf-token`, { headers: { Accept: 'application/json' } }, 8000)
      if (r.ok) return { ok: true }
      return { error: `Server responded ${r.status} — is this a Pixel Office URL?` }
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) }
    }
  }

  /**
   * Fetch per-account provider key usage/limits from the connected pixel-office's
   * deployer credential vault. Reads GET /api/deployer/secrets (owner-scoped,
   * session-auth — the same endpoint the office's own credentials UI lists) and
   * maps each credential's cached `meta.usage` snapshot into the app's flat
   * KeyUsage shape. Supported providers today: Claude subscription OAuth (5h +
   * weekly windows), OpenRouter (credit), Copilot.
   *
   * Fails SOFT: any failure (not connected, deployer feature disabled, network,
   * 401) returns [] so the UI degrades instead of crashing.
   *
   * Freshness: /secrets returns the LAST-CACHED usage the deployer stored on each
   * secret (POST /secrets/{id}/usage is what refreshes it upstream). We only READ
   * here on purpose — a read-only poll must never trigger the savagely
   * rate-limited upstream provider usage calls.
   */
  async keyUsage(): Promise<KeyUsage[]> {
    if (!this._authed) return []
    try {
      const res = await this.getJson('/api/deployer/secrets')
      const list: any[] = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : []
      const out: KeyUsage[] = []
      for (const s of list) {
        const usage = s?.meta?.usage
        if (!usage || typeof usage !== 'object') continue
        const windows: any[] = Array.isArray(usage.windows) ? usage.windows : []
        // Nothing to render: no windows AND no soft error to surface.
        if (!windows.length && !usage.error) continue
        out.push({
          provider: String(usage.provider ?? s.kind ?? 'unknown'),
          label: typeof s.label === 'string' ? s.label : undefined,
          kind: typeof s.kind === 'string' ? s.kind : undefined,
          limits: windows.map((w) => ({
            label: String(w?.label ?? w?.key ?? 'Usage'),
            used: typeof w?.used === 'number' ? w.used : undefined,
            limit: typeof w?.limit === 'number' ? w.limit : undefined,
            resetAt: typeof w?.resets_at === 'string' ? w.resets_at : null,
            pct: typeof w?.pct === 'number' ? w.pct : undefined,
            severity: typeof w?.severity === 'string' ? w.severity : undefined
          })),
          expiresAt: typeof s.valid_until === 'string' ? s.valid_until : null,
          error: usage.error ?? null,
          unlimited: !!usage.unlimited
        })
      }
      return out
    } catch (e) {
      dbg('keyUsage: failed (degrading to empty)', String((e as Error)?.message ?? e))
      return []
    }
  }

  status(): { connected: boolean; base: string; email?: string; notice?: string; renewal?: SignInRenewal } {
    const c = this.loadConfig()
    // Fallback resolves to the user-configured base (Settings page) when there is
    // no live/last-logged-in base, so both login forms default to it. `login()`/
    // `autoConnect()` are untouched — they use the form-supplied / last base.
    return {
      connected: this._authed,
      base: this.base || c?.baseUrl || getOfficeBaseUrl(),
      email: this._email || c?.email,
      ...(this._patMemoryOnly ? { notice: PAT_MEMORY_ONLY_NOTICE } : {}),
      ...(!this._authed && this._renewal ? { renewal: this._renewal } : {})
    }
  }

  /**
   * One authenticated call to the start API. Error bodies (403 verify-email,
   * 422, 409) come back to the caller. The session credential never does.
   * 401/419 self-heal once, the same way other office writes do.
   */
  async startExchange(spec: StartExchange): Promise<StartExchangeResult> {
    if (!this._authed || !this.base) return { ok: false, status: 401, message: 'Sign in to start.', resend: false }
    if (!startPathAllowed(spec.path)) return { ok: false, status: 400, message: 'That request is not available.', resend: false }
    const send = async (): Promise<{ status: number; body: unknown; ep: number; cancelled?: boolean }> => {
      const before = this.jar.header()
      const ep = this._epoch
      const write = spec.method !== 'GET'
      const headers = officeAuthHeaders({
        pat: this._pat,
        cookie: before,
        xsrf: this.jar.xsrf(),
        write,
        json: write && !spec.file
      })
      if (spec.idempotencyKey) headers['Idempotency-Key'] = spec.idempotencyKey
      const fp = machineSelf().machineFp
      if (fp && spec.fingerprint) headers['X-Machine-Fingerprint'] = fp
      const url = `${this.base}${spec.path}`
      try {
        if (spec.file) {
          const posted = await postMultipart(url, headers, { ...spec.file, signal: spec.file.signal, onProgress: spec.file.onProgress })
          if (ep === this._epoch) {
            for (const line of posted.setCookie) this.jar.set(line)
            if (this._authed && this.jar.header() !== before) this.saveTokenSoon()
          }
          return { status: posted.status, body: posted.body, ep, cancelled: posted.cancelled }
        }
        const response = await fetchT(url, {
          method: spec.method,
          headers,
          ...(write && !spec.file ? { body: JSON.stringify(spec.json ?? {}) } : {}),
          ...(this._pat ? { redirect: 'error' as const } : {})
        }, spec.timeoutMs ?? (spec.path.endsWith('/launch') ? 120_000 : 60_000))
        this.absorbCookies(before, response, ep)
        const body = await response.json().catch(() => ({}))
        return { status: response.status, body, ep }
      } catch (e) {
        return { status: 0, body: { message: humanizeFetchError(e, url).message }, ep }
      }
    }
    let result = await send()
    if (result.cancelled) return { ok: false, status: 0, message: 'Cancelled.', resend: false, cancelled: true }
    if (!this._pat && result.status === 419 && result.ep === this._epoch && spec.method !== 'GET') {
      try {
        const before = this.jar.header()
        const csrfEp = this._epoch
        const cr = await fetchRetry(`${this.base}/api/csrf-token`, { headers: { Accept: 'application/json', Cookie: before } })
        this.absorbCookies(before, cr, csrfEp)
      } catch { /* keep the original 419 */ }
      if (result.ep === this._epoch) result = await send()
    }
    if (result.status === 401 && result.ep === this._epoch && isSsoRenewalBody(result.body)) {
      this._renewal = renewalOf(result.body)
      this.dropSavedToken(result.ep)
      return { ok: false, status: 401, message: SSO_BROWSER_SIGN_IN, resend: false }
    }
    if (result.status === 401 && result.ep === this._epoch) {
      const again = await this.reauth()
      if (result.ep !== this._epoch) return { ok: false, status: 401, message: 'Sign in to start.', resend: false }
      if (again) result = await send()
    }
    if (result.cancelled) return { ok: false, status: 0, message: 'Cancelled.', resend: false, cancelled: true }
    if (result.status === 401 && result.ep === this._epoch && isSsoRenewalBody(result.body)) {
      this._renewal = renewalOf(result.body)
      this.dropSavedToken(result.ep)
      return { ok: false, status: 401, message: SSO_BROWSER_SIGN_IN, resend: false }
    }
    if (result.status === 401 || result.status === 419) {
      if (result.ep === this._epoch) { this._authed = false; this._pat = '' }
      return { ok: false, status: result.status, message: 'Sign in to start.', resend: false }
    }
    return interpretStartBody(result.status, result.body)
  }
}

/** IPC for the Make-app "Start from a preset" section. Auth stays in this process. */
export function registerStartFlow(office: PixelOfficeClient): void {
  const env = electronUploadEnv()
  // Upload caps come from the server's preflight, kept here. The renderer's copy
  // can only tighten them.
  let serverLimits: UploadLimits | null = null
  ipcMain.handle('start:presets', () => office.startExchange({ method: 'GET', path: '/api/start/presets' }))
  ipcMain.handle('start:preflight', async () => {
    const res = await office.startExchange({ method: 'GET', path: '/api/start/preflight' })
    if (res.ok) {
      const body = isPreflight(res.data) ? res.data : unwrapData(res.data)
      if (isPreflight(body)) serverLimits = defaultLimits(body)
    }
    return res
  })
  ipcMain.handle('start:plan', (_e, body: unknown) => office.startExchange({
    method: 'POST',
    path: '/api/start/plan',
    json: planBody(body),
    fingerprint: true,
    timeoutMs: 90_000
  }))
  ipcMain.handle('start:launch', (_e, body: unknown) => postStartLaunch(office, launchBody(body)))
  ipcMain.handle('start:launch-status', (_e, id: unknown) => {
    const launchId = String(id ?? '').trim()
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(launchId)) return { ok: false, status: 400, message: 'That launch is not available.', resend: false }
    return office.startExchange({ method: 'GET', path: `/api/start/launches/${encodeURIComponent(launchId)}` })
  })
  ipcMain.handle('start:repos', (_e, query: unknown, page: unknown) => {
    const q = typeof query === 'string' ? query.slice(0, 200) : ''
    const n = typeof page === 'number' && page > 0 ? Math.floor(page) : 1
    return office.startExchange({ method: 'GET', path: `/api/start/github/repos?q=${encodeURIComponent(q)}&page=${n}` })
  })
  ipcMain.handle('start:repo', (_e, owner: unknown, repo: unknown) => {
    const o = typeof owner === 'string' ? owner : ''
    const r = typeof repo === 'string' ? repo : ''
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(o) || !/^[A-Za-z0-9._-]{1,100}$/.test(r)) {
      return { ok: false, status: 400, message: 'Use a github.com owner/repo link.', resend: false }
    }
    return office.startExchange({ method: 'GET', path: `/api/start/github/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}` })
  })
  ipcMain.handle('start:resend', () => office.startExchange({ method: 'POST', path: '/api/email/resend-verification', json: {} }))
  ipcMain.handle('start:upload', (e, req: unknown) => handleStartUpload(office, e.sender, req, env, serverLimits))
}

function planBody(body: unknown): Record<string, unknown> {
  const row = body && typeof body === 'object' ? body as Record<string, unknown> : {}
  const prompt = typeof row.prompt === 'string' ? row.prompt.slice(0, 8000) : ''
  const presetId = typeof row.presetId === 'string' ? row.presetId.slice(0, 40) : null
  const uploadIds = stringList(row.uploadIds).slice(0, 10)
  const urls = stringList(row.urls).slice(0, 10)
  return { prompt, presetId, uploadIds, urls }
}

function launchBody(body: unknown): Record<string, unknown> {
  const row = body && typeof body === 'object' ? body as Record<string, unknown> : {}
  const key = typeof row.idempotencyKey === 'string' ? row.idempotencyKey.slice(0, 64) : ''
  const prompt = typeof row.prompt === 'string' ? row.prompt.slice(0, 8000) : ''
  const presetId = typeof row.presetId === 'string' && row.presetId ? row.presetId.slice(0, 40) : null
  const provider = typeof row.provider === 'string' ? row.provider.slice(0, 20) : ''
  const model = typeof row.model === 'string' && row.model ? row.model.slice(0, 64) : null
  return {
    idempotencyKey: key,
    prompt,
    presetId,
    plan: row.plan && typeof row.plan === 'object' ? row.plan : {},
    repo: row.repo && typeof row.repo === 'object' ? row.repo : {},
    uploadIds: stringList(row.uploadIds).slice(0, 10),
    urls: stringList(row.urls).slice(0, 10),
    provider,
    model,
    ...(row.host && typeof row.host === 'object' ? { host: row.host } : {})
  }
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length < 2100)
}
