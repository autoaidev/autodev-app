import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { CloudTeammateOptions, CloudPayload } from '../shared/cloudTeammate'
import type { CloudAgentsFetch, CloudAgentsPrefs, CloudAgentsSave } from '../shared/cloudAgentsAccount'
import type { AuthProviders, SocialVia } from '../shared/authProviders'
import type { SsoDiscovery } from '../shared/ssoAuth'
import type { DirectPtyLaunch } from '../shared/ptyLaunch'
import type { SessionEnd } from '../shared/sessionEnd'
import type { StartExchangeResult, StartUpload } from '../shared/startFlow'

type StartUploadReply = { ok?: boolean; insertText?: string; uploads?: Array<{ clientId: string; name: string; error?: string; cancelled?: boolean; upload?: StartUpload }>; message?: string; resend?: boolean; status?: number }

/** "Run remotely" (AUT-54) — mirrors main/remoteRunArgs.ts (CLI `autodev remote run` contract). */
export interface RemoteRunRequest {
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
export interface RemotePlan {
  office?: string | null
  repo?: string
  base?: string
  provider?: string
  model?: string | null
  localState?: { mode?: string; summary?: string } | null
  forward?: { github?: { login?: string | null } | null; provider?: { label?: string; file?: string } | null; gitAuthor?: unknown; defaults?: unknown } | null
  notes?: string[]
  consentNeeded?: string[]
}
export interface RemoteRunResult {
  runId?: number | null
  office?: string
  status?: string
  outcome?: string | null
  branch?: string | null
  pullRequest?: { url?: string } | null
  error?: string | null
  exitCode?: number
}
export type RemoteStatus = { ok: true; loggedIn: boolean; url: string | null; defaultOffice: string | null; consent: string[] } | { error: string; cliMissing?: boolean }

/** Per-account provider key usage row (mirrors main/pixelOffice.ts KeyUsage). */
export interface KeyUsage {
  provider: string
  label?: string
  kind?: string
  limits: Array<{ label: string; used?: number; limit?: number; resetAt?: string | null; pct?: number; severity?: string }>
  expiresAt?: string | null
  error?: string | null
  unlimited?: boolean
}

/** One detectable creative app from `autodev mcp detect --json` (mirrors main/agentManager.ts McpDetectApp). */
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

/** One provider family's model catalog (mirrors main/index.ts + `autodev models`). */
/** One runner as `autodev providers --json` reports it (existence-only auth probe). */
export interface RunnerStatus {
  id: string
  label: string
  family: string
  runMode: string
  bin: string
  installed: boolean
  auth: 'signed-in' | 'signed-out' | 'unknown'
  hint: string
  internal?: boolean
}
/** The user's conversation in one folder (mirrors main/sessionManager.ts). */
export interface FolderSession {
  status: 'found' | 'none' | 'unsupported'
  provider: string
  session?: { id: string; provider: string; file: string; project: string; cwd: string; title: string; mtime: number; sizeKb: number; msgs: number; live: boolean }
  lastMessageAt?: number
  inTurn?: boolean
}
export interface ModelCatalogEntry {
  family: string
  default: string
  models: Array<{ id: string; label: string; contextLimit: number }>
}

/** A raw `.mcp.json` server entry (stdio and/or remote fields), as the CLI writes
 *  it. Mirrors main/agentManager.ts McpJsonEntry. */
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

/** One pickable server from `autodev mcp catalog --json` (mirrors main). */
export interface McpCatalogServer {
  id: string
  name: string
  kind: 'builtin' | 'common' | 'creative' | 'remote'
  transport: 'stdio' | 'http' | 'sse'
  server: McpJsonEntry
  description?: string
  experimental?: boolean
  requiresApp?: string
  auth?: { header: string; keyPrefix: string; demoKeyUrl?: string; registerUrl?: string }
}

/** One entry from `autodev mcp list --json` (a raw entry plus its `name`). */
export interface McpListEntry extends McpJsonEntry {
  name: string
}

/** A default MCP server that seeds new agents (mirrors main appSettings.DefaultMcpEntry). */
export interface DefaultMcpEntry {
  id?: string
  name: string
  server: McpJsonEntry
  kind?: 'builtin' | 'common' | 'creative' | 'remote' | 'custom'
}

// ── Workspace root (where office agent workspaces live) + disk usage ──────────
// Mirrors main/workspaceRoot.ts, main/workspaceMove.ts, main/diskUsage.ts.
/** Free/total bytes of the drive holding a path; null fields = unknown. */
export interface DiskSpace { free: number; total: number }
export interface WorkspaceRootInfo {
  /** Effective root NEW offices are created under (custom root, else default). */
  root: string
  /** The built-in default (`~/.autodev-app/offices`). */
  defaultRoot: string
  isDefault: boolean
  /** The user-chosen root, or null when unset (= default). */
  customRoot: string | null
  /** Older roots that still hold offices ("only use the new folder for new agents"):
   *  an existing office keeps resolving to wherever it already lives. */
  legacyRoots: string[]
  space: DiskSpace | null
  /** Offices with an on-disk folder, across every known root. */
  offices: Array<{ slug: string; root: string; dir: string }>
}
export interface WorkspaceRunningAgent { path: string; name: string; officeSlug: string }
export type WorkspaceRootCheck =
  | {
      ok: true
      /** Normalized absolute path that would be stored. */
      path: string
      /** The folder does not exist yet and will be created. */
      willCreate: boolean
      /** Picking it is a no-op (it already is the effective root). */
      sameAsCurrent: boolean
      space: DiskSpace | null
      /** Offices that live OUTSIDE the candidate and could be moved into it.
       *  `bytes` = its size (null when the quick ~4s measurement didn't finish). */
      movable: Array<{ slug: string; root: string; dir: string; bytes: number | null }>
      /** Total of `movable[].bytes`; null when any office couldn't be measured. */
      movableBytes: number | null
      /** Whether the candidate's drive has room for a move: true on the same drive
       *  (a move is a rename there), else movableBytes vs free space; null = unknown. */
      enoughSpace: boolean | null
      /** Agents (loops/operate sessions) currently running in a movable office —
       *  a move stops them first and restarts them afterwards. */
      running: WorkspaceRunningAgent[]
    }
  | { ok: false; error: string; hint?: string }
export type WorkspaceMovePhase =
  | 'stopping' | 'scanning' | 'copying' | 'verifying' | 'fixing'
  | 'removing-source' | 'rolling-back' | 'restarting' | 'done' | 'error'
export interface WorkspaceMoveProgress {
  phase: WorkspaceMovePhase
  office?: string
  /** 1-based position of `office` in the move — render as "(officeIndex/officeCount)". */
  officeIndex?: number
  officeCount?: number
  bytesDone?: number
  bytesTotal?: number
  filesDone?: number
  filesTotal?: number
  message?: string
}
export interface WorkspaceSetRootResult {
  ok: boolean
  /** The effective root after the call. */
  root: string
  /** Offices moved into the new root. */
  moved: string[]
  /** Offices left where they were (new-only mode, or rolled back on failure). */
  kept: Array<{ slug: string; root: string }>
  failed: Array<{ slug: string; error: string; hint?: string }>
  /** Agents restarted after the move (those that were running before). */
  restarted: number
  error?: string
  /** Human next step; for back-compat also carries the first warning when ok. */
  hint?: string
  /** Non-fatal notes (e.g. "moved, but the old copy couldn't be deleted"). */
  warnings?: string[]
  /** Agent workspace folders that moved (old → new path), across all moved offices.
   *  Also streamed per office on onWorkspacePathsRemapped. */
  remapped?: Array<{ from: string; to: string }>
}
export interface DiskUsageEntry { name: string; bytes: number; dir: boolean }
export interface DiskUsageResult {
  path: string
  bytes: number
  files: number
  dirs: number
  /** Biggest top-level entries, largest first (max ~6; the rest folded into
   *  an "other" entry named "(other)"). */
  top: DiskUsageEntry[]
  /** True when the walk stopped early (timeout/cancel) — numbers are a lower bound. */
  partial: boolean
  reason?: 'timeout' | 'cancelled' | 'missing'
  ms: number
  computedAt: number
  cached: boolean
}
export interface OfficeTarget {
  slug: string
  /** The office folder its agents are/will be created in. */
  dir: string
  root: string
  exists: boolean
  isDefault: boolean
  space: DiskSpace | null
}

/** An AI agent already running (or recently active) on this machine — see
 *  src/main/runningAgents.ts. `blocked` = why its folder can't be used; `usedBy` =
 *  the AutoDev character already working there. */
export interface DetectedAgent {
  provider: 'claude' | 'grok' | 'opencode' | 'codex' | 'copilot' | 'gemini'
  cwd: string
  label: string
  host: string
  source: 'process' | 'session'
  pid?: number
  pids?: number[]
  startedAt?: number
  lastActiveAt?: number
  blocked: string | null
  usedBy: string | null
}
/** The CLI's MCP doctor for one folder, as the UI shows it (main/mcpDoctor.ts DoctorSummary). */
export interface McpDoctorProblem { status: 'warn' | 'error'; server?: string; reason: string; fix?: string; command?: string; repairable?: boolean }
export type McpDoctorSummary =
  | { ok: true; status: 'ok' | 'warn' | 'error'; problems: McpDoctorProblem[]; repairable: boolean; checked: number; checkedAt: number; repaired?: number }
  | { ok: false; unavailable?: boolean; error: string }
export type CharacterFolderCheck =
  | {
      ok: true; path: string; isGitRepo: boolean; hasAutodev: boolean; mcpTracked: boolean
      /** The user said no to office messages starting work in this folder's session. */
      wakeRefused?: boolean
      /** That session acts without asking first. */
      bypasses?: boolean | 'unknown'
      /** AutoDev's secret / per-machine files under .autodev/ that git tracks here
       *  (saving is refused until they're untracked — unless `sessionReuse`). */
      privateTracked: string[]
      /** AutoDev's private files git would still NOT ignore after AutoDev adds its
       *  exclude line (e.g. a .gitignore rule un-ignores them) — refused like tracked ones. */
      privateVisible: string[]
      /** Other tracked files under .autodev/ (e.g. a team's SOUL.md) — a loop here updates them. */
      loopTracked: string[]
      /** The folder's .mcp.json already carries this character's key, so session
       *  mode needs nothing written under .autodev/. */
      sessionReuse: boolean
    }
  | { ok: false; error: string; hint?: string; wakeRefused?: boolean }
/** How a character's own .mcp.json entry reaches the office (main officeConnectionSwitch.ts). */
export interface OfficeConnectionState {
  kind: 'http' | 'operate' | 'none'; server?: string; keyStale?: boolean; ownKey?: boolean
  /** It starts a hidden Claude of its own / has no live connection / why there can't be one. */
  worker?: boolean; polling?: boolean; noLive?: 'cli'
}
export type OfficeConnectionSwitch =
  | { ok: true; state: OfficeConnectionState; wakeOff?: boolean; wakeNote?: string }
  | { manual: { file: string; server: string; entry: string; why: string } }
  | { error: string; hint?: string }

/** The user's own switch for a character's session (main sessionWake.ts WakeLocal). */
export interface SessionWakeSwitch {
  via: 'operate' | 'http'; server: string; since?: string
  blocked?: 'subfolder' | 'project-unknown' | 'old-cli' | 'shared-file' | 'name-taken'
  stale?: boolean; repo?: boolean; broken?: string
  /** Its Claude acts without asking for permission. */
  bypasses?: boolean | 'unknown'
}

export interface CharacterFolderInfo {
  /** The folder the character runs in (attached or default). */
  path: string
  attached: boolean
  defaultPath: string
  exists: boolean
  gitExclude: boolean
  isGitRepo: boolean
  /** 'session' = run by the user's own session in that folder (no AutoDev loop). */
  mode: 'session' | 'loop'
  /** Claude sessions in the folder connect to the office as this character. */
  connectSessions: boolean
  /** Problems AutoDev recorded for this folder (plain words). */
  warnings: string[]
}

const api = {
  // The installed app version string, e.g. '0.3.1'.
  appVersion: (): Promise<string> => ipcRenderer.invoke('app:version'),
  // Trigger a manual update check (Settings → "Check for updates"). Result is
  // surfaced by the main process as a native dialog.
  checkForUpdates: (): Promise<void> => ipcRenderer.invoke('update:check'),
  listAgents: () => ipcRenderer.invoke('agents:list'),
  // Same-host autodev loops NOT in the registry (Part A of the "on another PC"
  // fix) — each carries { path, officeAgentSlug?, officeAgentId? } so the office
  // view can fold them into its local-agent match. Linux-only; [] elsewhere.
  discoverLocalLoops: (): Promise<
    Array<{
      path: string
      officeAgentSlug?: string
      officeAgentId?: string
      // The loop's office when presence identified it (undefined = unknown), and what
      // its folder itself says (workspace layout / stored binding).
      officeSlug?: string
      folderOffice?: string
      folderAgentId?: string
      // Owner of the loop process (Linux uid), its display name, and whether it runs
      // under a DIFFERENT account than this app — drives the "other account" section.
      ownerUid?: number
      ownerUser?: string
      foreign?: boolean
    }>
  > => ipcRenderer.invoke('agents:discoverLocal'),
  // Office slugs that have a local workspace dir on THIS machine
  // (<root>/<slug> under ANY known workspace root — the current/custom root, legacy
  // roots that still hold offices, and the default ~/.autodev-app/offices). Lets the office rail show only genuinely-present
  // offices under "On this machine" rather than every account-wide office. [] when
  // none / non-Linux / unreadable.
  localOfficeSlugs: (): Promise<string[]> => ipcRenderer.invoke('agents:localOfficeSlugs'),
  addAgent: (path: string) => ipcRenderer.invoke('agents:add', path),
  workspaceInfo: (path: string) => ipcRenderer.invoke('workspace:info', path),
  removeAgent: (path: string) => ipcRenderer.invoke('agents:remove', path),
  removeAgentFolder: (path: string) => ipcRenderer.invoke('agents:removeFolder', path),
  agentState: (path: string) => ipcRenderer.invoke('agent:state', path),
  startAgent: (path: string, provider?: string) => ipcRenderer.invoke('agent:start', path, provider),
  stopAgent: (path: string, keepLeader?: boolean) => ipcRenderer.invoke('agent:stop', path, keepLeader),
  sendAgentMessage: (path: string, text: string) => ipcRenderer.invoke('agent:message', path, text),
  // Save a task attachment (picked file / captured photo) into the agent workspace.
  // Returns the workspace-relative path (attachments/<name>) referenced in the task.
  attachmentsSave: (
    agentPath: string,
    filename: string,
    dataBase64: string
  ): Promise<{ ok: true; relPath: string } | { error: string }> =>
    ipcRenderer.invoke('attachments:save', agentPath, filename, dataBase64),
  readAgentMcp: (path: string) => ipcRenderer.invoke('agent:readMcp', path),
  writeAgentMcp: (path: string, content: string) => ipcRenderer.invoke('agent:writeMcp', path, content),
  agentMcpStatus: (path: string) => ipcRenderer.invoke('agent:mcpStatus', path),
  // Live `tools/list` for a single server — what it advertises (name + optional
  // description). Remote: MCP initialize + tools/list; stdio: spawn + JSON-RPC.
  mcpTools: (
    path: string,
    name: string
  ): Promise<{ tools?: { name: string; description?: string }[]; error?: string }> =>
    ipcRenderer.invoke('agent:mcpTools', path, name),
  // Detected creative apps → enable-as-MCP. Both go through the bundled CLI
  // (`autodev mcp detect`), so enabling reaches every provider — never writeMcp.
  mcpDetect: (path: string): Promise<{ apps: McpDetectApp[] } | { error: string }> =>
    ipcRenderer.invoke('mcp:detect', path),
  // Will this folder's AutoDev / npx MCP entries start? The CLI's `mcp doctor`, run in a
  // child with a timeout and cached a minute per folder (main/mcpDoctor.ts). `repair`
  // deletes only incomplete autodev-cli installs in the npx cache; `full` also times
  // each npx server's start.
  mcpDoctor: (dir: string, opts?: { full?: boolean; repair?: boolean; force?: boolean }): Promise<McpDoctorSummary> =>
    ipcRenderer.invoke('mcp:doctor', dir, opts),
  mcpEnableApp: (opts: { path: string; app: string; gimpClient?: string }): Promise<
    { ok: true; stdout: string } | { ok: false; error: string }
  > => ipcRenderer.invoke('mcp:enableApp', opts),
  // ── Layered MCP management (all writes route through `autodev mcp <op>`) ──────
  // The pickable catalog (single source of truth), the workspace's current entries,
  // and a typed mutation so the renderer NEVER hand-writes .mcp.json (that's what
  // writeAgentMcp does, and it skips provider-sync + `_meta`).
  mcpCatalog: (): Promise<{ servers: McpCatalogServer[] } | { error: string }> =>
    ipcRenderer.invoke('mcp:catalog'),
  mcpList: (path: string): Promise<{ servers: McpListEntry[] } | { error: string }> =>
    ipcRenderer.invoke('mcp:list', path),
  mcpApply: (opts: {
    path: string
    op: 'add' | 'remove' | 'enable' | 'disable'
    name: string
    server?: McpJsonEntry
  }): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> =>
    ipcRenderer.invoke('mcp:apply', opts),
  // `cancelFirst`: Enter cancels (for what shouldn't be confirmed by accident).
  confirmTickDialog: (message: string, detail: string, tick: string, ticked: boolean): Promise<boolean | null> => ipcRenderer.invoke('dialog:confirmTick', message, detail, tick, ticked),
  confirmDialog: (message: string, detail?: string, cancelFirst?: boolean) => ipcRenderer.invoke('dialog:confirm', message, detail, cancelFirst),
  // "Run remotely on a cloud VM" (AUT-54) — drives the bundled CLI's `login` / `remote run`.
  // Secrets go to the CLI on stdin (never argv); remoteStart shows a NATIVE consent dialog
  // for what is forwarded, then streams progress via onRemoteProgress until the PR (or error).
  remoteStatus: (): Promise<RemoteStatus> => ipcRenderer.invoke('remote:status'),
  remoteLogin: (req: { url: string; email?: string; password?: string; token?: string; useAppToken?: boolean }): Promise<RemoteStatus> =>
    ipcRenderer.invoke('remote:login', req),
  remotePlan: (req: RemoteRunRequest): Promise<{ ok: true; plan: RemotePlan } | { error: string; needsLogin?: boolean }> =>
    ipcRenderer.invoke('remote:plan', req),
  remoteStart: (key: string, req: RemoteRunRequest): Promise<
    { ok: true; result: RemoteRunResult } | { error: string; result?: RemoteRunResult | null; needsLogin?: boolean; declined?: boolean; cancelled?: boolean }
  > => ipcRenderer.invoke('remote:start', key, req),
  remoteCancel: (key: string): Promise<boolean> => ipcRenderer.invoke('remote:cancel', key),
  remoteResetConsent: (): Promise<string[]> => ipcRenderer.invoke('remote:resetConsent'),
  onRemoteProgress: (cb: (p: { key: string; line: string }) => void) => sub('remote:progress', cb),
  runCli: (args: string[], cwd?: string) => ipcRenderer.invoke('cli:run', args, cwd),
  // The provider model catalog (id/label/contextLimit per family) from the bundled
  // CLI's `autodev models --json`, cached in main. main falls back to the generated
  // model-catalog.json shipped with the CLI, so this is populated even offline;
  // returns [] only when no bundled CLI/catalog is present at all.
  listModels: (): Promise<ModelCatalogEntry[]> => ipcRenderer.invoke('models:list'),
  // The live CLI catalog, pushed when it differs from what listModels() returned
  // (main serves the generated catalog first and refreshes in the background).
  onModelsChanged: (cb: (catalog: ModelCatalogEntry[]) => void) => sub('models:changed', cb),
  // Runners from the bundled CLI (`autodev providers --json`): the CLI's real provider
  // list + install / sign-in status on this machine + the CLI-side defaults.
  listProviders: (): Promise<{ providers: RunnerStatus[]; defaults?: { provider: string | null; models: Record<string, string> } } | { error: string }> =>
    ipcRenderer.invoke('providers:list'),
  exportTrace: (path: string, output: string): Promise<{ ok: true; output: string; note?: string } | { error: string }> => ipcRenderer.invoke('agent:exportTrace', path, output),
  cliCheck: () => ipcRenderer.invoke('cli:check'),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  /** Native "use this folder" confirm in main for a typed path. Nothing is granted on Cancel. */
  confirmFolder: (path: string): Promise<{ ok: true; path: string } | { error: string }> => ipcRenderer.invoke('dialog:confirmFolder', path),
  saveFile: (defaultName: string) => ipcRenderer.invoke('dialog:saveFile', defaultName),
  pickFile: (filters?: { name: string; extensions: string[] }[]) => ipcRenderer.invoke('dialog:pickFile', filters),
  openPath: (p: string) => ipcRenderer.invoke('shell:openPath', p),
  logsInfo: (): Promise<{ dir: string; file: string | null }> => ipcRenderer.invoke('app:logsInfo'),
  openLogsFolder: (): Promise<{ ok: true } | { error: string }> => ipcRenderer.invoke('app:openLogsFolder'),
  /** Bytes in AutoDev temp folders plus the app's updater/download cache. */
  tempSpace: (): Promise<{ bytes: number; tempBytes: number; cacheBytes: number; entries: number } | { error: string }> =>
    ipcRenderer.invoke('app:tempSpace'),
  /** Delete stale temp folders (and `autodev cleanup` when the CLI has it). `label` is "Freed 1.2 GB". */
  tempCleanup: (): Promise<{ bytes: number; label: string; cli: 'skipped' | 'ran' | 'failed' } | { error: string }> =>
    ipcRenderer.invoke('app:tempCleanup'),
  agentTodoItems: (path: string): Promise<Array<{ state: 'done' | 'active' | 'pending'; text: string }>> => ipcRenderer.invoke('agent:todoItems', path),
  onAgentUpdated: (cb: (s: any) => void) => sub('agent:updated', cb),
  /** Replace the set of agents whose lastOutput the renderer shows; returns their current snapshots. */
  watchAgentOutput: (paths: string[]): Promise<Record<string, string | undefined>> => ipcRenderer.invoke('agent:watchOutput', paths),
  onAgentsChanged: (cb: () => void) => sub('agents:changed', cb),
  onAgentLog: (cb: (l: { path: string; line: string }) => void) => sub('agent:log', cb),
  // Sessions — capture existing sessions across providers (discover + read; claude live-tail)
  sessionsDiscover: (force?: boolean) => ipcRenderer.invoke('sessions:discover', force === true),
  sessionBacklog: (opts: { file?: string; provider?: string; id?: string; cwd?: string }) => ipcRenderer.invoke('sessions:backlog', opts),
  // The conversation the user is having in a folder (a character run by their own session).
  sessionForFolder: (opts: { cwd: string; provider?: string; currentId?: string }): Promise<FolderSession> => ipcRenderer.invoke('sessions:forFolder', opts),
  // The whole text of one message that was cut for showing (SessionMsg.more / .id).
  sessionMessage: (file: string, id: string): Promise<string | null> => ipcRenderer.invoke('sessions:message', file, id),
  sessionOpen: (file: string) => ipcRenderer.invoke('sessions:open', file),
  sessionClose: (file: string) => ipcRenderer.invoke('sessions:close', file),
  onSessionData: (cb: (d: { file: string; msgs: any[] }) => void) => sub('session:data', cb),
  // Interactive PTY panes — spawn `claude` (or a shell) in a folder
  ptySpawn: (id: string, opts: { cwd: string; command?: string; cols?: number; rows?: number; keepShell?: boolean; launch?: DirectPtyLaunch; gen?: number }) => ipcRenderer.invoke('pty:spawn', id, opts),
  ptyWrite: (id: string, data: string) => ipcRenderer.invoke('pty:write', id, data),
  ptyResize: (id: string, cols: number, rows: number) => ipcRenderer.invoke('pty:resize', id, cols, rows),
  ptyKill: (id: string) => ipcRenderer.invoke('pty:kill', id),
  onPtyData: (cb: (d: { id: string; data: string }) => void) => sub('pty:data', cb),
  onPtyExit: (cb: (d: SessionEnd & { id: string; gen?: number }) => void) => sub('pty:exit', cb),
  // Remote pixel-office — connect + list + operate agents
  officeLogin: (baseUrl: string, email: string, password: string) => ipcRenderer.invoke('office:login', baseUrl, email, password),
  /** One-click Pixel Office connect (OAuth PKCE, scope account → pat_…).
   *  `notice` is set when the personal token could not be sealed and stays in memory only.
   *  `via` starts the same flow at Google or GitHub (`/auth/{via}/redirect`). */
  officeOAuth: (baseUrl: string, via?: SocialVia): Promise<{ ok: true; user: unknown; notice?: string } | { error: string }> =>
    ipcRenderer.invoke('office:oauth', baseUrl, via),
  /** Stop a browser sign-in that is still waiting on the loopback redirect. */
  oauthCancel: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('oauth:cancel'),
  /** Public sign-in providers for a server. Null when the server can't say.
   *  `fresh` skips the few-minute success cache (the card opens, or the window focuses). */
  officeAuthProviders: (baseUrl: string, fresh?: boolean): Promise<AuthProviders | null> =>
    ipcRenderer.invoke('office:authProviders', baseUrl, fresh === true),
  /** Whether this email's organization uses single sign-on. `failed` keeps the password form. */
  officeSsoDiscover: (baseUrl: string, email: string): Promise<SsoDiscovery> =>
    ipcRenderer.invoke('office:ssoDiscover', baseUrl, email),
  /** One-click SyntheticMem connect. Main wires the MCP bearer; the renderer gets the agent name only. */
  syntheticMemOAuth: (issuer: string, agentPath: string): Promise<{ ok: true; agentName: string } | { error: string }> =>
    ipcRenderer.invoke('syntheticmem:oauth', issuer, agentPath),
  /** Revoke the OAuth memory key, then remove the SyntheticMem MCP entry. */
  syntheticMemRemove: (agentPath: string): Promise<{ ok: true; warning?: string } | { error: string }> =>
    ipcRenderer.invoke('syntheticmem:remove', agentPath),
  officeAutoConnect: () => ipcRenderer.invoke('office:autoConnect'),
  officeStatus: () => ipcRenderer.invoke('office:status'),
  // Reachability probe for a candidate Server URL (Test connection) — no
  // credentials are sent and the live session is never mutated.
  officePing: (baseUrl: string): Promise<{ ok: true } | { error: string }> =>
    ipcRenderer.invoke('office:ping', baseUrl),
  // Sign out. Token + office keys are always dropped at once; while a workspace move
  // is running the folder clean-up is deferred until it ends (`deferred: true`).
  officeLogout: (): Promise<true | { ok: true; deferred: true } | { ok: true; notes: string[] } | { error: string }> => ipcRenderer.invoke('office:logout'),
  /** `fresh` = user-initiated refresh (skip the shared recent sweep). Rows carry
   *  `avatarSprite` (sheet index) instead of the inline sprite — see officeSprites. */
  officeAgents: (fresh?: boolean) => ipcRenderer.invoke('office:agents', fresh === true),
  /** The office sprite sheets (data: URIs) by index — fetched once, cached by the renderer. */
  officeSprites: (indices: number[]): Promise<Record<number, string>> => ipcRenderer.invoke('office:sprites', indices),
  // Carry on a session-mode character's last conversation in a terminal here. `readOnly`
  // = not started, it is (or may be) open elsewhere: show it and say `reason`.
  officeConnectOwnSession: (officeSlug: string, agentId: string, agentSlug: string, provider?: string, name?: string, evenIfRecent?: boolean):
    Promise<{ ask: string } | { ok: true; cwd: string; command: string; provider: string; resumed: boolean } | { readOnly: true; open: 'yes' | 'unknown'; reason: string } | { error: string }> =>
    ipcRenderer.invoke('office:connectOwnSession', officeSlug, agentId, agentSlug, provider, name, evenIfRecent),
  // `separate` = a new conversation, next to the user's own session in that folder.
  officeOperate: (officeSlug: string, agentId: string, agentSlug: string, provider?: string, name?: string, separate?: boolean) => ipcRenderer.invoke('office:operate', officeSlug, agentId, agentSlug, provider, name, separate),
  // Open a character's working folder (its office loop/operate cwd) in the OS file
  // manager. Creates the scratch dir if it doesn't exist yet, so it never dead-ends.
  officeOpenFolder: (officeSlug: string, agentSlug: string, agentId: string): Promise<{ ok: true; dir: string; created: boolean } | { error: string }> =>
    ipcRenderer.invoke('office:openFolder', officeSlug, agentSlug, agentId),
  // Spawn an office as TRACKED loops. `overrides` sets a per-agent provider (the
  // office view's per-row dropdown); each returned `path` is the tracked workspace
  // to subscribe to via the `agent:log` stream.
  officeSpawnOffice: (
    officeSlug: string,
    overrides?: Array<{ agentId: string; provider?: string }>,
    /** wholeOfficeOffline: refuse unless EVERY character is offline ("Run it here anyway"). */
    opts?: { wholeOfficeOffline?: boolean }
  ): Promise<
    { ok: true; agents: Array<{ agentId: string; agentSlug: string; name: string; path: string; provider: string; officeSlug: string }>
      /** `refused` = not started because the user has that folder's conversation open. */
      skipped?: Array<{ agentId: string; name: string; reason: string; refused?: true }> }
    | { error: string; online?: string[]; onlineIds?: string[] }
  > => ipcRenderer.invoke('office:spawnOffice', officeSlug, overrides, opts),
  officeStopOffice: (officeSlug: string): Promise<{ ok: true; stopped: number } | { error: string }> =>
    ipcRenderer.invoke('office:stopOffice', officeSlug),
  // Destructive counterpart to stopOffice: stop THEN delete every local scratch
  // workspace under this office (does not delete the office in the pixel-office
  // backend). Surfaced as an explicit "Remove office" action behind a confirm.
  officeRemoveOffice: (officeSlug: string): Promise<{ ok: true; removed: number } | { error: string }> =>
    ipcRenderer.invoke('office:removeOffice', officeSlug),
  // Per-account provider key usage/limits from the connected office's deployer
  // vault (Claude 5h+weekly, OpenRouter credit, Copilot). Fails soft to [].
  officeKeyUsage: (): Promise<KeyUsage[]> => ipcRenderer.invoke('office:keyUsage'),
  officeSteer: (agentId: string, text: string) => ipcRenderer.invoke('office:steer', agentId, text),
  // One-click PERMANENT SyntheticMem memory for an office character — the office
  // mints a permanent agent key (using the character's own office api_key). Returns
  // { key, mcpUrl } to wire via the CLI seam, { disabled:true } when SyntheticMem is
  // off on that server (fall back to the 24h demo key), or { error }.
  syntheticMemProvision: (
    officeSlug: string,
    agentId: string
  ): Promise<{ ok: true; key: string; mcpUrl: string; permanent: boolean } | { disabled: true } | { error: string }> =>
    ipcRenderer.invoke('office:syntheticMemProvision', officeSlug, agentId),
  officeMessages: (officeSlug: string, agentRef: string) => ipcRenderer.invoke('office:messages', officeSlug, agentRef),
  officeAgentEvents: (officeSlug: string, agentRef: string, limit?: number, before?: number): Promise<{ ok: true; agentId: string; agentName: string; events: Array<{ id: string; at: number; evt: string; tool?: string; text: string; toolInput?: unknown; toolOutput?: unknown; raw?: Record<string, unknown> }>; nextBefore: number | null; hasMore: boolean; total: number } | { error: string }> => ipcRenderer.invoke('office:agentEvents', officeSlug, agentRef, limit, before),
  officeRoomFeed: (officeSlug: string, after?: string | null, token?: string | null): Promise<{ ok: true; messages: Array<{ id: string; role: 'user' | 'assistant' | 'a2a' | 'system'; author: string; text: string; kind?: string; at: number; agentId: string }>; after: string | null; narration: Array<{ id: string; role: 'user' | 'assistant' | 'a2a' | 'system'; author: string; text: string; kind?: string; at: number; agentId: string }>; token: string; delta: boolean } | { error: string }> => ipcRenderer.invoke('office:roomFeed', officeSlug, after ?? null, token ?? null),
  officeEventsFeed: (officeSlug: string, agentRef: string, limit?: number, token?: string | null): Promise<{ ok: true; events: Array<{ id: string; at: number; evt: string; tool?: string; text: string; agentId?: string; agentName?: string; toolInput?: unknown; toolOutput?: unknown; raw?: Record<string, unknown> }>; nextBefore: number | null; hasMore: boolean; total: number; token: string; delta: boolean } | { error: string }> => ipcRenderer.invoke('office:eventsFeed', officeSlug, agentRef, limit, token ?? null),
  officeEvents: (officeSlug: string, limit?: number, before?: number): Promise<{ ok: true; events: Array<{ id: string; at: number; evt: string; tool?: string; text: string; agentId: string; agentName: string; toolInput?: unknown; toolOutput?: unknown; raw?: Record<string, unknown> }>; nextBefore: number | null; hasMore: boolean; total: number } | { error: string }> => ipcRenderer.invoke('office:events', officeSlug, limit, before),
  // Ensure a character's Operate/loop scratch workspace exists (+ office-MCP key)
  // and return its path — the per-character MCP editor scopes its edits to this dir.
  officeEnsureWorkspace: (officeSlug: string, agentId: string, agentSlug: string, provider?: string): Promise<{ ok: true; cwd: string } | { error: string }> => ipcRenderer.invoke('office:ensureWorkspace', officeSlug, agentId, agentSlug, provider),
  /** "Where it runs" options for an office (null = Local only). */
  officeCloudTeammateOptions: (officeSlug: string): Promise<CloudTeammateOptions | null> => ipcRenderer.invoke('office:cloudTeammateOptions', officeSlug),
  /** Account remote/ephemeral preference + credit (`GET /api/account/cloud-agents`). */
  officeCloudAgents: (): Promise<CloudAgentsFetch> => ipcRenderer.invoke('office:cloudAgents'),
  /** Save both switches (`PUT /api/account/cloud-agents`). Returns the same shape as the GET. */
  officeSetCloudAgents: (body: CloudAgentsPrefs): Promise<CloudAgentsSave> => ipcRenderer.invoke('office:setCloudAgents', body),
  /** Create a remote/ephemeral character on its own cloud VM — never started here. */
  officeCreateCloudTeammate: (officeSlug: string, body: CloudPayload): Promise<{ ok: true; agent: Record<string, unknown>; taskId: string | null; message: string } | { error: string; code?: string }> =>
    ipcRenderer.invoke('office:createCloudTeammate', officeSlug, body),
  officeCreateCharacter: (officeId: number, name: string, opts?: { avatarIndex?: number; color?: string; emoji?: string; folder?: string }) => ipcRenderer.invoke('office:createCharacter', officeId, name, opts),
  officeOffices: () => ipcRenderer.invoke('office:offices'),
  officeSetupUrl: (officeSlug: string, agentId: string) => ipcRenderer.invoke('office:setupUrl', officeSlug, agentId),
  officeConnectSession: (officeSlug: string, officeId: number, cwd: string, sessionId: string, name: string, wake?: boolean) => ipcRenderer.invoke('office:connectSession', officeSlug, officeId, cwd, sessionId, name, wake),
  officeCreateOffice: (name: string, description: string, withLeader?: boolean) => ipcRenderer.invoke('office:createOffice', name, description, withLeader),
  // Owner's office-template catalog (same owner-session auth as officeOffices).
  // Returns { templates:[{ id, name, description, icon, default_count, roles }] }
  // or { error }; the Make-app funnel feeds a picked template into generateTeam.
  officeTemplates: () => ipcRenderer.invoke('office:templates'),
  // `opts` is optional + backward-compatible: with a `templateId` the office AI
  // builds the roster from that template, treating `adjustments` as free-text
  // tweaks; with no opts it behaves exactly as before (free-text purpose).
  // `withLeader` (optional): ask the office to pick or add a team leader after
  // creating the team; the reply then carries `leader` and rows carry `isLeader`.
  officeGenerateTeam: (officeId: number, prompt: string, count: number, opts?: { templateId?: string; adjustments?: string; withLeader?: boolean }) => ipcRenderer.invoke('office:generateTeam', officeId, prompt, count, opts),
  // Make sure the office has a team leader (an existing one is always kept).
  // Errors (not owner / older server / network) come back as { error } — never throws.
  officeEnsureLeader: (officeSlug: string): Promise<
    { ok: true; leaderAgentId: string | null; outcome: 'kept' | 'picked' | 'created' | 'empty'; agent: { id: string; name: string; slug?: string; emoji?: string; color?: string; role?: string; personality?: string } | null }
    | { error: string; status?: number; unsupported?: boolean }
  > => ipcRenderer.invoke('office:ensureLeader', officeSlug),
  // Make a character the team leader, or clear it (null). Owner-only; errors (not
  // owner / agent gone / network) come back as { error } — never throws.
  officeSetLeader: (officeSlug: string, agentId: string | null): Promise<
    { ok: true; leaderAgentId: string | null; changed: boolean; lostRace: boolean; withLeader: boolean | null }
    | { error: string; status?: number; unsupported?: boolean }
  > => ipcRenderer.invoke('office:setLeader', officeSlug, agentId),
  officeWriteSharedMcp: (folder: string, officeSlug: string, agents: Array<{ id?: string; slug?: string; name?: string }>, fileBrowser?: boolean) => ipcRenderer.invoke('office:writeSharedMcp', folder, officeSlug, agents, fileBrowser),
  officeBindWorkspace: (cwd: string, officeSlug: string, want: { id?: string; slug?: string; name?: string }, fileBrowser?: boolean) => ipcRenderer.invoke('office:bindWorkspace', cwd, officeSlug, want, fileBrowser),
  officeDeleteAgent: (officeSlug: string, agentId: string) => ipcRenderer.invoke('office:deleteAgent', officeSlug, agentId),
  // Update an office character's owner-editable settings (provider/model/name/file-browser).
  officeUpdateCharacter: (
    agentId: string,
    patch: { provider?: string; model?: string; name?: string; fileBrowserEnabled?: boolean }
  ): Promise<{ ok: true; provider?: string; model?: string; name?: string } | { error: string }> =>
    ipcRenderer.invoke('office:updateCharacter', agentId, patch),
  // ── Workspace root + disk usage (see WorkspaceRootInfo above) ──
  workspaceRootInfo: (): Promise<WorkspaceRootInfo> => ipcRenderer.invoke('workspace:rootInfo'),
  // Native folder picker for the workspace root (opens at the current root, can create dirs).
  workspacePickRoot: (): Promise<string | null> => ipcRenderer.invoke('workspace:pickRoot'),
  // Validate a candidate root (exists/creatable, writable, not nested with the
  // current root, not a drive/filesystem root) + what a move would involve.
  workspaceCheckRoot: (path: string): Promise<WorkspaceRootCheck> => ipcRenderer.invoke('workspace:checkRoot', path),
  // Apply a new root (null = reset to default). mode 'move' = stop affected agents,
  // copy→verify→swap→delete-source each office, fix stored paths, restart; 'new-only'
  // = existing offices stay put (remembered as legacy roots), new offices go to `path`.
  // Progress streams on onWorkspaceMoveProgress.
  workspaceSetRoot: (path: string | null, mode: 'move' | 'new-only'): Promise<WorkspaceSetRootResult> =>
    ipcRenderer.invoke('workspace:setRoot', path, mode),
  onWorkspaceMoveProgress: (cb: (p: WorkspaceMoveProgress) => void) => sub('workspace:moveProgress', cb),
  // Where an office's agent folders are / will be created (+ free space there).
  workspaceOfficeTarget: (officeSlug: string): Promise<OfficeTarget> => ipcRenderer.invoke('workspace:officeTarget', officeSlug),
  // On-demand size of one workspace folder (async walk, no symlink follow, timeout,
  // ~60s cache; refresh bypasses the cache). Path must be a tracked workspace or
  // live under a known workspace root.
  diskUsage: (path: string, opts?: { refresh?: boolean }): Promise<DiskUsageResult | { error: string }> =>
    ipcRenderer.invoke('workspace:diskUsage', path, opts),
  // Same, for an office character's scratch dir (resolved like Open folder).
  characterDiskUsage: (officeSlug: string, agentSlug: string, agentId: string, opts?: { refresh?: boolean }): Promise<DiskUsageResult | { error: string }> =>
    ipcRenderer.invoke('workspace:characterDiskUsage', officeSlug, agentSlug, agentId, opts),
  // Whole office folder total.
  officeDiskUsage: (officeSlug: string, opts?: { refresh?: boolean }): Promise<DiskUsageResult | { error: string }> =>
    ipcRenderer.invoke('workspace:officeDiskUsage', officeSlug, opts),
  // Cancel an in-flight walk for a path (the pending call resolves partial:true, reason:'cancelled').
  cancelDiskUsage: (path: string): Promise<boolean> => ipcRenderer.invoke('workspace:cancelDiskUsage', path),
  // Free/total bytes of the drive holding a folder (nearest existing ancestor; null = unknown).
  workspaceDiskSpace: (path: string): Promise<DiskSpace | null> => ipcRenderer.invoke('workspace:diskSpace', path),
  // Fires after any successful workspaceSetRoot (move, new-only or reset) with the fresh root info.
  onWorkspaceRootChanged: (cb: (info: WorkspaceRootInfo) => void) => sub('workspace:rootChanged', cb),
  // Fires after each office is moved (and for offices completed by crash recovery)
  // with that office's agent workspace folders, old → new — retarget anything keyed
  // by path (log tabs, selection) without waiting for office presence.
  onWorkspacePathsRemapped: (cb: (remaps: Array<{ from: string; to: string }>) => void) => sub('workspace:pathsRemapped', cb),
  // ── A character's folder ("Work in an existing folder") ──
  // Agents already running on this machine (on demand — never polled).
  detectRunningAgents: (): Promise<{ ok: true; agents: DetectedAgent[] } | { error: string }> => ipcRenderer.invoke('agents:detectRunning'),
  // Native folder picker for a character's folder (opens at `start` or home).
  characterFolderPick: (start?: string): Promise<string | null> => ipcRenderer.invoke('characterFolder:pick', start),
  // Read-only check of a folder before attaching (exists, not home/root/settings/AutoDev's own, not used by another character).
  characterFolderCheck: (path: string, officeSlug?: string, agentId?: string): Promise<CharacterFolderCheck> =>
    ipcRenderer.invoke('characterFolder:check', path, officeSlug, agentId),
  // Where a character works now (attached folder or its default one).
  characterFolderGet: (officeSlug: string, agentSlug: string, agentId: string): Promise<CharacterFolderInfo> =>
    ipcRenderer.invoke('characterFolder:get', officeSlug, agentSlug, agentId),
  // Attach to `path`, or back to the default folder with null. Applies on the next start.
  officeConnection: (officeSlug: string, agentId: string): Promise<OfficeConnectionState | { error: string }> =>
    ipcRenderer.invoke('characterFolder:connection', officeSlug, agentId),
  /** Plain-http office entry AutoDev added here, or null. Local files only — no key. */
  characterFolderHttpOurs: (officeSlug: string, agentId: string): Promise<{ server: string | null }> =>
    ipcRenderer.invoke('characterFolder:httpOurs', officeSlug, agentId),
  /** Replace that entry with the operator bridge. A stored “no” to wake is kept. */
  characterFolderSwitchAutomatic: (officeSlug: string, agentId: string): Promise<OfficeConnectionSwitch & { message?: string }> =>
    ipcRenderer.invoke('characterFolder:switchToAutomatic', officeSlug, agentId),
  officeConnectionSwitch: (officeSlug: string, agentId: string, to: 'operate' | 'http', wake?: boolean): Promise<OfficeConnectionSwitch> =>
    ipcRenderer.invoke('characterFolder:switchConnection', officeSlug, agentId, to, wake),
  // Which of these characters' own sessions were connected before wake was the default (nobody ever decided)?
  sessionWakeUndecided: (officeSlug: string, agentIds: string[]): Promise<string[]> => ipcRenderer.invoke('characterFolder:wakeUndecided', officeSlug, agentIds),
  // May office messages start turns in the session that runs this character? null = it has no such session here.
  // `localOnly`: only whether it is on here (the office doesn't know the switch or can't be reached).
  sessionWake: (officeSlug: string, agentId: string, localOnly?: boolean): Promise<SessionWakeSwitch | null> => ipcRenderer.invoke('characterFolder:wake', officeSlug, agentId, localOnly),
  sessionWakeSet: (officeSlug: string, agentId: string, on: boolean): Promise<SessionWakeSwitch | null | { error: string }> => ipcRenderer.invoke('characterFolder:setWake', officeSlug, agentId, on),
  characterFolderSet: (officeSlug: string, agent: { id: string; slug?: string; name?: string }, path: string | null, opts?: { gitExclude?: boolean; mode?: 'session' | 'loop'; connectSessions?: boolean; wake?: boolean }):
    Promise<{ ok: true; path: string; attached: boolean; connection?: { status: 'existing' | 'added' | 'updated' | 'local-only' | 'error'; server?: string; message: string } } | { error: string; hint?: string; untrack?: string[] }> =>
    ipcRenderer.invoke('characterFolder:set', officeSlug, agent, path, opts),
  // `git rm --cached` ONLY AutoDev's tracked private files in that folder (kept on disk), then confirm the exclude.
  characterFolderUntrackPrivate: (path: string): Promise<{ ok: true; untracked: string[] } | { error: string }> =>
    ipcRenderer.invoke('characterFolder:untrackPrivate', path),
  // What Agents-tab Remove would do: delete (an AutoDev-made folder) or keep it on disk.
  removalPreview: (path: string): Promise<{ deletes: boolean; reason?: string }> => ipcRenderer.invoke('agents:removalPreview', path),
  // A character's workspace folder path (same resolver as Open folder; never creates it).
  // Null for an invalid identifier. Lets the renderer cancel that path's disk-usage walk.
  characterWorkspaceDir: (officeSlug: string, agentSlug: string, agentId: string): Promise<string | null> =>
    ipcRenderer.invoke('workspace:characterDir', officeSlug, agentSlug, agentId),
  // App preferences (non-secret; persisted in userData/app-settings.json)
  getSettings: (): Promise<{ officeBaseUrl: string; defaultModels: Record<string, string>; defaultProvider?: string; defaultMcp: DefaultMcpEntry[]; advancedMode: boolean; theme: 'system' | 'dark' | 'light'; skin: 'classic' | 'modern'; cozempicAutoInit: boolean; desktopNotifications: boolean; shellIntegration: boolean; resetSessionEveryNTurns: number; alwaysOpenSessions: boolean; skillSyncByDefault: boolean; mcpSyncByDefault: boolean; grokTraceUpload: boolean; claudeTelemetry: boolean; opencodeTelemetry: boolean; lastOffice: string }> => ipcRenderer.invoke('settings:get'),
  setSettings: (patch: { officeBaseUrl?: string; defaultModels?: Record<string, string>; defaultProvider?: string; defaultMcp?: DefaultMcpEntry[]; advancedMode?: boolean; theme?: 'system' | 'dark' | 'light'; skin?: 'classic' | 'modern'; cozempicAutoInit?: boolean; desktopNotifications?: boolean; shellIntegration?: boolean; resetSessionEveryNTurns?: number; alwaysOpenSessions?: boolean; skillSyncByDefault?: boolean; mcpSyncByDefault?: boolean; grokTraceUpload?: boolean; claudeTelemetry?: boolean; opencodeTelemetry?: boolean; lastOffice?: string }): Promise<{ ok: true; officeBaseUrl: string; defaultModels: Record<string, string>; defaultProvider?: string; defaultMcp: DefaultMcpEntry[]; advancedMode: boolean; theme: 'system' | 'dark' | 'light'; skin: 'classic' | 'modern'; cozempicAutoInit: boolean; desktopNotifications: boolean; shellIntegration: boolean; resetSessionEveryNTurns: number; alwaysOpenSessions: boolean; skillSyncByDefault: boolean; mcpSyncByDefault: boolean; grokTraceUpload: boolean; claudeTelemetry: boolean; opencodeTelemetry: boolean; lastOffice: string } | { error: string }> => ipcRenderer.invoke('settings:set', patch),
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),
  // Windows Explorer "Open as AutoDev agent" right-click integration. Status
  // reflects whether the entries are registered AND whether this build can register
  // them (Windows + packaged); set(on) installs/uninstalls + persists the setting.
  shellIntegrationStatus: (): Promise<{ ok: boolean; installed: boolean; available: boolean; windows: boolean; reason?: string }> =>
    ipcRenderer.invoke('shell:integrationStatus'),
  shellIntegrationSet: (on: boolean): Promise<{ ok: boolean; installed: boolean; available: boolean; windows: boolean; reason?: string }> =>
    ipcRenderer.invoke('shell:integrationSet', on),
  // Fires when the integration is toggled anywhere (tray or Settings) so the other
  // surface can update its checkbox/toggle without a re-read.
  onShellIntegrationChanged: (cb: (d: { installed: boolean; on: boolean }) => void) => sub('shell:integrationChanged', cb),
  // A folder passed via `--open-folder` (Explorer right-click). `consumeOpenFolder`
  // pulls a cold-start pending path once (on first mount); `onOpenFolder` receives
  // later (warm) deliveries while the app is already running.
  consumeOpenFolder: (): Promise<string | null> => ipcRenderer.invoke('app:consumeOpenFolder'),
  onOpenFolder: (cb: (path: string) => void) => sub('app:openFolder', cb),
  // Window OS focus changes (main `focus`/`blur`). The renderer combines this with
  // document.visibilityState to decide "active" — gating its /proc + fs pollers and
  // pausing idle animations when the window is blurred or hidden. Returns an
  // unsubscribe, mirroring onAgentsChanged / onAgentUpdated.
  onWindowFocus: (cb: (focused: boolean) => void) => sub('window:focus', cb),
  // System-idle changes (main `powerMonitor`). True once nobody has touched the
  // machine for a while — the renderer folds it into "active" so an unattended but
  // still-focused VNC window pauses its animations/pollers. Resets on first input.
  onWindowIdle: (cb: (idle: boolean) => void) => sub('window:idle', cb),
  // A HOSTED office (spawned from this app) followed a roster change on its own —
  // the team leader (or anyone) added a character, which was auto-started, or
  // removed one, whose loop was stopped (folder kept). The renderer opens/closes the
  // matching log panes and shows a one-line note (services/hostedOffice.ts).
  onOfficeHosted: (cb: (ev:
    | { kind: 'started'; officeSlug: string; officeName: string; agents: Array<{ agentId: string; name: string; path: string; provider: string }> }
    | { kind: 'removed'; officeSlug: string; officeName: string; agents: Array<{ name: string; path: string }> }
    | { kind: 'failed'; officeSlug: string; officeName: string; name: string; error: string }
  ) => void) => sub('office:hosted', cb),
  // Start-from-a-preset. The session stays in the main process — these calls
  // never receive or return a token.
  startPresets: (): Promise<StartExchangeResult> => ipcRenderer.invoke('start:presets'),
  startPreflight: (): Promise<StartExchangeResult> => ipcRenderer.invoke('start:preflight'),
  startPlan: (body: { prompt: string; presetId?: string | null; uploadIds?: string[]; urls?: string[] }): Promise<StartExchangeResult> =>
    ipcRenderer.invoke('start:plan', body),
  startLaunch: (body: Record<string, unknown>): Promise<StartExchangeResult> => ipcRenderer.invoke('start:launch', body),
  startLaunchStatus: (id: string | number): Promise<StartExchangeResult> => ipcRenderer.invoke('start:launch-status', id),
  startRepos: (query: string, page?: number): Promise<StartExchangeResult> => ipcRenderer.invoke('start:repos', query, page ?? 1),
  startRepo: (owner: string, repo: string): Promise<StartExchangeResult> => ipcRenderer.invoke('start:repo', owner, repo),
  startResend: (): Promise<StartExchangeResult> => ipcRenderer.invoke('start:resend'),
  // `paths` is never taken from the window: dropped files are turned into paths
  // here, from real File objects, so the window cannot name a file on disk.
  startUpload: (req: Record<string, unknown>): Promise<StartUploadReply> => {
    if (!req || typeof req !== 'object' || req.op === 'paths') {
      return Promise.resolve({ ok: false, status: 400, message: 'Choose a file, a link, or paste something.', resend: false })
    }
    return ipcRenderer.invoke('start:upload', req)
  },
  startUploadDropped: (files: ArrayLike<object>, req: Record<string, unknown>): Promise<StartUploadReply> => {
    const paths: string[] = []
    for (const file of Array.from(files ?? [])) {
      try {
        const path = webUtils.getPathForFile(file as never)
        if (path) paths.push(path)
      } catch { /* not a file from disk */ }
    }
    if (!paths.length) return Promise.resolve({ ok: false, status: 400, message: 'That file could not be read.', resend: false })
    return ipcRenderer.invoke('start:upload', { ...(req && typeof req === 'object' ? req : {}), op: 'paths', paths })
  },
  onStartUploadProgress: (cb: (p: { clientId: string; name: string; progress: number; pending: boolean; error?: string; cancelled?: boolean; upload?: StartUpload }) => void) =>
    sub('start:upload-progress', cb)
}

function sub(channel: string, cb: (...a: any[]) => void): () => void {
  const h = (_e: unknown, payload: any) => cb(payload)
  ipcRenderer.on(channel, h)
  return () => ipcRenderer.removeListener(channel, h)
}

// Software compositing (main: gpuMode.ts) → `gpu-soft` on <html>, which swaps the
// infinite status animations for static dots in CSS. The launch verdict arrives as a
// renderer argv flag (no IPC round-trip before first paint); a later GPU fallback is
// pushed as `gpu:soft`. The preload shares the page's DOM, so it sets the class
// itself — the renderer bundle needs no code for it.
const GPU_SOFT_ARG = '--autodev-gpu-soft' // mirror of main/gpuMode.ts GPU_SOFT_ARG
function setGpuSoft(on: boolean): void {
  const applyNow = (): boolean => {
    const el = document.documentElement
    if (!el) return false
    el.classList.toggle('gpu-soft', on)
    return true
  }
  if (!applyNow()) document.addEventListener('readystatechange', () => { applyNow() }, { once: true })
}
try {
  if (Array.isArray(process.argv) && process.argv.includes(GPU_SOFT_ARG)) setGpuSoft(true)
} catch { /* no argv in this context — keep full motion */ }
ipcRenderer.on('gpu:soft', (_e, on: unknown) => setGpuSoft(on === true))

// The saved skin (main: appSettings.getSkin) also arrives as an argv flag, and is
// stamped on <html> here — before the page's first paint — so a Modern app never
// shows a Classic frame first. services/skin.tsx reads the attribute back.
const SKIN_ARG = '--autodev-skin=' // mirror of main/index.ts SKIN_ARG
try {
  const arg = Array.isArray(process.argv) ? process.argv.find((a) => typeof a === 'string' && a.startsWith(SKIN_ARG)) : undefined
  const skin = arg && arg.slice(SKIN_ARG.length) === 'modern' ? 'modern' : arg ? 'classic' : ''
  if (skin) {
    const stamp = (): boolean => {
      const el = document.documentElement
      if (!el) return false
      el.setAttribute('data-skin', skin)
      return true
    }
    if (!stamp()) document.addEventListener('readystatechange', () => { stamp() }, { once: true })
  }
} catch { /* no argv in this context — the renderer falls back to its own read */ }

contextBridge.exposeInMainWorld('api', api)
export type Api = typeof api
