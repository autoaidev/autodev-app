import { app, dialog, powerMonitor, session, shell, BrowserWindow, type MessageBoxOptions, type MessageBoxReturnValue } from 'electron'
import type { AppUpdater } from 'electron-updater'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { runAfterFirstLoad } from './deferredStart'
import { keepAppImageName, runningFromAppImage } from './appImage'
import { macCanSelfUpdate, macDmgUrl } from './macUpdate'
import { compareVersions, UpdateFlow, type Compare, type Notice, type UpdateMode, type UpdaterPort, type UpdateUi } from './updateFlow'

// electron-updater is LAZY-required: its module graph (fs-extra, js-yaml, semver,
// lazy-val, builder-util-runtime…) cost 78–108 ms of synchronous require on the main
// thread BEFORE app-ready, for a check that only needs to run once the window is up.
// A plain `require` (not an ESM import) keeps it a runtime load of the externalized
// CJS package; `.autoUpdater` is a getter on its exports, so no default-interop dance.
// Dev builds never load it at all.
type Ctor = abstract new (...args: never[]) => unknown
type UpdaterModule = {
  autoUpdater: AppUpdater
  CancellationToken: new () => { cancel(): void }
  AppImageUpdater?: Ctor
  DebUpdater?: Ctor
  RpmUpdater?: Ctor
  PacmanUpdater?: Ctor
}
function loadUpdater(): UpdaterModule {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('electron-updater') as UpdaterModule & { default?: UpdaterModule }
  return mod.autoUpdater ? mod : mod.default!
}

/** The semver package electron-updater itself compares with (prerelease tags included). */
function semverCompare(): Compare {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const semver = require('semver') as { compare(a: string, b: string): number }
    return (a, b) => {
      try { return semver.compare(a, b) } catch { return compareVersions(a, b) } // not semver: best effort
    }
  } catch {
    return compareVersions
  }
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

/**
 * How this copy can update (see UpdateMode in updateFlow.ts):
 *  - the Windows portable exe can't replace itself, and the NSIS setup it would run
 *    leaves a second, installed copy: notify only;
 *  - .deb / .rpm / pacman installs run the package manager under pkexec/sudo (a
 *    password prompt): Restart now only, never silently on quit;
 *  - AppImage and the NSIS install: auto.
 */
function updateMode(mod: UpdaterModule): UpdateMode {
  if (process.platform === 'win32' && process.env['PORTABLE_EXECUTABLE_DIR']) return 'notify'
  // Squirrel.Mac only applies an update to a Developer ID-signed app. An unsigned
  // or ad-hoc build would fail every check, so offer the new disk image instead.
  if (process.platform === 'darwin' && !macCanSelfUpdate(process.execPath)) return 'notify'
  const u = mod.autoUpdater as unknown
  if ([mod.DebUpdater, mod.RpmUpdater, mod.PacmanUpdater].some((C) => typeof C === 'function' && u instanceof C)) return 'restart-only'
  return 'auto'
}

/**
 * electron-updater picks its AppImage updater for any Linux build without a
 * package-type marker, and trusts $APPIMAGE. That variable is inherited: a non-
 * AppImage copy (linux-unpacked, an extracted run) started from a terminal inside
 * ANOTHER AppImage would delete and replace that other file. Only let the AppImage
 * updater act when this executable runs from inside the mounted $APPDIR.
 */
function foreignAppImage(mod: UpdaterModule): boolean {
  const C = mod.AppImageUpdater
  if (process.platform !== 'linux' || typeof C !== 'function' || !((mod.autoUpdater as unknown) instanceof C)) return false
  return !!process.env['APPIMAGE'] && !runningFromAppImage(process.env, process.execPath)
}
/** An updater that does nothing: checks report "this copy cannot update itself". */
const INACTIVE_UPDATER: UpdaterPort = {
  checkForUpdates: () => Promise.resolve(null),
  downloadUpdate: () => Promise.reject(new Error('this copy of AutoDev cannot update itself')),
  quitAndInstall: () => {}
}

/** The feed folder from the packaged app-update.yml (electron-builder `publish.url`). */
function feedBaseUrl(): string | null {
  try {
    const yml = readFileSync(join(process.resourcesPath, 'app-update.yml'), 'utf8')
    const m = /^url:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(yml)
    return m && /^https?:\/\//.test(m[1]) ? m[1].replace(/\/+$/, '') : null
  } catch {
    return null
  }
}
/** The portable exe of `version`, named as electron-builder.yml `portable.artifactName` builds it. */
function portableUrl(version: string): string | null {
  const base = feedBaseUrl()
  if (process.platform === 'darwin') return macDmgUrl(base, version, process.arch)
  return base ? `${base}/AutoDev-${encodeURIComponent(version)}-portable.exe` : null
}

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
    detail: d ? `${d[0].toUpperCase()}${d.slice(1)}. Please try again later.` : 'The update server was unreachable. Please try again later.'
  }),
  'download-failed': (v) => ({
    type: 'warning',
    message: `Could not download AutoDev ${v}`,
    detail: 'Check your connection, then try again with Check for Updates in the tray menu.'
  }),
  'install-failed': (v) => ({
    type: 'warning',
    message: `Could not install AutoDev ${v}`,
    detail: 'AutoDev kept running the current version. Try again with Check for Updates in the tray menu, or install the latest version from the download page.'
  }),
  withdrawn: (v) => ({ type: 'info', message: 'No update to install', detail: `AutoDev ${v} is already the newest version available.` }),
  inactive: () => ({
    type: 'info',
    message: 'This copy of AutoDev can’t update itself',
    detail: 'It isn’t running from the AppImage or the installer (for example, it was started by the npm launcher or from an unpacked folder). Install the latest version from the AutoDev download page.'
  })
}

// The ONLY update UI: our own boxes. (checkForUpdatesAndNotify used to add an OS
// notification on top of our "ready" box, claiming an install on exit that never ran.)
const electronUi: UpdateUi = {
  ready: (version, signal, mode) =>
    showBox({
      type: 'info',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
      signal,
      message: `AutoDev ${version} is ready`,
      detail: mode === 'restart-only'
        ? 'The update has been downloaded. Restart AutoDev to install it; installing asks for your password.'
        : 'The update has been downloaded. Restart AutoDev to install it, or choose Later and it installs when you quit.'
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
  quitHold: (signal) =>
    showBox({
      type: 'info',
      buttons: ['Quit without updating'],
      defaultId: 0,
      cancelId: 0,
      signal,
      message: 'Updating AutoDev before it closes…',
      detail: 'Checking that the newest version gets installed. AutoDev closes by itself in a moment.'
    }).then(() => undefined),
  available: (version, signal) => {
    const url = portableUrl(version)
    return showBox({
      type: 'info',
      buttons: url ? ['Download', 'Later'] : ['OK'],
      defaultId: 0,
      cancelId: url ? 1 : 0,
      signal,
      message: `AutoDev ${version} is available`,
      detail: process.platform === 'darwin'
        ? 'This Mac build isn’t signed with a Developer ID, so it can’t update itself. Download the new disk image and replace AutoDev in Applications.'
        : 'This is the portable version, which can’t update itself. Download the new portable version and use it in place of this file.'
    }).then((r) => (url && r.response === 0 ? 'download' : 'later'))
  },
  openDownload: (version) => {
    const url = portableUrl(version)
    if (url) shell.openExternal(url).catch((e) => console.warn('[autoUpdate] could not open the download:', e?.message || e))
  },
  notice: (kind, version, detail) => {
    showBox({ buttons: ['OK'], defaultId: 0, ...NOTICES[kind](version, detail) }).catch(() => {})
  },
  progress: (fraction) => {
    const w = _getWindow()
    if (w && !w.isDestroyed()) w.setProgressBar(fraction == null ? -1 : fraction)
  }
}

/**
 * End the app after a held quit. app.exit() skips will-quit, so run its listeners
 * here (index.ts flushes the office sign-in token there; a rotation during the hold
 * would otherwise be lost) and give the cookie store a moment to flush.
 */
function exitAfterHold(): void {
  try { app.emit('will-quit', { preventDefault() {}, defaultPrevented: false }) } catch (e) { console.warn('[autoUpdate] will-quit listeners failed:', e) }
  let flushed: Promise<unknown> = Promise.resolve()
  try { flushed = session.defaultSession.cookies.flushStore() } catch { /* no session yet */ }
  const cap = new Promise((r) => setTimeout(r, 1000))
  void Promise.race([flushed.catch(() => {}), cap]).finally(() => app.exit(0))
}

/** Load electron-updater, build the flow and hook the app events once. Null if that failed. */
function getFlow(): UpdateFlow | null {
  if (_flow) return _flow
  try {
    const mod = loadUpdater()
    const { autoUpdater, CancellationToken } = mod
    autoUpdater.logger = console
    // The flow decides what to download and when to install: no auto-download on
    // check, and no electron-updater install-on-quit (it would install the pending
    // file without asking the feed whether something newer is out).
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false
    const mode = updateMode(mod)
    const foreign = foreignAppImage(mod)
    if (foreign) console.warn(`[autoUpdate] $APPIMAGE (${process.env['APPIMAGE']}) is not this app (${process.execPath}); updates are off for this copy`)
    const flow = new UpdateFlow({
      updater: foreign ? INACTIVE_UPDATER : autoUpdater,
      ui: electronUi,
      currentVersion: app.getVersion(),
      mode,
      compare: semverCompare(),
      fileExists: (p) => existsSync(p),
      newCancelToken: () => new CancellationToken(),
      // A stalled request (Electron's net has no socket timeout) pins electron-updater's
      // in-flight check, and every later checkForUpdates() would return it again.
      resetCheck: () => { (autoUpdater as unknown as { checkForUpdatesPromise: unknown }).checkForUpdatesPromise = null },
      // Only used after a held quit, whose before-quit already ran the app's cleanup.
      exitApp: exitAfterHold,
      log: (m) => console.log(`[autoUpdate] ${m}`)
    })
    console.log(`[autoUpdate] mode: ${mode}`)
    autoUpdater.on('update-downloaded', (info) => flow.onDownloaded(info?.version))
    autoUpdater.on('download-progress', (p) => flow.onProgress(p?.percent))
    // A broken/unreachable feed degrades to "no update"; the flow reports it only for a manual check.
    autoUpdater.on('error', (err) => console.warn('[autoUpdate] update error:', err?.message || err))
    // A versioned AppImage (AutoDev-<ver>-x86_64.AppImage) is replaced under the new
    // version's name; keep the old name launching it. Runs inside doInstall, before
    // the new AppImage starts, while $APPIMAGE still names the old file.
    // The links it makes are recorded in userData, so it never mistakes the user's own links for its own.
    ;(autoUpdater as unknown as NodeJS.EventEmitter).on('appimage-filename-updated', (dest: string) => {
      keepAppImageName(process.env['APPIMAGE'] ?? '', dest, {
        stateFile: join(app.getPath('userData'), 'appimage-links.json'),
        log: (m) => console.log(`[autoUpdate] ${m}`)
      })
    })
    // Install on quit after "Later": hold the quit for a short feed re-check so the
    // NEWEST version is installed, never the one downloaded hours ago. The other
    // before-quit listeners (agent/pty cleanup) still run now; the flow then ends
    // with app.exit, so they don't run a second time. Further quit requests during
    // the hold are swallowed: the hold always ends by itself.
    app.on('before-quit', (e) => {
      const r = flow.onBeforeQuit()
      if (r === 'pass') return
      e.preventDefault()
      if (r === 'hold') void flow.installOnQuit()
    })
    // The OS ending the session: no hold, no install (an installer killed half-way
    // breaks the install).
    //  - Windows log-off / shutdown: 'session-end' on each window.
    //  - Linux / macOS: logout and shutdown reach us as SIGTERM (or SIGHUP), which
    //    Electron turns into a quit. A JS listener runs first and takes over that
    //    signal, so it flags the session end and then quits the same way. (A
    //    powerMonitor 'shutdown' listener would hold a logind shutdown inhibitor for
    //    the whole session, and would miss a plain logout.)
    const seen = new WeakSet<BrowserWindow>()
    const watch = (w: BrowserWindow | null): void => {
      if (!w || w.isDestroyed() || seen.has(w)) return
      seen.add(w)
      w.on('session-end', () => flow.systemShuttingDown())
    }
    watch(_getWindow())
    app.on('browser-window-created', (_e, w) => watch(w))
    if (process.platform !== 'win32') {
      for (const sig of ['SIGTERM', 'SIGHUP'] as const) {
        process.on(sig, () => {
          console.log(`[autoUpdate] ${sig}: the session is ending`)
          flow.systemShuttingDown()
          app.quit()
        })
      }
    }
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
