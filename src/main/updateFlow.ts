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
 * Install on quit (after Later) holds the quit for that re-check. The app's other
 * before-quit listeners have run by then, so the flow ends with install() + exit
 * instead of quitAndInstall(), which would fire before-quit (and the cleanup) again.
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

function parseVersion(v: string): { nums: number[]; pre: string } {
  const s = String(v ?? '').trim().replace(/^v/i, '').split('+')[0]
  const dash = s.indexOf('-')
  const core = dash < 0 ? s : s.slice(0, dash)
  return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre: dash < 0 ? '' : s.slice(dash + 1) }
}

/** Semver-ish compare (x.y.z with an optional -prerelease): <0, 0, >0. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a)
  const y = parseVersion(b)
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length, 3); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0)
    if (d !== 0) return d < 0 ? -1 : 1
  }
  if (x.pre === y.pre) return 0
  if (!x.pre) return 1 // 1.0.0 > 1.0.0-beta
  if (!y.pre) return -1
  return x.pre < y.pre ? -1 : 1
}
const newer = (a: string, b: string): boolean => compareVersions(a, b) > 0
const same = (a: string, b: string): boolean => compareVersions(a, b) === 0

// ── The decision ──────────────────────────────────────────────────────────────

/** What the feed said: its newest version, or that it could not be read (offline, timeout, bad yml). */
export type FeedCheck = { ok: true; version: string } | { ok: false; reason?: string }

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
 * feed said, decide the next step. The feed's newest version is the only install
 * target; when the feed can't be read, an install uses what is already downloaded.
 */
export function decideUpdate(s: UpdateState, feed: FeedCheck, purpose: UpdatePurpose): UpdateAction {
  const downloaded = s.downloaded && newer(s.downloaded, s.current) ? s.downloaded : null
  const downloading = s.downloading && newer(s.downloading, s.current) ? s.downloading : null
  if (!feed.ok) {
    if (purpose === 'install') {
      if (downloaded) return { kind: 'install', version: downloaded }
      if (downloading) return { kind: 'wait', version: downloading }
    }
    return { kind: 'none' }
  }
  // Nothing newer than what runs (or the release was pulled from the feed).
  if (!newer(feed.version, s.current)) return s.downloaded || s.downloading ? { kind: 'discard' } : { kind: 'none' }
  const target = feed.version
  if (downloaded && same(downloaded, target)) {
    return purpose === 'install' ? { kind: 'install', version: target } : { kind: 'ready', version: target }
  }
  if (downloading && same(downloading, target)) return { kind: 'wait', version: target }
  return { kind: 'download', version: target }
}

// ── The flow ──────────────────────────────────────────────────────────────────

/** The part of electron-updater's AppUpdater the flow uses (autoDownload=false, autoInstallOnAppQuit=false). */
export interface UpdaterPort {
  checkForUpdates(): Promise<{ updateInfo?: { version?: string } } | null | undefined>
  downloadUpdate(cancellationToken?: any): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
  /** BaseUpdater (AppImage, deb, NSIS): run the installer now, without quitting. Absent on macOS. */
  install?(isSilent?: boolean, isForceRunAfter?: boolean): boolean
}

export interface CancelToken { cancel(): void }

export type Notice = 'up-to-date' | 'downloading' | 'check-failed' | 'download-failed' | 'withdrawn'

export interface UpdateUi {
  /** "AutoDev <version> is ready — Restart now / Later". The signal closes it (the result is then ignored). */
  ready(version: string, signal: AbortSignal): Promise<'restart' | 'later'>
  /**
   * "A newer version <version> is available — downloading…", shown while the flow
   * fetches it right before an install. One button: Cancel (restart) or Quit without
   * updating (quit). Resolves when that button is pressed; the signal closes it.
   */
  fetchingNewer(version: string, mode: 'restart' | 'quit', signal: AbortSignal): Promise<void>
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
  now?: () => number
  log?: (msg: string) => void
  timing?: Partial<UpdateTiming>
}

export interface UpdateTiming {
  /** Feed re-check before "Restart now" installs. */
  installCheckMs: number
  /** Feed re-check before an install on quit (the quit waits for it). */
  quitCheckMs: number
  /** Longest a quit waits for a newer download before quitting without updating. */
  quitDownloadMs: number
  /** If quitAndInstall did not take the app down by then, give up (exit, or let the user retry). */
  installFallbackMs: number
  /** A failed check may be retried after this long (focus flapping must not hammer the feed). */
  retryFloorMs: number
}

const DEFAULT_TIMING: UpdateTiming = {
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

export class UpdateFlow {
  private readonly d: UpdateFlowDeps
  private readonly t: UpdateTiming
  private readonly now: () => number
  private readonly log: (msg: string) => void
  private downloaded: string | null = null
  private dl: Download | null = null
  private lastDownloadedEvent: string | null = null
  private prompt: { version: string; ac: AbortController } | null = null
  /** The user chose Later this session: no more prompts, install on quit. */
  private deferred = false
  /** An install flow owns the updater (background checks stand aside). */
  private busy: 'install' | 'quit' | null = null
  /** quitAndInstall was called: the next quit is the install's own. */
  private installing = false
  /** The next quit is ours and must go through untouched. */
  private passQuit = false
  private shuttingDown = false
  /** A user-facing wait (the "downloading a newer version" box) is showing progress. */
  private foreground = false
  private checking: Promise<FeedCheck> | null = null
  private lastAttemptAt = Number.NEGATIVE_INFINITY
  private lastOkAt = Number.NEGATIVE_INFINITY

  constructor(deps: UpdateFlowDeps) {
    this.d = deps
    this.t = { ...DEFAULT_TIMING, ...(deps.timing ?? {}) }
    this.now = deps.now ?? Date.now
    this.log = deps.log ?? (() => {})
  }

  /** For tests and logs. */
  state(): UpdateState & { deferred: boolean; prompt: string | null; busy: string | null } {
    return { ...this.snapshot(), deferred: this.deferred, prompt: this.prompt?.version ?? null, busy: this.busy }
  }

  // ── events from the updater ──
  /** electron-updater 'update-downloaded': the authoritative version of the file now pending. */
  onDownloaded(version: string | undefined): void {
    if (version) this.lastDownloadedEvent = version
  }
  /** electron-updater 'download-progress' (percent 0..100). */
  onProgress(percent: number | undefined): void {
    if (this.foreground && typeof percent === 'number') this.d.ui.progress(Math.max(0, Math.min(1, percent / 100)))
  }
  /** OS shutdown / log-off: never hold the quit or start an install then. */
  systemShuttingDown(): void {
    this.shuttingDown = true
  }

  // ── checks ──
  /**
   * Check if due: a successful check is at least `minAgeMs` old and the last
   * attempt at least the retry floor. Returns whether a check started.
   */
  maybeCheck(minAgeMs: number): boolean {
    const t = this.now()
    if (this.busy || this.checking) return false
    if (t - this.lastOkAt < minAgeMs || t - this.lastAttemptAt < this.t.retryFloorMs) return false
    void this.check()
    return true
  }

  /** A background (or, with manual, user-asked) check: fetch the newest, then offer it. */
  async check(opts: { manual?: boolean } = {}): Promise<void> {
    const manual = !!opts.manual
    if (this.busy) return
    const feed = await this.fetchFeed()
    if (this.busy) return // an install started meanwhile; it asks the feed itself
    const a = decideUpdate(this.snapshot(), feed, 'background')
    this.log(`check: feed ${feed.ok ? feed.version : `unreachable (${feed.reason})`} → ${a.kind}${'version' in a ? ` ${a.version}` : ''}`)
    switch (a.kind) {
      case 'none':
        if (manual && feed.ok) this.d.ui.notice('up-to-date', this.d.currentVersion)
        else if (manual && !feed.ok) this.d.ui.notice('check-failed', this.d.currentVersion, feed.reason)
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
    if (this.busy || this.installing) return
    this.busy = 'install'
    try {
      this.closePrompt()
      const feed = await this.fetchFeed(this.t.installCheckMs)
      const a = decideUpdate(this.snapshot(), feed, 'install')
      this.log(`restart: feed ${feed.ok ? feed.version : `unreachable (${feed.reason})`} → ${a.kind}${'version' in a ? ` ${a.version}` : ''}`)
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
   * before-quit: true when the quit must wait for an install (the user chose Later
   * and an update is downloaded or downloading). The caller then preventDefault()s
   * and calls installOnQuit(), which quits by itself.
   */
  shouldHoldQuit(): boolean {
    if (this.installing || this.passQuit || this.shuttingDown || this.busy === 'quit') return false
    return this.deferred && (this.downloaded != null || (this.dl != null && !this.dl.cancelled))
  }

  /** Install on quit: ask the feed again, fetch a newer version if needed, install silently, quit. */
  async installOnQuit(): Promise<void> {
    if (this.installing) return
    this.busy = 'quit'
    this.closePrompt()
    try {
      const feed = await this.fetchFeed(this.t.quitCheckMs)
      const a = decideUpdate(this.snapshot(), feed, 'install')
      this.log(`quit: feed ${feed.ok ? feed.version : `unreachable (${feed.reason})`} → ${a.kind}${'version' in a ? ` ${a.version}` : ''}`)
      if (a.kind === 'install') return this.apply('quit')
      if (a.kind === 'download' || a.kind === 'wait') {
        if ((await this.fetchThenInstall(a.version, 'quit')) === 'installed') return
      } else if (a.kind === 'discard') {
        this.discard()
      }
    } catch (e) {
      this.log(`quit: install failed (${errText(e)})`)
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

  /** Ask the feed (deduped; electron-updater dedupes too). A timeout reads as "unreachable". */
  private fetchFeed(timeoutMs?: number): Promise<FeedCheck> {
    this.lastAttemptAt = this.now()
    if (!this.checking) {
      const run = this.d.updater.checkForUpdates().then(
        (r): FeedCheck => {
          const v = r?.updateInfo?.version
          if (!v) return { ok: false, reason: 'updater inactive' }
          this.lastOkAt = this.now()
          return { ok: true, version: v }
        },
        (e): FeedCheck => ({ ok: false, reason: errText(e) })
      )
      this.checking = run
      void run.finally(() => { if (this.checking === run) this.checking = null })
    }
    const p = this.checking
    if (!timeoutMs) return p
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<FeedCheck>((resolve) => {
      timer = unrefTimer(() => resolve({ ok: false, reason: `no answer in ${Math.round(timeoutMs / 1000)} s` }), timeoutMs)
    })
    return Promise.race([p, timeout]).finally(() => { if (timer) clearTimeout(timer) })
  }

  /** Download `version` (one at a time). A download of another version is cancelled first. */
  private download(version: string): Promise<DownloadResult> {
    if (this.dl && !this.dl.cancelled && same(this.dl.version, version)) return this.dl.done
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
  private async fetchThenInstall(version: string, mode: 'restart' | 'quit'): Promise<'installed' | 'cancelled' | 'failed'> {
    const ac = new AbortController()
    const userStop = this.d.ui.fetchingNewer(version, mode, ac.signal).then(
      () => (ac.signal.aborted ? new Promise<never>(() => {}) : ('user' as const)),
      () => new Promise<never>(() => {})
    )
    const cap = mode === 'quit'
      ? new Promise<'timeout'>((resolve) => unrefTimer(() => resolve('timeout'), this.t.quitDownloadMs))
      : new Promise<never>(() => {})
    this.foreground = true
    const got = this.download(version)
    const r = await Promise.race([got, userStop, cap])
    this.foreground = false
    ac.abort()
    this.d.ui.progress(null)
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
    this.installing = true
    this.busy = mode === 'restart' ? 'install' : 'quit'
    this.log(`installing ${this.downloaded} (${mode})`)
    const u = this.d.updater
    if (mode === 'quit' && typeof u.install === 'function') {
      let ok = false
      try { ok = u.install(true, false) } catch (e) { this.log(`install failed: ${errText(e)}`) }
      if (!ok) this.log('install did not start; quitting without it (the next launch offers it again)')
      this.exitPlain()
      return
    }
    try {
      if (mode === 'restart') u.quitAndInstall(false, true)
      else u.quitAndInstall(true, false)
    } catch (e) {
      this.log(`quitAndInstall failed: ${errText(e)}`)
    }
    // quitAndInstall reports failure only through its 'error' event and by NOT quitting.
    unrefTimer(() => {
      this.log('install did not quit the app')
      this.installing = false
      this.busy = null
      if (mode === 'quit') this.exitPlain()
    }, this.t.installFallbackMs)
  }

  private exitPlain(): void {
    this.passQuit = true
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
    if (this.prompt && same(this.prompt.version, version)) return
    if (this.deferred && !force) {
      this.log(`${version} downloaded; installs on quit (user chose Later)`)
      return
    }
    this.closePrompt()
    const ac = new AbortController()
    const p = { version, ac }
    this.prompt = p
    this.d.ui.ready(version, ac.signal).then(
      (choice) => {
        if (this.prompt === p) this.prompt = null
        if (ac.signal.aborted) return
        if (choice === 'restart') void this.installNow()
        else {
          this.deferred = true
          this.log(`Later: ${version} installs on quit`)
        }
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
