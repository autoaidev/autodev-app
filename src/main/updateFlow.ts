/**
 * updateFlow — which update to fetch and which one to install, kept apart from
 * electron so it can be unit-tested with a fake updater (test/autoUpdate.test.mts).
 * autoUpdate.ts wires it to electron-updater, dialogs and app events.
 *
 * The bug this exists for: electron-updater's quitAndInstall() installs whatever
 * file is in its pending cache, without asking the feed again. The app downloaded
 * an update, waited (6 h check cadence, a "Restart now" dialog left open, "Later"),
 * and when the user finally restarted it installed THAT version even though a newer
 * release was already published. Releases often come an hour apart, so users landed
 * on an intermediate version and had to update twice.
 *
 * The rule now: the feed decides. Right before any install (Restart now, or quit
 * after "Later") we ask the feed again with a short timeout. If it has something
 * newer than the download, we fetch that and install it instead. If the feed can't
 * be reached, we install what is downloaded. The prompt always names the version
 * that will actually be installed.
 *
 * Install on quit (after Later) holds the quit for that re-check, with an
 * "Updating AutoDev before it closes…" box up from the first moment. Further quit
 * requests during the hold are swallowed; the hold always ends by itself (install +
 * exit, the user's "Quit without updating", or the time caps). The app's other
 * before-quit listeners have run by then, so the flow ends with install() + exit
 * instead of quitAndInstall(), which would fire before-quit (and the cleanup) again.
 * No hold and no install while the OS ends the session (log-off, shutdown, SIGTERM).
 *
 * Not every copy can install by itself (UpdateMode):
 *   auto          AppImage / NSIS: install on Restart now, or on quit after Later.
 *   restart-only  .deb (and rpm/pacman): installing runs dpkg under pkexec/sudo,
 *                 which asks for a password, so never on quit; Restart now only.
 *   notify        Windows portable exe: it can't replace itself and the NSIS
 *                 installer would add a second, installed copy. Never download or
 *                 install; point the user at the new portable download.
 *
 * electron-updater keeps ONE pending download (a `pending/` folder). Starting a
 * download of another version deletes the old file first, so the flow forgets the
 * old one the moment a newer download starts. A download left over from an earlier
 * launch is never installed by itself: it is only reused when its sha512 matches
 * the feed's newest file, otherwise electron-updater deletes it and downloads the
 * newest (DownloadedUpdateHelper.getValidCachedUpdateFile).
 *
 * Keep this file free of imports: node's type-stripping test runner loads it as is.
 */

// ── Versions ──────────────────────────────────────────────────────────────────

export type Compare = (a: string, b: string) => number

function parseVersion(v: string): { nums: number[]; pre: string[] } {
  const s = String(v ?? '').trim().replace(/^v/i, '').split('+')[0]
  const dash = s.indexOf('-')
  const core = dash < 0 ? s : s.slice(0, dash)
  return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre: dash < 0 ? [] : s.slice(dash + 1).split('.') }
}

/**
 * Semver precedence (x.y.z[-pre]): <0, 0, >0. A fallback only: autoUpdate.ts passes
 * the `semver` package electron-updater itself uses.
 */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a)
  const y = parseVersion(b)
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length, 3); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0)
    if (d !== 0) return d < 0 ? -1 : 1
  }
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1 // 1.0.0 > 1.0.0-beta
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]
    const q = y.pre[i]
    if (p === undefined) return -1 // fewer identifiers sort first
    if (q === undefined) return 1
    const pn = /^\d+$/.test(p)
    const qn = /^\d+$/.test(q)
    if (pn && qn) { const d = Number(p) - Number(q); if (d !== 0) return d < 0 ? -1 : 1; continue } // beta.9 < beta.10
    if (pn !== qn) return pn ? -1 : 1 // numeric identifiers sort before alphanumeric ones
    if (p !== q) return p < q ? -1 : 1
  }
  return 0
}

// ── The decision ──────────────────────────────────────────────────────────────

/**
 * What the feed said. ok: its newest version, and whether electron-updater will
 * fetch it for this machine (`available`, its isUpdateAvailable: false for a staged
 * rollout or a too-old OS). Not ok: unreachable, timed out, bad yml, or `inactive`
 * (this copy cannot update itself: not an AppImage / installer).
 */
export type FeedCheck =
  | { ok: true; version: string; available?: boolean }
  | { ok: false; reason?: string; inactive?: boolean }

export interface UpdateState {
  /** The running app's version. */
  current: string
  /** Fully downloaded in this run and ready to install, or null. */
  downloaded: string | null
  /** Download in flight, or null. */
  downloading: string | null
}

/** 'background': a periodic/manual check. 'install': the user wants to install now (Restart now, or quit after Later). */
export type UpdatePurpose = 'background' | 'install'

export type UpdateAction =
  | { kind: 'none' } //                       nothing to do
  | { kind: 'download'; version: string } //  fetch this version (replacing any other download)
  | { kind: 'wait'; version: string } //      this version is already downloading
  | { kind: 'ready'; version: string } //     the download is the newest: offer it
  | { kind: 'install'; version: string } //   install the download now
  | { kind: 'discard' } //                    the feed no longer offers anything newer: drop the download

/**
 * Pure: given the running version, what is downloaded or downloading, and what the
 * feed said, decide the next step. The feed's newest version is the only download
 * target; when the feed can't be read (or won't serve its newest to this machine),
 * an install uses what is already downloaded.
 */
export function decideUpdate(s: UpdateState, feed: FeedCheck, purpose: UpdatePurpose, compare: Compare = compareVersions): UpdateAction {
  const newer = (a: string, b: string): boolean => compare(a, b) > 0
  const downloaded = s.downloaded && newer(s.downloaded, s.current) ? s.downloaded : null
  const downloading = s.downloading && newer(s.downloading, s.current) ? s.downloading : null
  const fallback = (): UpdateAction => {
    if (purpose === 'install') {
      if (downloaded) return { kind: 'install', version: downloaded }
      if (downloading) return { kind: 'wait', version: downloading }
    }
    return { kind: 'none' }
  }
  if (!feed.ok) return fallback()
  // Nothing newer than what runs (or the release was pulled from the feed).
  if (!newer(feed.version, s.current)) return s.downloaded || s.downloading ? { kind: 'discard' } : { kind: 'none' }
  // Newer, but electron-updater won't fetch it here (staged rollout / minimum OS).
  if (feed.available === false) return fallback()
  const target = feed.version
  if (downloaded && compare(downloaded, target) === 0) {
    return purpose === 'install' ? { kind: 'install', version: target } : { kind: 'ready', version: target }
  }
  if (downloading && compare(downloading, target) === 0) return { kind: 'wait', version: target }
  return { kind: 'download', version: target }
}

// ── The flow ──────────────────────────────────────────────────────────────────

/** The part of electron-updater's AppUpdater the flow uses (autoDownload=false, autoInstallOnAppQuit=false). */
export interface UpdaterPort {
  checkForUpdates(): Promise<{ isUpdateAvailable?: boolean; updateInfo?: { version?: string } } | null | undefined>
  downloadUpdate(cancellationToken?: any): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
  /** BaseUpdater (AppImage, deb, NSIS): run the installer now, without quitting. Absent on macOS. */
  install?(isSilent?: boolean, isForceRunAfter?: boolean): boolean
  /** BaseUpdater: the pending file install() would use (null: none). Absent on macOS. */
  readonly installerPath?: string | null
}

export interface CancelToken { cancel(): void }

/**
 * The pending file install() would use, as a real path: electron-updater's
 * DownloadedUpdateHelper.file. (LinuxUpdater's installerPath getter — .deb/.rpm/
 * pacman — shell-escapes it for its sudo command line, so `a b` reads `a\ b` and
 * does not exist on disk.) undefined: this updater has no pending-file notion.
 */
export function pendingFileOf(u: unknown): string | null | undefined {
  const helper = (u as { downloadedUpdateHelper?: { file?: string | null } | null }).downloadedUpdateHelper
  if (helper !== undefined) return helper?.file ?? null
  return (u as { installerPath?: string | null }).installerPath
}

export type UpdateMode = 'auto' | 'restart-only' | 'notify'

export type Notice = 'up-to-date' | 'downloading' | 'check-failed' | 'download-failed' | 'install-failed' | 'withdrawn' | 'inactive'

export interface UpdateUi {
  /**
   * "AutoDev <version> is ready — Restart now / Later". `mode` says what Later
   * means (auto: installs on quit; restart-only: next time). The signal closes it
   * (the result is then ignored).
   */
  ready(version: string, signal: AbortSignal, mode: UpdateMode): Promise<'restart' | 'later'>
  /**
   * "A newer version <version> is available — downloading…", shown while the flow
   * fetches it right before an install. One button: Cancel (restart) or Quit without
   * updating (quit). Resolves when that button is pressed; the signal closes it.
   */
  fetchingNewer(version: string, mode: 'restart' | 'quit', signal: AbortSignal): Promise<void>
  /** "Updating AutoDev before it closes…" while a held quit asks the feed. One button: Quit without updating. */
  quitHold(signal: AbortSignal): Promise<void>
  /** notify mode: "AutoDev <version> is available — Download / Later". */
  available(version: string, signal: AbortSignal): Promise<'download' | 'later'>
  /** notify mode: open the new version's download. */
  openDownload(version: string): void
  notice(kind: Notice, version: string, detail?: string): void
  /** Download progress 0..1 while the user waits on it, null to clear. */
  progress(fraction: number | null): void
}

export interface UpdateFlowDeps {
  updater: UpdaterPort
  ui: UpdateUi
  currentVersion: string
  newCancelToken(): CancelToken
  /**
   * End the app now, WITHOUT another before-quit: a held quit's before-quit has
   * already run the app's cleanup, and running it twice would, for one, send a
   * second SIGINT to external loops, which makes them skip their graceful teardown.
   */
  exitApp(): void
  mode?: UpdateMode
  /** Version order; defaults to compareVersions. */
  compare?: Compare
  /** Whether a file exists (the pending installer before an install). Defaults to "yes". */
  fileExists?: (path: string) => boolean
  /** Un-pin a stalled electron-updater check so the next one sends a new request. */
  resetCheck?: () => void
  now?: () => number
  log?: (msg: string) => void
  timing?: Partial<UpdateTiming>
}

export interface UpdateTiming {
  /** A background check that has not answered by then counts as failed (and is reset). */
  checkMs: number
  /** The same for a check the user asked for (they are waiting on the answer). */
  manualCheckMs: number
  /** Feed re-check before "Restart now" installs. */
  installCheckMs: number
  /** Feed re-check before an install on quit (the quit waits for it). */
  quitCheckMs: number
  /** Longest a quit waits for a newer download before quitting without updating. */
  quitDownloadMs: number
  /** If quitAndInstall did not take the app down by then, give up (exit, or tell the user). */
  installFallbackMs: number
  /** A failed check may be retried after this long (focus flapping must not hammer the feed). */
  retryFloorMs: number
}

const DEFAULT_TIMING: UpdateTiming = {
  checkMs: 90_000,
  manualCheckMs: 30_000,
  installCheckMs: 8000,
  quitCheckMs: 5000,
  quitDownloadMs: 5 * 60_000,
  installFallbackMs: 15_000,
  retryFloorMs: 2 * 60_000
}

type DownloadResult = 'ok' | 'failed' | 'cancelled'
interface Download { version: string; token: CancelToken; cancelled: boolean; done: Promise<DownloadResult> }

function unrefTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const t = setTimeout(fn, ms)
  ;(t as { unref?: () => void }).unref?.()
  return t
}
function errText(e: unknown): string {
  return String((e as { message?: string })?.message || e || 'unknown error')
}
/** A promise that never settles (a losing branch of a race). */
const never = <T>(): Promise<T> => new Promise<T>(() => {})
/** Resolve with `value` when the user presses the box's button, never when we close it ourselves. */
function pressed<T>(box: Promise<unknown>, signal: AbortSignal, value: T): Promise<T> {
  return box.then(() => (signal.aborted ? never<T>() : value), () => never<T>())
}

export class UpdateFlow {
  private readonly d: UpdateFlowDeps
  private readonly t: UpdateTiming
  private readonly mode: UpdateMode
  private readonly cmp: Compare
  private readonly now: () => number
  private readonly log: (msg: string) => void
  private downloaded: string | null = null
  private dl: Download | null = null
  private lastDownloadedEvent: string | null = null
  private prompt: { version: string; ac: AbortController } | null = null
  /** notify mode: the version last offered in the background this session. */
  private notified: string | null = null
  /** The user chose Later this session: no more prompts (auto mode: install on quit). */
  private deferred = false
  /** An install flow owns the updater (background checks stand aside). 'quit' = a held quit. */
  private busy: 'install' | 'quit' | null = null
  /** quitAndInstall was called: the next quit is the install's own. */
  private installing = false
  /** exitApp was called. */
  private exited = false
  private shuttingDown = false
  /** Ends a running quit hold right away (session end). */
  private endHold: (() => void) | null = null
  /** A user-facing wait (the "downloading a newer version" box) is showing progress. */
  private foreground = false
  private checking: Promise<FeedCheck> | null = null
  private lastAttemptAt = Number.NEGATIVE_INFINITY
  private lastOkAt = Number.NEGATIVE_INFINITY

  constructor(deps: UpdateFlowDeps) {
    this.d = deps
    this.t = { ...DEFAULT_TIMING, ...(deps.timing ?? {}) }
    this.mode = deps.mode ?? 'auto'
    this.cmp = deps.compare ?? compareVersions
    this.now = deps.now ?? Date.now
    this.log = deps.log ?? (() => {})
  }

  /** For tests and logs. */
  state(): UpdateState & { deferred: boolean; prompt: string | null; busy: string | null; mode: UpdateMode } {
    return { ...this.snapshot(), deferred: this.deferred, prompt: this.prompt?.version ?? null, busy: this.busy, mode: this.mode }
  }

  // ── events from the updater / the OS ──
  /** electron-updater 'update-downloaded': the authoritative version of the file now pending. */
  onDownloaded(version: string | undefined): void {
    if (version) this.lastDownloadedEvent = version
  }
  /** electron-updater 'download-progress' (percent 0..100). */
  onProgress(percent: number | undefined): void {
    if (this.foreground && typeof percent === 'number') this.d.ui.progress(Math.max(0, Math.min(1, percent / 100)))
  }
  /**
   * The OS is ending the session (log-off, shutdown, SIGTERM/SIGHUP): never hold
   * the quit or start an installer that may be killed half-way. A hold already
   * running ends now, without installing.
   */
  systemShuttingDown(): void {
    this.shuttingDown = true
    if (this.busy === 'quit' && !this.installing) {
      this.log('session ending: quitting without installing')
      this.cancelDownload()
      this.endHold?.()
      this.exitPlain()
    }
  }

  // ── checks ──
  /**
   * Check if due: a successful check is at least `minAgeMs` old and the last
   * attempt at least the retry floor. Returns whether a check started.
   */
  maybeCheck(minAgeMs: number): boolean {
    const t = this.now()
    if (this.busy || this.checking || this.exited) return false
    if (t - this.lastOkAt < minAgeMs || t - this.lastAttemptAt < this.t.retryFloorMs) return false
    void this.check()
    return true
  }

  /** A background (or, with manual, user-asked) check: fetch the newest, then offer it. */
  async check(opts: { manual?: boolean } = {}): Promise<void> {
    const manual = !!opts.manual
    if (this.busy || this.exited) return
    const feed = await this.fetchFeed(manual ? this.t.manualCheckMs : this.t.checkMs, true)
    if (this.busy || this.exited) return // an install started meanwhile; it asks the feed itself
    const a = decideUpdate(this.snapshot(), feed, 'background', this.cmp)
    this.log(`check: ${describeFeed(feed)} → ${a.kind}${'version' in a ? ` ${a.version}` : ''}`)
    if (!feed.ok && manual) {
      this.d.ui.notice(feed.inactive ? 'inactive' : 'check-failed', this.d.currentVersion, feed.reason)
      return
    }
    if (this.mode === 'notify') {
      if (a.kind === 'download') this.offerDownload(a.version, manual)
      else if (manual) this.d.ui.notice('up-to-date', this.d.currentVersion)
      return
    }
    switch (a.kind) {
      case 'none':
        if (manual) this.d.ui.notice('up-to-date', this.d.currentVersion)
        return
      case 'discard':
        this.discard()
        if (manual) this.d.ui.notice('up-to-date', this.d.currentVersion)
        return
      case 'ready':
        this.offer(a.version, manual)
        return
      case 'wait':
        if (manual) this.d.ui.notice('downloading', a.version)
        return
      case 'download': {
        if (manual) this.d.ui.notice('downloading', a.version)
        const r = await this.download(a.version)
        if (r === 'ok' && !this.busy && this.downloaded) this.offer(this.downloaded, manual)
        else if (r === 'failed' && manual) this.d.ui.notice('download-failed', a.version)
      }
    }
  }

  // ── installs ──
  /** "Restart now": ask the feed again, fetch a newer version if there is one, then install and relaunch. */
  async installNow(): Promise<void> {
    if (this.busy || this.installing || this.exited || this.mode === 'notify') return
    this.busy = 'install'
    try {
      this.closePrompt()
      const feed = await this.fetchFeed(this.t.installCheckMs)
      const a = decideUpdate(this.snapshot(), feed, 'install', this.cmp)
      this.log(`restart: ${describeFeed(feed)} → ${a.kind}${'version' in a ? ` ${a.version}` : ''}`)
      if (a.kind === 'install') return this.apply('restart')
      if (a.kind === 'download' || a.kind === 'wait') {
        await this.fetchThenInstall(a.version, 'restart')
        return
      }
      if (a.kind === 'discard') {
        this.discard()
        this.d.ui.notice('withdrawn', this.d.currentVersion)
        return
      }
      this.d.ui.notice('check-failed', this.d.currentVersion, feed.ok ? undefined : feed.reason)
    } finally {
      if (!this.installing) this.busy = null
    }
  }

  /**
   * before-quit, for every quit request:
   *   'hold'    preventDefault() and call installOnQuit() (it ends the app itself)
   *   'swallow' preventDefault() only: a hold is running and ends the app itself
   *   'pass'    let the quit go on
   */
  onBeforeQuit(): 'hold' | 'swallow' | 'pass' {
    if (this.installing || this.exited) return 'pass'
    if (this.busy === 'quit') return 'swallow'
    return this.shouldHoldQuit() ? 'hold' : 'pass'
  }

  /** True when a quit must wait for an install: auto mode, the user chose Later, an update is (being) downloaded. */
  shouldHoldQuit(): boolean {
    // busy: a Restart now flow (or a hold) already owns the install; a quit then just goes on.
    if (this.mode !== 'auto' || this.installing || this.exited || this.shuttingDown || this.busy) return false
    return this.deferred && (this.downloaded != null || (this.dl != null && !this.dl.cancelled))
  }

  /** Install on quit: ask the feed again, fetch a newer version if needed, install silently, exit. */
  async installOnQuit(): Promise<void> {
    if (this.installing || this.exited) return
    const box = new AbortController()
    // Everything from here on is inside the try: whatever throws, the hold ends in
    // exitPlain() below and never leaves later quits swallowed.
    try {
      this.busy = 'quit'
      this.closePrompt()
      // The window stays up with every agent already stopped: say why at once.
      // (If the box cannot be shown, the hold still ends by itself, just without it.)
      let userQuit: Promise<'user'> = never()
      try {
        userQuit = pressed(this.d.ui.quitHold(box.signal), box.signal, 'user' as const)
      } catch (e) {
        this.log(`quit: could not show the hold box (${errText(e)})`)
      }
      const sessionEnd = new Promise<'end'>((resolve) => { this.endHold = () => resolve('end') })
      const feed = await Promise.race([this.fetchFeed(this.t.quitCheckMs), userQuit, sessionEnd])
      box.abort()
      if (feed === 'end' || this.exited) return
      if (feed === 'user') {
        this.log('quit: user chose to quit without updating')
        this.cancelDownload()
        return this.exitPlain()
      }
      const a = decideUpdate(this.snapshot(), feed, 'install', this.cmp)
      this.log(`quit: ${describeFeed(feed)} → ${a.kind}${'version' in a ? ` ${a.version}` : ''}`)
      if (a.kind === 'install') return this.apply('quit')
      if (a.kind === 'download' || a.kind === 'wait') {
        if ((await this.fetchThenInstall(a.version, 'quit', sessionEnd)) === 'installed') return
      } else if (a.kind === 'discard') {
        this.discard()
      }
    } catch (e) {
      this.log(`quit: install failed (${errText(e)})`)
    } finally {
      box.abort()
      this.endHold = null
    }
    if (!this.installing) this.exitPlain()
  }

  // ── internals ──
  private snapshot(): UpdateState {
    return {
      current: this.d.currentVersion,
      downloaded: this.downloaded,
      downloading: this.dl && !this.dl.cancelled ? this.dl.version : null
    }
  }

  /**
   * Ask the feed (deduped; electron-updater dedupes too). No answer within
   * `timeoutMs` reads as "unreachable"; with `reset`, the stalled request is also
   * dropped (here and in electron-updater) so later checks send a fresh one.
   */
  private fetchFeed(timeoutMs: number, reset = false): Promise<FeedCheck> {
    this.lastAttemptAt = this.now()
    if (!this.checking) {
      const run = this.d.updater.checkForUpdates().then(
        (r): FeedCheck => {
          if (!r) return { ok: false, inactive: true, reason: 'this copy of AutoDev cannot update itself' }
          const v = r.updateInfo?.version
          if (!v) return { ok: false, reason: 'the update feed did not name a version' }
          this.lastOkAt = this.now()
          return { ok: true, version: v, available: r.isUpdateAvailable !== false }
        },
        (e): FeedCheck => ({ ok: false, reason: errText(e) })
      )
      this.checking = run
      void run.finally(() => { if (this.checking === run) this.checking = null })
    }
    const p = this.checking
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<FeedCheck>((resolve) => {
      timer = unrefTimer(() => {
        if (reset && this.checking === p) {
          this.log(`check: no answer in ${Math.round(timeoutMs / 1000)} s; dropping the stalled request`)
          this.checking = null
          this.d.resetCheck?.()
        }
        resolve({ ok: false, reason: `the update server did not answer in ${Math.round(timeoutMs / 1000)} s` })
      }, timeoutMs)
    })
    return Promise.race([p, timeout]).finally(() => { if (timer) clearTimeout(timer) })
  }

  /** Download `version` (one at a time). A download of another version is cancelled first. */
  private download(version: string): Promise<DownloadResult> {
    if (this.dl && !this.dl.cancelled && this.cmp(this.dl.version, version) === 0) return this.dl.done
    const prev = this.dl
    if (prev && !prev.cancelled) {
      this.log(`cancelling the ${prev.version} download: ${version} is newer`)
      prev.cancelled = true
      prev.token.cancel()
    }
    // The pending cache holds one update and the new download replaces the old file:
    // stop offering it now, so no prompt can install a file that is being deleted.
    this.downloaded = null
    this.closePrompt()
    const entry: Download = { version, token: this.d.newCancelToken(), cancelled: false, done: null as unknown as Promise<DownloadResult> }
    const run = async (): Promise<DownloadResult> => {
      if (prev) await prev.done // electron-updater runs one download at a time
      if (entry.cancelled) return 'cancelled'
      this.lastDownloadedEvent = null
      try {
        await this.d.updater.downloadUpdate(entry.token)
      } catch (e) {
        if (entry.cancelled) return 'cancelled'
        this.log(`download of ${version} failed: ${errText(e)}`)
        return 'failed'
      }
      if (entry.cancelled) return 'cancelled'
      this.downloaded = this.lastDownloadedEvent ?? version
      this.log(`downloaded ${this.downloaded}`)
      return 'ok'
    }
    entry.done = run().finally(() => { if (this.dl === entry) this.dl = null })
    this.dl = entry
    return entry.done
  }

  private cancelDownload(): void {
    const cur = this.dl
    if (!cur || cur.cancelled) return
    cur.cancelled = true
    cur.token.cancel()
  }

  /** Before an install: fetch the newer version with a "downloading…" box up, then install it. */
  private async fetchThenInstall(version: string, mode: 'restart' | 'quit', sessionEnd: Promise<'end'> = never()): Promise<'installed' | 'cancelled' | 'failed'> {
    const ac = new AbortController()
    const userStop = pressed(this.d.ui.fetchingNewer(version, mode, ac.signal), ac.signal, 'user' as const)
    const cap = mode === 'quit'
      ? new Promise<'timeout'>((resolve) => unrefTimer(() => resolve('timeout'), this.t.quitDownloadMs))
      : never<'timeout'>()
    this.foreground = true
    const got = this.download(version)
    const r = await Promise.race([got, userStop, cap, sessionEnd])
    this.foreground = false
    ac.abort()
    this.d.ui.progress(null)
    if (r === 'end' || this.exited) return 'cancelled'
    if (r === 'ok' && this.downloaded) {
      this.apply(mode)
      return 'installed'
    }
    if (r === 'user' && mode === 'restart') {
      // Cancel the restart, not the download: offer it again once it is ready.
      void got.then((res) => { if (res === 'ok' && !this.busy && this.downloaded) this.offer(this.downloaded, true) })
      return 'cancelled'
    }
    if (r === 'user' || r === 'timeout') {
      this.log(`quit: not waiting for ${version} (${r === 'user' ? 'user chose to quit' : 'download took too long'})`)
      this.cancelDownload()
      return r === 'user' ? 'cancelled' : 'failed'
    }
    if (mode === 'restart' && r !== 'cancelled') this.d.ui.notice('download-failed', version)
    return 'failed'
  }

  /**
   * Hand over to electron-updater. Restart: quitAndInstall shows the installer and
   * relaunches (a normal quit). Quit (the quit is already held): install silently
   * right here, then exit without a second before-quit.
   */
  private apply(mode: 'restart' | 'quit'): void {
    const version = this.downloaded ?? '?'
    if (this.shuttingDown || this.exited) {
      // e.g. Windows log-off began during the hold: a silent installer could be killed half-way.
      this.log(`not installing ${version}: the session is ending`)
      return this.exitPlain()
    }
    const u = this.d.updater
    // Never let electron-updater remove the running AppImage without a replacement:
    // its doInstall() unlinks $APPIMAGE before moving the pending file in.
    const pending = pendingFileOf(u)
    if (pending !== undefined && (pending === null || !(this.d.fileExists ?? (() => true))(pending))) {
      this.log(`not installing ${version}: the downloaded file is gone (${pending ?? 'none'})`)
      this.downloaded = null
      this.installing = false
      this.busy = null
      if (mode === 'quit') return this.exitPlain()
      this.d.ui.notice('install-failed', version)
      return
    }
    this.installing = true
    this.busy = mode === 'restart' ? 'install' : 'quit'
    this.log(`installing ${version} (${mode})`)
    if (mode === 'quit' && typeof u.install === 'function') {
      let ok = false
      try { ok = u.install(true, false) } catch (e) { this.log(`install failed: ${errText(e)}`) }
      if (!ok) this.log('install did not start; quitting without it (the next launch offers it again)')
      this.exitPlain()
      return
    }
    let threw = false
    try {
      if (mode === 'restart') u.quitAndInstall(false, true)
      else u.quitAndInstall(true, false)
    } catch (e) {
      threw = true
      this.log(`quitAndInstall failed: ${errText(e)}`)
    }
    const giveUp = (): void => {
      if (this.exited) return
      this.installing = false
      this.busy = null
      if (mode === 'quit') return this.exitPlain()
      this.d.ui.notice('install-failed', version)
    }
    // quitAndInstall reports failure only through its 'error' event and by NOT quitting.
    if (threw) giveUp()
    else unrefTimer(() => { this.log('install did not quit the app'); giveUp() }, this.t.installFallbackMs)
  }

  private exitPlain(): void {
    if (this.exited) return
    this.exited = true
    this.busy = null
    this.d.exitApp()
  }

  private discard(): void {
    this.cancelDownload()
    this.downloaded = null
    this.closePrompt()
  }

  /** Offer the downloaded version (once per version; after Later only when the user asks). */
  private offer(version: string, force: boolean): void {
    if (this.prompt && this.cmp(this.prompt.version, version) === 0) return
    if (this.deferred && !force) {
      this.log(`${version} downloaded; ${this.mode === 'auto' ? 'installs on quit' : 'offered again next time'} (user chose Later)`)
      return
    }
    this.closePrompt()
    const ac = new AbortController()
    const p = { version, ac }
    this.prompt = p
    let box: Promise<'restart' | 'later'>
    try { box = this.d.ui.ready(version, ac.signal, this.mode) } catch (e) {
      this.prompt = null
      this.log(`could not show the ready box: ${errText(e)}`)
      return
    }
    box.then(
      (choice) => {
        if (this.prompt === p) this.prompt = null
        if (ac.signal.aborted) return
        if (choice === 'restart') void this.installNow()
        else {
          this.deferred = true
          this.log(`Later: ${version} ${this.mode === 'auto' ? 'installs on quit' : 'waits for a restart'}`)
        }
      },
      () => { if (this.prompt === p) this.prompt = null }
    )
  }

  /** notify mode: point at the new download (once per version in the background; always when asked). */
  private offerDownload(version: string, force: boolean): void {
    if (this.prompt && this.cmp(this.prompt.version, version) === 0) return
    if (!force && this.notified && this.cmp(this.notified, version) === 0) return
    this.notified = version
    this.closePrompt()
    const ac = new AbortController()
    const p = { version, ac }
    this.prompt = p
    let box: Promise<'download' | 'later'>
    try { box = this.d.ui.available(version, ac.signal) } catch (e) {
      this.prompt = null
      this.log(`could not show the download box: ${errText(e)}`)
      return
    }
    box.then(
      (choice) => {
        if (this.prompt === p) this.prompt = null
        if (!ac.signal.aborted && choice === 'download') this.d.ui.openDownload(version)
      },
      () => { if (this.prompt === p) this.prompt = null }
    )
  }

  private closePrompt(): void {
    const p = this.prompt
    this.prompt = null
    p?.ac.abort()
  }
}

function describeFeed(feed: FeedCheck): string {
  if (!feed.ok) return `feed unreachable (${feed.reason})`
  return `feed ${feed.version}${feed.available === false ? ' (not offered to this machine)' : ''}`
}
