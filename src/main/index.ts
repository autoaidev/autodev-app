import { fallsBackToNewest, resolveOperateProvider, toAutodevProvider } from './runnerDefaults'
import { lastPermissionMode, storedSessionId } from './folderSession'
import { app, shell, BrowserWindow, ipcMain, dialog, Tray, Menu, Notification, nativeImage, powerMonitor } from 'electron'
import { join, isAbsolute, basename, dirname, parse as parsePath } from 'path'
import { AgentManager } from './agentManager'
import { AgentUpdateForwarder } from './agentUpdateForwarder'
import { randomUUID } from 'crypto'
import { SessionManager, sessionFamily } from './sessionManager'
import { PtyManager } from './ptyManager'
import { PixelOfficeClient, missingProviderBin, LOOP_WOULD_JOIN, SWEEP_SHARE_MS, migrateFolderEntries, registerStartFlow, type OfficeAgent } from './pixelOffice'
import { setLeaderIpcHandler } from './officeLeader'
import { planHostedOfficeChanges, readLoopIdentity, RefusedStarts, type HostedRosterEntry, type HostedTrackedLoop } from './hostedOffices'
import { resolveCliJs, resolveMcpCatalogJson, modelCatalogJsonCandidates, findSystemNodeAsync, ensureCliShim, externalCommandNode, nodeRunner, peekSystemNode } from './cli'
import { canonicalPath, classifyAgentFolder, cliFolderCandidates, FOLDER_NOT_CONFIRMED, autodevWorkspaceDir, logIpcRefusal, pickedDirStillPinned, pinRegisteredRoot, samePathFold, sameResolvedPath, validateCliRun, validateOpenPath, validateOutputPath, validatePtySpawn } from './ipcGuard'
import { sendProductPageView } from './productAnalytics'
import { runMcpDoctor, reapMcpDoctors } from './mcpDoctor'
import { auditHookWorkspaces, bundledCliVersionFromEntry, cachedHooksDoctorMode, countUnsafeHooks, probeHooksDoctorSupport, repairHooksAfterCliInstall, whenInstallOutput } from './hookDoctor'
import { hookSpawnOverlay, SKIP_HOOKS_ENV } from './hookRuntime'
import { ModelCatalogService, type ModelCatalog } from './modelCatalog'
import { isSoftwareCompositing, GPU_SOFT_ARG } from './gpuMode'
import { runAfterFirstLoad } from './deferredStart'
import { startupTempPrune, measureForSettings, cleanupForSettings } from './tempPrune'
import { killTree } from './killTree'
import { handoffOperate } from './operateHandoff'
import { reapGrokLeader } from './leaderStop'
import type { DirectPtyLaunch } from '../shared/ptyLaunch'
import { registerRemoteRunIpc, disposeRemoteRuns } from './remoteRun'
import type { McpCatalogServer, McpJsonEntry } from './agentManager'
import * as appSettings from './appSettings'

/** Renderer argv flag carrying the saved skin (mirrored in preload/index.ts). */
const SKIN_ARG = '--autodev-skin='
import { initAutoUpdate, checkForUpdatesManually } from './autoUpdate'
import {
  installShellIntegration,
  uninstallShellIntegration,
  isShellIntegrationInstalled,
  shellIntegrationStatus,
  reconcileShellIntegration,
  parseOpenFolderArg,
  isWindows
} from './shellIntegration'
import { realpathSync, readFileSync, existsSync, mkdirSync, readdirSync, statSync, lstatSync, promises as fsp } from 'fs'
import { homedir, hostname } from 'os'
import { fetchAuthProviders } from './authProviders'
import { fetchSsoDiscovery } from './ssoDiscover'
import { cancelDesktopOAuth, runDesktopOAuth } from './oauthFlow'
import { isBrowserSignInUrl, sanitizeDeviceName } from './oauthPkce'
import { connectSyntheticMem, removeSyntheticMem } from './syntheticMemConnect'
import * as ws from './workspaceRoot'
import * as cf from './characterFolders'
import { detectRunningAgents, agentStillIn, agentProcessesNow, batchScan, type RunningAgent } from './runningAgents'
import { OperatePtys } from './operatePtys'
import { OwnSessionStarter, knownPlace } from './ownSessionStart'
import { OwnSessionPresence, OwnSessionReporter, type OwnSessionRef } from './ownSessionPresence'
import { releaseOfficeConnection, isTrackedByGit } from './mcpJsonEdit'
import { bypasses, dropAdoptedSessions, retryTurnOff, turnOff, wakeDecision } from './sessionWake'
import { removeOfficeFolders, forgetCharacter, removalDecision } from './folderRemoval'
import { readTodoStatus } from './todoStatus'
import { installFileLog, fileLogInfo } from './logFile'
import type { CloudPayload } from '../shared/cloudTeammate'
import type { CloudAgentsPrefs } from '../shared/cloudAgentsAccount'
import { getDiskUsage, cancelDiskUsage, clearDiskUsageCache, type DiskUsageResult } from './diskUsage'
import { makeProvidersLister } from './cliExec'
import {
  runWorkspaceMove, recoverInterruptedMove, waitForProcessesGone, migrateProviderSessions, processesWithCwdInside, forceRemove,
  agentDirRemaps, type RestartItem, type StopOutcome, type WorkspaceMoveProgress, type PathRemap
} from './workspaceMove'

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
// True once the app has begun quitting — gates OS notifications so shutdown never
// emits a burst of toasts.
let quitting = false
let isQuitting = false
// A folder passed via `--open-folder` (Windows Explorer right-click) before the
// renderer has mounted its IPC listener. Held here until the renderer pulls it via
// `app:consumeOpenFolder` on first mount (cold-start path). `rendererReady` flips
// true then, so later (warm) deliveries broadcast `app:openFolder` directly.
let pendingOpenFolder: string | null = null
let rendererReady = false
// Whether the app window currently has OS focus. Drives two CPU savings: the
// renderer gates its /proc + fs pollers on it (via `window:focus`), and the
// main-process office-presence poll slows right down when nothing is focused
// (no one is looking, so sub-10s presence freshness buys nothing). Starts true —
// the window is shown+focused on launch — and the focus/blur handlers keep it true.
let windowFocused = true
// Real "is anyone actually here?" signal, derived from powerMonitor system idle
// time. On a headless VNC box the AutoDev window is the single focused+visible
// window on the virtual desktop forever, so `windowFocused`/backgroundThrottling
// NEVER fire and the renderer keeps compositing its infinite animations under
// software WebGL (40–80% CPU/instance). System idle is the honest signal: it
// climbs while nobody touches the box and resets the instant someone moves the
// mouse over VNC. We fold it into the renderer's `active` verdict (→ app-blurred →
// animations paused, pollers slowed) and into the office-poll cadence. Starts
// false (assume present at launch); the watcher corrects within one tick.
let windowIdle = false
// Keep a copy of main-process console output in <logs>/main.log so Settings →
// "Open logs folder" has something to show (stdout is lost on a desktop launch).
function logsDir(): string {
  try { return app.getPath('logs') } catch { return join(app.getPath('userData'), 'logs') }
}
installFileLog(logsDir())

const manager = new AgentManager()
// Directories the user confirmed in a native folder dialog this session, and
// exact output paths confirmed in a save dialog. A renderer cannot forge these.
const pickedDirs = new Set<string>()
const grantedOutputs = new Set<string>()
/**
 * Registered paths, configured workspaces, attached folders, and app
 * directories become roots. Pin the canonical directory the first time it is
 * used. A symlink swapped in later must not follow to a new root. Seeing the
 * filesystem root (or a dangling symlink) poisons the pin, so the next target
 * is not treated as the first sight. An empty string means poisoned.
 */
const agentRootPins = new Map<string, string>()

function agentRootForGuard(registered: string): string | null {
  return pinRegisteredRoot(agentRootPins, registered, safeRealpath)
}

function safeRealpath(p: string): string | null {
  try { return realpathSync(p) } catch { return null }
}

/** Remember a folder the user picked or confirmed, as its canonical path. A filesystem root is never pinned. */
function pinPickedDir(p: string): void {
  const canon = canonicalPath(p, safeRealpath)
  if (!canon || samePathFold(canon, parsePath(canon).root)) return
  try {
    if (!lstatSync(canon).isDirectory()) return
  } catch { /* missing — init may create it */ }
  pickedDirs.add(canon)
}

/** Workspace roots, registered agents, attached folders, and app-owned dirs. */
function guardRoots(): string[] {
  const roots: string[] = []
  // These are trusted only as the directory first observed. A later symlink
  // swap, or a hop through `/`, drops the root for the rest of the session.
  // Confirmed folders stay on `pickedDirStillPinned` (they were just granted).
  const pushPinned = (p: unknown): void => {
    if (typeof p !== 'string' || !p.trim()) return
    const pinned = agentRootForGuard(p)
    if (pinned) roots.push(pinned)
  }
  try { for (const r of ws.allConfiguredRoots()) pushPinned(r) } catch { /* settings unread */ }
  try { for (const p of manager.paths()) pushPinned(p) } catch { /* registry unread */ }
  try { for (const a of cf.listAttached()) pushPinned(a.entry?.path) } catch { /* map unread */ }
  for (const d of [...pickedDirs]) {
    if (!pickedDirStillPinned(d, safeRealpath)) { pickedDirs.delete(d); continue }
    roots.push(d)
  }
  try { pushPinned(app.getPath('userData')) } catch { /* app not ready */ }
  try { pushPinned(logsDir()) } catch { /* logs path */ }
  try { pushPinned(app.getPath('crashDumps')) } catch { /* platform has no crash dir */ }
  if (process.resourcesPath) pushPinned(process.resourcesPath)
  try { pushPinned(join(homedir(), '.autodev')) } catch { /* home */ }
  return roots
}

/** One native folder confirm at a time, so parallel IPC calls cannot stack dialogs. */
let folderConfirmChain: Promise<unknown> = Promise.resolve()
function queueFolderConfirm<T>(fn: () => Promise<T>): Promise<T> {
  const run = folderConfirmChain.then(fn, fn)
  folderConfirmChain = run.then(() => undefined, () => undefined)
  return run
}

/**
 * Grant a typed absolute folder the same way Browse does: a native confirm in
 * main, then `pickedDirs`. Already-known roots skip the dialog. Cancel does
 * not grant. A dialog failure does not grant.
 */
function confirmAgentFolder(raw: string): Promise<{ ok: true; path: string; granted: boolean } | { ok: false; error: string }> {
  return queueFolderConfirm(async () => {
    const cls = classifyAgentFolder(raw, guardRoots(), safeRealpath)
    if (cls.kind === 'reject') return { ok: false, error: cls.error }
    if (cls.kind === 'allowed') return { ok: true, path: cls.path, granted: false }
    const shown = cls.path.replace(/[\r\n\u0000]/g, ' ')
    let response = 0
    try {
      const r = await dialog.showMessageBox(mainWindow ?? undefined as unknown as BrowserWindow, {
        type: 'question',
        buttons: ['Cancel', 'Use this folder'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        message: `Use this folder for an agent? ${shown}`
      })
      response = r.response
    } catch { response = 0 }
    if (response !== 1) return { ok: false, error: FOLDER_NOT_CONFIRMED }
    // The path can be replaced with a symlink while the dialog is open.
    // Grant only when it is still the folder the dialog showed.
    const again = classifyAgentFolder(cls.path, guardRoots(), safeRealpath)
    if (again.kind === 'allowed') return { ok: true, path: again.path, granted: false }
    if (again.kind !== 'confirm' || !samePathFold(again.path, cls.path)) {
      return { ok: false, error: 'That folder changed while the dialog was open. Try again.' }
    }
    const before = new Set(pickedDirs)
    pinPickedDir(again.path)
    const pinned = [...pickedDirs].find((d) => samePathFold(d, again.path))
    if (!pinned) {
      // Drop only what this attempt added. An older pin of the symlink target stays.
      for (const d of [...pickedDirs]) if (!before.has(d)) pickedDirs.delete(d)
      return { ok: false, error: 'That folder changed while the dialog was open. Try again.' }
    }
    return { ok: true, path: pinned, granted: true }
  })
}

/** Confirm any init/config folder that is not already a root. Other commands are unchanged. */
async function admitCliFolders(args: unknown, cwd: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const candidates = cliFolderCandidates(args, cwd)
  if (!candidates) return { ok: true }
  const seen = new Set<string>()
  const granted: string[] = []
  const rollback = (): void => {
    for (const g of granted) for (const d of [...pickedDirs]) if (samePathFold(d, g)) pickedDirs.delete(d)
  }
  for (const c of candidates) {
    const preview = classifyAgentFolder(c, guardRoots(), safeRealpath)
    if (preview.kind === 'reject') { rollback(); return { ok: false, error: preview.error } }
    if (preview.kind === 'allowed' || seen.has(preview.path)) continue
    seen.add(preview.path)
    const gate = await confirmAgentFolder(c)
    if (!gate.ok) { rollback(); return gate }
    if (gate.granted) granted.push(gate.path)
  }
  return { ok: true }
}

/**
 * Node binaries this app itself would use to spawn the bundled CLI.
 * A direct `launch.file` is checked against this list. Probing `node -v` only
 * happens for that path, and only when nothing has probed yet — a plain
 * terminal must not block the main thread on a cold cache.
 */
function ptyNodeBins(launchFile: unknown): string[] {
  const file = typeof launchFile === 'string' ? launchFile.trim() : ''
  if (file && peekSystemNode() === undefined) {
    try { nodeRunner() } catch { /* probe is best-effort */ }
  }
  const bins = [process.execPath]
  const sys = peekSystemNode()
  if (typeof sys === 'string' && sys && sys !== process.execPath) bins.push(sys)
  return bins
}
const sessions = new SessionManager()
// Characters run by the user's own session (attached folder): whether that session is
// running comes from this computer, and the office is told while it is.
const ownSessionRefs = (): OwnSessionRef[] =>
  cf.listAttached().filter((a) => cf.isSessionOperated(a.entry)).map((a) => ({ officeSlug: a.officeSlug, agentId: a.agentId, folder: a.entry.path }))
const OWN_SESSION_TICK_MS = 5000
function realPathOf(p: string): string { try { return realpathSync.native(p) } catch { return p } }
/** pty cwd is a realpath; the agent path may be the symlink the user registered. */
function sameFolderPath(a: string, b: string): boolean {
  return sameResolvedPath(a, b, safeRealpath)
}
/** Operate rows are keyed by the registered path. The PTY cwd is that path's realpath. */
function endOperateMatching(cwd: string): void {
  if (!cwd) return
  if (manager.isOperating(cwd)) { manager.endOperate(cwd); return }
  for (const p of manager.paths()) {
    if (manager.isOperating(p) && sameFolderPath(p, cwd)) { manager.endOperate(p); return }
  }
}
/** Terminals of this app that run a user's own session (the card's "Connect"), by PTY id. */
const ownSessionPtys = new Map<string, { folder: string; at: number }>()
const ownSessionStarter = new OwnSessionStarter({
  conversation: async (folder, provider, only) => {
    const s = await sessions.forFolder({ cwd: folder, provider, only })
    return { provider: s.provider, id: s.session?.id, writtenAt: s.session?.mtime }
  },
  lastSeen: (folder) => ownSessions.lastSeen(folder),
  processes: () => agentProcessesNow(),
  sameFolder: (a: string, b: string) => sameFolderPath(a, b),
  startedHere: (folder) => [...ownSessionPtys.values()].some((p) => sameFolderPath(p.folder, folder)),
  missing: (command) => missingProviderBin(command)
})
const ownSessions: OwnSessionPresence = new OwnSessionPresence({
  attached: ownSessionRefs,
  // Windows doesn't say which folder a process works in → "can't know".
  processes: async () => (process.platform === 'win32' ? null
    : (await detectRunningAgents({ isExcludedCwd: () => false, sessions: false, oneShots: false, strict: true, timeoutMs: 10_000 })).map((a) => ({ ...a, place: knownPlace(a) }))),
  stillIn: (pid, folder, startedAt) => agentStillIn(pid, folder, startedAt),
  conversation: async (folder, currentId) => {
    const s = await sessions.forFolder({ cwd: folder, currentId })
    return { id: s.session?.id, lastMessageAt: s.lastMessageAt, inTurn: s.inTurn }
  },
  sameFolder: (a: string, b: string) => sameFolderPath(a, b),
  startedHere: (folder) => [...ownSessionPtys.values()].find((p) => sameFolderPath(p.folder, folder))?.at,
  scanEveryMs: () => (windowFocused && !windowIdle ? 15_000 : 60_000)
})
// Once per attached folder: a session its loop adopted that was the user's.
for (const a of cf.listAttached()) {
  if (a.entry.sessionsChecked) continue
  try {
    const gone = dropAdoptedSessions(a.entry.path, a.entry.attachedAt)
    if (gone.length) console.log(`[attached] ${a.entry.path}: the loop starts its own session (${gone.join(', ')})`)
    cf.patchCharacterFolder(a.officeSlug, a.agentId, { sessionsChecked: true })
  } catch { /* tried again at the next start */ }
}
// "Office messages may start work" that couldn't be turned off when it should have been.
for (const x of retryTurnOff((p) => ownSessionRefs().some((r) => sameFolderPath(r.folder, p)))) console.warn(`[wake] still on in ${x.path}: ${x.error}`)
const ptys = new PtyManager()
const office = new PixelOfficeClient()
registerStartFlow(office)
office.ownSessions = ownSessions
office.idleDefaultFolder = (officeSlug, agentId, agentSlug) => {
  if (cf.characterFolderFor(officeSlug, agentId, agentSlug)) return null
  const dir = ws.resolveAgentDir(officeSlug, agentSlug)
  return dir && existsSync(dir) && !manager.isOperating(dir) && !manager.isRunning(dir) ? dir : null
}
// While AutoDev can see such a session running it says so to the office (the web view
// and other computers would otherwise show it offline between its office calls). Stops
// with the session, at sign-out and with the app.
/** Tells this run of the app from another computer's in the office's presence reports. */
const ownSessionAppId = randomUUID()
const ownSessionReporter = new OwnSessionReporter({
  refs: ownSessionRefs,
  view: (o, id) => ownSessions.view(o, id),
  onRoster: (o, id) => office.onRoster(o, id),
  send: (list) => office.reportSessionPresence(ownSessionAppId, list)
})
/** An agent we are about to start in a character's default folder would continue the
 *  folder's conversation: does the user have that one open (or can't we tell)? */
async function conversationInUse(dir: string, provider: string): Promise<'yes' | 'no' | 'unknown'> {
  if (cf.runsAttached(dir)) return 'no' // an attached folder is never resumed by Operate
  return (await ownSessionStarter.inUse(dir, sessionFamily(provider))).open
}
type ProcessScan = () => Promise<RunningAgent[] | null>
/** …and a loop, which resumes by its own rules, in an attached folder too. */
function loopWouldJoin(dir: string, provider: string, processes?: ProcessScan): Promise<boolean> {
  const id = toAutodevProvider(provider)
  return ownSessionStarter.loopWouldJoin(dir, sessionFamily(id), { stored: storedSessionId(dir, id), fallback: fallsBackToNewest(id) && !cf.runsAttached(dir), processes })
}
const ownSessionTimer = setInterval(() => {
  if (!office.isConnected() || !ownSessionRefs().length) return
  void ownSessions.refresh(OWN_SESSION_TICK_MS - 500).then(() => ownSessionReporter.tick())
}, OWN_SESSION_TICK_MS)
ownSessionTimer.unref?.()

// --- single-instance lock --------------------------------------------------
// Required so a second launch (e.g. Explorer's right-click verb while the app is
// already running) relays its argv to the running instance instead of starting a
// rival process. Without the lock, two app copies would fight over the tray, the
// PTYs and the office socket. If we don't get the lock we are the second instance:
// Electron delivers our argv to the primary via `second-instance` below, so we
// quit immediately.
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    // A second launch relayed its command line to us. Focus our window and, if it
    // carried `--open-folder <path>`, open that folder as an agent.
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      if (!mainWindow.isVisible()) mainWindow.show()
      mainWindow.focus()
    }
    const folder = parseOpenFolderArg(argv)
    if (folder) deliverOpenFolder(folder)
  })
}

/**
 * Route a folder (from `--open-folder`) to the renderer's "open as agent" flow.
 * If the renderer has mounted (rendererReady), push it live via `app:openFolder`;
 * otherwise stash it for the renderer to pull on first mount (cold start). Also
 * raises the window so the user lands in the app either way.
 */
function deliverOpenFolder(p: string): void {
  if (!p) return
  // The OS handed us this folder (Explorer "Open with AutoDev"), not the renderer:
  // the "open as agent" flow inits it, and init/config/pty must accept it.
  pinPickedDir(p)
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    if (!mainWindow.isVisible()) mainWindow.show()
    mainWindow.focus()
  }
  if (rendererReady) broadcast('app:openFolder', p)
  else pendingOpenFolder = p
}

/**
 * Only ever hand http(s)/mailto URLs to the OS URL dispatcher. shell.openExternal
 * forwards its string to the OS handler, so other schemes (file://, smb://,
 * custom protocol handlers) are a known local-file / code-execution vector — and
 * some of these URLs are built from remote pixel-office data (e.g. office.slug).
 */
/**
 * URL the system browser may open for sign-in. https, or http only for
 * 127.0.0.1 (`isBrowserSignInUrl`). Social sign-in uses the same rule: the page
 * is `{origin}/auth/google|github/redirect`, still https or that loopback.
 */
async function openAuthorizeUrl(url: string): Promise<void> {
  if (!isBrowserSignInUrl(url)) throw new Error('Refusing to open a non-http sign-in URL.')
  await shell.openExternal(url)
}

function openExternalSafe(url: string): void {
  try {
    const p = new URL(url).protocol
    if (p === 'http:' || p === 'https:' || p === 'mailto:') void shell.openExternal(url)
  } catch { /* not a valid URL — drop */ }
}

// Software-compositing verdict (see gpuMode.ts). Computed per window creation and
// re-evaluated on `gpu-info-update` (a GPU process that fails init falls back to
// software AFTER the window exists); a change is pushed as `gpu:soft`.
let gpuSoft = false
function computeGpuSoft(): boolean {
  let status: Record<string, string> | undefined
  try { status = app.getGPUFeatureStatus() as unknown as Record<string, string> } catch { status = undefined }
  return isSoftwareCompositing(status, process.env['AUTODEV_GPU_SOFT'])
}

function createWindow(): void {
  gpuSoft = computeGpuSoft()
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 900,
    minHeight: 560,
    show: false,
    autoHideMenuBar: true,
    title: 'AutoDev',
    backgroundColor: '#0d1117',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // The preload imports only contextBridge + ipcRenderer (both available in a
      // sandboxed preload) and the renderer touches Node only through window.api,
      // so the OS-level sandbox costs nothing while containing a renderer
      // compromise away from the privileged IPC surface (pty/cli/file reads).
      sandbox: true,
      contextIsolation: true,
      // Software compositing → the preload puts `gpu-soft` on <html> and the CSS
      // swaps the infinite status animations for static dots (see gpuMode.ts).
      // The saved skin rides along the same way, so the preload can stamp it on
      // <html> before the first paint (no Classic frame before a Modern app).
      additionalArguments: [...(gpuSoft ? [GPU_SOFT_ARG] : []), `${SKIN_ARG}${appSettings.getSkin()}`]
    }
  })

  // Camera / mic permission for the task-composer "Take photo" capture. The
  // renderer is a fixed local SPA (file:// packaged, or the dev server) that can't
  // navigate away, so getUserMedia is only ever requested by our own origin —
  // allow `media`, deny everything else. Both handlers are set: the request
  // handler covers the getUserMedia prompt, the check handler covers the
  // synchronous permission probe some Chromium paths run first.
  const isOwnOrigin = (url: string): boolean => {
    const dev = process.env['ELECTRON_RENDERER_URL']
    return url.startsWith('file://') || (!!dev && url.startsWith(dev))
  }
  mainWindow.webContents.session.setPermissionRequestHandler((_wc, permission, callback, details) => {
    callback(permission === 'media' && isOwnOrigin(details.requestingUrl || 'file://'))
  })
  mainWindow.webContents.session.setPermissionCheckHandler((_wc, permission, requestingOrigin) =>
    permission === 'media' && (requestingOrigin === 'null' || isOwnOrigin(requestingOrigin || 'file://'))
  )

  mainWindow.on('ready-to-show', () => mainWindow?.show())
  // Focus/blur awareness — the single signal the renderer's pollers and the
  // main-process office poll throttle on. `backgroundThrottling` stays at its
  // default (true) so Chromium also throttles timers/rAF while hidden; this is the
  // explicit signal on TOP of that, covering the blurred-but-visible case Chromium
  // does not throttle (another window on top on this VNC box). Broadcast the state
  // so the renderer can pause its own timers + the idle-animation signal, and nudge
  // a fresh office-presence poll on regaining focus so nothing reads stale.
  const onFocusChange = (focused: boolean): void => {
    windowFocused = focused
    updateScanBackground()
    broadcast('window:focus', focused)
    if (focused) void refreshOfficePresence()
    scheduleOfficePoll()
  }
  mainWindow.on('focus', () => onFocusChange(true))
  mainWindow.on('blur', () => onFocusChange(false))
  // Visibility can change without a focus change (restore/show on a VNC desktop
  // that keeps another window focused): keep the scan background + the
  // agent:updated hidden-coalescing flag in step, so showing always flushes.
  // (One listener per event — updateScanBackground also syncs agentUpdates.setHidden.)
  for (const ev of ['show', 'hide', 'minimize', 'restore'] as const) mainWindow.on(ev as any, () => updateScanBackground())
  // Closing the window must NOT SIGKILL every running agent. If loops are active,
  // hide to the tray and keep them running; the user quits explicitly from the
  // tray (or the in-app Quit) which sets isQuitting.
  mainWindow.on('close', (e) => {
    if (!isQuitting && manager.runningCount() > 0) {
      e.preventDefault()
      mainWindow?.hide()
      // Only surface the tray toast when desktop notifications are enabled (off by
      // default) — the hide-to-tray behavior itself is unconditional.
      if (appSettings.getDesktopNotifications() && Notification.isSupported()) {
        new Notification({ title: 'AutoDev still running', body: `${manager.runningCount()} agent(s) keep working in the background. Reopen or quit from the tray icon.` }).show()
      }
    }
  })
  if (process.env['OPEN_DEVTOOLS']) mainWindow.webContents.openDevTools({ mode: 'bottom' })
  mainWindow.webContents.setWindowOpenHandler((details) => {
    openExternalSafe(details.url)
    return { action: 'deny' }
  })
  // The renderer is a fixed SPA — it should never navigate the top-level frame.
  // Block any attempt (a stray link, injected content) from replacing the app.
  mainWindow.webContents.on('will-navigate', (e, url) => {
    const dev = process.env['ELECTRON_RENDERER_URL']
    if (!dev || !url.startsWith(dev)) e.preventDefault()
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    mainWindow.loadURL(devUrl)
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// --- push manager events to the renderer ----------------------------------
function broadcast(channel: string, payload: unknown): void {
  // Guard the window AND its webContents against destruction: on quit (esp. while a
  // PTY is still streaming, e.g. closing the app mid-spawn) a `pty:data` event can
  // arrive after the webContents is gone → `send` throws "Object has been destroyed"
  // as an uncaught main-process exception. Drop the frame instead.
  if (!mainWindow || mainWindow.isDestroyed()) return
  const wc = mainWindow.webContents
  if (!wc || wc.isDestroyed()) return
  try { wc.send(channel, payload) } catch { /* window tearing down */ }
}

// --- pixel-office presence → local agent list ------------------------------
// The Agents list is built from local process detection only; on its own it can't
// see that a workspace's office character is ONLINE (kept alive by an mcp-operate
// bridge or a loop on a remote VM). Poll the office's isConnected truth and feed
// it to the manager so those agents read as running/online instead of "Stopped".
// Best-effort: any failure (not logged in, offline) leaves presence empty, so the
// list falls back to purely-local truth. Only re-broadcast when it actually changed.
// Focus-aware cadence: 8s while the window is focused (presence must feel live when
// someone is watching), but a lazy 30s when nothing is focused — a backgrounded app
// gains nothing from sub-10s office presence, and each tick is a network round-trip
// plus a broadcast that re-triggers the renderer's list merge. A self-scheduling
// setTimeout (not a fixed setInterval) lets the interval change the instant focus
// flips; onFocusChange also fires an immediate refresh on regaining focus.
// Round 3: the sweep is SHARED with the renderer's list poll (PixelOfficeClient
// single-flights it and reuses one younger than SWEEP_SHARE_MS), and while the
// window is hidden/minimised the full sweep slows to OFFICE_POLL_HIDDEN_MS; a
// hosted office then gets a hosted-only roster fetch at the hosted cadence.
const OFFICE_POLL_FOCUSED_MS = 8000
const OFFICE_POLL_BLURRED_MS = 30000
const OFFICE_POLL_HIDDEN_MS = 120000
let _officePoll: NodeJS.Timeout | null = null
let _officePollingStarted = false
let _lastPresenceSweepAt = 0
/** Windows whose show/restore already re-arms the presence poll. */
const _presenceWatched = new WeakSet<BrowserWindow>()
function presenceWindowHidden(): boolean {
  const w = mainWindow
  return !w || w.isDestroyed() || !w.isVisible() || w.isMinimized()
}
function watchWindowForPresence(): void {
  const w = mainWindow
  if (!w || w.isDestroyed() || _presenceWatched.has(w)) return
  _presenceWatched.add(w)
  // Back from hidden/minimised: catch up now and return to the visible cadence.
  const onShown = (): void => { if (!_officePollingStarted) return; void refreshOfficePresence(SWEEP_SHARE_MS); scheduleOfficePoll() }
  w.on('show', onShown)
  w.on('restore', onShown)
  w.on('hide', () => scheduleOfficePoll())
  w.on('minimize', () => scheduleOfficePoll())
}
/** `maxAgeMs`: how old a shared sweep may be reused. Explicit refreshes (focus, login,
 *  after a spawn/stop) default to 0 = a fresh sweep (joining one already in flight);
 *  the timer passes SWEEP_SHARE_MS so it reuses the renderer's list poll. */
async function refreshOfficePresence(maxAgeMs = 0): Promise<void> {
  let rosters: Map<string, OfficeAgent[]> | null = null
  try {
    const r = await office.listAgentsDetailed({ maxAgeMs })
    _lastPresenceSweepAt = Date.now()
    rosters = r.rosters
    const changed = manager.setOfficeOnline(r.agents.map((a) => ({ slug: a.slug, id: a.id, online: a.online, status: a.status, officeSlug: a.officeSlug, avatarUrl: a.avatarUrl, color: a.color, isLeader: a.isLeader, name: a.name, hostPlace: a.hostPlace, signIn: a.signIn })))
    if (changed) broadcast('agents:changed', null)
  } catch { /* not connected / offline — leave office presence empty */ }
  // Piggyback the hosted-office reconcile on the same roster fetch (no extra
  // request). Not awaited — a slow spawn must never hold up presence.
  if (rosters && hostedOffices.size) void reconcileHostedOffices(rosters)
}

// --- hosted offices: follow the leader's spawn_agent / remove_agent ---------
// An office is HOSTED by this app once ⚡ Spawn office / Connect-all (or a
// reconnect) succeeds, and stops being hosted on Stop office / Remove office /
// sign-out. In memory only — an app restart reaps the office loops anyway. On
// each presence poll, a hosted office's SUCCESSFUL roster is reconciled against
// what runs here (pure decision in hostedOffices.ts):
//   • characters added since hosting began that are offline, untracked, not
//     operated and not user-stopped → prepared through the SAME office.spawnOffice
//     path + started like a manual spawn; the renderer opens their log panes;
//   • tracked loops whose character left the roster → manager.remove (the
//     existing stop: kill by pid + leader reap, stay-stopped marker), untracked,
//     folder KEPT; the renderer closes their log panes with a short note.
// A failed/malformed fetch is skipped, an empty roster never removes, and a
// per-office busy flag keeps overlapping polls from double-spawning.
interface HostedOffice { slug: string; known: Set<string>; attempts: Map<string, number>; refused: RefusedStarts; busy: boolean }
const hostedOffices = new Map<string, HostedOffice>()
/** Failed auto-start attempts per character before we stop retrying it. */
const HOSTED_MAX_ATTEMPTS = 3
/** Presence-poll ceiling while an office is hosted, so roster changes land fast even when blurred. */
const HOSTED_POLL_MAX_MS = 15000

/** Payload of the `office:hosted` broadcast (renderer: services/hostedOffice.ts). */
type HostedOfficeEvent =
  | { kind: 'started'; officeSlug: string; officeName: string; agents: Array<{ agentId: string; name: string; path: string; provider: string }> }
  | { kind: 'removed'; officeSlug: string; officeName: string; agents: Array<{ name: string; path: string }> }
  | { kind: 'failed'; officeSlug: string; officeName: string; name: string; error: string }

function hostOffice(slug: string, rosterIds: string[]): void {
  if (!slug) return
  const key = slug.toLowerCase()
  const h = hostedOffices.get(key) ?? { slug, known: new Set<string>(), attempts: new Map<string, number>(), refused: new RefusedStarts(), busy: false }
  for (const id of rosterIds) h.known.add(String(id))
  hostedOffices.set(key, h)
  scheduleOfficePoll()
}
function unhostOffice(slug: string): void {
  if (slug) hostedOffices.delete(slug.toLowerCase())
}

/**
 * Register + start the loops office.spawnOffice prepared — shared by the manual
 * ⚡ Spawn office IPC and the hosted-office auto-start. Skips a character that is
 * being OPERATED (two processes in one dir fight over the office connection).
 * Returns the paths whose loop started (or was already running).
 */
/** `refused`: the user's own session has (or may have) the conversation open that the loop
 *  would carry on. */
async function startPreparedLoops(agents: Array<{ path: string; provider: string }>): Promise<{ started: string[]; refused: string[] }> {
  const started: string[] = []
  const refused: string[] = []
  const scan = batchScan()
  for (const a of agents) {
    if (manager.isOperating(a.path)) continue
    if (!manager.isRunning(a.path) && await loopWouldJoin(a.path, a.provider || manager.readState(a.path).provider || '', scan)) { refused.push(a.path); continue }
    const added = manager.add(a.path)
    if ((added as { error?: string })?.error) continue // bind should have written settings.json; skip if not a workspace
    const r = await manager.start(a.path, a.provider)
    if ('ok' in r) started.push(a.path)
  }
  return { started, refused }
}

async function reconcileHostedOffices(rosters: Map<string, OfficeAgent[]>): Promise<void> {
  if (moveInFlight || office.hasPendingPurge()) return
  for (const [key, h] of [...hostedOffices]) {
    const roster = rosters.get(key)
    if (!roster || h.busy) continue // fetch failed for this office / a pass is still running
    h.busy = true
    officeOpsInFlight++ // a sign-out's folder purge waits for us
    try { await reconcileHostedOffice(key, h, roster) } catch (e) {
      console.warn('[hosted-office] reconcile failed:', String((e as Error)?.message ?? e))
    } finally {
      h.busy = false
      officeOpsInFlight--
      if (officeOpsInFlight === 0) runPendingLogoutPurge()
    }
  }
}

async function reconcileHostedOffice(key: string, h: HostedOffice, roster: OfficeAgent[]): Promise<void> {
  const root = office.officeLoopRoot(h.slug)
  if (!root) return
  const officeName = roster.find((a) => a.office)?.office || h.slug
  const entries: HostedRosterEntry[] = roster.map((a) => {
    const id = String(a.id ?? '')
    const slug = String(a.slug || a.id || '')
    const dir = id ? office.resolveOperateCwd(h.slug, slug, id) : null
    // "Operated by your session" characters never get a loop (treated like a user Stop).
    const sessionRun = id ? cf.isSessionOperated(cf.characterFolderFor(h.slug, id, slug)) : false
    return { id, slug, name: a.name, online: a.online, dir, userStopped: sessionRun || (dir ? manager.isUserStopped(dir) : false), cloud: a.cloud === true }
  })
  const attachedHere = cf.attachedForOffice(h.slug)
  const tracked: HostedTrackedLoop[] = manager.paths()
    .filter((p) => (ws.isSameOrInside(p, root) && !ws.samePath(p, root)) || attachedHere.some((a) => ws.samePath(a.entry.path, p)))
    .map((p) => ({ path: p, ids: readLoopIdentity(p).ids, operating: manager.isOperating(p), running: manager.isRunning(p) }))
  const plan = planHostedOfficeChanges({ roster: entries, known: h.known, tracked })
  for (const id of plan.markKnown) h.known.add(id)
  const stillHosted = (): boolean => hostedOffices.get(key) === h && !moveInFlight

  if (plan.remove.length && stillHosted()) {
    const gone: Array<{ name: string; path: string }> = []
    for (const t of plan.remove) {
      const name = readLoopIdentity(t.path).name || basename(t.path)
      const own = attachedHere.find((a) => ws.samePath(a.entry.path, t.path))
      if (own) forgetCharacter(t.path, characterForgetDeps(h.slug, own.agentId)) // untrack + detach; folder kept
      else manager.remove(t.path) // stop (kill by pid, leader reap, stay-stopped marker) + untrack; folder kept
      gone.push({ name, path: t.path })
    }
    console.log(`[hosted-office] ${h.slug}: removed ${gone.length} character(s) no longer on the roster`)
    broadcast('office:hosted', { kind: 'removed', officeSlug: h.slug, officeName, agents: gone } satisfies HostedOfficeEvent)
  }

  for (const e of plan.start) {
    if (!stillHosted()) return
    if (await h.refused.waiting(e.id, loopWouldJoin)) continue
    const prep = await office.spawnOffice(h.slug, [{ agentId: e.id, provider: '' }])
    if (!stillHosted()) return // Stop office / sign-out landed while we prepared — don't start
    if ('error' in prep) {
      const n = (h.attempts.get(e.id) ?? 0) + 1
      h.attempts.set(e.id, n)
      // Came online elsewhere in the meantime → someone else hosts it; not a failure.
      if (prep.online?.length) { h.known.add(e.id); continue }
      if (n >= HOSTED_MAX_ATTEMPTS) {
        h.known.add(e.id)
        broadcast('office:hosted', { kind: 'failed', officeSlug: h.slug, officeName, name: e.name, error: prep.error } satisfies HostedOfficeEvent)
      }
      continue
    }
    h.attempts.delete(e.id)
    const res = await startPreparedLoops(prep.agents)
    const started = new Set(res.started)
    const notYet = prep.agents.find((a) => res.refused.includes(a.path))
    if (notYet) {
      // Not "known": tried again once that session is closed.
      if (h.refused.refuse(e.id, notYet)) broadcast('office:hosted', { kind: 'failed', officeSlug: h.slug, officeName, name: e.name, error: `${LOOP_WOULD_JOIN} AutoDev starts it once that session is closed.` } satisfies HostedOfficeEvent)
      continue
    }
    h.known.add(e.id)
    h.refused.started(e.id)
    const agents = prep.agents.filter((a) => started.has(a.path))
      .map((a) => ({ agentId: a.agentId, name: a.name, path: a.path, provider: a.provider }))
    if (agents.length) {
      console.log(`[hosted-office] ${h.slug}: auto-started ${agents.length} new character(s)`)
      broadcast('office:hosted', { kind: 'started', officeSlug: h.slug, officeName, agents } satisfies HostedOfficeEvent)
    }
  }
}
/** (Re)arm the presence poll at the cadence matching the current focus state. */
function scheduleOfficePoll(): void {
  if (!_officePollingStarted) return
  if (_officePoll) { clearTimeout(_officePoll); _officePoll = null }
  watchWindowForPresence()
  const hidden = presenceWindowHidden()
  // Fast only when the window is focused AND someone is actually at the machine;
  // an unattended-but-focused VNC box gains nothing from 8s presence freshness.
  // Hidden / minimised: nobody can see presence at all → 120 s.
  const base = hidden ? OFFICE_POLL_HIDDEN_MS : windowFocused && !windowIdle ? OFFICE_POLL_FOCUSED_MS : OFFICE_POLL_BLURRED_MS
  // A hosted office must notice a leader's spawn/remove within ~15s even when the
  // window is blurred; only while something is hosted.
  const delay = hostedOffices.size ? Math.min(base, HOSTED_POLL_MAX_MS) : base
  _officePoll = setTimeout(() => {
    // Hidden + hosting: between full sweeps, fetch only the hosted offices' rosters
    // (reconcile needs nothing else; presence of unseen agents can wait).
    const hostedOnly = presenceWindowHidden() && hostedOffices.size > 0 && Date.now() - _lastPresenceSweepAt < OFFICE_POLL_HIDDEN_MS
    const run = hostedOnly ? refreshHostedRosters() : refreshOfficePresence(SWEEP_SHARE_MS)
    void run.finally(scheduleOfficePoll)
  }, delay)
}
/** Hosted-office reconcile on just the hosted offices' (successful) rosters. */
async function refreshHostedRosters(): Promise<void> {
  try {
    const rosters = await office.rostersFor([...hostedOffices.values()].map((h) => h.slug))
    if (rosters.size && hostedOffices.size) await reconcileHostedOffices(rosters)
  } catch { /* not connected / offline — the next tick retries */ }
}
function startOfficePolling(): void {
  if (_officePollingStarted) return
  _officePollingStarted = true
  void refreshOfficePresence()
  scheduleOfficePoll()
}

// --- system-idle watch (the real "is anyone here?" signal) -----------------
// Poll powerMonitor.getSystemIdleTime() (seconds since the last input, system
// wide) and flip `windowIdle` once nobody has touched the machine for a while.
// On flip we broadcast `window:idle` so the renderer can pause its animations +
// slow its pollers even though the window never loses focus on a VNC desktop,
// and we re-arm the office poll at the matching cadence. 6s cadence keeps the
// resume latency low (animations come back within ~6s of the first mouse move)
// while the poll itself is negligible. getSystemIdleTime returns 0 where it is
// unsupported (no XScreenSaver) — idle then never trips and we simply keep the
// pre-existing behaviour, so this is a pure win with no regression.
const IDLE_THRESHOLD_S = 45
const IDLE_POLL_MS = 6000
let _idleWatch: NodeJS.Timeout | null = null
/** Tell the agent manager whether anyone is looking, so its shared /proc scan can
 *  age longer (30 s instead of 6 s) while the window is hidden, minimized,
 *  unfocused or the system is idle. Force-fresh scans are unaffected. */
function updateScanBackground(): void {
  const w = mainWindow
  const hidden = !w || w.isDestroyed() || !w.isVisible() || w.isMinimized()
  manager.setBackground(hidden || !windowFocused || windowIdle)
  agentUpdates.setHidden(hidden) // coalesce agent:updated while hidden; showing flushes
}
function startIdleWatch(): void {
  if (_idleWatch) return
  const tick = (): void => {
    let idle = false
    try { idle = powerMonitor.getSystemIdleTime() >= IDLE_THRESHOLD_S } catch { idle = false }
    if (idle !== windowIdle) {
      windowIdle = idle
      updateScanBackground()
      broadcast('window:idle', idle)
      if (!idle) void refreshOfficePresence() // someone's back — refresh now
      scheduleOfficePoll()
    }
  }
  _idleWatch = setInterval(tick, IDLE_POLL_MS)
  tick()
}
// agent:updated → renderer goes through the forwarder: drops a state byte-identical
// to what the renderer already has for that path, and while the window is hidden /
// minimised coalesces to one trailing send per path per ~2 s (flushed on show).
// Main-process listeners (notifications below, tray, quit-guard) still get EVERY raw
// manager event.
const agentUpdates = new AgentUpdateForwarder({ send: (s) => broadcast('agent:updated', s) })
manager.on('agentUpdated', (s) => agentUpdates.push(s))
manager.on('changed', () => broadcast('agents:changed', null))
manager.on('changed', () => agentUpdates.prune(manager.paths()))
manager.on('log', (l) => broadcast('agent:log', l))

// --- OS notifications on meaningful transitions ---------------------------
// The point of autonomy is NOT sitting and watching. Fire a native notification
// when an agent needs attention (needs-auth / crashed / stalled / rate-limited)
// or finishes its work (working → idle). Only on a real state TRANSITION so the
// 5s poll doesn't spam.
const _lastActivity = new Map<string, string>()
manager.on('agentUpdated', (s: any) => {
  if (!s?.path || !Notification.isSupported()) return
  // Desktop notifications are OFF by default — the user opts in via Settings.
  // (They were noisy/false-positive; live progress is shown in-app instead.)
  if (!appSettings.getDesktopNotifications()) return
  // Never fire OS toasts while the app is shutting down (exiting to the tray used
  // to unleash a stream of them).
  if (quitting) return
  const prev = _lastActivity.get(s.path)
  _lastActivity.set(s.path, s.activity)
  if (prev === undefined || prev === s.activity) return
  // NOTIFICATION POLICY (user directive): desktop toasts fire ONLY for EXCEPTIONS
  // that actually need the user — needs-auth / crashed / stalled / rate-limited.
  // The routine "✓ finished — now idle" toast was REMOVED: it added no signal and,
  // with an idle-polling agent flapping working↔idle, spammed the desktop. Live
  // progress is shown IN-APP (the working state + the events view), not as OS
  // toasts. (Important user-decision/choice events are surfaced in-app; add them
  // here only if a dedicated 'needs-you' signal is wired.)
  let title: string | null = null
  const body = s.error || s.name
  // Only DEFINITE provider exceptions toast: needs-auth / crashed / rate-limited
  // come from explicit hooks (reauth_required / StopFailure / rate_limit), so they
  // are real. 'stalled' is a SILENCE-BASED HEURISTIC — a quiet-but-fine agent
  // (headless grok on a long tool, waiting) trips it, so it must NOT toast (it
  // wrongly said "the agent may be hung"). Stalled stays an in-app status the user
  // verifies against the events log; no desktop notification.
  if (s.activity === 'needs-auth') title = `🔑 ${s.name} needs re-authentication`
  else if (s.activity === 'crashed') title = `⚠ ${s.name} crashed`
  else if (s.activity === 'rate-limited') title = `⏳ ${s.name} rate-limited`
  if (!title) return
  const n = new Notification({ title, body })
  n.on('click', () => { mainWindow?.show(); mainWindow?.focus(); broadcast('agent:focus', s.path) })
  n.show()
})

// --- tray + graceful background running -----------------------------------
function refreshTray(): void {
  if (!tray) return
  const n = manager.runningCount()
  tray.setToolTip(n > 0 ? `AutoDev — ${n} agent(s) running` : 'AutoDev')
  // Windows-only: a checkbox to toggle the Explorer "Open as AutoDev agent"
  // right-click menu, staying in sync with the Settings toggle (both call the same
  // install/uninstall + persist + broadcast). Hidden on Linux/mac.
  const shellItems = isWindows()
    ? [
        {
          label: 'Open-folder right-click menu',
          type: 'checkbox' as const,
          checked: isShellIntegrationInstalled(),
          click: (item: { checked: boolean }) => {
            const on = item.checked
            if (on) installShellIntegration()
            else uninstallShellIntegration()
            appSettings.setShellIntegration(on)
            refreshTray()
            broadcast('shell:integrationChanged', { installed: isShellIntegrationInstalled(), on })
          }
        },
        { type: 'separator' as const }
      ]
    : []
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: n > 0 ? `${n} agent(s) running` : 'No agents running', enabled: false },
    { type: 'separator' },
    { label: 'Show AutoDev', click: () => { mainWindow?.show(); mainWindow?.focus() } },
    { label: 'Check for Updates…', click: () => { checkForUpdatesManually() } },
    { type: 'separator' },
    ...shellItems,
    // Always a clearly-labelled quit so the app is quittable even if the tray
    // icon is hidden by the desktop's icon theme. When agents are running the
    // label spells out the side effect so it's never a surprise stop.
    { label: n > 0 ? `Quit AutoDev — stops ${n} agent${n === 1 ? '' : 's'}` : 'Quit AutoDev', click: () => { isQuitting = true; app.quit() } }
  ]))
}
function createTray(): void {
  try {
    // Resolve a REAL icon in both layouts. Packaged: electron-builder stages
    // build/icons/32x32.png → <resourcesPath>/icon.png via `extraResources` (the
    // same root the bundled CLI ships to). Dev: app.getAppPath() is the repo root,
    // so build/icons/32x32.png resolves there. The old path
    // (join(__dirname,'../../resources/icon.png')) pointed at a file that exists in
    // NEITHER layout → always createEmpty() → invisible tray on Linux.
    const devIcon = join(app.getAppPath(), 'build', 'icons', '32x32.png')
    const packagedIcon = join(process.resourcesPath ?? '', 'icon.png')
    let img = nativeImage.createFromPath(packagedIcon)
    if (img.isEmpty()) img = nativeImage.createFromPath(devIcon)
    tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img.resize({ width: 18, height: 18 }))
    tray.on('click', () => { if (mainWindow?.isVisible()) mainWindow.focus(); else mainWindow?.show() })
    refreshTray()
    manager.on('changed', refreshTray)
  } catch { /* tray unavailable (headless CI) — skip */ }
}
sessions.on('data', (d) => broadcast('session:data', d))
ptys.on('data', (d) => broadcast('pty:data', d))
// Map an Operate PTY id → its office scratch cwd (Change 1). Populated in
// pty:spawn for `op-*` ids so that when the PTY exits we can de-register the
// tracked office-operate Agents-tab row for that character.
// They are owned by operatePtys.ts, which also ends a row whose terminal never started.
const operatePtys = new OperatePtys<Parameters<typeof manager.registerOperate>[1]>({
  spawn: (id, opts, ownSession) => {
    const extra: Record<string, string> = {}
    if (id.startsWith('op-') && !ownSession) extra.AUTODEV_APP_PTY = '1'
    // A direct launch is the bundled CLI (`node <cli> start`). Give it the
    // hook node on PATH. The renderer cannot pass that env (the pty allow-list
    // would refuse it); this process adds it after the launch is validated.
    let skipHooks = false
    let unsafeBefore = 0
    if (opts.launch?.file) {
      const hook = hookSpawnOverlay(process.env, {
        externalNode: externalCommandNode(),
        execPath: process.execPath,
        platform: process.platform
      })
      Object.assign(extra, hook)
      skipHooks = hook[SKIP_HOOKS_ENV] === '1' && !!opts.cwd
      if (skipHooks && opts.cwd) {
        try { unsafeBefore = countUnsafeHooks(opts.cwd, process.execPath) } catch { unsafeBefore = 0 }
      }
    }
    const spawned = ptys.spawn(id, opts, Object.keys(extra).length ? extra : undefined)
    // No real node: wait until the CLI has finished installing hooks, then let
    // the doctor repair a bad entry. An older CLI is reported and not rewritten.
    if (skipHooks && opts.cwd && 'ok' in spawned) {
      const cwd = opts.cwd
      const before = unsafeBefore
      const gen = spawned.gen
      const installed = whenInstallOutput((onChunk, onExit) => {
        const onData = (d: { id: string; data: string }): void => { if (d.id === id) onChunk(String(d.data ?? '')) }
        const onPtyExit = (d: { id: string; gen?: number }): void => {
          if (d.id !== id) return
          if (typeof d.gen === 'number' && d.gen !== gen) return
          onExit()
        }
        ptys.on('data', onData)
        ptys.on('exit', onPtyExit)
        return () => {
          ptys.off('data', onData)
          ptys.off('exit', onPtyExit)
        }
      })
      void repairHooksAfterCliInstall({
        dir: cwd,
        execPath: process.execPath,
        before,
        installed,
        mode: () => cachedHooksDoctorMode(() => probeHooksDoctorSupport(
          (args) => manager.runCli(args),
          bundledCliVersionFromEntry(resolveCliJs())
        )),
        fix: (dir) => manager.runCli(['hooks', 'doctor', '--fix', dir], dir),
        notify: (body) => {
          console.warn(`[hooks] ${body}`)
          try {
            if (Notification.isSupported()) new Notification({ title: 'AutoDev hooks', body: body.slice(0, 250) }).show()
          } catch { /* no notification support */ }
        }
      })
    }
    return spawned
  },
  isLive: (id) => ptys.pidOf(id) !== undefined,
  // A folder whose character is run by the user's own session: only what
  // office:connectOwnSession just checked may start there (no second agent).
  isOwnFolder: (cwd) => cf.listAttached().some((a) => cf.isSessionOperated(a.entry) && sameFolderPath(a.entry.path, cwd)),
  takePermit: (cwd, command) => ownSessionStarter.take(cwd, command),
  register: (cwd, meta) => { try { manager.registerOperate(cwd, meta) } catch { /* the Agents-tab row is best effort */ } },
  endOperate: (cwd) => { if (manager.isOperating(cwd)) manager.endOperate(cwd) },
  ownStarted: (id, folder) => { ownSessionPtys.set(id, { folder, at: Date.now() }); ownSessions.invalidate() }
})
const operatePtyCwd = operatePtys.cwds
/** Our terminal on a user's own session is gone: presence looks again at once. */
function ownSessionEnded(id: string): void {
  const p = ownSessionPtys.get(id)
  if (!p) return
  ownSessionPtys.delete(id)
  ownSessionStarter.closed(p.folder)
  ownSessions.invalidate()
}

/** Card-Connect PTYs that asked for the grok leader daemon. */
const leaderPtyIds = new Set<string>()
/** Folders whose leader outlived a spontaneous loop exit. Quit still reaps them. */
const leaderRoots = new Set<string>()

function rememberLeaderPty(id: string, opts: { cwd?: string; launch?: DirectPtyLaunch } | undefined): void {
  if (opts?.launch?.env?.AUTODEV_GROK_LEADER !== '1' || !opts.cwd) return
  leaderPtyIds.add(id)
  // Spawn stores the realpath. Keep that form; matchers realpath both sides.
  leaderRoots.add(realPathOf(opts.cwd))
}

/** User Stop / Close of the loop that started the leader. A crash, a reauth
 *  exit, a sign-in pane, or a Claude pane in the same folder does not come here,
 *  so a detached leader another session still uses stays up. */
function reapLeaderOnUserStop(id: string, keepLeader = false): void {
  const cwd = operatePtyCwd.get(id)
  const alive = ptys.pidOf(id) !== undefined
  const wasLeader = leaderPtyIds.delete(id)
  if (!wasLeader || !alive || !cwd) return
  // Restart passes keepLeader so the next loop reattaches to the warm daemon.
  // Quit still reaps leaderRoots if nothing takes it over.
  if (keepLeader) return
  for (const other of leaderPtyIds) {
    const otherCwd = operatePtyCwd.get(other)
    if (otherCwd && sameFolderPath(otherCwd, cwd)) return
  }
  const root = realPathOf(cwd)
  if (existsSync(join(root, '.autodev', 'leader.json')) || existsSync(join(cwd, '.autodev', 'leader.json'))) reapGrokLeader(root)
  for (const stored of [...leaderRoots]) if (sameFolderPath(stored, cwd)) leaderRoots.delete(stored)
}

// A card Restart / Stop goes through AgentManager, which cannot see these PTYs.
// Another live session in the same folder keeps the grok leader.
manager.setExtraFolderUser((folder) => {
  for (const id of leaderPtyIds) {
    const cwd = operatePtyCwd.get(id)
    if (cwd && sameFolderPath(cwd, folder)) return 'another session still uses this folder'
  }
  for (const s of ownSessionPtys.values()) {
    if (sameFolderPath(s.folder, folder)) return 'another session still uses this folder'
  }
  return null
})

ptys.on('exit', (d) => {
  broadcast('pty:exit', d)
  ownSessionEnded(d.id)
  const cwd = operatePtyCwd.get(d.id)
  if (cwd) {
    operatePtyCwd.delete(d.id)
    // Do not reap here. This also fires for a Claude pane, the grok login pane,
    // and a loop that died on its own (reauth exits 0). Connect all leaves the
    // detached leader up across those. A user Stop reaps; quit reaps the rest.
    leaderPtyIds.delete(d.id)
    endOperateMatching(cwd)
  }
})

// --- IPC -------------------------------------------------------------------
// The installed app version (electron-builder stamps package.json → app.getVersion()).
ipcMain.handle('app:version', () => app.getVersion())
// Manual "Check for updates" (Settings button). Reuses the same path as the tray
// menu item; electron-updater's own events surface the result (up-to-date /
// available / downloaded) as native dialogs.
ipcMain.handle('update:check', () => { checkForUpdatesManually() })
ipcMain.handle('agents:list', () => {
  const list = manager.list()
  for (const s of list) agentUpdates.noteDelivered(s) // renderer now holds these
  return list
})
// The Activity pane's lastOutput subscription: replaces the watched set, returns
// each watched path's current snapshot (see AgentManager.setOutputWatch).
ipcMain.handle('agent:watchOutput', (_e, paths: string[]) => manager.setOutputWatch(paths))
// Same-host loops NOT in the registry (Part A): lets the renderer mark a locally-
// running office loop this app didn't spawn as LOCAL, not "on another PC".
ipcMain.handle('agents:discoverLocal', () => manager.discoverLocalLoops())
// Office slugs with an on-disk workspace under any known workspace root (custom,
// legacy, default — see workspaceRoot.ts) — lets the office rail keep "On this
// machine" to offices actually materialized here.
ipcMain.handle('agents:localOfficeSlugs', () => manager.listLocalOfficeSlugs())
ipcMain.handle('agents:add', async (_e, path: string) => {
  // Registering a path makes it a root. A path the user did not pick or confirm
  // in main must get the same native confirm before it widens the allow-list.
  // The registry stores the canonical directory, never a symlink the renderer can retarget.
  const gate = await confirmAgentFolder(String(path ?? ''))
  if (!gate.ok) return { error: gate.error }
  const again = classifyAgentFolder(gate.path, guardRoots(), safeRealpath)
  if (again.kind === 'reject' || !samePathFold(again.path, gate.path)) {
    if (gate.granted) for (const d of [...pickedDirs]) if (samePathFold(d, gate.path)) pickedDirs.delete(d)
    return { error: again.kind === 'reject' ? again.error : 'That folder changed while the dialog was open. Try again.' }
  }
  const added = manager.add(again.path)
  // AgentState always has an `error` field. Only the `{ error }` refusal is a failure.
  // Pin through the same helper guardRoots uses, so a swap before the next
  // check cannot be recorded as the first sight under a different spelling.
  if (added && typeof added === 'object' && 'path' in added) pinRegisteredRoot(agentRootPins, again.path, safeRealpath)
  else if (gate.granted) for (const d of [...pickedDirs]) if (samePathFold(d, again.path)) pickedDirs.delete(d)
  return added
})
ipcMain.handle('workspace:info', (_e, path: string) => manager.workspaceInfo(path))
ipcMain.handle('agents:remove', (_e, path: string) => { manager.remove(path); return true })
// Remove from the list AND delete the workspace folder from disk (guarded to a
// registered/`.autodev`-bearing path, never a filesystem/home root).
ipcMain.handle('agents:removeFolder', (_e, path: string) =>
  moveInFlight && ws.isInsideKnownRoot(path) ? { error: MOVE_BUSY } : manager.removeFolder(path))
ipcMain.handle('agent:state', (_e, path: string) => {
  const s = manager.readState(path)
  agentUpdates.noteDelivered(s)
  return s
})
ipcMain.handle('agent:start', async (_e, path: string, provider?: string) => {
  // While offices are being moved, don't let a Start race the copy/swap of a
  // workspace inside a known root (the move restarts what it stopped itself).
  if (moveInFlight && ws.isInsideKnownRoot(path)) return { error: MOVE_BUSY }
  // A character run by the user's own session gets no AutoDev loop.
  const own = sessionOperatedAt(path)
  if (own) return { error: `${own.entry.name || 'This character'} is run by your own session in this folder, so AutoDev doesn’t start a loop here. To run one, turn on “Run an AutoDev loop here” in the character’s settings.` }
  // The office places this character on another computer: starting a loop here would take its session away.
  { const st = manager.readState(path); if (st.online && st.localLoop === false && st.runsOn === 'elsewhere') return { error: `${st.name} runs on another computer, so it is not started here. Stop it there first.` } }
  if (!manager.isRunning(path) && !manager.isOperating(path) && await loopWouldJoin(path, provider || manager.readState(path).provider || '')) return { error: LOOP_WOULD_JOIN }
  return manager.start(path, provider)
})
ipcMain.handle('agent:stop', (_e, path: string, keepLeader?: boolean) => {
  // A locally-operated office character (Change 1) has no loop to stop — map Stop
  // to closing its Operate PTY (owned by the renderer's term registry, keyed by
  // id). Killing the PTY fires ptys 'exit' → manager.endOperate, which drops the
  // row. If no PTY is tracked (edge), just drop the tracked entry.
  // leaderPtys is off here: this stop's own PTY is still in leaderPtyIds, and
  // counting it would look like a second session. reapLeaderOnUserStop drops
  // that id first, then keeps the leader when another PTY remains. A tracked
  // or attached character in the same folder is a real sharer and also keeps it.
  // A stuck Restart (keepLeader, last turn failed) is decided inside that plan
  // and inside AgentManager.stop for a normal loop.
  if (manager.isOperating(path)) {
    const plan = manager.leaderStopDecision(path, keepLeader === true, { leaderPtys: false })
    let killed = false
    for (const [id, cwd] of operatePtyCwd) if (sameFolderPath(cwd, path)) {
      // Capture the OS pid BEFORE kill() drops the entry, then reap grok's whole
      // child tree (essential on Windows where the PTY kill leaves it alive).
      const pid = ptys.pidOf(id)
      reapLeaderOnUserStop(id, plan.keepLeader || plan.spareLeader)
      ptys.kill(id); killed = true
      killTree(pid)
    }
    // The PTY cwd is the realpath; the operate row is keyed by the registered path.
    // Drop that row here. The exit handler matches again and is a no-op if it is gone.
    if (!killed) manager.endOperate(path)
    else endOperateMatching(path)
    return true
  }
  // `keepLeader` is set by RESTART (stop→gap→start) so an always-open grok loop's
  // detached leader/keepalive is preserved and the fresh loop re-attaches warm; a
  // plain Stop leaves it undefined → full teardown that reaps the leader.
  manager.stop(path, { keepLeader: keepLeader === true }); return true
})
// A native confirmation dialog driven from the main process. `window.confirm`
// in the sandboxed renderer is unreliable (it can return false without ever
// showing a dialog), which silently no-op'd destructive actions — so route them
// through the OS dialog instead. Returns true only when the user confirms.
// The same with one tick box: null = cancelled, else whether it was ticked.
ipcMain.handle('dialog:confirmTick', async (_e, message: string, detail: string, tick: string, ticked: boolean) => {
  const r = await dialog.showMessageBox(mainWindow ?? undefined as unknown as BrowserWindow, {
    type: 'question', buttons: ['Cancel', 'OK'], defaultId: 1, cancelId: 0, message, detail, checkboxLabel: tick, checkboxChecked: ticked === true
  })
  return r.response === 1 ? r.checkboxChecked : null
})
ipcMain.handle('dialog:confirm', async (_e, message: string, detail?: string, cancelFirst?: boolean) => {
  const r = await dialog.showMessageBox(mainWindow ?? undefined as unknown as BrowserWindow, {
    type: 'question', buttons: ['Cancel', 'OK'], defaultId: cancelFirst === true ? 0 : 1, cancelId: 0, message, detail
  })
  return r.response === 1
})
// "Run remotely on a cloud VM" (AUT-54): remote:* IPC over `autodev login` / `autodev remote run`.
registerRemoteRunIpc({ appSession: () => office.appSessionForCli() })
ipcMain.handle('agent:message', async (_e, path: string, text: string) => {
  // A character run by the user's own session (no loop here): the task goes to
  // the office for that character — what their session sees, exactly like an
  // MCP-only agent (the office queues it when the session is idle/offline).
  const own = sessionOperatedAt(path)
  if (own) {
    const r = await office.steer(own.agentId, text)
    return 'error' in r ? { error: `${r.error} (this character is run by your own session in ${own.entry.path}, so its tasks go through the office)` } : r
  }
  return manager.sendMessage(path, text)
})
// Save a task attachment (picked file / captured photo) INTO the agent workspace,
// so the agent can read it when acting on the task. Returns the workspace-relative
// path the composer references in the task line. Path safety is enforced in the
// manager (name sanitise + in-attachments-dir assertion).
ipcMain.handle('attachments:save', (_e, agentPath: string, filename: string, dataBase64: string) =>
  manager.saveAttachment(agentPath, filename, dataBase64)
)
ipcMain.handle('agent:readMcp', (_e, path: string) => manager.readMcp(path))
ipcMain.handle('agent:writeMcp', (_e, path: string, content: string) => manager.writeMcp(path, content))
ipcMain.handle('agent:mcpStatus', (_e, path: string) => manager.mcpStatus(path))
// Live `tools/list` for a single configured server (remote handshake or stdio
// spawn) — surfaces what the server ADVERTISES to the "List tools…" row menu.
ipcMain.handle('agent:mcpTools', (_e, path: string, name: string) => manager.mcpTools(path, name))
// Detected creative apps (Blender/GIMP) → enable-as-MCP. Both route through the
// bundled CLI (mcpDetect / mcpEnableApp → runCli), so enabling propagates the
// server to every provider (syncProjectMcpServers) instead of just poking
// .mcp.json the way writeMcp would.
ipcMain.handle('mcp:detect', (_e, path: string) => manager.mcpDetect(path))
// Will a folder's AutoDev / npx MCP entries start? The CLI's `mcp doctor` (mcpDoctor.ts).
ipcMain.handle('mcp:doctor', (_e, dir: string, opts?: { full?: boolean; repair?: boolean; force?: boolean }) => {
  // The doctor never runs anything from the folder (see autodev-cli mcpDoctor.ts),
  // and the folder picker checks a running session's folder BEFORE it is attached
  // (so it is in no root yet). Canonicalise; runMcpDoctor still needs a real dir.
  const check = validateOpenPath(dir, guardRoots(), safeRealpath)
  const path = check.ok ? check.path : (typeof dir === 'string' ? canonicalPath(dir, safeRealpath) : null)
  if (!path) {
    logIpcRefusal('mcp:doctor', 'Refusing mcp:doctor: not an absolute folder.')
    return { ok: false as const, error: 'No folder to check.' }
  }
  return runMcpDoctor(path, { full: opts?.full === true, repair: opts?.repair === true, force: opts?.force === true }, { cliJs: resolveCliJs, runner: nodeRunner, killTree })
})
ipcMain.handle('mcp:enableApp', (_e, opts: { path: string; app: string; gimpClient?: string }) =>
  manager.mcpEnableApp(opts)
)
ipcMain.handle('cli:run', async (_e, args: string[], cwd?: string) => {
  const admitted = await admitCliFolders(args, cwd)
  if (!admitted.ok) {
    logIpcRefusal('cli:run', admitted.error)
    return { stdout: '', stderr: admitted.error, code: 1 }
  }
  const check = validateCliRun(args, cwd, guardRoots(), safeRealpath)
  if (!check.ok) {
    logIpcRefusal('cli:run', check.error)
    return { stdout: '', stderr: check.error, code: 1 }
  }
  return manager.runCli(check.args, check.cwd)
})
// An agent's TODO.md checklist, read in-process (async, memoised on mtime) — replaces
// the Agents view spawning `autodev status <path> --all` every 4 s per running agent.
ipcMain.handle('agent:todoItems', (_e, path: string) => readTodoStatus(String(path ?? ''), cf.runsAttached(String(path ?? ''))))
// The provider model catalog (id/label/contextLimit per family) sourced from the
// bundled CLI's `autodev models --json`. Served by ModelCatalogService (see
// modelCatalog.ts): the GENERATED model-catalog.json shipped beside the bundled CLI
// answers the first screen instantly (no `node -v` probe, no CLI spawn); the live
// CLI refresh runs a few seconds after the window loaded (whenReady below), is
// cached for the session, and is pushed as `models:changed` when it differs. A
// failed refresh is cached too, so nothing respawns the CLI every few seconds.
const modelCatalog = new ModelCatalogService({
  runCli: async () => {
    await findSystemNodeAsync() // never let runCli's sync node probe run on the main thread
    return manager.runCli(['models', '--json'])
  },
  readGenerated: async () => {
    for (const p of modelCatalogJsonCandidates()) {
      try {
        const parsed = JSON.parse(await fsp.readFile(p, 'utf8')) as ModelCatalog
        if (Array.isArray(parsed) && parsed.length > 0) return parsed
      } catch { /* try the next candidate */ }
    }
    return null
  },
  onChange: (catalog) => broadcast('models:changed', catalog)
})
ipcMain.handle('models:list', (): Promise<ModelCatalog> => modelCatalog.get())
// The runner list for Settings → Default runner & model, from the bundled CLI's
// `autodev providers --json` (the CLI's real PROVIDERS map + install / sign-in
// status on this machine + the CLI-side defaults). NOT cached: status changes the
// moment the user installs a CLI or signs in, and the picker has a Re-check button.
// An older bundled CLI without the command → {error}; the renderer then falls back
// to its static provider list with status "unknown".
// One check at a time, with a time limit that kills a hung CLI (cliExec.ts).
const listProviders = makeProvidersLister((args, timeoutMs) => manager.runCli(args, undefined, timeoutMs))
ipcMain.handle('providers:list', () => listProviders())
// The pickable MCP catalog (`autodev mcp catalog --json`) — the single source of
// truth for the app's default/bulk/per-agent MCP pickers. STATIC per CLI version,
// so cache after the first successful read; if the live CLI run fails, fall back
// to the GENERATED mcp-catalog.json shipped beside the bundled CLI (written from
// that same command at build time) so the picker works even offline. Mirrors
// `models:list` exactly.
function readGeneratedMcpCatalog(): { servers: McpCatalogServer[] } | null {
  try {
    const p = resolveMcpCatalogJson()
    if (!p) return null
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as { servers?: McpCatalogServer[] }
    return Array.isArray(parsed?.servers) && parsed.servers.length > 0 ? { servers: parsed.servers } : null
  } catch { return null }
}
let _mcpCatalog: { servers: McpCatalogServer[] } | null = null
ipcMain.handle('mcp:catalog', async (): Promise<{ servers: McpCatalogServer[] } | { error: string }> => {
  if (_mcpCatalog) return _mcpCatalog
  const live = await manager.mcpCatalog()
  if ('servers' in live && live.servers.length > 0) { _mcpCatalog = live; return live }
  const gen = readGeneratedMcpCatalog()
  if (gen) { _mcpCatalog = gen; return gen }
  return live // propagate the {error} (or empty {servers:[]}) when nothing else is available
})
ipcMain.handle('mcp:list', (_e, path: string) => manager.mcpList(path))
// Every layered MCP write (default seed / per-folder bulk / per-agent picker)
// routes through here → `autodev mcp <op>` → provider-sync + `_meta`, never writeMcp.
ipcMain.handle('mcp:apply', (_e, opts: { path: string; op: 'add' | 'remove' | 'enable' | 'disable'; name: string; server?: McpJsonEntry }) =>
  manager.mcpApply(opts)
)
ipcMain.handle('agent:exportTrace', (_e, path: string, output: string) => {
  const roots = guardRoots()
  // Read-only: a session workspace that exists on disk with a real `.autodev/`
  // can be exported even when it was never registered. It is not added to the
  // allow-list. The zip must be a save-dialog path in that case, so the read
  // cannot be redirected into some other root the renderer can open.
  const registered = validateOpenPath(path, roots, safeRealpath)
  let src = registered
  if (!src.ok) {
    const wsDir = autodevWorkspaceDir(path, safeRealpath)
    if (wsDir) src = { ok: true, path: wsDir }
  }
  if (!src.ok) { logIpcRefusal('agent:exportTrace', src.error); return { error: src.error } }
  const out = validateOutputPath(output, registered.ok ? roots : [], [...grantedOutputs], safeRealpath)
  if (!out.ok) { logIpcRefusal('agent:exportTrace', out.error); return { error: out.error } }
  return manager.exportTrace(src.path, out.path)
})
ipcMain.handle('cli:check', () => { const p = resolveCliJs(); return { found: !!p, path: p } })
// Electron 43+ opens every dialog without a `defaultPath` in Downloads and no longer
// reopens where the user last was, so remember that folder ourselves.
let lastPickedDir: string | null = null
const pickerStart = (): string => (lastPickedDir && existsSync(lastPickedDir) ? lastPickedDir : homedir())
ipcMain.handle('dialog:pickFolder', async () => {
  const r = await dialog.showOpenDialog(mainWindow!, { defaultPath: pickerStart(), properties: ['openDirectory', 'createDirectory'] })
  if (r.canceled || !r.filePaths[0]) return null
  lastPickedDir = dirname(r.filePaths[0])
  pinPickedDir(r.filePaths[0])
  return r.filePaths[0]
})
ipcMain.handle('dialog:saveFile', async (_e, defaultName: string) => {
  const r = await dialog.showSaveDialog(mainWindow!, { defaultPath: defaultName, filters: [{ name: 'ZIP', extensions: ['zip'] }] })
  if (r.canceled || !r.filePath) return null
  grantedOutputs.add(r.filePath)
  return r.filePath
})
ipcMain.handle('dialog:pickFile', async (_e, filters?: { name: string; extensions: string[] }[]) => {
  const r = await dialog.showOpenDialog(mainWindow!, { defaultPath: pickerStart(), properties: ['openFile'], filters })
  if (r.canceled || !r.filePaths[0]) return null
  lastPickedDir = dirname(r.filePaths[0])
  return r.filePaths[0]
})
ipcMain.handle('shell:openPath', (_e, p: string) => {
  const check = validateOpenPath(p, guardRoots(), safeRealpath)
  if (!check.ok) {
    logIpcRefusal('shell:openPath', check.error)
    return check.error
  }
  // Workspaces hold agent-written files, and openPath on a file runs its default
  // handler (an .exe/.bat/.desktop/.app executes). The UI opens folders and
  // TODO.md; a file must be a plain document.
  let isFile = false
  try { isFile = statSync(check.path).isFile() } catch { /* missing: openPath reports it */ }
  if (isFile && !/\.(md|markdown|txt|log|json|jsonl)$/i.test(check.path)) {
    logIpcRefusal('shell:openPath', 'Refusing to open a file that is not a document.')
    return 'Refusing to open a file that is not a document.'
  }
  return shell.openPath(check.path)
})
// Settings → Storage & logs: where the app's diagnostic log lives, and open it.
ipcMain.handle('app:logsInfo', () => {
  const info = fileLogInfo()
  return { dir: info?.dir ?? logsDir(), file: info?.file ?? null }
})
ipcMain.handle('app:openLogsFolder', async (): Promise<{ ok: true } | { error: string }> => {
  const dir = fileLogInfo()?.dir ?? logsDir()
  try { mkdirSync(dir, { recursive: true }) } catch { /* openPath reports it */ }
  const err = await shell.openPath(dir)
  return err ? { error: err } : { ok: true }
})
// Settings → Free up space. Measures AutoDev temp folders + the updater cache,
// and (on confirm, from the renderer) deletes the stale ones. The bundled CLI's
// `autodev cleanup` is called only when that command exists.
ipcMain.handle('app:tempSpace', async () => {
  try { return await measureForSettings() }
  catch (e) { return { error: String((e as Error)?.message ?? e) } }
})
// One cleanup at a time: a second request (double click, two windows) joins the first.
let tempCleanupRun: Promise<unknown> | null = null
ipcMain.handle('app:tempCleanup', () => {
  tempCleanupRun ??= cleanupForSettings({
    runCli: (args) => manager.runCli(args, undefined, args[0] === 'cleanup' && args.length === 1 ? 60_000 : 20_000)
  }).catch((e) => ({ error: String((e as Error)?.message ?? e) }))
    .finally(() => { tempCleanupRun = null })
  return tempCleanupRun
})
ipcMain.handle('shell:openExternal', (_e, url: string) => openExternalSafe(url))
// --- Sessions (capture: cross-provider discover + claude live attach) ------
ipcMain.handle('sessions:discover', (_e, force?: boolean) => sessions.discover(force === true))
ipcMain.handle('sessions:backlog', (_e, opts: { file?: string; provider?: string; id?: string; cwd?: string }) => sessions.backlog(opts))
// The conversation the user is having in a folder — the "your session" tab of a
// character run by the user's own session. Read-only; starts nothing.
ipcMain.handle('sessions:forFolder', (_e, opts: { cwd: string; provider?: string; currentId?: string }) =>
  sessions.forFolder({ cwd: String(opts?.cwd ?? ''), provider: opts?.provider, currentId: opts?.currentId }))
ipcMain.handle('sessions:message', (_e, file: string, id: string) => sessions.fullMessage(String(file ?? ''), String(id ?? '')))
ipcMain.handle('sessions:open', (_e, file: string) => { sessions.open(file); return true })
ipcMain.handle('sessions:close', (_e, file: string) => { sessions.close(file); return true })
// --- Interactive PTY panes (spawn: run `claude` in a chosen folder) --------
ipcMain.handle('pty:spawn', (_e, id: string, opts: { cwd: string; command?: string; cols?: number; rows?: number; keepShell?: boolean; launch?: DirectPtyLaunch; gen?: number }) => {
  // An Operate PTY's cwd is remembered so its exit de-registers the tracked office
  // character (Change 1). Operate ids are `op-<officeSlug>-<agentId>[#gen]`.
  // Validate before spawn: a rejected command must never reach a shell. pty:write
  // stays open — keystrokes into a terminal the user already started.
  const launchFile = opts && typeof opts === 'object' ? opts.launch?.file : undefined
  const check = validatePtySpawn(id, opts, {
    roots: guardRoots(),
    nodeBins: ptyNodeBins(launchFile),
    cliJs: resolveCliJs(),
    realpath: safeRealpath
  })
  if (!check.ok) {
    logIpcRefusal('pty:spawn', check.error)
    return { error: check.error }
  }
  // Spawn in the canonical directory. The original string can be
  // `<root>/symlink/..`, which path.resolve calls `<root>` while chdir follows
  // the link out of the root. A whitespace launch.file is not a binary — drop
  // it so the spawner's truthy check cannot exec that string.
  const launch = opts.launch
  const safeOpts = launch && typeof launch.file === 'string' && launch.file.trim()
    ? { ...opts, cwd: check.cwd, launch: { ...launch, file: launch.file.trim() } }
    : { ...opts, cwd: check.cwd, launch: undefined }
  const r = operatePtys.spawn(id, safeOpts)
  if (!('error' in r)) rememberLeaderPty(id, safeOpts)
  return r
})
ipcMain.handle('pty:write', (_e, id: string, data: string) => { ptys.write(id, data); return true })
ipcMain.handle('pty:resize', (_e, id: string, cols: number, rows: number) => { ptys.resize(id, cols, rows); return true })
ipcMain.handle('pty:kill', (_e, id: string) => { reapLeaderOnUserStop(id); ptys.kill(id); ownSessionEnded(id); return true })
// --- Remote pixel-office: connect + list + operate agents -------------------
// After a fresh login / token re-verify, immediately refresh office presence so
// the Agents list reflects online characters without waiting for the 8s poll.
ipcMain.handle('office:oauth', async (_e, baseUrl: string, via?: unknown) => {
  // One-click connect: system browser, PKCE, personal API token (pat_…).
  // `via` is optional google|github. The flow allow-lists it; anything else errors.
  if (office.hasPendingPurge()) {
    if (moveInFlight || officeOpsInFlight > 0) return { error: 'Finishing the previous sign-out — wait for the workspace folder change to finish, then sign in again.' }
    try { office.stripDeferredKeys() } catch { /* best effort */ }
  }
  const grant = await runDesktopOAuth({
    issuer: String(baseUrl ?? ''),
    scope: 'account',
    deviceName: sanitizeDeviceName(hostname()),
    openBrowser: (url) => openAuthorizeUrl(url),
    ...(via !== undefined && via !== null ? { via } : {})
  })
  if ('error' in grant) return grant
  if (grant.scope !== 'account') return { error: 'The office did not return an account connection.' }
  const r = await office.adoptAccountToken(grant)
  if ((r as { ok?: boolean }).ok) { startOfficePolling(); void refreshOfficePresence() }
  return r
})
ipcMain.handle('oauth:cancel', () => ({ ok: cancelDesktopOAuth() }))
// Which social buttons the sign-in card may show. Public, unauthenticated, and
// null on any failure so a down server still offers browser sign-in.
ipcMain.handle('office:authProviders', (_e, baseUrl: unknown, fresh?: unknown) => (
  fetchAuthProviders(String(baseUrl ?? ''), { fresh: fresh === true })
))
// Email → single sign-on, before the password form. Public, no cookies.
// A failure is `failed: true` so the form keeps email and password.
ipcMain.handle('office:ssoDiscover', (_e, baseUrl: unknown, email: unknown) => (
  fetchSsoDiscovery(String(baseUrl ?? ''), String(email ?? ''))
))
ipcMain.handle('syntheticmem:oauth', async (_e, issuer?: string, agentPath?: string) => {
  // The bearer is wired here. The renderer only learns whether it worked and the
  // memory agent's name — never the token.
  return connectSyntheticMem({
    issuer: String(issuer ?? 'https://syntheticmem.com'),
    agentPath: String(agentPath ?? ''),
    deviceName: sanitizeDeviceName(hostname()),
    openBrowser: (url) => openAuthorizeUrl(url),
    mcpApply: (opts) => manager.mcpApply(opts),
    mcpCatalog: () => manager.mcpCatalog()
  })
})
ipcMain.handle('syntheticmem:remove', async (_e, agentPath?: string) => {
  return removeSyntheticMem(String(agentPath ?? ''), (opts) => manager.mcpApply(opts))
})
ipcMain.handle('office:login', async (_e, baseUrl: string, email: string, password: string) => {
  // A previous sign-out still owes clean-up: the OLD account's keys must be gone
  // before this login provisions anything (folder purge skipped — the user is back).
  if (office.hasPendingPurge()) {
    if (moveInFlight || officeOpsInFlight > 0) return { error: 'Finishing the previous sign-out — wait for the workspace folder change to finish, then sign in again.' }
    try { office.stripDeferredKeys() } catch { /* best effort */ }
  }
  const r = await office.login(baseUrl, email, password)
  if ((r as { ok?: boolean }).ok) { startOfficePolling(); void refreshOfficePresence() }
  return r
})
ipcMain.handle('office:autoConnect', async () => {
  const ok = await office.autoConnect()
  if (ok) { startOfficePolling(); void refreshOfficePresence() }
  return ok
})
ipcMain.handle('office:status', () => office.status())
ipcMain.handle('office:ping', (_e, baseUrl: string) => office.ping(baseUrl))
// --- App preferences (non-secret; userData/app-settings.json) ---------------
// Read live by office.status(), so a changed base takes effect on the NEXT
// connect from any login form without a process restart.
ipcMain.handle('settings:get', () => appSettings.getSettings())
ipcMain.handle('settings:set', (_e, patch: { officeBaseUrl?: string; defaultModels?: Record<string, string>; defaultProvider?: string; defaultMcp?: appSettings.DefaultMcpEntry[]; advancedMode?: boolean; theme?: 'system' | 'dark' | 'light'; skin?: 'classic' | 'modern'; cozempicAutoInit?: boolean; desktopNotifications?: boolean; shellIntegration?: boolean; resetSessionEveryNTurns?: number; alwaysOpenSessions?: boolean; skillSyncByDefault?: boolean; mcpSyncByDefault?: boolean; grokTraceUpload?: boolean; claudeTelemetry?: boolean; opencodeTelemetry?: boolean; lastOffice?: string }) => appSettings.updateSettings(patch ?? {}))
// --- Windows shell integration ("Open as AutoDev agent" right-click) ---------
// Status the Settings toggle / tray checkbox reflect on load: whether the entries
// are registered AND whether this build can register them (Windows + packaged).
ipcMain.handle('shell:integrationStatus', () => shellIntegrationStatus())
// Toggle the integration: ON installs the HKCU context-menu entries, OFF removes
// them. The persisted preference is kept CONSISTENT with the registry (both driven
// here), and the change is broadcast so the tray checkbox and Settings toggle stay
// in sync wherever the toggle was flipped.
ipcMain.handle('shell:integrationSet', (_e, on: boolean) => {
  const r = on ? installShellIntegration() : uninstallShellIntegration()
  appSettings.setShellIntegration(!!on)
  refreshTray()
  broadcast('shell:integrationChanged', { installed: r.installed, on: !!on })
  return r
})
// The renderer pulls a folder passed via `--open-folder` on cold start (before its
// IPC listener existed). Returns the pending path once and clears it; also marks
// the renderer ready so later (warm) deliveries broadcast `app:openFolder` live.
ipcMain.handle('app:consumeOpenFolder', () => {
  rendererReady = true
  const p = pendingOpenFolder
  pendingOpenFolder = null
  return p
})
// Sign-out ALWAYS drops the token/jar and strips office keys right away. While a
// workspace move/recovery (or an office op) is running, the keys inside workspace
// roots and the folder purge are deferred until it ends (runPendingLogoutPurge).
/** Sign-out leftovers the user must handle (an office key in a TRACKED file AutoDev
 *  won't edit, an unreadable config): a desktop notification so a deferred purge
 *  can't drop them silently. Returns them for the sign-out result too. */
function reportSignOutNotes(): string[] {
  const notes = office.takeSignOutNotes()
  if (notes.length) {
    try { new Notification({ title: 'AutoDev: finish signing out by hand', body: notes.join('\n').slice(0, 900) }).show() } catch { /* no notification support */ }
  }
  return notes
}
ipcMain.handle('office:logout', async () => {
  ownSessionReporter.stop()
  hostedOffices.clear() // signed out → this app hosts nothing any more
  // Revoke the personal token while we still hold it. A cookie session has nothing
  // to revoke. Failure does not keep the local sign-in — the user asked to leave.
  let revokeError: string | null = null
  try { revokeError = await office.revokePersonalToken() } catch (e) { revokeError = String((e as Error)?.message ?? e) }
  const revokeNote = revokeError ? `Signed out here, but the server did not revoke the personal token: ${revokeError}` : ''
  try {
    if (moveInFlight || officeOpsInFlight > 0) {
      const roots = ws.cleanupWorkspaceRoots()
      // Persists the owed purge (userData/logout-pending.json) — it runs when the
      // move / office ops end, or after startup recovery if the app quits first.
      office.logout({ deferDir: (d) => roots.some((r) => ws.isSameOrInside(d, r)), purge: false })
      return revokeNote ? { ok: true as const, deferred: true as const, notes: [revokeNote] } : { ok: true as const, deferred: true as const }
    }
    office.logout()
    clearDiskUsageCache()
    const notes = reportSignOutNotes()
    if (revokeNote) notes.unshift(revokeNote)
    return notes.length ? { ok: true as const, notes } : true
  } catch (e) { return { error: `Signed out, but cleaning up local office keys failed — ${String((e as Error)?.message ?? e)}` } }
})
ipcMain.handle('office:agents', (_e, fresh?: boolean) => office.agentsForRenderer(fresh === true))
ipcMain.handle('office:sprites', (_e, indices: unknown[]) => office.sprites(indices))
// Persist a debounced sign-in cookie rotation before the process exits.
app.on('before-quit', () => office.flushToken())
app.on('will-quit', () => office.flushToken())
// Open the character's working folder in the OS file manager. Resolves the SAME
// scratch dir the office loop/operate uses (<workspace root>/<slug>/<agentSlug>
// via resolveOperateCwd → workspaceRoot.resolveAgentDir) so "Open folder" always lands on the character's real cwd.
// The folder may not exist yet (never spawned/operated) — create it (1-click default,
// matching how operate/spawn materialize it on demand) so the reveal never dead-ends.
ipcMain.handle('office:openFolder', officeOp(async (_e: unknown, officeSlug: string, agentSlug: string, agentId: string) => {
  const want = office.resolveOperateCwd(officeSlug, agentSlug, agentId)
  if (!want) return { error: 'Invalid office or character identifier.' }
  // A character attached to the user's own folder: open it as-is, never create it.
  if (cf.characterFolderFor(officeSlug, agentId, agentSlug)) {
    if (!existsSync(want)) return { error: `${want} doesn’t exist any more — choose another folder in the character’s settings.` }
    const err = await shell.openPath(want)
    return err ? { error: err } : { ok: true as const, dir: want, created: false }
  }
  try {
    const created = !existsSync(want)
    // Create through the ONE office-creation path (office marker; refuses an
    // unavailable custom root instead of silently creating it on the system disk).
    const made = created ? ws.ensureAgentDir(officeSlug, agentSlug || agentId) : { ok: true as const, dir: want }
    if (!('ok' in made)) return { error: made.error }
    const dir = made.dir
    // shell.openPath resolves to '' on success or a non-empty error string.
    const err = await shell.openPath(dir)
    if (err) return { error: err }
    return { ok: true as const, dir, created }
  } catch (e) { return { error: String((e as Error)?.message ?? e) } }
}))
ipcMain.handle('office:operate', officeOp(async (_e: unknown, officeSlug: string, agentId: string, agentSlug: string, provider?: string, name?: string, separate?: boolean) => {
  // Run by the user's own session → never a second agent in that folder.
  const refused = cf.sessionOperateRefusal(officeSlug, agentId, agentSlug, name)
  if (refused) return { error: refused }
  // The Operate PTY and a loop share one folder and one harness lock. Every
  // operate() check (not authed, bind, Node, LOOP_WOULD_JOIN, …) runs FIRST.
  // Only when those pass do we stop the old loop and wait for the lock. A
  // failed check leaves a loop this app did not start (a terminal `autodev
  // office`) running. If the stop itself throws after a loop was signaled,
  // the error comes back with Restart previous so the folder is not left empty.
  const cwd = office.resolveOperateCwd(officeSlug, agentSlug, agentId)
  const effective = resolveOperateProvider(provider, appSettings.getDefaultProvider()) || undefined
  // Leader vs tree-kill is the loop that is running now. operate() rewrites the
  // folder's provider before the lock is released; reading it again after that
  // would follow the session that has not started.
  const leaderAtStop = cwd ? manager.leaderModeFor(cwd) : false
  let stoppedPath: string | null = null
  try {
    const r = await handoffOperate({
      path: cwd,
      loopRunning: !!(cwd && manager.isRunning(cwd)),
      alreadyOperating: !!(cwd && manager.isOperating(cwd)),
      provider: effective,
      prepare: () => office.operate(officeSlug, agentId, agentSlug, provider ?? '', { separate: separate === true, conversationInUse, loopWouldJoin }),
      releaseLock: async () => {
        if (!cwd || manager.isOperating(cwd)) return false
        try {
          const stopped = await manager.releaseLockForOperate(cwd, leaderAtStop)
          if (stopped) stoppedPath = cwd
          return stopped
        } catch (e) {
          // The loop may already have been signaled. Remember the folder so
          // the catch below can offer Restart previous.
          stoppedPath = cwd
          throw e
        }
      }
    })
    if ('error' in r) return r
    // Register the operating character as a tracked Agents-tab row (Change 1) so it
    // shows in the fleet while its Operate PTY runs. De-registered on PTY exit (see
    // the ptys 'exit' handler). Idempotent by scratch dir — re-operating never dupes.
    if (r.cwd) {
      try {
        manager.registerOperate(r.cwd, {
          name: name || agentSlug || agentId,
          // The EFFECTIVE runner (character's own, else the default runner) so the
          // Agents-tab row shows what actually launched.
          provider: effective,
          officeSlug,
          officeAgentSlug: agentSlug || agentId,
          officeAgentId: agentId
        })
      } catch { /* tracking is best-effort — never fail the operate launch */ }
    }
    return r
  } catch (e) {
    const message = String((e as Error)?.message ?? e)
    if (stoppedPath) return { error: message, restartPrevious: { path: stoppedPath, ...(effective ? { provider: effective } : {}) } }
    return { error: message }
  }
}))
// "Connect" on a character run by the user's own session while none is running: carry on
// its folder's last conversation in an interactive terminal here. Explicit click only —
// Connect all / Spawn office / the hosted auto-start never come here. Nothing is
// written into the folder; see ownSessionStart.ts for the checks.
ipcMain.handle('office:connectOwnSession', officeOp(async (_e: unknown, officeSlug: string, agentId: string, agentSlug: string, provider?: string, name?: string, evenIfRecent?: boolean) => {
  const e = cf.characterFolderFor(officeSlug, agentId, agentSlug)
  if (!e || !cf.isSessionOperated(e)) return { error: 'This character isn’t set up to run in your own session.' }
  if (!existsSync(e.path)) return { error: `${e.path} doesn’t exist any more. Choose another folder in the character’s settings.` }
  const r = await ownSessionStarter.start(e.path, provider, { evenIfRecent: evenIfRecent === true })
  if ('ok' in r) operatePtys.announce(r.cwd, { name: name || e.name || agentSlug || agentId, provider: r.provider, officeSlug, officeAgentSlug: agentSlug || agentId, officeAgentId: agentId })
  else if ('readOnly' in r) ownSessions.invalidate() // the card catches up with what was just found
  return r
}))
// Spawn an ENTIRE office as TRACKED autodev-cli LOOPS (not interactive PTYs).
// pixelOffice.spawnOffice does the office-side prep (BLOCK-IF-ANY-ONLINE, scratch
// dir + presence/MCP bind + provider) and returns the prepared workspaces; here we
// register each with AgentManager and start its loop, so they appear in the sidebar
// grouped under the office, count toward runningCount (Stop all activates), stream
// to `agent:log`, and survive backgrounding. Idempotent: manager.add skips an
// already-tracked path and manager.start no-ops an already-running loop.
ipcMain.handle('office:spawnOffice', officeOp(async (_e: unknown, officeSlug: string, overrides?: Array<{ agentId: string; provider?: string }>, opts?: { wholeOfficeOffline?: boolean }) => {
  const prep = await office.spawnOffice(officeSlug, overrides, { wholeOfficeOffline: opts?.wholeOfficeOffline === true })
  if ('error' in prep) return prep
  // MUTUAL EXCLUSION (reverse of office:operate): a character currently being
  // OPERATED (an interactive PTY in its scratch dir) gets no tracked loop — two
  // grok/claude processes in one dir fight over the single office connection +
  // provider session. startPreparedLoops skips it; the active Operate wins.
  const { refused } = await startPreparedLoops(prep.agents)
  // This app now HOSTS the office: characters the leader adds from here on start
  // automatically, removed ones stop (reconcileHostedOffices). The roster as of
  // this spawn is the baseline — those characters are never auto-started.
  hostOffice(officeSlug, prep.rosterIds)
  // Reflect the freshly-online characters without waiting for the 8s poll.
  void refreshOfficePresence()
  const notStarted = prep.agents.filter((a) => refused.includes(a.path)).map((a) => ({ agentId: a.agentId, name: a.name, reason: LOOP_WOULD_JOIN, refused: true as const }))
  return { ok: true as const, agents: prep.agents.filter((a) => !refused.includes(a.path)), skipped: [...(prep.skipped ?? []), ...notStarted] }
}))
// Stop an entire office: STOP every tracked agent bound to that office (its
// workspaces all live under the office scratch root) WITHOUT deleting anything.
// Stop must be non-destructive — the scratch dirs (and their work/session) are
// preserved so the office can be re-spawned/resumed. Destructive cleanup lives in
// `office:removeOffice`. Loops → manager.stop (kills the loop + marks stay-stopped
// so the `autodev office` supervisor won't respawn it, folder KEPT); operate
// characters → kill the Operate PTY (removeFolder hard-refuses operate paths, and
// stop must catch characters operated AFTER the initial spawn, else "Stop office
// didn't stop all").
ipcMain.handle('office:stopOffice', async (_e, officeSlug: string) => {
  const root = office.officeLoopRoot(officeSlug)
  if (!root) return { error: 'Invalid office identifier.' }
  unhostOffice(officeSlug) // first, so an in-flight reconcile won't start anything after this
  const paths = officeTrackedPaths(officeSlug, root)
  for (const p of paths) {
    if (manager.isOperating(p)) {
      let killed = false
      for (const [id, cwd] of operatePtyCwd) if (sameFolderPath(cwd, p)) {
        const pid = ptys.pidOf(id)
        ptys.kill(id); killed = true
        killTree(pid)
      }
      if (!killed) manager.endOperate(p)
      else endOperateMatching(p)
    } else {
      manager.stop(p)
    }
  }
  void refreshOfficePresence()
  return { ok: true as const, stopped: paths.length }
})
// Remove an entire office locally: stop THEN delete the scratch dir of every
// tracked workspace bound to the office (the destructive counterpart to
// stopOffice, surfaced as an explicit "Remove office" action). Operate characters
// are stopped via their PTY first (removeFolder refuses operate paths), then their
// scratch dir is deprovisioned; loops go straight through removeFolder (stop +
// delete). Does NOT delete the office itself in the pixel-office backend — only
// the local scratch workspaces this app created under the office's ACTUAL folder
// (officeLoopRoot → workspaceRoot.resolveOfficeDir — sticky across roots).
ipcMain.handle('office:removeOffice', async (_e, officeSlug: string) => {
  if (moveInFlight) return { error: MOVE_BUSY }
  const root = office.officeLoopRoot(officeSlug)
  if (!root) return { error: 'Invalid office identifier.' }
  unhostOffice(officeSlug)
  const paths = officeTrackedPaths(officeSlug, root)
  const attached = cf.attachedForOffice(officeSlug).map((a) => a.entry.path)
  // Operate characters must have their PTY killed + be de-registered FIRST —
  // removeFolder hard-refuses a path while it is still in _operating.
  for (const p of paths) {
    if (!manager.isOperating(p)) continue
    for (const [id, cwd] of operatePtyCwd) if (sameFolderPath(cwd, p)) {
      const pid = ptys.pidOf(id)
      ptys.kill(id)
      killTree(pid)
    }
    manager.endOperate(p)
  }
  // folderRemoval.removeOfficeFolders: a character's OWN folder is only stopped +
  // untracked; the rest goes through the delete ALLOWLIST (AgentManager.removeFolder).
  const res = removeOfficeFolders(paths, attached, {
    ctx: { roots: autodevOwnedRoots(), attached: cf.protectedFolders() },
    untrack: (p) => manager.remove(p),
    rm: () => { /* unused: removeFolder below owns the delete */ }
  }, (p) => manager.removeFolder(p))
  const removed = res.removed
  // Drop the office's "own folder" mappings (and only the office connections WE
  // added there) — the folders themselves are untouched.
  notifyByHand(cf.attachedForOffice(officeSlug).flatMap((a) => wakeOffFirst(a.entry).manual))
  try { for (const e of cf.clearOfficeFolders(officeSlug)) releaseOfficeConnection(e.path, e) } catch { /* best effort */ }
  // Nothing but the office marker left → remove the office folder too, so it no
  // longer counts as "On this machine".
  ws.removeOfficeDirIfEmpty(root)
  clearDiskUsageCache()
  void refreshOfficePresence()
  return { ok: true as const, removed }
})
// Per-account provider key usage/limits (Claude sub 5h+weekly, OpenRouter credit,
// Copilot) read from the connected office's deployer credential vault. Fails soft
// to [] so the UI degrades rather than crashes.
ipcMain.handle('office:keyUsage', () => office.keyUsage())
ipcMain.handle('office:steer', (_e, agentId: string, text: string) => office.steer(agentId, text))
// One-click PERMANENT SyntheticMem memory: the office mints a permanent agent key
// (authenticated with the character's own office api_key). Returns { key, mcpUrl }
// on success, { disabled:true } when SyntheticMem is off on that server (caller
// falls back to the 24h demo key), or { error }. The minted key is never logged.
ipcMain.handle('office:syntheticMemProvision', (_e, officeSlug: string, agentId: string) => office.syntheticMemProvision(officeSlug, agentId))
ipcMain.handle('office:messages', (_e, officeSlug: string, agentRef: string) => office.messages(officeSlug, agentRef))
ipcMain.handle('office:agentEvents', (_e, officeSlug: string, agentRef: string, limit?: number, before?: number) => office.agentEvents(officeSlug, agentRef, limit, before))
ipcMain.handle('office:events', (_e, officeSlug: string, limit?: number, before?: number) => office.officeEvents(officeSlug, limit, before))
// The shared LIVE events poll (office-wide or one character): only rows new since the
// caller's previous response cross IPC (see PixelOfficeClient.eventsFeed).
ipcMain.handle('office:roomFeed', (_e, officeSlug: string, after?: string | null, token?: string | null) => office.roomFeed(officeSlug, after ?? null, token ?? null))
ipcMain.handle('office:eventsFeed', (_e, officeSlug: string, agentRef: string, limit?: number, token?: string | null) => office.eventsFeed(officeSlug, agentRef, limit, token))
// Ensure a character's Operate/loop scratch workspace exists (+ its office-MCP key)
// and return its path — the per-character MCP editor scopes to this dir so its
// changes land in the SAME .mcp.json the loop/operate launch uses. No launch.
ipcMain.handle('office:ensureWorkspace', officeOp((_e: unknown, officeSlug: string, agentId: string, agentSlug: string, provider?: string) =>
  office.ensureWorkspace(officeSlug, agentId, agentSlug, provider)))
// Remote/ephemeral characters on their own cloud VM (the office creates character + VM).
ipcMain.handle('office:cloudTeammateOptions', (_e, officeSlug: string) => office.cloudTeammateOptions(String(officeSlug ?? '')))
ipcMain.handle('office:cloudAgents', () => office.cloudAgents())
ipcMain.handle('office:setCloudAgents', (_e, body: CloudAgentsPrefs) => office.setCloudAgents(body))
ipcMain.handle('office:createCloudTeammate', (_e, officeSlug: string, body: CloudPayload) => office.createCloudTeammate(String(officeSlug ?? ''), body))
ipcMain.handle('office:createCharacter', (_e, officeId: number, name: string, opts?: { avatarIndex?: number; color?: string; emoji?: string; folder?: string }) => office.createCharacter(officeId, name, opts))
ipcMain.handle('office:offices', () => office.offices())
ipcMain.handle('office:setupUrl', (_e, officeSlug: string, agentId: string) => office.setupUrl(officeSlug, agentId))
ipcMain.handle('office:connectSession', async (_e, officeSlug: string, officeId: number, cwd: string, sessionId: string, name: string, wake?: boolean) => {
  // The session's folder is attached (a root). Same confirm as a typed folder,
  // after the same folder rules connectSession applies (no dialog for a refusal).
  const v = ws.validateAttachFolder(String(cwd ?? ''), { knownRoots: [...ws.allConfiguredRoots(), join(homedir(), '.autodev', 'offices')] })
  if (!v.ok) return { error: v.hint ? `${v.error} ${v.hint}` : v.error }
  const gate = await confirmAgentFolder(v.path)
  if (!gate.ok) return { error: gate.error }
  return office.connectSession(officeSlug, officeId, cwd, sessionId, name, typeof wake === 'boolean' ? wake : undefined)
})
// A folder the user typed (Make app's team folder): one native confirm in main,
// so the per-agent sub-folders under it do not each ask again.
ipcMain.handle('dialog:confirmFolder', async (_e, path: string) => {
  const gate = await confirmAgentFolder(String(path ?? ''))
  return gate.ok ? { ok: true as const, path: gate.path } : { error: gate.error }
})
ipcMain.handle('office:createOffice', async (_e, name: string, description: string, withLeader?: boolean) => {
  const r = await office.createOffice(name, description, typeof withLeader === 'boolean' ? withLeader : undefined)
  // Made on this computer: give it its folder now, so it is listed under "On this
  // machine" before anything runs in it. Never fails the create.
  if ('ok' in r) { try { ws.ensureOfficeDir(r.office.slug) } catch { /* best effort */ } }
  return r
})
ipcMain.handle('office:templates', () => office.officeTemplates())
ipcMain.handle('office:generateTeam', (_e, officeId: number, prompt: string, count: number, opts?: { templateId?: string; adjustments?: string; withLeader?: boolean }) => office.generateTeam(officeId, prompt, count, opts))
// Make sure an office has a team leader (keeps an existing one; picks or adds a Lead).
ipcMain.handle('office:ensureLeader', (_e, officeSlug: string) => office.ensureOfficeLeader(String(officeSlug ?? '')))
// Make a character the team leader, or clear it (agentId null). Running loops are
// not restarted (the server tells the old and new leader). On success, refresh
// presence so the ★ on local agents follows at once.
ipcMain.handle('office:setLeader', setLeaderIpcHandler({
  setOfficeLeader: (slug, id) => office.setOfficeLeader(slug, id),
  refreshPresence: () => { void refreshOfficePresence(0) }
}))
ipcMain.handle('office:writeSharedMcp', (_e, folder: string, officeSlug: string, agents: Array<{ id?: string; slug?: string; name?: string }>, fileBrowser?: boolean) => office.writeSharedMcp(folder, officeSlug, agents, !!fileBrowser))
// Bind an existing workspace to an office character (presence + office-MCP).
ipcMain.handle('office:bindWorkspace', (_e, cwd: string, officeSlug: string, want: { id?: string; slug?: string; name?: string }, fileBrowser?: boolean) => office.bindWorkspaceToOffice(cwd, officeSlug, want, !!fileBrowser))
// Delete an office character (agent row) from the pixel office.
ipcMain.handle('office:deleteAgent', async (_e, officeSlug: string, agentId: string) => {
  const r = await office.deleteOfficeAgent(officeSlug, agentId)
  if ((r as { ok?: boolean })?.ok) {
    // A deleted character attached to the user's folder: stop + untrack its loop
    // there and drop the mapping. The folder itself is never touched.
    try {
      const own = cf.characterFolderFor(officeSlug, agentId, undefined)
      if (own) forgetCharacter(own.path, characterForgetDeps(officeSlug, agentId))
    } catch { /* best effort */ }
  }
  return r
})
// Update an office character's owner-editable settings (provider / model / name /
// file-browser). Persists to the office DB via PATCH /api/agents/{id}; the badge
// updates on the next presence poll and the next spawn/operate uses the new engine.
ipcMain.handle('office:updateCharacter', (_e, agentId: string, patch: { provider?: string; model?: string; name?: string; fileBrowserEnabled?: boolean }) => office.updateCharacter(agentId, patch))

// --- A character's folder: "Work in an existing folder" -----------------------
// See characterFolders.ts (the map shared with the CLI) + runningAgents.ts.

/** Tracked workspaces that belong to an office: under its folder, or a folder one
 *  of its characters is attached to. */
function officeTrackedPaths(officeSlug: string, root: string | null): string[] {
  const attached = cf.attachedForOffice(officeSlug).map((a) => a.entry.path)
  return manager.list()
    .map((s) => s.path)
    .filter((p) => (root !== null && ws.isSameOrInside(p, root)) || attached.some((a) => ws.samePath(a, p)))
}

/** The attachment that makes `path` session-operated (no AutoDev loop), if any. */
function sessionOperatedAt(path: string): cf.AttachedRef | null {
  if (!path || !isAbsolute(String(path))) return null
  const all = cf.listAttached().filter((a) => cf.isSessionOperated(a.entry))
  if (!all.length) return null
  const here = all.find((a) => ws.samePath(a.entry.path, path))
  if (here) return here
  // The character's PREVIOUS folder can still be tracked: starting a loop there would
  // put a second agent on the same character, and a task left there is never read.
  const ids = readLoopIdentity(path).ids.map((x) => x.toLowerCase())
  return ids.length
    ? all.find((a) => [a.agentId, a.entry.slug ?? ''].some((x) => x && ids.includes(x.toLowerCase()))) ?? null
    : null
}

/** Detach a character from its own folder: drop the mapping and remove ONLY the
 *  office connection AutoDev added there (a pre-existing one stays). The folder
 *  itself is never touched. Returns the dropped entry. */
function detachCharacterFolder(officeSlug: string, agentId: string): { entry: cf.CharacterFolderEntry; manual: string[] } | null {
  try {
    const there = cf.characterFolderFor(officeSlug, agentId, undefined)
    const wake = there ? wakeOffFirst(there) : { manual: [] }
    const gone = cf.clearCharacterFolder(officeSlug, agentId)
    if (!gone) return null
    const r = releaseOfficeConnection(gone.path, gone)
    return { entry: gone, manual: [...wake.manual, ...r.manual, ...r.errors] }
  } catch { return null }
}

/** A character leaves its folder: office messages may no longer start work there. Done
 *  BEFORE its folder is forgotten. What can't be turned off stays on record (sessionWake
 *  wake.json) and is tried again at every start; the user is told. */
function wakeOffFirst(e: cf.CharacterFolderEntry): { manual: string[]; wakeOff: boolean } {
  try { return { manual: [], wakeOff: turnOff(e.path, e) } } catch (x) {
    return { manual: [`Office messages may still start work in your session in ${e.path}, because it couldn’t be turned off: ${String((x as Error)?.message ?? x)} AutoDev tries again when it starts.`], wakeOff: false }
  }
}

/** Where no window shows the result (office removed, character deleted or gone from the
 *  roster), say it in a notification: "still on" must never go unsaid. */
function notifyByHand(notes: string[]): void {
  if (!notes.length) return
  try { new Notification({ title: 'AutoDev: something to finish by hand', body: notes.join('\n').slice(0, 900) }).show() } catch { /* no notification support */ }
}

/** forgetCharacter's app wiring (deleted / roster-removed attached character). */
function characterForgetDeps(officeSlug: string, agentId: string): Parameters<typeof forgetCharacter>[1] {
  return {
    tracked: (p) => manager.list().some((x) => ws.samePath(x.path, p)),
    operating: (p) => manager.isOperating(p),
    untrack: (p) => manager.remove(p),
    detach: () => { notifyByHand(detachCharacterFolder(officeSlug, agentId)?.manual ?? []) }
  }
}

/** Roots whose contents are AutoDev's own character folders (+ the CLI default). */
function autodevOwnedRoots(): string[] {
  return [...ws.allConfiguredRoots(), join(homedir(), '.autodev', 'offices')]
}

/** Who already works in `dir` via AutoDev (another character), if anyone. */
function attachedLabel(dir: string, except?: { officeSlug: string; agentId: string }): string | null {
  const own = cf.attachedOwnerOf(dir)
  if (!own) return null
  if (except && own.officeSlug === except.officeSlug.toLowerCase() && own.agentId === except.agentId) return null
  return own.entry.name || own.entry.slug || 'another character'
}

ipcMain.handle('agents:detectRunning', async () => {
  const roots = autodevOwnedRoots()
  let list: RunningAgent[] = []
  try {
    list = await detectRunningAgents({ isExcludedCwd: (c) => roots.some((r) => ws.isSameOrInside(c, r)) })
  } catch (e) { return { error: String((e as Error)?.message ?? e) } }
  const ctx = { home: homedir(), sensitive: ws.sensitiveDirs(), knownRoots: roots }
  return {
    ok: true as const,
    agents: list.map((a) => ({
      ...a,
      blocked: ws.attachFolderReason(a.cwd, ctx)?.error ?? null,
      usedBy: attachedLabel(a.cwd)
    }))
  }
})

ipcMain.handle('characterFolder:pick', async (_e, start?: string) => {
  const from = typeof start === 'string' && isAbsolute(start) ? start : homedir()
  const r = await dialog.showOpenDialog(mainWindow!, {
    title: 'Choose the folder this character works in',
    defaultPath: (await ws.nearestExistingAncestorAsync(from)) ?? homedir(),
    properties: ['openDirectory', 'createDirectory']
  })
  if (r.canceled || !r.filePaths[0]) return null
  // Same as dialog:pickFolder: a folder chosen in the native picker is granted,
  // so the attach that follows does not ask again.
  pinPickedDir(r.filePaths[0])
  return r.filePaths[0]
})

// What Agents-tab Remove would do to a folder (the delete allowlist): only a
// folder strictly inside an AutoDev workspace root is deleted; anything else is
// removed from AutoDev and kept on disk.
ipcMain.handle('agents:removalPreview', (_e, path: string) => {
  const p = String(path ?? '')
  if (!p || !isAbsolute(p)) return { deletes: false, reason: 'Not a folder path.' }
  const d = removalDecision(p, { roots: autodevOwnedRoots(), attached: cf.protectedFolders() })
  return d.action === 'delete' ? { deletes: true } : { deletes: false, reason: d.reason }
})

/** Problems the CLI recorded for this folder (`.autodev/warnings.json`), e.g. a
 *  config it refused to rewrite because it couldn't parse it. Plain messages only. */
function readFolderWarnings(dir: string): string[] {
  if (!dir) return []
  try {
    const j = JSON.parse(readFileSync(join(dir, '.autodev', 'warnings.json'), 'utf8')) as { warnings?: Array<{ message?: unknown }> }
    return (Array.isArray(j.warnings) ? j.warnings : []).map((w) => String(w?.message ?? '')).filter(Boolean).slice(0, 10)
  } catch { return [] }
}

/** Plain words for what happened to a character's office connection in its folder. */
function connectionNote(conn: Awaited<ReturnType<typeof office.ensureAttachedOfficeConnection>> | undefined):
  { status: 'existing' | 'added' | 'updated' | 'local-only' | 'error'; server?: string; message: string } | undefined {
  if (!conn) return undefined
  if ('error' in conn) return { status: 'error', message: conn.error }
  switch (conn.status) {
    case 'existing': return { status: 'existing', server: conn.server, message: `Using the existing office connection in this folder.${conn.reason ? ` ${conn.reason}` : ''}` }
    case 'added': return { status: 'added', server: conn.server, message: 'Added an office connection to .mcp.json.' }
    case 'updated': return { status: 'updated', server: conn.server, message: 'Updated AutoDev’s office connection in .mcp.json.' }
    default: return { status: 'local-only', server: conn.server, message: `${conn.reason ?? ''} The character connects through its own settings in .autodev/ instead.`.trim() }
  }
}

/** Read-only check of a folder before attaching (nothing is written).
 *  `privateTracked` = AutoDev's secret/per-machine files git tracks here (saving
 *  is refused until they're untracked, unless the user's session already holds
 *  the key — see `sessionReuse`); `privateVisible` = ones git would still show
 *  even with AutoDev's exclude (refused the same way); `loopTracked` = other tracked files under
 *  .autodev/ (a team's SOUL.md…) that a loop here would update. */
function checkCharacterFolder(path: string, self?: { officeSlug: string; agentId: string }):
  { ok: true; path: string; isGitRepo: boolean; hasAutodev: boolean; mcpTracked: boolean; privateTracked: string[]; privateVisible: string[]; loopTracked: string[] } | { ok: false; error: string; hint?: string } {
  const v = ws.validateAttachFolder(String(path ?? ''), { knownRoots: autodevOwnedRoots() })
  if (!v.ok) return v
  const g = cf.gitRepoOf(v.path)
  if (g.kind === 'unknown') return { ok: false, error: `AutoDev can’t check git for this folder (${g.why}), so it can’t keep the character’s office key out of git.`, hint: 'Make sure git is installed and the repository is readable.' }
  const other = attachedLabel(v.path, self)
  if (other) return { ok: false, error: `${other} already works in that folder.`, hint: 'Two AutoDev characters can’t share one folder — pick another one.' }
  const st = cf.autodevGitStatus(v.path)
  if (st.kind === 'unknown') return { ok: false, error: `AutoDev can’t check git for this folder (${st.why}), so it can’t keep the character’s office key out of git.`, hint: 'Make sure git is installed and the repository is readable.' }
  return {
    ok: true,
    path: v.path,
    isGitRepo: g.kind === 'repo',
    hasAutodev: existsSync(join(v.path, '.autodev')),
    mcpTracked: isTrackedByGit(v.path, '.mcp.json') === true,
    privateTracked: st.kind === 'repo' ? st.privateTracked : [],
    // What a save would still refuse after adding AutoDev's exclude line.
    privateVisible: st.kind === 'repo' ? st.privateVisibleAfterExclude : [],
    loopTracked: st.kind === 'repo' ? st.otherTracked : []
  }
}

/** checkCharacterFolder, then: already bound by `autodev connect` to another character
 *  (key in settings.json, not in the map)? Refused before git exclude, the folder
 *  mapping, or any character is created. This character's own key is not refused. */
async function checkCharacterFolderBound(path: string, self?: { officeSlug: string; agentId: string }): Promise<ReturnType<typeof checkCharacterFolder>> {
  const c = checkCharacterFolder(path, self)
  if (!c.ok) return c
  const bound = await office.boundRefusalFor(c.path, self)
  return bound ? { ok: false, error: bound } : c
}

ipcMain.handle('characterFolder:check', async (_e, path: string, officeSlug?: string, agentId?: string) => {
  const c = await checkCharacterFolderBound(path, officeSlug && agentId ? { officeSlug, agentId } : undefined)
  // Tracked private files only block a LOOP: in session mode an existing .mcp.json
  // entry carrying this character's key means nothing of the key is written here.
  const sessionReuse = c.ok && (c.privateTracked.length > 0 || c.privateVisible.length > 0) && !!officeSlug && !!agentId
    ? !!(await office.keyedSessionEntry(c.path, officeSlug, agentId))
    : false
  // A refused folder (home, AutoDev's own, missing) can still have a stored no.
  // The Sessions bar reads this before it draws the tick, so that no is never shown on.
  const wakePath = c.ok ? c.path : String(path ?? '').trim()
  let wakeRefused = false
  try { if (wakePath) wakeRefused = wakeDecision(wakePath) === 'off' } catch { /* unreadable: turning it on says so */ }
  if (!c.ok) return wakeRefused ? { ...c, wakeRefused: true } : c
  return { ...c, sessionReuse, wakeRefused, bypasses: await sessionBypasses(c.path).catch(() => 'unknown' as const) }
})

/** The one-click fix for a refused folder: `git rm --cached` ONLY AutoDev's
 *  tracked private files there (they stay on disk), then confirm the exclude.
 *  The renderer asks for confirmation first. */
ipcMain.handle('characterFolder:untrackPrivate', (_e, path: string) => {
  const v = ws.validateAttachFolder(String(path ?? ''), { knownRoots: autodevOwnedRoots() })
  if (!v.ok) return { error: v.error }
  return cf.untrackAutodevPrivate(v.path)
})

ipcMain.handle('characterFolder:get', (_e, officeSlug: string, agentSlug: string, agentId: string) => {
  const own = cf.characterFolderFor(officeSlug, agentId, agentSlug)
  const def = ws.resolveAgentDir(officeSlug, agentSlug || agentId)
  const path = own?.path ?? def
  return {
    path: path ?? '',
    attached: !!own,
    defaultPath: def ?? '',
    exists: !!path && existsSync(path),
    gitExclude: own ? own.gitExclude !== false : true,
    isGitRepo: own ? cf.isGitRepo(own.path) : false,
    mode: own?.mode ?? 'loop',
    connectSessions: own ? own.connectSessions !== false : true,
    warnings: readFolderWarnings(path ?? '')
  }
})

/** How the character's own .mcp.json entry there reaches the office, and switching it
 *  (http ↔ autodev mcp-operate) — only ever on the user's explicit choice. */
ipcMain.handle('characterFolder:connection', (_e, officeSlug: string, agentId: string) => office.officeConnection(String(officeSlug), String(agentId)))
/** The plain-http office entry AutoDev added in this character's folder (local files only). */
ipcMain.handle('characterFolder:httpOurs', (_e, officeSlug: string, agentId: string) => office.ourHttpOffer(String(officeSlug ?? ''), String(agentId ?? '')))
/** The user's button: replace that entry with the operator bridge. Never someone else's. */
ipcMain.handle('characterFolder:switchToAutomatic', officeOp((_e: unknown, officeSlug: string, agentId: string) => office.switchToAutomaticDelivery(String(officeSlug), String(agentId))))
const switchingConnection = new Set<string>()
ipcMain.handle('characterFolder:switchConnection', officeOp(async (_e: unknown, officeSlug: string, agentId: string, to: 'operate' | 'http', wake?: boolean) => {
  const k = `${officeSlug}/${agentId}`
  if (switchingConnection.has(k)) return { error: 'Already switching.' }
  switchingConnection.add(k)
  try {
    const r = await office.switchOfficeConnection(String(officeSlug), String(agentId), to === 'http' ? 'http' : 'operate')
    if (!('ok' in r) || typeof wake !== 'boolean') return r
    const { wakeOff: _off, ...rest } = r
    return { ...rest, wakeNote: await office.applyWakeChoice(String(officeSlug), String(agentId), wake) }
  } finally { switchingConnection.delete(k) }
}))

/** The user's own switch: may office messages start turns in the session that runs this
 *  character (sessionWake.ts)? Set only from the switch itself, or their tick in a dialog
 *  that connects the session. */
ipcMain.handle('characterFolder:wake', async (_e, officeSlug: string, agentId: string, localOnly?: boolean) => {
  const s = await office.sessionWake(String(officeSlug), String(agentId), localOnly === true)
  const dir = cf.characterFolderFor(String(officeSlug), String(agentId), undefined)?.path
  if (!s || !dir) return s
  return { ...s, bypasses: await sessionBypasses(dir) }
})
/** Does the Claude session in `dir` act without asking first? */
async function sessionBypasses(dir: string): Promise<boolean | 'unknown'> {
  const conv = (await sessions.forFolder({ cwd: dir, provider: 'claude', only: true })).session
  // (Windows doesn't say which folder a process is in, and asking takes seconds.)
  const here = process.platform === 'win32' ? [] : ((await agentProcessesNow()) ?? []).filter((p) => p.provider === 'claude' && !p.owned && ((p.cwd && ws.samePath(p.cwd, dir)) || (conv && p.record?.sessionId === conv.id)))
  return bypasses(dir, { transcript: conv?.file ? await lastPermissionMode(conv.file) : undefined, argv: here.map((p) => p.argv ?? []) })
}
/** Characters connected before wake was the default: never decided, never switched silently. */
ipcMain.handle('characterFolder:wakeUndecided', (_e, officeSlug: string, agentIds: unknown) => office.wakeUndecided(String(officeSlug), Array.isArray(agentIds) ? agentIds.map(String) : []))
ipcMain.handle('characterFolder:setWake', officeOp((_e: unknown, officeSlug: string, agentId: string, on: boolean) => office.setSessionWake(String(officeSlug), String(agentId), on === true)))

/** Attach a character to a folder (path) or back to its default folder (null).
 *  Applies on the character's next start — a running loop keeps its folder. */
ipcMain.handle('characterFolder:set', async (_e, officeSlug: string, agent: { id: string; slug?: string; name?: string }, path: string | null, opts?: { gitExclude?: boolean; mode?: 'session' | 'loop'; connectSessions?: boolean; wake?: boolean }) => {
  const id = String(agent?.id ?? '').trim()
  if (!officeSlug || !id) return { error: 'Invalid office or character identifier.' }
  // An attached folder becomes a root. A typed path gets the same native
  // confirm as agents:add before anything is stopped, written, or attached.
  // The read-only check runs first, so a folder that would be refused anyway
  // (home, AutoDev's own, bound elsewhere) never shows the dialog.
  if (path !== null && path !== '') {
    try {
      const pre = await checkCharacterFolderBound(path, { officeSlug, agentId: id })
      if (!pre.ok) return { error: pre.error, hint: pre.hint }
      const gate = await confirmAgentFolder(pre.path)
      if (!gate.ok) return { error: gate.error }
    } catch (e) { return { error: `Couldn’t save the character’s folder — ${String((e as Error)?.message ?? e)}` } }
  }
  try {
    const prev = cf.characterFolderFor(officeSlug, id, undefined)
    const moving = !!prev && (path === null || path === '' || !ws.samePath(prev.path, String(path)))
    // Switching to "run by your own session" ends the AutoDev loop there too.
    const toSession = !!prev && !moving && opts?.mode === 'session' && prev.mode !== 'session'
    if ((moving || toSession) && prev) {
      // Stop + untrack the character's loop BEFORE detaching / handing it to the session.
      if (manager.isOperating(prev.path)) return { error: 'Close this character’s Operate session first, then change its folder.' }
      if (manager.list().some((x) => ws.samePath(x.path, prev.path))) manager.remove(prev.path)
    }
    // Same when it goes straight from its default folder to "your own session": the
    // loop (or terminal) there would be a second agent on this character.
    const oldDir = !prev && path && opts?.mode === 'session' ? ws.resolveAgentDir(officeSlug, agent.slug || id) : null
    if (oldDir && manager.isOperating(oldDir)) return { error: 'Close this character’s Operate session first, then change its folder.' }
    if (path === null || path === '') {
      const d = detachCharacterFolder(officeSlug, id)
      const manual = d?.manual ?? []
      return {
        ok: true as const, path: ws.resolveAgentDir(officeSlug, agent.slug || id) ?? '', attached: false,
        ...(manual.length ? { connection: { status: 'local-only' as const, message: manual.join(' ') } } : {})
      }
    }
    const c = await checkCharacterFolderBound(path, { officeSlug, agentId: id })
    if (!c.ok) return { error: c.error, hint: c.hint }
    // `.autodev/` (it will hold the key) must be confirmed ignored by git BEFORE
    // anything is attached — never .gitignore; a folder outside git needs nothing.
    const ex = cf.ensureAutodevExcluded(c.path)
    if ('error' in ex) {
      // Session mode whose user session already holds this character's key in
      // .mcp.json (e.g. an http Bearer entry): the key is never written into
      // .autodev/, so the exclude needn't be confirmed (bindSessionReuse).
      const mode = opts?.mode ?? (prev && !moving ? prev.mode : undefined) ?? 'loop'
      const reuse = mode === 'session' && !!(await office.keyedSessionEntry(c.path, officeSlug, id))
      if (!reuse) return { error: ex.error, ...(ex.hint ? { hint: ex.hint } : {}), ...(ex.untrack ? { untrack: ex.untrack } : {}) }
    }
    // Moving to another folder: take back only what we added in the old one.
    let manual: string[] = []
    if (moving && prev) {
      const w = wakeOffFirst(prev)
      const r = releaseOfficeConnection(prev.path, prev)
      manual = [...r.manual, ...r.errors, ...w.manual]
      if (w.wakeOff && (opts?.mode ?? 'loop') === 'session' && typeof opts?.wake !== 'boolean') manual.push('Office messages no longer start work in its session: that was allowed for the old folder only. Turn it on again here if you want it.')
    } else if (prev?.mode === 'session' && opts?.mode === 'loop') {
      // A loop runs it now; the session there is no longer the character.
      manual.push(...wakeOffFirst(prev).manual)
    }
    // Maps the folder, then binds it. A foreign office key is refused inside, before
    // either write (checkCharacterFolder above already returned the same refusal).
    const bound = await office.attachCharacterFolder(officeSlug, { id, slug: agent.slug, name: agent.name }, c.path, {
      gitExclude: opts?.gitExclude !== false,
      ...(opts?.mode ? { mode: opts.mode } : {}),
      ...(typeof opts?.connectSessions === 'boolean' ? { connectSessions: opts.connectSessions } : {})
    }, () => { if (oldDir && manager.list().some((x) => ws.samePath(x.path, oldDir))) manager.remove(oldDir) })
    const conn = 'error' in bound ? { error: bound.error } : bound.connection
    const note = connectionNote(conn)
    // The tick in the dialog the user just confirmed: may office messages start work there?
    if (opts?.mode === 'session' && typeof opts.wake === 'boolean' && note && note.status !== 'error') {
      const said = await office.applyWakeChoice(officeSlug, id, opts.wake)
      if (said) note.message = `${note.message} ${said}`
    }
    if (note && manual.length) note.message = `${note.message} ${manual.join(' ')}`
    return { ok: true as const, path: c.path, attached: true, connection: note }
  } catch (e) { return { error: `Couldn’t save the character’s folder — ${String((e as Error)?.message ?? e)}` } }
})

// --- Workspace root (where office workspaces live) + disk usage --------------
// See workspaceRoot.ts (resolver), workspaceMove.ts (safe move), diskUsage.ts.
const MOVE_BUSY = 'Your workspace folder is being changed — try again when it finishes.'
let moveInFlight = false
/** Office ops (operate / spawn / ensure-workspace / open-folder) currently running —
 *  they create folders after network awaits, so a root change waits for them. */
let officeOpsInFlight = 0
/** Startup recovery was pre-empted by a root change — run it when that ends. */
let recoveryOwed = false

/** Wrap an office IPC handler: refused while a move runs, counted while in flight. */
function officeOp<A extends unknown[], R>(fn: (...a: A) => R | Promise<R>): (...a: A) => Promise<R | { error: string }> {
  return async (...a: A) => {
    if (moveInFlight) return { error: MOVE_BUSY }
    officeOpsInFlight++
    try { return await fn(...a) } finally {
      officeOpsInFlight--
      if (officeOpsInFlight === 0) runPendingLogoutPurge()
    }
  }
}

/** Run a sign-out's owed workspace clean-up once nothing touches the folders. */
function runPendingLogoutPurge(): void {
  if (moveInFlight || officeOpsInFlight > 0) return
  try {
    if (!office.hasPendingPurge()) return
    office.purgeWorkspaces()
  } catch { /* best effort */ }
  clearDiskUsageCache()
  reportSignOutNotes() // a deferred sign-out still tells the user what's left
}

/** Kill a locally-operated character's Operate PTY (+ its whole tree) and drop its row. */
function closeOperate(p: string): number[] {
  const pids: number[] = []
  for (const [id, cwd] of operatePtyCwd) if (sameFolderPath(cwd, p)) {
    const pid = ptys.pidOf(id)
    if (pid) pids.push(pid)
    ptys.kill(id)
    killTree(pid)
  }
  manager.endOperate(p)
  return pids
}

/** Is `pid` still alive? (signal 0 — works on every platform). */
function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (e) { return (e as { code?: string })?.code === 'EPERM' }
}

/** Tracked agents (loops / operate sessions) actually running under `dir`. */
function runningUnder(dir: string, officeSlug: string): Array<{ path: string; name: string; officeSlug: string }> {
  return manager.list()
    .filter((s) => ws.isSameOrInside(s.path, dir) && (manager.isOperating(s.path) || manager.isRunning(s.path)))
    .map((s) => ({ path: s.path, name: s.name, officeSlug }))
}

/** What is still live under `dir` right now (tracked loops, operate PTYs and — on
 *  Linux — any process whose cwd is inside it). Null = quiet. */
async function busyReason(dir: string): Promise<string | null> {
  const tracked = manager.list().map((s) => s.path).filter((p) => ws.isSameOrInside(p, dir))
  const live = tracked.filter((p) => manager.isOperating(p) || manager.isRunningFresh(p))
  if (live.length) return `an agent is still running in ${live[0]}`
  for (const cwd of operatePtyCwd.values()) if (ws.isSameOrInside(cwd, dir) || ws.isSameOrInside(realPathOf(cwd), realPathOf(dir))) return `an Operate session is still open in ${cwd}`
  const procs = processesWithCwdInside(dir)
  if (procs.length) return `a process is still running inside ${dir}`
  return null
}

/**
 * FULL stop of everything tracked under an office dir before it is moved: pending
 * crash-retries cancelled for every tracked path, operate PTYs killed (and their
 * processes awaited), loops get a plain stop (NO keepLeader → grok always-open
 * leaders are reaped via leader-stop). Waits ≤20s; if anything is STILL running at
 * the deadline the office is reported `blocked` and is not moved. On success the
 * office is marked moving in AgentManager (start/stop/writes refused under it).
 */
async function stopForMove(dir: string): Promise<StopOutcome> {
  const restart: RestartItem[] = []
  manager.cancelRetriesUnder(dir)
  const paths = manager.list().map((s) => s.path).filter((p) => ws.isSameOrInside(p, dir))
  const ptyPids: number[] = []
  for (const p of paths) {
    if (manager.isOperating(p)) { ptyPids.push(...closeOperate(p)); continue }
    if (!manager.isRunningFresh(p)) continue
    restart.push({ path: p, provider: manager.readState(p).provider })
    manager.stop(p)
  }
  // Operate PTYs whose row was already dropped but whose session still runs here.
  for (const [id, cwd] of [...operatePtyCwd]) if (ws.isSameOrInside(cwd, dir) || ws.isSameOrInside(realPathOf(cwd), realPathOf(dir))) {
    const pid = ptys.pidOf(id)
    if (pid) ptyPids.push(pid)
    ptys.kill(id)
    killTree(pid)
  }
  const stillRunning = (): string[] => [
    ...paths.filter((p) => manager.isOperating(p) || manager.isRunningFresh(p)),
    ...ptyPids.filter(pidAlive).map((pid) => `Operate session (pid ${pid})`)
  ]
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline && stillRunning().length) {
    await new Promise((r) => setTimeout(r, 300))
  }
  const left = stillRunning()
  if (left.length) {
    return {
      restart,
      blocked: {
        error: `Couldn't stop everything in ${dir} within 20 seconds (${left[0]}${left.length > 1 ? ` and ${left.length - 1} more` : ''}). The office was not moved.`,
        hint: 'Stop it from the Agents list (or close its terminal) and try again.'
      }
    }
  }
  manager.beginMove(dir)
  manager.suspendWatchingUnder(dir) // re-armed by remapPaths / resumeWatching
  return { restart }
}

/** App/global state that is keyed by an office's absolute path, re-based after it
 *  moved from `from` to `to`: the agents registry, the provisioned-key manifest,
 *  Claude/grok folder trust, and per-cwd provider session stores. */
function onOfficeMoved(from: string, to: string): PathRemap[] {
  // Tell the renderer which agent folders moved (old → new) so it can retarget
  // anything keyed by path (log tabs, selections) without waiting for presence.
  const remaps = agentDirRemaps(from, to)
  broadcast('workspace:pathsRemapped', remaps)
  manager.remapPaths(from, to)
  office.remapProvisioned(from, to)
  const grokSessionsDir = join(process.env['GROK_HOME'] || join(homedir(), '.grok'), 'sessions')
  const claudeProjectsDir = join(homedir(), '.claude', 'projects')
  try {
    for (const e of readdirSync(to, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue
      const agentDir = join(to, e.name)
      try { office.trustAppOwnedDir(agentDir) } catch { /* best effort */ }
      try { migrateProviderSessions(join(from, e.name), agentDir, { claudeProjectsDir, grokSessionsDir }) } catch { /* best effort */ }
    }
  } catch { /* unreadable — trust prompts just show once */ }
  clearDiskUsageCache()
  return remaps
}

function setRootResult(r: Partial<{ ok: boolean; moved: string[]; kept: Array<{ slug: string; root: string }>; failed: Array<{ slug: string; error: string; hint?: string }>; restarted: number; error: string; hint: string; warnings: string[]; remapped: PathRemap[] }>) {
  return { ok: r.ok ?? false, root: ws.getWorkspaceRoot(), moved: r.moved ?? [], kept: r.kept ?? [], failed: r.failed ?? [], restarted: r.restarted ?? 0, ...(r.error ? { error: r.error } : {}), ...(r.hint ? { hint: r.hint } : {}), ...(r.warnings && r.warnings.length ? { warnings: r.warnings } : {}), ...(r.remapped && r.remapped.length ? { remapped: r.remapped } : {}) }
}

async function workspaceRootInfo() {
  // User-facing: re-probe every root instead of trusting a cached "missing".
  await ws.probeRootsFresh()
  const root = ws.getWorkspaceRoot()
  return {
    root,
    defaultRoot: ws.DEFAULT_WORKSPACE_ROOT(),
    isDefault: ws.isDefaultWorkspaceRoot(),
    customRoot: ws.isDefaultWorkspaceRoot() ? null : ws.getCustomWorkspaceRoot(),
    // Verdicts from the fresh async probe above — no sync stat of a dead share.
    legacyRoots: ws.getLegacyWorkspaceRoots().filter((r) => ws.cachedRootAvailability(r) === true),
    space: await ws.diskSpace(root),
    offices: ws.listLocalOffices()
  }
}
/** Tell the renderer the effective root / office set changed (after any successful setRoot). */
async function broadcastRootChanged(): Promise<void> {
  try { broadcast('workspace:rootChanged', await workspaceRootInfo()) } catch { /* window gone */ }
}
ipcMain.handle('workspace:rootInfo', () => workspaceRootInfo())
ipcMain.handle('workspace:diskSpace', (_e, p: string) => {
  const s = String(p ?? '')
  return s && isAbsolute(s) ? ws.diskSpace(s) : null
})
ipcMain.handle('workspace:characterDir', (_e, officeSlug: string, agentSlug: string, agentId: string) =>
  office.resolveOperateCwd(officeSlug, agentSlug, agentId))
ipcMain.handle('workspace:pickRoot', async () => {
  const r = await dialog.showOpenDialog(mainWindow!, {
    title: 'Choose the folder for agent workspaces',
    defaultPath: (await ws.nearestExistingAncestorAsync(ws.getWorkspaceRoot())) ?? homedir(),
    properties: ['openDirectory', 'createDirectory']
  })
  return r.canceled ? null : (r.filePaths[0] ?? null)
})
ipcMain.handle('workspace:checkRoot', async (_e, candidate: string) => {
  await ws.probeRootsFresh() // user-facing: never trust a stale cached "missing"
  const v = ws.validateWorkspaceRoot(String(candidate ?? ''), { currentRoot: ws.getWorkspaceRoot(), knownRoots: ws.allConfiguredRoots(), create: false, workspaces: [...manager.list().map((s) => s.path), ...(cf.protectedFolders() ?? [])] })
  if (!v.ok) return v
  const offices = ws.listLocalOffices().filter((o) => !ws.samePath(o.root, v.path))
  const running = offices.flatMap((o) => runningUnder(o.dir, o.slug))
  // Size of what a move would copy — a quick, bounded walk per office (cached 60s,
  // so the Settings re-check is free); null when it couldn't finish in time.
  const movable = await Promise.all(offices.map(async (o) => {
    const u = await getDiskUsage(o.dir, { timeoutMs: 4000 }).catch(() => null)
    return { ...o, bytes: u && !u.partial ? u.bytes : null }
  }))
  const movableBytes = movable.some((m) => m.bytes === null) ? null : movable.reduce((t, m) => t + (m.bytes ?? 0), 0)
  const space = await ws.diskSpace(v.path)
  // Same drive ⇒ every move is a rename (no extra space). Otherwise compare.
  const anc = await ws.nearestExistingAncestorAsync(v.path) // the folder may not exist yet
  const targetDev = anc ? await fsp.stat(anc).then((st) => st.dev, () => null) : null
  const devs = await Promise.all(movable.map((m) => fsp.stat(m.dir).then((st) => (targetDev === null ? null : st.dev === targetDev), () => null)))
  let enoughSpace: boolean | null
  if (movable.length === 0 || devs.every((d) => d === true)) enoughSpace = true
  else if (devs.some((d) => d === null)) enoughSpace = null
  else {
    const crossBytes = movable.filter((_m, i) => devs[i] === false).map((m) => m.bytes)
    enoughSpace = crossBytes.some((b) => b === null) || !space ? null : space.free >= (crossBytes as number[]).reduce((a, b) => a + b, 0)
  }
  return { ok: true as const, path: v.path, willCreate: v.willCreate, sameAsCurrent: v.sameAsCurrent, space, movable, movableBytes, enoughSpace, running }
})
ipcMain.handle('workspace:setRoot', async (_e, candidate: string | null, mode: 'move' | 'new-only') => {
  if (moveInFlight) return setRootResult({ error: 'A workspace folder change is already running.', hint: 'Wait for it to finish, then try again.' })
  if (officeOpsInFlight > 0) return setRootResult({ error: 'An office is being set up right now.', hint: 'Try again in a moment.' })
  moveInFlight = true
  const progress = (p: WorkspaceMoveProgress): void => broadcast('workspace:moveProgress', p)
  try {
    const def = ws.DEFAULT_WORKSPACE_ROOT()
    const target = candidate == null || String(candidate).trim() === '' ? def : String(candidate)
    await ws.probeRootsFresh()
    const v = ws.validateWorkspaceRoot(target, { currentRoot: ws.getWorkspaceRoot(), knownRoots: ws.allConfiguredRoots(), create: true, workspaces: manager.list().map((s) => s.path) })
    if (!v.ok) return setRootResult({ error: v.error, hint: v.hint })
    const newRoot = v.path
    // Stamp the folder as ours (offices are only recognized inside a marked root).
    try { ws.markWorkspaceRoot(newRoot) } catch (e) { return setRootResult({ error: `Couldn't prepare ${newRoot} — ${String((e as Error)?.message ?? e)}` }) }
    const custom = ws.samePath(newRoot, def) ? null : newRoot
    const outside = ws.listLocalOffices().filter((o) => !ws.samePath(o.root, newRoot))
    // Persist FIRST (crash-safe): the new root becomes current and every root that
    // still holds an office stays known (legacy), so sticky resolution finds each
    // office wherever it is at any instant of the move.
    appSettings.setWorkspaceRoots(custom, [...ws.getLegacyWorkspaceRoots(), ...outside.map((o) => o.root)])
    if (mode !== 'move' || outside.length === 0) {
      progress({ phase: 'done', officeCount: 0 })
      broadcast('agents:changed', null)
      void broadcastRootChanged()
      return setRootResult({ ok: true, kept: outside.map((o) => ({ slug: o.slug, root: o.root })) })
    }
    const r = await runWorkspaceMove(outside, newRoot, {
      stopOffice: stopForMove,
      lingering: (dir) => waitForProcessesGone(dir, 15_000),
      quietCheck: busyReason,
      onOfficeMoved,
      restart: async (items) => {
        manager.endAllMoves() // lift the per-office guards before restarting
        // Signed out mid-move: the owed purge will clean these folders — don't
        // restart loops into them.
        if (office.hasPendingPurge()) return 0
        let n = 0
        for (const it of items) {
          if (!manager.list().some((s) => s.path === it.path)) manager.add(it.path)
          const res = await manager.start(it.path, it.provider).catch(() => ({ error: 'start failed' }))
          if ('ok' in res) n++
        }
        return n
      },
      onProgress: progress,
      freeSpace: async (p) => (await ws.diskSpace(p))?.free ?? null
    })
    // Legacy roots = roots (other than the new one) that still hold un-moved offices.
    const keep = ws.getLegacyWorkspaceRoots().filter((root) => !ws.samePath(root, newRoot) && ws.listOfficesIn(root).length > 0)
    appSettings.setWorkspaceRoots(custom, keep)
    clearDiskUsageCache()
    broadcast('agents:changed', null)
    void refreshOfficePresence()
    const failedN = r.failed.length
    // The root itself was applied (and some offices may have moved) even when an
    // office failed — the renderer must refresh either way.
    void broadcastRootChanged()
    return setRootResult({
      ok: failedN === 0,
      moved: r.moved,
      kept: r.kept,
      failed: r.failed,
      restarted: r.restarted,
      error: failedN ? `${failedN} office${failedN === 1 ? '' : 's'} couldn't be moved and stayed where ${failedN === 1 ? 'it was' : 'they were'} (still working).` : undefined,
      // First warning stays in `hint` for back-compat; all of them in `warnings`.
      hint: r.warnings.length ? r.warnings[0] : (failedN ? r.failed.map((f) => f.hint).filter(Boolean)[0] : undefined),
      warnings: r.warnings,
      remapped: r.remapped
    })
  } catch (e) {
    progress({ phase: 'error', message: String((e as Error)?.message ?? e) })
    return setRootResult({ error: `Changing the workspace folder failed — ${String((e as Error)?.message ?? e)}` })
  } finally {
    moveInFlight = false
    manager.endAllMoves()
    manager.resumeWatching()
    runPendingLogoutPurge()
    if (recoveryOwed) void recoverInterruptedMoves()
  }
})
ipcMain.handle('workspace:officeTarget', async (_e, officeSlug: string) => {
  const dir = ws.resolveOfficeDir(officeSlug)
  const root = dir ? ws.rootOfOfficeDir(dir) : ws.getWorkspaceRoot()
  return {
    slug: String(officeSlug ?? ''),
    dir: dir ?? '',
    root,
    exists: !!dir && existsSync(dir),
    isDefault: ws.samePath(root, ws.DEFAULT_WORKSPACE_ROOT()),
    space: await ws.diskSpace(root)
  }
})
const missingUsage = (p: string): DiskUsageResult => ({ path: p, bytes: 0, files: 0, dirs: 0, top: [], partial: false, reason: 'missing', ms: 0, computedAt: Date.now(), cached: false })
ipcMain.handle('workspace:diskUsage', async (_e, p: string, opts?: { refresh?: boolean }) => {
  const path = String(p ?? '')
  const tracked = manager.list().some((s) => ws.samePath(s.path, path))
  if (!path || (!tracked && !ws.isInsideKnownRoot(path))) return { error: 'Only agent workspace folders can be measured.' }
  return getDiskUsage(path, { refresh: opts?.refresh === true })
})
ipcMain.handle('workspace:characterDiskUsage', async (_e, officeSlug: string, agentSlug: string, agentId: string, opts?: { refresh?: boolean }) => {
  const dir = office.resolveOperateCwd(officeSlug, agentSlug, agentId)
  if (!dir) return { error: 'Invalid office or character identifier.' }
  if (!existsSync(dir)) return missingUsage(dir)
  return getDiskUsage(dir, { refresh: opts?.refresh === true })
})
ipcMain.handle('workspace:officeDiskUsage', async (_e, officeSlug: string, opts?: { refresh?: boolean }) => {
  const dir = office.officeLoopRoot(officeSlug)
  if (!dir) return { error: 'Invalid office identifier.' }
  if (!existsSync(dir)) return missingUsage(dir)
  return getDiskUsage(dir, { refresh: opts?.refresh === true })
})
ipcMain.handle('workspace:cancelDiskUsage', (_e, p: string) => cancelDiskUsage(String(p ?? '')))

/** Finish/roll back a move interrupted by a crash or quit (journal in each root).
 *  Async + deferred until after the window is up, so startup never looks hung; the
 *  move guard is held meanwhile so nothing spawns into a half-recovered office. */
async function recoverInterruptedMoves(): Promise<void> {
  // A root change got there first: don't skip recovery for the session — run it
  // when that change finishes (setRoot's finally re-invokes us).
  if (moveInFlight) { recoveryOwed = true; return }
  // Let any office op that started first finish (they create folders).
  // Wait until in-flight office ops drain (no cap — this is async and the ops
  // finish on their own); then take the guard so no new op starts meanwhile.
  while (officeOpsInFlight > 0) await new Promise((r) => setTimeout(r, 100))
  if (moveInFlight) { recoveryOwed = true; return }
  recoveryOwed = false
  moveInFlight = true
  try {
    // Every root ever used (incl. ones that dropped off legacy): journals there are
    // validated + finished/rolled back, then exact-name move leftovers are swept.
    const roots = ws.cleanupWorkspaceRoots()
    for (const root of roots) {
      try {
        if (!(await ws.rootAvailable(root))) continue
        for (const r of await recoverInterruptedMove(root, { configuredRoots: roots, home: homedir(), isBusy: busyReason })) {
          console.log('[workspace] recovered interrupted move:', r.slug, r.action, r.warning ?? '')
          if (r.action === 'completed') onOfficeMoved(r.from, r.to)
        }
        // A journal we refused (foreign machine / tampered) may describe someone
        // else's move in a synced folder — leave its leftovers alone.
        if (existsSync(join(root, '.autodev-move.json')) || existsSync(join(root, '.autodev-move.json.ignored'))) continue
        for (const d of ws.moveLeftoversIn(root)) {
          if (await busyReason(d)) continue
          try { await forceRemove(d) } catch { /* best effort */ }
        }
      } catch { /* best effort — never block startup */ }
    }
  } finally {
    moveInFlight = false
    runPendingLogoutPurge()
  }
  broadcast('agents:changed', null)
}

/** Workspaces and office character folders the app already knows about. */
function hookWorkspaceDirs(): string[] {
  const out: string[] = []
  const add = (p: string): void => {
    if (!p || out.some((x) => ws.samePath(x, p))) return
    out.push(p)
  }
  try { for (const p of manager.paths()) add(p) } catch { /* registry not readable */ }
  try { for (const a of cf.listAttached()) add(a.entry.path) } catch { /* character map */ }
  try {
    for (const office of ws.listLocalOffices()) {
      let names: string[] = []
      try { names = readdirSync(office.dir) } catch { continue }
      for (const name of names) {
        if (!name || name.startsWith('.')) continue
        const dir = join(office.dir, name)
        let isDir = false
        try { isDir = statSync(dir).isDirectory() } catch { continue }
        if (!isDir) continue
        if (existsSync(join(dir, '.autodev')) || existsSync(join(dir, '.claude')) || existsSync(join(dir, '.github', 'copilot'))) add(dir)
      }
    }
  } catch { /* a root that cannot be listed */ }
  return out
}

async function startupHookAudit(): Promise<void> {
  const dirs = hookWorkspaceDirs()
  if (!dirs.length) return
  try {
    // Ask the CLI only when a known folder has a bad entry: the probe is one or
    // two CLI processes, and most starts have nothing to repair.
    if (!dirs.some((d) => { try { return countUnsafeHooks(d, process.execPath) > 0 } catch { return false } })) return
    const mode = await cachedHooksDoctorMode(() => probeHooksDoctorSupport(
      (args) => manager.runCli(args),
      bundledCliVersionFromEntry(resolveCliJs())
    ))
    const result = await auditHookWorkspaces({
      dirs,
      execPath: process.execPath,
      mode,
      fix: async (dir) => manager.runCli(['hooks', 'doctor', '--fix', dir], dir),
      notify: (body) => {
        console.warn(`[hooks] ${body}`)
        try {
          if (Notification.isSupported()) new Notification({ title: 'AutoDev hooks', body: body.slice(0, 250) }).show()
        } catch { /* no notification support */ }
      }
    })
    if (result.fixed.length) console.log('[hooks] ran hook repair for', result.fixed.length, 'workspace(s)')
    else if (result.reported.length) console.warn('[hooks] reported', result.reported.length, 'workspace(s) with hook commands pointed at an app binary')
  } catch (e) {
    console.warn('[hooks] startup check failed:', String((e as Error)?.message ?? e))
  }
}

app.whenReady().then(() => {
  // Resolver config (custom/legacy roots) + CLI mirror, then finish any move a
  // crash/quit interrupted — before the window lists offices.
  try { appSettings.applyWorkspaceRootSettings({ startup: true }) } catch { /* default root */ }
  // Re-assert the default runner/model into the CLI config (never strips a value
  // the user set from a terminal) so bundled + terminal loops resolve the same default.
  try { appSettings.applyRunnerDefaultsMirror({ startup: true }) } catch { /* best effort */ }
  // Until the window has loaded, `models:list` must not spawn the CLI (it serves the
  // generated catalog, or waits for the deferred refresh below when there is none).
  modelCatalog.holdUntilGateOpens()
  createWindow()
  // The renderer used to load gtag and send page_view on every load, with no
  // consent switch. The same hit now goes out from here. There is no
  // product-analytics opt-out; provider telemetry flags are unrelated.
  // gtag sent a browser User-Agent (OS/device) and `_ss=1` on the session-start page_view.
  const analyticsUa = (typeof app.userAgentFallback === 'string' && app.userAgentFallback.trim()) || `AutoDev/${app.getVersion()}`
  void sendProductPageView({ userDataDir: app.getPath('userData'), optOut: false, userAgent: analyticsUa })
  createTray()
  // Deferred startup work, keyed off the window's first did-finish-load so none of it
  // competes with the first paint: warm the system-node probe (async `node -v`, so
  // later sync nodeRunner() callers hit the cache), then refresh the model catalog
  // from the live CLI once the first screen has settled.
  const firstWc = mainWindow ? (mainWindow as BrowserWindow).webContents : null
  runAfterFirstLoad(firstWc, 1500, () => { void findSystemNodeAsync() })
  // Refresh ~/.autodev/bin/autodev (+ the stable ~/.autodev/cli/<ver> copy) so office
  // MCP entries in users' folders keep working after an update / once the app quits.
  runAfterFirstLoad(firstWc, 4000, () => {
    ensureCliShim().then(
      (r) => console.log(`[cli-shim] ${r.shim} → ${r.cliJs || 'npx fallback'}`),
      (e) => console.warn('[cli-shim] refresh failed:', String((e as Error)?.message ?? e))
    )
  })
  // Office entries older versions wrote with that shim's path (it failed in users'
  // folders) → `npx -y autodev-cli@latest`, in every folder a character works in.
  runAfterFirstLoad(firstWc, 5000, () => {
    for (const a of cf.listAttached()) migrateFolderEntries(a.entry.path)
  })
  runAfterFirstLoad(firstWc, 6000, () => {
    modelCatalog.openGate()
    void modelCatalog.refresh()
  })
  // Stale AutoDev temp folders (remote-task dirs, crashed test fixtures). After
  // the first paint, off the startup path — a slow /proc walk must not delay launch.
  runAfterFirstLoad(firstWc, 7000, () => {
    void startupTempPrune()
  })
  // Repair hook commands that name this app (or another Electron binary) instead
  // of node. `hooks doctor --fix` runs only for folders that already have a bad
  // entry, and only when the CLI version (or `hooks doctor --json`) says it can.
  // An older CLI is reported and left unchanged.
  runAfterFirstLoad(firstWc, 8000, () => { void startupHookAudit() })
  // A GPU process that failed init can fall back to software compositing after the
  // window exists — re-derive the flag and push only a real change.
  app.on('gpu-info-update', () => {
    const next = computeGpuSoft()
    if (next === gpuSoft) return
    gpuSoft = next
    console.log(`[gpu] compositing changed → gpu-soft=${next}`)
    broadcast('gpu:soft', next)
  })
  // Finish any move a crash/quit interrupted — after the window exists, async.
  setTimeout(() => { void recoverInterruptedMoves() }, 0)
  // Windows shell integration: if the user enabled the "Open as AutoDev agent"
  // right-click menu, (re)install it now so it self-heals after an update changed
  // the exe path; if disabled, clear any stale entries. No-op off-Windows / in dev.
  reconcileShellIntegration(appSettings.getShellIntegration())
  // Cold start: honor a folder passed via `--open-folder` (Explorer right-click
  // launching a fresh instance). Stashed for the renderer to pull on first mount.
  const coldFolder = parseOpenFolderArg(process.argv)
  if (coldFolder) deliverOpenFolder(coldFolder)
  // Auto-update (packaged builds only; guarded + try/catch so a missing feed is a
  // no-op). Downloads in the background, then ASKS before restarting to install.
  // electron-updater is required lazily and the first check runs ~4 s after the
  // window's first did-finish-load (autoUpdate.ts), not on the startup path.
  initAutoUpdate(() => mainWindow)
  // Re-verify the stored office token, then start polling office presence so the
  // Agents list reflects which characters are live in the office from launch.
  office.autoConnect().catch(() => false).finally(() => startOfficePolling())
  // Start the system-idle watch regardless of office connection — it governs
  // animation/compositing cost, which is the dominant idle load on a VNC box.
  startIdleWatch()
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
})

// Only truly quit when no agents are running (else the window-close guard has
// hidden us to the tray and the loops keep going).
app.on('window-all-closed', () => { if (process.platform !== 'darwin' && manager.runningCount() === 0) app.quit() })
app.on('before-quit', () => {
  quitting = true
  clearInterval(ownSessionTimer)
  ownSessionReporter.stop()
  manager.disposeAll()
  // A card Connect leader whose loop already exited is no longer in the manager's
  // path list (endOperate dropped it). Reap that daemon too; leader-stop is a
  // no-op when the folder never wrote leader.json.
  for (const root of leaderRoots) reapGrokLeader(root, { detached: true })
  leaderRoots.clear()
  sessions.closeAll()
  ptys.killAll()
  disposeRemoteRuns()
  reapMcpDoctors()
})
