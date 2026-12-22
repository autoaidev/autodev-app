import { app, dialog, powerMonitor, BrowserWindow, type MessageBoxOptions, type MessageBoxReturnValue } from 'electron'
import type { AppUpdater } from 'electron-updater'
import { runAfterFirstLoad } from './deferredStart'
import { UpdateFlow, type Notice, type UpdateUi } from './updateFlow'

// electron-updater is LAZY-required: its module graph (fs-extra, js-yaml, semver,
// lazy-val, builder-util-runtime…) cost 78–108 ms of synchronous require on the main
// thread BEFORE app-ready, for a check that only needs to run once the window is up.
// A plain `require` (not an ESM import) keeps it a runtime load of the externalized
// CJS package; `.autoUpdater` is a getter on its exports, so no default-interop dance.
// Dev builds never load it at all.
type UpdaterModule = { autoUpdater: AppUpdater; CancellationToken: new () => { cancel(): void } }
function loadUpdater(): UpdaterModule {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('electron-updater') as UpdaterModule & { default?: UpdaterModule }
  return mod.autoUpdater ? mod : mod.default!
}

const MIN = 60_000
/** Background cadence: a check is due once the last good one is this old. */
const CHECK_DUE_MS = 60 * MIN
/** How often the main process looks whether a check is due (no renderer wake-ups). */
const TICK_MS = 15 * MIN
/** Window focus / wake from sleep: check if the last good check is older than this. */
const FOCUS_DUE_MS = 30 * MIN
/** After a resume, give the network a moment before asking the feed. */
const RESUME_DELAY_MS = 15_000

let _getWindow: () => BrowserWindow | null = () => null
let _flow: UpdateFlow | null = null

/** Parent for our boxes: the main window when it is on screen, else none (a box parented to a hidden tray window may never show). */
function visibleWindow(): BrowserWindow | null {
  const w = _getWindow()
  return w && !w.isDestroyed() && w.isVisible() ? w : null
}
function showBox(opts: MessageBoxOptions): Promise<MessageBoxReturnValue> {
  const w = visibleWindow()
  return w ? dialog.showMessageBox(w, opts) : dialog.showMessageBox(opts)
}

const NOTICES: Record<Notice, (version: string, detail?: string) => MessageBoxOptions> = {
  'up-to-date': (v) => ({ type: 'info', message: 'You’re up to date', detail: `AutoDev ${v} is the latest version.` }),
  downloading: (v) => ({
    type: 'info',
    message: `Update available — AutoDev ${v}`,
    detail: 'It’s downloading in the background. You’ll be asked to restart once it’s ready.'
  }),
  'check-failed': (_v, d) => ({
    type: 'warning',
    message: 'Could not check for updates',
    detail: d || 'The update server was unreachable. Please try again later.'
  }),
  'download-failed': (v) => ({
    type: 'warning',
    message: `Could not download AutoDev ${v}`,
    detail: 'Check your connection, then try again with Check for Updates in the tray menu.'
  }),
  withdrawn: (v) => ({ type: 'info', message: 'No update to install', detail: `AutoDev ${v} is already the newest version available.` })
}

// The ONLY update UI: our own boxes. (checkForUpdatesAndNotify used to add an OS
// notification on top of our "ready" box, claiming an install on exit that never ran.)
const electronUi: UpdateUi = {
  ready: (version, signal) =>
    showBox({
      type: 'info',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
      signal,
      message: `AutoDev ${version} is ready`,
      detail: 'The update has been downloaded. Restart AutoDev to install it.'
    }).then((r) => (r.response === 0 ? 'restart' : 'later')),
  fetchingNewer: (version, mode, signal) =>
    showBox({
      type: 'info',
      buttons: [mode === 'quit' ? 'Quit without updating' : 'Cancel'],
      defaultId: 0,
      cancelId: 0,
      signal,
      message: `A newer version, AutoDev ${version}, is available — downloading…`,
      detail: mode === 'quit'
        ? 'AutoDev closes as soon as it is installed.'
        : 'AutoDev restarts into it as soon as the download finishes.'
    }).then(() => undefined),
  notice: (kind, version, detail) => {
    showBox({ buttons: ['OK'], defaultId: 0, ...NOTICES[kind](version, detail) }).catch(() => {})
  },
  progress: (fraction) => {
    const w = _getWindow()
    if (w && !w.isDestroyed()) w.setProgressBar(fraction == null ? -1 : fraction)
  }
}

/** Load electron-updater, build the flow and hook the app events once. Null if that failed. */
function getFlow(): UpdateFlow | null {
  if (_flow) return _flow
  try {
    const { autoUpdater, CancellationToken } = loadUpdater()
    autoUpdater.logger = console
    // The flow decides what to download and when to install: no auto-download on
    // check, and no electron-updater install-on-quit (it would install the pending
    // file without asking the feed whether something newer is out).
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false
    const flow = new UpdateFlow({
      updater: autoUpdater,
      ui: electronUi,
      currentVersion: app.getVersion(),
      newCancelToken: () => new CancellationToken(),
      // Only used after a held quit, whose before-quit already ran the app's cleanup.
      exitApp: () => app.exit(0),
      log: (m) => console.log(`[autoUpdate] ${m}`)
    })
    autoUpdater.on('update-downloaded', (info) => flow.onDownloaded(info?.version))
    autoUpdater.on('download-progress', (p) => flow.onProgress(p?.percent))
    // A broken/unreachable feed degrades to "no update"; the flow reports it only for a manual check.
    autoUpdater.on('error', (err) => console.warn('[autoUpdate] update error:', err?.message || err))
    // Install on quit after "Later": hold the quit for a short feed re-check so the
    // NEWEST version is installed, never the one downloaded hours ago. The other
    // before-quit listeners (agent/pty cleanup) still run now; the flow then ends
    // with app.exit, so they don't run a second time.
    app.on('before-quit', (e) => {
      if (!flow.shouldHoldQuit()) return
      e.preventDefault()
      void flow.installOnQuit()
    })
    // Windows shutdown / log-off ('session-end', per window): Windows may kill the
    // process at any moment after it, so never hold the quit or start the silent NSIS
    // installer then (a half-run installer breaks the install). Not hooked on Linux:
    // a powerMonitor 'shutdown' listener makes Electron hold a logind shutdown
    // inhibitor for the whole session, and the AppImage swap is one quick file move.
    const seen = new WeakSet<BrowserWindow>()
    const watch = (w: BrowserWindow | null): void => {
      if (!w || w.isDestroyed() || seen.has(w)) return
      seen.add(w)
      w.on('session-end', () => flow.systemShuttingDown())
    }
    watch(_getWindow())
    app.on('browser-window-created', (_e, w) => watch(w))
    _flow = flow
    return flow
  } catch (err) {
    console.warn('[autoUpdate] init failed (non-fatal):', err)
    return null
  }
}

/**
 * Wire generic-feed auto-updates (electron-builder `publish: { provider: generic,
 * url: app.pixeloffice.org/download }`). The feed is latest-linux.yml / latest.yml,
 * whose artifact names match what electron-builder BUILT (see artifactName in
 * electron-builder.yml) — the served files carry the identical names, so the
 * download never 404s.
 *
 * Safety contract:
 *   - Runs ONLY in a packaged build (dev has no feed and no real version).
 *   - Every path is wrapped so an unreachable/missing feed can never crash the app
 *     — a failed update check is a no-op, the app keeps running its current build.
 *   - The install is NEVER silent: we download in the background, then ASK before
 *     quitting to install, so a running agent is never yanked out from under a user.
 *   - What gets installed is the feed's newest version at install time (see updateFlow.ts).
 */
export function initAutoUpdate(getWindow: () => BrowserWindow | null, opts: { delayMs?: number } = {}): void {
  // Remember the window resolver so a manual check can parent its dialogs even
  // in dev (where the rest of init is skipped).
  _getWindow = getWindow

  // Dev builds point at no feed and report a bogus version — never check.
  if (!app.isPackaged) return

  // Defer the require + first check until the window has finished loading (+ a short
  // delay), so neither competes with the first screen.
  const win = getWindow()
  runAfterFirstLoad(win && !win.isDestroyed() ? win.webContents : null, opts.delayMs ?? 4000, startChecks)
}

let _checksStarted = false
function startChecks(): void {
  if (_checksStarted) return
  const flow = getFlow()
  if (!flow) return
  _checksStarted = true
  try {
    void flow.check()
    // Hourly while the app runs (often for days, backgrounded to the tray). The tick
    // only compares timestamps; the feed is asked when a check is actually due.
    const tick = setInterval(() => flow.maybeCheck(CHECK_DUE_MS), TICK_MS)
    tick.unref?.()
    // Coming back to the app / the machine: one small yml GET if the last check is stale.
    app.on('browser-window-focus', () => { flow.maybeCheck(FOCUS_DUE_MS) })
    powerMonitor.on('resume', () => {
      const t = setTimeout(() => flow.maybeCheck(FOCUS_DUE_MS), RESUME_DELAY_MS)
      t.unref?.()
    })
  } catch (err) {
    console.warn('[autoUpdate] init failed (non-fatal):', err)
  }
}

/**
 * User-initiated update check (e.g. the tray "Check for Updates" item). Unlike the
 * silent background check, this ALWAYS gives feedback: up to date, downloading,
 * the "ready" box again (even after Later), or why it failed.
 * Safe to call in dev (explains updates are packaged-only) and before init.
 */
export function checkForUpdatesManually(): void {
  if (!app.isPackaged) {
    showBox({
      type: 'info', buttons: ['OK'], defaultId: 0,
      message: 'Updates unavailable in this build',
      detail: 'This is a development build. Automatic updates run only in the installed app.'
    }).catch(() => {})
    return
  }
  // A manual check before the deferred start loads + wires the updater on demand.
  const flow = getFlow()
  if (!flow) return
  flow.check({ manual: true }).catch((err) => {
    electronUi.notice('check-failed', app.getVersion(), String(err?.message || err || ''))
  })
}
