// Auto-update: always install the feed's NEWEST version (src/main/updateFlow.ts) and
// the electron wiring around it (src/main/autoUpdate.ts, src/main/appImageName.ts).
//
// The bug: a download sat in electron-updater's pending cache (6 h checks, a "Restart
// now" box left open, "Later"), and Restart installed THAT file although a newer
// release was already on the feed — so users had to update twice. The last block runs
// the REAL electron-updater (AppImageUpdater) against a local HTTP feed to prove both
// the cause and the fix. Never touches the real feed or an installed app.
// Run: `npm test` (with an isolated HOME/TMPDIR).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { compareVersions, decideUpdate, pendingFileOf, UpdateFlow, type FeedCheck, type UpdateMode, type UpdateState } from '../src/main/updateFlow.ts'
import { keepAppImageName, runningFromAppImage } from '../src/main/appImage.ts'
import { importBundled, testDir } from './_bundle.mts'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond: () => boolean, what = 'condition', ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(5)
  }
}
/** Keep plain node's event loop alive while `p` waits on unref()'d timers (Electron's loop always runs). */
async function alive<T>(p: Promise<T>): Promise<T> {
  const keep = setInterval(() => {}, 1000)
  try { return await p } finally { clearInterval(keep) }
}

// ── versions + decideUpdate ───────────────────────────────────────────────────

test('compareVersions: numeric parts, semver prerelease precedence, v-prefix', () => {
  assert.ok(compareVersions('0.3.10', '0.3.9') > 0)
  assert.ok(compareVersions('0.3.164', '0.3.165') < 0)
  assert.ok(compareVersions('1.0.0', '1.0.0-beta.1') > 0)
  assert.ok(compareVersions('1.0.0-beta.10', '1.0.0-beta.9') > 0, 'numeric identifiers compare as numbers')
  assert.ok(compareVersions('1.0.0-alpha', '1.0.0-alpha.1') < 0, 'fewer identifiers sort first')
  assert.ok(compareVersions('1.0.0-1', '1.0.0-alpha') < 0, 'numeric sorts before alphanumeric')
  assert.equal(compareVersions('v0.3.2', '0.3.2'), 0)
  assert.equal(compareVersions('0.3', '0.3.0'), 0)
})

test('compareVersions agrees with the semver package electron-updater uses', async () => {
  const semver = createRequire(import.meta.url)('semver') as { compare(a: string, b: string): number }
  const vs = ['0.3.9', '0.3.10', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0']
  for (const a of vs) for (const b of vs) assert.equal(Math.sign(compareVersions(a, b)), Math.sign(semver.compare(a, b)), `${a} vs ${b}`)
})

test('decideUpdate: the feed newest is the only install target; offline installs what is downloaded', () => {
  const S = (downloaded: string | null, downloading: string | null = null): UpdateState => ({ current: '0.3.1', downloaded, downloading })
  const OK = (v: string, available = true): FeedCheck => ({ ok: true, version: v, available })
  const DOWN: FeedCheck = { ok: false, reason: 'offline' }
  const rows: Array<[string, UpdateState, FeedCheck, 'background' | 'install', unknown]> = [
    ['up to date', S(null), OK('0.3.1', false), 'background', { kind: 'none' }],
    ['newer on the feed', S(null), OK('0.3.3'), 'background', { kind: 'download', version: '0.3.3' }],
    ['stale download is replaced', S('0.3.2'), OK('0.3.3'), 'background', { kind: 'download', version: '0.3.3' }],
    ['THE BUG: install wants the newest, not the stale download', S('0.3.2'), OK('0.3.3'), 'install', { kind: 'download', version: '0.3.3' }],
    ['download is the newest → offer', S('0.3.3'), OK('0.3.3'), 'background', { kind: 'ready', version: '0.3.3' }],
    ['download is the newest → install', S('0.3.3'), OK('0.3.3'), 'install', { kind: 'install', version: '0.3.3' }],
    ['feed unreachable → install the download', S('0.3.2'), DOWN, 'install', { kind: 'install', version: '0.3.2' }],
    ['feed unreachable in the background → keep state', S('0.3.2'), DOWN, 'background', { kind: 'none' }],
    ['feed unreachable, download in flight → wait', S(null, '0.3.2'), DOWN, 'install', { kind: 'wait', version: '0.3.2' }],
    ['newest already downloading → wait', S(null, '0.3.3'), OK('0.3.3'), 'install', { kind: 'wait', version: '0.3.3' }],
    ['older downloading → switch to the newest', S(null, '0.3.2'), OK('0.3.3'), 'background', { kind: 'download', version: '0.3.3' }],
    ['release pulled (feed back to current) → drop it', S('0.3.2'), OK('0.3.1', false), 'install', { kind: 'discard' }],
    ['feed older than current → drop it', S('0.3.2'), OK('0.3.0', false), 'background', { kind: 'discard' }],
    ['nothing downloaded, offline, install → none', S(null), DOWN, 'install', { kind: 'none' }],
    ['numeric compare 0.3.9 → 0.3.10', S('0.3.9'), OK('0.3.10'), 'install', { kind: 'download', version: '0.3.10' }],
    ['a "download" of the running version is ignored', S('0.3.1'), OK('0.3.2'), 'background', { kind: 'download', version: '0.3.2' }],
    ['newer but not offered here (staged rollout) → no download', S(null), OK('0.3.3', false), 'background', { kind: 'none' }],
    ['newer but not offered here → install what is downloaded', S('0.3.2'), OK('0.3.3', false), 'install', { kind: 'install', version: '0.3.2' }]
  ]
  for (const [name, s, feed, purpose, want] of rows) assert.deepEqual(decideUpdate(s, feed, purpose), want, name)
})

// ── UpdateFlow with a fake updater ─────────────────────────────────────────────

class Token {
  cancelled = false
  onCancel: () => void = () => {}
  cancel(): void { this.cancelled = true; this.onCancel() }
}

/** Behaves like electron-updater with autoDownload=false: one pending file, downloads what the last "available" check found. */
class FakeUpdater {
  current: string
  feed: string
  fail: Error | null = null
  hang = false
  inactive = false
  unavailable = false // isUpdateAvailable:false although newer (staged rollout)
  failDownload = false
  holdDownloads = false
  checks = 0
  lastAvailable: string | null = null
  pending: string | null = null
  downloads: Array<string | null> = []
  holds: Array<{ version: string | null; release: () => void }> = []
  installs: Array<{ version: string | null; silent: boolean; forceRun: boolean; via: 'quitAndInstall' | 'install' }> = []
  noSyncInstall = false // macOS-like updater: quitAndInstall only
  onDownloaded: (v: string) => void = () => {}
  onProgress: (p: number) => void = () => {}
  constructor(current: string) { this.current = current; this.feed = current }
  get installerPath(): string | null { return this.pending ? `pending/AutoDev-${this.pending}-x86_64.AppImage` : null }
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: { version: string } } | null> {
    this.checks++
    if (this.hang) return new Promise(() => {})
    if (this.fail) return Promise.reject(this.fail)
    if (this.inactive) return Promise.resolve(null)
    const available = compareVersions(this.feed, this.current) > 0 && !this.unavailable
    if (available) this.lastAvailable = this.feed
    return Promise.resolve({ isUpdateAvailable: available, updateInfo: { version: this.feed } })
  }
  async downloadUpdate(token: Token): Promise<string[]> {
    const v = this.lastAvailable
    this.downloads.push(v)
    this.pending = null // electron-updater empties pending/ before it downloads another version
    if (this.holdDownloads) {
      await new Promise<void>((resolve, reject) => {
        this.holds.push({ version: v, release: resolve })
        token.onCancel = () => reject(new Error('cancelled'))
      })
    }
    if (token.cancelled) throw new Error('cancelled')
    if (this.failDownload) throw new Error('HTTP 404')
    this.onProgress(50)
    this.pending = v
    this.onDownloaded(v!)
    return [`pending/AutoDev-${v}-x86_64.AppImage`]
  }
  quitAndInstall(silent = false, forceRun = false): void {
    this.installs.push({ version: this.pending, silent, forceRun, via: 'quitAndInstall' })
  }
  install(silent = false, forceRun = false): boolean {
    this.installs.push({ version: this.pending, silent, forceRun, via: 'install' })
    return true
  }
}

interface Box { version: string; signal: AbortSignal; mode?: UpdateMode; answered: boolean; answer: (r: 'restart' | 'later') => void }
interface Wait { version: string; mode: 'restart' | 'quit'; signal: AbortSignal; press: () => void }
interface Hold { signal: AbortSignal; press: () => void }
interface Avail { version: string; signal: AbortSignal; answer: (r: 'download' | 'later') => void }
class FakeUi {
  readies: Box[] = []
  fetching: Wait[] = []
  holds: Hold[] = []
  avails: Avail[] = []
  opened: string[] = []
  notices: Array<[string, string]> = []
  progressed: Array<number | null> = []
  ready(version: string, signal: AbortSignal, mode?: UpdateMode): Promise<'restart' | 'later'> {
    return new Promise((resolve) => {
      const box: Box = { version, signal, mode, answered: false, answer: (r) => { box.answered = true; resolve(r) } }
      this.readies.push(box)
      signal.addEventListener('abort', () => resolve('later'))
    })
  }
  fetchingNewer(version: string, mode: 'restart' | 'quit', signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      this.fetching.push({ version, mode, signal, press: () => resolve() })
      signal.addEventListener('abort', () => resolve())
    })
  }
  quitHold(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      this.holds.push({ signal, press: () => resolve() })
      signal.addEventListener('abort', () => resolve())
    })
  }
  available(version: string, signal: AbortSignal): Promise<'download' | 'later'> {
    return new Promise((resolve) => {
      this.avails.push({ version, signal, answer: resolve })
      signal.addEventListener('abort', () => resolve('later'))
    })
  }
  openDownload(version: string): void { this.opened.push(version) }
  notice(kind: string, version: string): void { this.notices.push([kind, version]) }
  progress(f: number | null): void { this.progressed.push(f) }
  /** Boxes still on screen: neither answered nor closed by the flow. */
  openReady(): Box[] { return this.readies.filter((b) => !b.signal.aborted && !b.answered) }
}

function setup(o: {
  current?: string; feed?: string; now?: () => number; timing?: Record<string, number>
  noSyncInstall?: boolean; mode?: UpdateMode; fileExists?: (p: string) => boolean
} = {}) {
  const current = o.current ?? '0.3.1'
  const up = new FakeUpdater(current)
  up.feed = o.feed ?? current
  const ui = new FakeUi()
  let exits = 0
  let resets = 0
  const logs: string[] = []
  if (o.noSyncInstall) (up as { install?: unknown }).install = undefined
  const flow = new UpdateFlow({
    updater: up,
    ui,
    currentVersion: current,
    mode: o.mode,
    fileExists: o.fileExists,
    newCancelToken: () => new Token(),
    exitApp: () => { exits++ },
    resetCheck: () => { resets++ },
    log: (m) => logs.push(m),
    now: o.now,
    timing: { installFallbackMs: 10 * 60_000, ...(o.timing ?? {}) }
  })
  up.onDownloaded = (v) => flow.onDownloaded(v)
  up.onProgress = (p) => flow.onProgress(p)
  return { up, ui, flow, exits: () => exits, resets: () => resets, logs }
}
/** Download 0.3.2, answer its box with Later: the state install-on-quit starts from. */
async function laterOn(t: ReturnType<typeof setup>): Promise<void> {
  await t.flow.check()
  t.ui.readies[0].answer('later')
  await sleep(0)
}

test('flow: a check downloads the feed newest and offers exactly that version', async () => {
  const { up, ui, flow } = setup({ feed: '0.3.3' })
  await flow.check()
  assert.deepEqual(up.downloads, ['0.3.3'])
  assert.deepEqual(ui.readies.map((b) => b.version), ['0.3.3'])
})

test('flow: Restart now re-checks and installs the NEWER release, not the stale download (the bug)', async () => {
  const { up, ui, flow } = setup({ feed: '0.3.2' })
  await flow.check()
  assert.equal(ui.readies[0].version, '0.3.2')
  up.feed = '0.3.3' // published while the box sat open
  ui.readies[0].answer('restart')
  await waitFor(() => up.installs.length === 1, 'install')
  assert.equal(up.checks, 2, 'the feed is asked again right before installing')
  assert.deepEqual(ui.fetching.map((w) => [w.version, w.mode]), [['0.3.3', 'restart']], 'the box names the version being fetched')
  assert.deepEqual(up.downloads, ['0.3.2', '0.3.3'])
  assert.deepEqual(up.installs, [{ version: '0.3.3', silent: false, forceRun: true, via: 'quitAndInstall' }])
  assert.ok(ui.fetching[0].signal.aborted, 'the downloading box closes before the restart')
})

test('flow: Restart now with the feed unreachable installs what is downloaded', async () => {
  const { up, ui, flow } = setup({ feed: '0.3.2' })
  await flow.check()
  up.fail = new Error('getaddrinfo ENOTFOUND')
  ui.readies[0].answer('restart')
  await waitFor(() => up.installs.length === 1, 'install')
  assert.deepEqual(up.installs, [{ version: '0.3.2', silent: false, forceRun: true, via: 'quitAndInstall' }])
  assert.equal(ui.fetching.length, 0)
})

test('flow: Restart now when the feed does not answer in time installs what is downloaded', async () => {
  const { up, ui, flow } = setup({ feed: '0.3.2', timing: { installCheckMs: 30 } })
  await flow.check()
  up.hang = true
  ui.readies[0].answer('restart')
  await waitFor(() => up.installs.length === 1, 'install')
  assert.equal(up.installs[0].version, '0.3.2')
})

test('flow: Restart now when the download is already the newest installs at once', async () => {
  const { up, ui, flow } = setup({ feed: '0.3.2' })
  await flow.check()
  ui.readies[0].answer('restart')
  await waitFor(() => up.installs.length === 1, 'install')
  assert.deepEqual(up.downloads, ['0.3.2'], 'no second download')
  assert.equal(ui.fetching.length, 0)
  assert.deepEqual(up.installs, [{ version: '0.3.2', silent: false, forceRun: true, via: 'quitAndInstall' }])
})

test('flow: a newer release found while the ready box is open closes it and offers the newer one', async () => {
  const { up, ui, flow } = setup({ feed: '0.3.2' })
  await flow.check()
  up.feed = '0.3.3'
  await flow.check()
  assert.ok(ui.readies[0].signal.aborted, 'the 0.3.2 box is closed (its file is gone)')
  assert.deepEqual(ui.openReady().map((b) => b.version), ['0.3.3'])
  ui.readies[0].answer('restart') // a late click on the closed box does nothing
  await sleep(10)
  assert.equal(up.installs.length, 0)
  ui.openReady()[0].answer('restart')
  await waitFor(() => up.installs.length === 1, 'install')
  assert.equal(up.installs[0].version, '0.3.3')
})

test('flow: a newer release found mid-download cancels the older download', async () => {
  const { up, ui, flow } = setup({ feed: '0.3.2' })
  up.holdDownloads = true
  const first = flow.check()
  await waitFor(() => up.holds.length === 1, 'first download')
  up.feed = '0.3.3'
  const second = flow.check()
  await waitFor(() => up.holds.length === 2, 'second download')
  assert.equal(up.holds[1].version, '0.3.3')
  up.holds[1].release()
  await Promise.all([first, second])
  assert.deepEqual(ui.readies.map((b) => b.version), ['0.3.3'], '0.3.2 is never offered')
})

test('flow: after Later a newer release downloads silently and the quit installs it', async () => {
  const t = setup({ feed: '0.3.2' })
  await laterOn(t)
  assert.equal(t.flow.shouldHoldQuit(), true, 'Later arms install-on-quit')
  t.up.feed = '0.3.3'
  await t.flow.check()
  assert.equal(t.ui.readies.length, 1, 'no second box after Later')
  await t.flow.installOnQuit()
  assert.deepEqual(t.up.installs, [{ version: '0.3.3', silent: true, forceRun: false, via: 'install' }])
})

test('flow: on quit a newer release on the feed is fetched first, then installed silently', async () => {
  const t = setup({ feed: '0.3.2' })
  await laterOn(t)
  t.up.feed = '0.3.3' // no background check saw it yet
  await t.flow.installOnQuit()
  assert.deepEqual(t.ui.fetching.map((w) => [w.version, w.mode]), [['0.3.3', 'quit']])
  assert.deepEqual(t.up.installs, [{ version: '0.3.3', silent: true, forceRun: false, via: 'install' }])
  assert.equal(t.exits(), 1, 'installed, then exit without a second before-quit')
  assert.equal(t.flow.onBeforeQuit(), 'pass', 'nothing holds a quit after that')
})

test('flow: the quit hold shows its box at once and swallows further quit requests', async () => {
  const t = setup({ feed: '0.3.2' })
  await laterOn(t)
  t.up.feed = '0.3.3'
  t.up.holdDownloads = true
  assert.equal(t.flow.onBeforeQuit(), 'hold')
  const q = t.flow.installOnQuit()
  assert.equal(t.ui.holds.length, 1, '"Updating AutoDev before it closes…" is up before the feed answers')
  assert.equal(t.flow.onBeforeQuit(), 'swallow', 'a second Quit during the re-check is swallowed')
  await waitFor(() => t.up.holds.length === 1, 'newer download')
  assert.ok(t.ui.holds[0].signal.aborted, 'the hold box gives way to the downloading box')
  assert.equal(t.flow.onBeforeQuit(), 'swallow', 'a Quit during the download is swallowed too')
  t.up.holds[0].release()
  await q
  assert.deepEqual(t.up.installs, [{ version: '0.3.3', silent: true, forceRun: false, via: 'install' }], 'the promised install still happens')
  assert.equal(t.exits(), 1)
})

test('flow: if the hold box cannot be shown, the hold still installs and ends (later quits are not swallowed)', async () => {
  const t = setup({ feed: '0.3.2' })
  await laterOn(t)
  t.ui.quitHold = () => { throw new Error('dialog unavailable') }
  assert.equal(t.flow.onBeforeQuit(), 'hold')
  await t.flow.installOnQuit()
  assert.deepEqual(t.up.installs, [{ version: '0.3.2', silent: true, forceRun: false, via: 'install' }])
  assert.equal(t.exits(), 1)
  assert.equal(t.flow.onBeforeQuit(), 'pass')
})

test('flow: a ready box that cannot be shown does not break the check', async () => {
  const t = setup({ feed: '0.3.2' })
  t.ui.ready = () => { throw new Error('dialog unavailable') }
  await t.flow.check() // must not reject
  assert.equal(t.flow.state().prompt, null)
  assert.equal(t.flow.state().downloaded, '0.3.2')
})

test('flow: "Quit without updating" on the hold box quits at once, without installing', async () => {
  const t = setup({ feed: '0.3.2' })
  await laterOn(t)
  t.up.hang = true // the feed re-check never answers
  const q = t.flow.installOnQuit()
  t.ui.holds[0].press()
  await q
  assert.equal(t.exits(), 1)
  assert.equal(t.up.installs.length, 0)
})

test('flow: on quit with the feed unreachable the download is installed', async () => {
  const t = setup({ feed: '0.3.2' })
  await laterOn(t)
  t.up.fail = new Error('offline')
  await t.flow.installOnQuit()
  assert.deepEqual(t.up.installs, [{ version: '0.3.2', silent: true, forceRun: false, via: 'install' }])
})

test('flow: "Quit without updating" on the downloading box cancels the newer download and quits plainly', async () => {
  const t = setup({ feed: '0.3.2' })
  await laterOn(t)
  t.up.feed = '0.3.3'
  t.up.holdDownloads = true
  const q = t.flow.installOnQuit()
  await waitFor(() => t.ui.fetching.length === 1 && t.up.holds.length === 1, 'downloading box')
  t.ui.fetching[0].press()
  await q
  assert.equal(t.exits(), 1)
  assert.equal(t.up.installs.length, 0)
  assert.equal(t.flow.shouldHoldQuit(), false, 'our own quit goes through')
})

test('flow: on quit a newer download that takes too long is abandoned', async () => {
  const t = setup({ feed: '0.3.2', timing: { quitDownloadMs: 30 } })
  await laterOn(t)
  t.up.feed = '0.3.3'
  t.up.holdDownloads = true
  await alive(t.flow.installOnQuit())
  assert.equal(t.exits(), 1)
  assert.equal(t.up.installs.length, 0)
})

test('flow: the session ending during the hold (re-check or download) quits at once, installing nothing', async () => {
  const a = setup({ feed: '0.3.2' })
  await laterOn(a)
  a.up.hang = true
  const qa = a.flow.installOnQuit()
  a.flow.systemShuttingDown() // Windows log-off / SIGTERM while the feed is asked
  await qa
  assert.equal(a.exits(), 1)
  assert.equal(a.up.installs.length, 0)

  const b = setup({ feed: '0.3.2' })
  await laterOn(b)
  b.up.feed = '0.3.3'
  b.up.holdDownloads = true
  const qb = b.flow.installOnQuit()
  await waitFor(() => b.up.holds.length === 1, 'newer download')
  b.flow.systemShuttingDown()
  await qb
  assert.equal(b.exits(), 1)
  assert.equal(b.up.installs.length, 0, 'no silent installer during a log-off')
})

test('flow: no hold during an OS shutdown / log-off, nor without Later', async () => {
  const t = setup({ feed: '0.3.2' })
  await t.flow.check()
  assert.equal(t.flow.onBeforeQuit(), 'pass', 'box unanswered: no install on quit')
  t.ui.readies[0].answer('later')
  await sleep(0)
  assert.equal(t.flow.onBeforeQuit(), 'hold')
  t.flow.systemShuttingDown()
  assert.equal(t.flow.onBeforeQuit(), 'pass')
  assert.equal(t.exits(), 0, 'no hold was running: the OS quit just goes on')
})

test('flow: a quit while Restart now is still re-checking is not held a second time', async () => {
  const t = setup({ feed: '0.3.2' })
  await laterOn(t)
  await t.flow.check({ manual: true }) // shows the ready box again
  t.up.hang = true // the Restart re-check takes its time
  t.ui.openReady()[0].answer('restart')
  await waitFor(() => t.flow.state().busy === 'install', 'restart flow')
  assert.equal(t.flow.onBeforeQuit(), 'pass', 'no second, concurrent install flow')
})

test('flow: an updater without install() (macOS) uses quitAndInstall; if that does not quit, the app exits', async () => {
  const t = setup({ feed: '0.3.2', timing: { installFallbackMs: 20 }, noSyncInstall: true })
  await laterOn(t)
  await t.flow.installOnQuit()
  assert.deepEqual(t.up.installs, [{ version: '0.3.2', silent: true, forceRun: false, via: 'quitAndInstall' }])
  assert.equal(t.flow.onBeforeQuit(), 'pass', "quitAndInstall's own quit goes through")
  assert.equal(t.exits(), 0)
  await waitFor(() => t.exits() === 1, 'fallback exit')
})

test('flow: Restart now that does not take the app down tells the user', async () => {
  const t = setup({ feed: '0.3.2', timing: { installFallbackMs: 20 } })
  await t.flow.check()
  t.ui.readies[0].answer('restart')
  await waitFor(() => t.ui.notices.length === 1, 'notice')
  assert.deepEqual(t.ui.notices, [['install-failed', '0.3.2']])
  assert.equal(t.flow.state().busy, null, 'the user can try again')
})

test('flow: a pending file that vanished is never installed (the running AppImage would be deleted)', async () => {
  let present = true
  const a = setup({ feed: '0.3.2', fileExists: () => present })
  await a.flow.check()
  present = false
  a.ui.readies[0].answer('restart')
  await waitFor(() => a.ui.notices.length === 1, 'notice')
  assert.deepEqual(a.ui.notices, [['install-failed', '0.3.2']])
  assert.equal(a.up.installs.length, 0)

  let there = true
  const b = setup({ feed: '0.3.2', fileExists: () => there })
  await laterOn(b)
  there = false
  await b.flow.installOnQuit()
  assert.equal(b.up.installs.length, 0)
  assert.equal(b.exits(), 1, 'the quit still happens')
})

test('pendingFileOf: the real path, not LinuxUpdater\'s shell-escaped installerPath (real DebUpdater)', async () => {
  const { DebUpdater } = createRequire(import.meta.url)('electron-updater/out/DebUpdater')
  const { DownloadedUpdateHelper } = createRequire(import.meta.url)('electron-updater/out/DownloadedUpdateHelper')
  const home = testDir('home with space-')
  const file = path.join(home, 'pending', 'AutoDev-0.3.2-amd64.deb')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'deb')
  const u = new DebUpdater(null, { version: '0.3.1', name: 'AutoDev', isPackaged: true, appUpdateConfigPath: path.join(home, 'x.yml'),
    userDataPath: home, baseCachePath: home, whenReady: () => Promise.resolve(), quit() {}, relaunch() {}, onQuit() {} })
  const helper = new DownloadedUpdateHelper(path.join(home, 'cache'))
  await helper.setDownloadedFile(file, null, { version: '0.3.2' }, { info: { sha512: 'x' } }, path.basename(file), false)
  u.downloadedUpdateHelper = helper
  assert.match(u.installerPath, /home\\ with\\ space/, 'electron-updater escapes it for its sudo command line')
  assert.equal(fs.existsSync(u.installerPath), false)
  assert.equal(pendingFileOf(u), file)
  assert.equal(fs.existsSync(pendingFileOf(u)!), true)
})

test('flow: a .deb whose HOME has a space still installs (the pending check uses the real path)', async () => {
  const home = testDir('deb home-')
  const t = setup({ feed: '0.3.2', mode: 'restart-only', fileExists: (p) => fs.existsSync(p) })
  // LinuxUpdater-like: installerPath is shell-escaped, downloadedUpdateHelper.file is the real path.
  const raw = (): string | null => (t.up.pending ? path.join(home, `AutoDev-${t.up.pending}-amd64.deb`) : null)
  Object.defineProperty(t.up, 'installerPath', { get: () => raw()?.replace(/ /g, '\\ ') ?? null })
  Object.defineProperty(t.up, 'downloadedUpdateHelper', { get: () => ({ file: raw() }) })
  await t.flow.check()
  fs.writeFileSync(raw()!, 'deb')
  t.ui.readies[0].answer('restart')
  await waitFor(() => t.up.installs.length === 1 || t.ui.notices.length > 0, 'install')
  assert.deepEqual(t.ui.notices, [])
  assert.equal(t.up.installs[0].version, '0.3.2')
})

test('flow: a manual check after Later shows the ready box again', async () => {
  const t = setup({ feed: '0.3.2' })
  await laterOn(t)
  await t.flow.check()
  assert.equal(t.ui.readies.length, 1, 'background checks stay quiet after Later')
  await t.flow.check({ manual: true })
  assert.deepEqual(t.ui.readies.map((b) => b.version), ['0.3.2', '0.3.2'])
})

test('flow: manual check feedback — up to date, unreachable, cannot update itself, downloading', async () => {
  const a = setup({ feed: '0.3.1' })
  await a.flow.check({ manual: true })
  assert.deepEqual(a.ui.notices, [['up-to-date', '0.3.1']])
  const b = setup({ feed: '0.3.1' })
  b.up.fail = new Error('offline')
  await b.flow.check({ manual: true })
  assert.deepEqual(b.ui.notices, [['check-failed', '0.3.1']])
  const i = setup({ feed: '0.3.2' })
  i.up.inactive = true // e.g. the npm launcher's extracted run, linux-unpacked
  await i.flow.check({ manual: true })
  assert.deepEqual(i.ui.notices, [['inactive', '0.3.1']])
  const c = setup({ feed: '0.3.2' })
  await c.flow.check({ manual: true })
  assert.deepEqual(c.ui.notices, [['downloading', '0.3.2']])
  assert.equal(c.ui.readies[0].version, '0.3.2')
})

test('flow: a newer release this machine is not offered (isUpdateAvailable: false) is not downloaded', async () => {
  const t = setup({ feed: '0.3.2' })
  t.up.unavailable = true
  await t.flow.check({ manual: true })
  assert.deepEqual(t.up.downloads, [])
  assert.deepEqual(t.ui.readies, [])
  assert.deepEqual(t.ui.notices, [['up-to-date', '0.3.1']])
})

test('flow: a release pulled from the feed is dropped; Restart now then installs nothing', async () => {
  const { up, ui, flow } = setup({ feed: '0.3.2' })
  await flow.check()
  up.feed = '0.3.1'
  ui.readies[0].answer('restart')
  await waitFor(() => ui.notices.length === 1, 'notice')
  assert.deepEqual(ui.notices, [['withdrawn', '0.3.1']])
  assert.equal(up.installs.length, 0)
  assert.equal(flow.state().downloaded, null)
  assert.equal(flow.state().busy, null, 'the flow is free again')
})

test('flow: a failed download in Restart now tells the user and leaves the app running', async () => {
  const { up, ui, flow } = setup({ feed: '0.3.2' })
  await flow.check()
  up.feed = '0.3.3'
  up.failDownload = true
  ui.readies[0].answer('restart')
  await waitFor(() => ui.notices.length === 1, 'notice')
  assert.deepEqual(ui.notices, [['download-failed', '0.3.3']])
  assert.equal(up.installs.length, 0)
  assert.equal(flow.state().busy, null)
})

test('flow: Cancel on the downloading box keeps the download and offers it when ready', async () => {
  const { up, ui, flow } = setup({ feed: '0.3.2' })
  await flow.check()
  up.feed = '0.3.3'
  up.holdDownloads = true
  ui.readies[0].answer('restart')
  await waitFor(() => ui.fetching.length === 1 && up.holds.length === 1, 'downloading box')
  ui.fetching[0].press()
  await sleep(5)
  up.holds[0].release()
  await waitFor(() => ui.openReady().length === 1, 'ready box')
  assert.equal(ui.openReady()[0].version, '0.3.3')
  assert.equal(up.installs.length, 0, 'no restart after Cancel')
})

test('flow: progress is shown only while the user waits on a download', async () => {
  const { up, ui, flow } = setup({ feed: '0.3.2' })
  await flow.check()
  assert.deepEqual(ui.progressed, [], 'background downloads show no progress')
  up.feed = '0.3.3'
  ui.readies[0].answer('restart')
  await waitFor(() => up.installs.length === 1, 'install')
  assert.deepEqual(ui.progressed, [0.5, null])
})

test('flow: maybeCheck — due after the min age; a failed check is retried after the floor', async () => {
  let now = 1_000_000
  const MIN = 60_000
  const { up, flow } = setup({ feed: '0.3.1', now: () => now })
  assert.equal(flow.maybeCheck(30 * MIN), true, 'first check is due')
  await sleep(0)
  now += 10 * MIN
  assert.equal(flow.maybeCheck(30 * MIN), false, '10 min after a good check: not due')
  now += 25 * MIN
  assert.equal(flow.maybeCheck(30 * MIN), true)
  await sleep(0)
  up.fail = new Error('offline')
  now += 31 * MIN
  assert.equal(flow.maybeCheck(30 * MIN), true)
  await sleep(0)
  now += 1 * MIN
  assert.equal(flow.maybeCheck(30 * MIN), false, 'retry floor (2 min) after a failure')
  now += 2 * MIN
  assert.equal(flow.maybeCheck(30 * MIN), true, 'the failed check did not count as a good one')
  assert.equal(up.checks, 4)
})

test('flow: a stalled check times out and is dropped, so later checks send a new request', async () => {
  let now = 1_000_000
  const t = setup({ feed: '0.3.2', now: () => now, timing: { checkMs: 20 } })
  t.up.hang = true
  await alive(t.flow.check())
  assert.equal(t.resets(), 1, 'the stalled electron-updater check is un-pinned')
  t.up.hang = false
  now += 3 * 60_000
  assert.equal(t.flow.maybeCheck(0), true, 'not blocked by the stalled one')
  await waitFor(() => t.ui.readies.length === 1, 'ready box')
  assert.equal(t.up.checks, 2)
})

test('flow: portable (notify) never downloads or installs; it points at the new download', async () => {
  const t = setup({ feed: '0.3.2', mode: 'notify' })
  await t.flow.check()
  assert.deepEqual(t.up.downloads, [], 'no setup.exe download')
  assert.deepEqual(t.ui.avails.map((b) => b.version), ['0.3.2'])
  await t.flow.check()
  assert.equal(t.ui.avails.length, 1, 'offered once per version in the background')
  t.ui.avails[0].answer('download')
  await sleep(0)
  assert.deepEqual(t.ui.opened, ['0.3.2'])
  await t.flow.check({ manual: true })
  assert.equal(t.ui.avails.length, 2, 'a manual check offers it again')
  assert.equal(t.flow.onBeforeQuit(), 'pass', 'no quit hold, no install on quit')
  await t.flow.installNow()
  assert.equal(t.up.installs.length, 0)
  assert.deepEqual(t.ui.readies, [])
})

test('flow: .deb (restart-only) — Later never installs on quit; Restart now still does', async () => {
  const t = setup({ feed: '0.3.2', mode: 'restart-only' })
  await t.flow.check()
  assert.equal(t.ui.readies[0].mode, 'restart-only', 'the box says installing asks for a password')
  t.ui.readies[0].answer('later')
  await sleep(0)
  assert.equal(t.flow.onBeforeQuit(), 'pass', 'no pkexec password prompt at quit')
  await t.flow.check({ manual: true })
  t.ui.openReady()[0].answer('restart')
  await waitFor(() => t.up.installs.length === 1, 'install')
  assert.deepEqual(t.up.installs, [{ version: '0.3.2', silent: false, forceRun: true, via: 'quitAndInstall' }])
})

// ── AgentManager.disposeAll runs once (a held quit fires before-quit twice) ────

test('AgentManager.disposeAll is a no-op after its first run (no second SIGINT to external loops)', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager()
  let reaps = 0
  let extLookups = 0
  ;(m as any)._paths = ['/nowhere/agent-a']
  ;(m as any)._reapLeader = () => { reaps++ }
  ;(m as any)._externalPids = () => { extLookups++; return [] }
  m.disposeAll()
  m.disposeAll()
  assert.equal(reaps, 1)
  assert.equal(extLookups, 1)
})

// ── versioned AppImage names ───────────────────────────────────────────────────

/** Simulate electron-updater's versioned-name install: write `to`, delete `from`, then run the helper. */
function fakeInstall(dir: string, from: string, to: string, stateFile: string): string[] {
  fs.writeFileSync(path.join(dir, to), to)
  fs.rmSync(path.join(dir, from), { force: true })
  return keepAppImageName(path.join(dir, from), path.join(dir, to), { stateFile })
}
const resolvesTo = (p: string): string => fs.readFileSync(p, 'utf8')

test('keepAppImageName: the old versioned name keeps launching the newest file, with no pile-up', () => {
  const dir = testDir('appimage-name-')
  const state = path.join(testDir('appimage-state-'), 'appimage-links.json')
  const p = (n: string): string => path.join(dir, n)
  fs.writeFileSync(p('AutoDev-0.3.1-x86_64.AppImage'), '0.3.1')
  assert.deepEqual(fakeInstall(dir, 'AutoDev-0.3.1-x86_64.AppImage', 'AutoDev-0.3.2-x86_64.AppImage', state), [p('AutoDev-0.3.1-x86_64.AppImage')])
  assert.equal(fs.readlinkSync(p('AutoDev-0.3.1-x86_64.AppImage')), 'AutoDev-0.3.2-x86_64.AppImage', 'relative link')
  // Next update: $APPIMAGE is the real 0.3.2 file.
  fakeInstall(dir, 'AutoDev-0.3.2-x86_64.AppImage', 'AutoDev-0.3.3-x86_64.AppImage', state)
  assert.equal(resolvesTo(p('AutoDev-0.3.1-x86_64.AppImage')), 'AutoDev-0.3.3-x86_64.AppImage', 'the original name resolves to the newest in one hop')
  assert.deepEqual(fs.readdirSync(dir).sort(), ['AutoDev-0.3.1-x86_64.AppImage', 'AutoDev-0.3.3-x86_64.AppImage'], 'no link left for the intermediate name')
  // Same name (unversioned, replaced in place) or another folder: nothing to do.
  assert.deepEqual(keepAppImageName(p('AutoDev-0.3.3-x86_64.AppImage'), p('AutoDev-0.3.3-x86_64.AppImage'), { stateFile: state }), [])
  assert.deepEqual(keepAppImageName(p('x.AppImage'), path.join(testDir('other-'), 'y.AppImage'), { stateFile: state }), [])
})

test('keepAppImageName: the user\'s own links are never changed, and a launcher pinned to the old name survives two updates', () => {
  const dir = testDir('appimage-userlink-')
  const state = path.join(testDir('appimage-state-'), 'appimage-links.json')
  const p = (n: string): string => path.join(dir, n)
  fs.writeFileSync(p('AutoDev-0.3.1-x86_64.AppImage'), '0.3.1')
  fs.symlinkSync('AutoDev-0.3.1-x86_64.AppImage', p('autodev')) // the user's own shortcut
  fakeInstall(dir, 'AutoDev-0.3.1-x86_64.AppImage', 'AutoDev-0.3.2-x86_64.AppImage', state)
  assert.equal(fs.readlinkSync(p('autodev')), 'AutoDev-0.3.1-x86_64.AppImage', 'user link untouched')
  assert.equal(fs.readlinkSync(p('AutoDev-0.3.1-x86_64.AppImage')), 'AutoDev-0.3.2-x86_64.AppImage', 'the old name is kept even though a user link pointed at it')
  // The user now also links the intermediate real file.
  fs.symlinkSync('AutoDev-0.3.2-x86_64.AppImage', p('autodev-0.3.2'))
  fakeInstall(dir, 'AutoDev-0.3.2-x86_64.AppImage', 'AutoDev-0.3.3-x86_64.AppImage', state)
  assert.equal(fs.readlinkSync(p('autodev')), 'AutoDev-0.3.1-x86_64.AppImage', 'still untouched')
  assert.equal(fs.readlinkSync(p('autodev-0.3.2')), 'AutoDev-0.3.2-x86_64.AppImage', 'still untouched')
  for (const n of ['AutoDev-0.3.1-x86_64.AppImage', 'autodev', 'autodev-0.3.2']) assert.equal(resolvesTo(p(n)), 'AutoDev-0.3.3-x86_64.AppImage', `${n} launches the newest`)
  // A link of ours that the user repoints (here: at a copy they keep) is theirs from then on.
  fs.writeFileSync(p('my-pinned.AppImage'), 'pinned')
  fs.rmSync(p('AutoDev-0.3.1-x86_64.AppImage'))
  fs.symlinkSync('my-pinned.AppImage', p('AutoDev-0.3.1-x86_64.AppImage'))
  fakeInstall(dir, 'AutoDev-0.3.3-x86_64.AppImage', 'AutoDev-0.3.4-x86_64.AppImage', state)
  assert.equal(fs.readlinkSync(p('AutoDev-0.3.1-x86_64.AppImage')), 'my-pinned.AppImage', 'not repointed')
  assert.equal(resolvesTo(p('autodev')), 'pinned', "the user's choice stands")
  assert.equal(resolvesTo(p('autodev-0.3.2')), 'AutoDev-0.3.4-x86_64.AppImage', 'our link for the intermediate name follows the update')
})

test('runningFromAppImage: only when this executable is inside $APPDIR', () => {
  const mount = testDir('mount_AutoDev-')
  const exe = path.join(mount, 'autodev-app')
  fs.writeFileSync(exe, '')
  assert.equal(runningFromAppImage({ APPIMAGE: '/x/AutoDev.AppImage', APPDIR: mount }, exe), true)
  assert.equal(runningFromAppImage({ APPIMAGE: '/x/Other.AppImage', APPDIR: testDir('mount_Other-') }, exe), false, 'inherited from another AppImage')
  assert.equal(runningFromAppImage({ APPIMAGE: '/x/AutoDev.AppImage' }, exe), false, 'no APPDIR')
  assert.equal(runningFromAppImage({ APPDIR: mount }, exe), false, 'no APPIMAGE')
  assert.equal(runningFromAppImage({ APPIMAGE: '/x/A.AppImage', APPDIR: mount }, mount), false, 'the mount itself is not inside it')
})

test('npm launcher: cleanEnv drops ELECTRON_RUN_AS_NODE and the AppImage variables of a parent AppImage', () => {
  const { cleanEnv } = createRequire(import.meta.url)('../npm/bin/autodev-app.js')
  const env = cleanEnv({ PATH: '/usr/bin', HOME: '/h', ELECTRON_RUN_AS_NODE: '1', APPIMAGE: '/x/Other.AppImage', APPDIR: '/tmp/.mount_x', ARGV0: 'Other' })
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/h' })
})

// ── autoUpdate.ts wiring (electron + electron-updater stubbed) ────────────────

const ELECTRON_STUB = `
  const T = globalThis.__autoUpdateTest
  export const app = T.app
  export const dialog = T.dialog
  export const powerMonitor = T.powerMonitor
  export const session = T.session
  export const shell = T.shell
  export const BrowserWindow = class {}
  export default { app, dialog, powerMonitor, session, shell, BrowserWindow }
`
const UPDATER_STUB = `
  const T = globalThis.__autoUpdateTest
  export const autoUpdater = T.updater
  export const CancellationToken = T.CancellationToken
  export const DebUpdater = T.DebUpdater
  export const AppImageUpdater = T.AppImageUpdater
  export default { autoUpdater, CancellationToken, DebUpdater, AppImageUpdater }
`

function wiringHarness(o: { deb?: boolean; appImage?: boolean } = {}) {
  const userData = testDir('wiring-userdata-')
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, quits: 0, exits: [] as number[], getVersion: () => '0.3.1',
    getPath: () => userData,
    quit() { app.quits++ }, exit(code: number) { app.exits.push(code) }
  })
  const boxes: Array<{ parent: unknown; opts: any; answer: (i: number) => void }> = []
  const dialog = {
    showMessageBox(a: any, b?: any) {
      const [parent, opts] = b ? [a, b] : [null, a]
      return new Promise((resolve) => {
        boxes.push({ parent, opts, answer: (i) => resolve({ response: i, checkboxChecked: false }) })
        opts.signal?.addEventListener('abort', () => resolve({ response: opts.cancelId ?? 0, checkboxChecked: false }))
      })
    }
  }
  class DebUpdater extends EventEmitter {}
  class AppImageUpdater extends EventEmitter {}
  const base = o.deb ? new DebUpdater() : o.appImage ? new AppImageUpdater() : new EventEmitter()
  const pendingDir = testDir('wiring-pending-')
  const updater = Object.assign(base, {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    logger: null as unknown,
    feed: '0.3.2',
    checks: 0,
    notifyCalls: 0,
    downloads: 0,
    hang: false,
    pending: null as string | null,
    installs: [] as Array<[string | null, boolean, boolean, string]>,
    checkForUpdates() {
      updater.checks++
      if (updater.hang) return new Promise(() => {})
      return Promise.resolve({ isUpdateAvailable: compareVersions(updater.feed, '0.3.1') > 0, updateInfo: { version: updater.feed } })
    },
    checkForUpdatesAndNotify() { updater.notifyCalls++; return Promise.resolve(null) },
    downloadUpdate() {
      updater.downloads++
      updater.pending = updater.feed
      fs.writeFileSync(pendingFile()!, updater.feed)
      updater.emit('update-downloaded', { version: updater.feed })
      return Promise.resolve([])
    },
    quitAndInstall(s: boolean, f: boolean) { updater.installs.push([updater.pending, s, f, 'quitAndInstall']) },
    install(s: boolean, f: boolean) { updater.installs.push([updater.pending, s, f, 'install']); return true }
  })
  // electron-updater's BaseUpdater getter (Object.assign would have called it too early).
  const pendingFile = (): string | null => (updater.pending ? path.join(pendingDir, `AutoDev-${updater.pending}.AppImage`) : null)
  Object.defineProperty(updater, 'installerPath', { get: pendingFile })
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isVisible: () => true,
    webContents: { isLoading: () => false, once() {} },
    progress: [] as number[],
    setProgressBar(f: number) { win.progress.push(f) }
  })
  const flushes: number[] = []
  const opened: string[] = []
  const T = {
    app, dialog, powerMonitor: new EventEmitter(), updater, CancellationToken: Token, DebUpdater, AppImageUpdater,
    session: { defaultSession: { cookies: { flushStore: () => { flushes.push(Date.now()); return Promise.resolve() } } } },
    shell: { openExternal: (u: string) => { opened.push(u); return Promise.resolve() } }
  }
  ;(globalThis as any).__autoUpdateTest = T
  return { app, dialog, boxes, updater, win, flushes, opened, userData, powerMonitor: T.powerMonitor }
}

/**
 * Import autoUpdate.ts against the stubs. It registers SIGTERM/SIGHUP listeners on
 * this very process (non-Windows); they are removed after the test so they can
 * never keep the test runner from stopping this file.
 */
async function loadGlue(t: { after: (fn: () => void) => void }) {
  const before = { SIGTERM: process.listeners('SIGTERM'), SIGHUP: process.listeners('SIGHUP') }
  /** The signal listeners autoUpdate.ts added (call these, not process.emit: the test runner has its own). */
  const added = (sig: 'SIGTERM' | 'SIGHUP'): Array<(s: string) => void> =>
    process.listeners(sig).filter((l) => !before[sig].includes(l)) as Array<(s: string) => void>
  t.after(() => {
    for (const sig of ['SIGTERM', 'SIGHUP'] as const) for (const l of added(sig)) process.removeListener(sig, l)
  })
  const mod = await importBundled('src/main/autoUpdate.ts', { stubs: { electron: ELECTRON_STUB, 'electron-updater': UPDATER_STUB } })
  return { ...mod, addedSignalListeners: added }
}

test('wiring: no auto-download, checkForUpdates only, our box names the version; the quit hold ends with will-quit + app.exit', async (t) => {
  const h = wiringHarness()
  // index.ts registers its quit cleanup at load, before autoUpdate.ts.
  let cleanups = 0
  let flushOnWillQuit = 0
  h.app.on('before-quit', () => { cleanups++ })
  h.app.on('will-quit', () => { flushOnWillQuit++ })
  const mod = await loadGlue(t)
  mod.initAutoUpdate(() => h.win, { delayMs: 0 })
  await waitFor(() => h.boxes.length === 1, 'ready box')
  assert.equal(h.updater.autoDownload, false)
  assert.equal(h.updater.autoInstallOnAppQuit, false)
  assert.equal(h.updater.checks, 1)
  assert.equal(h.updater.notifyCalls, 0, 'no checkForUpdatesAndNotify → no duplicate OS notification')
  assert.equal(h.boxes[0].opts.message, 'AutoDev 0.3.2 is ready')
  assert.deepEqual(h.boxes[0].opts.buttons, ['Restart now', 'Later'])
  assert.match(h.boxes[0].opts.detail, /installs when you quit/)
  assert.equal(h.boxes[0].parent, h.win, 'parented to the visible window')
  // Hooks for focus / resume / quit / session end are in place.
  assert.equal(h.app.listenerCount('browser-window-focus'), 1)
  assert.equal(h.powerMonitor.listenerCount('resume'), 1)
  assert.equal(h.app.listenerCount('before-quit'), 2)
  assert.equal(h.win.listenerCount('session-end'), 1)
  assert.equal(h.powerMonitor.listenerCount('shutdown'), 0, 'no logind shutdown inhibitor on Linux')

  // Later, then a newer release, then Quit twice (nothing seemed to happen).
  h.boxes[0].answer(1)
  await sleep(0)
  h.updater.feed = '0.3.3'
  h.updater.hang = true // the re-check takes its time
  const quit = (): boolean => { let p = false; h.app.emit('before-quit', { preventDefault: () => { p = true } }); return p }
  assert.equal(quit(), true, 'quit held for the feed re-check')
  assert.equal(h.boxes.at(-1)!.opts.message, 'Updating AutoDev before it closes…', 'the hold box is up at once')
  assert.equal(quit(), true, 'a second Quit during the hold is swallowed, not passed through')
  assert.equal(cleanups, 2, "index.ts's listener still runs; AgentManager.disposeAll makes the second pass a no-op")
  h.updater.hang = false
  await waitFor(() => h.app.exits.length === 1, 'exit after the install', 8000)
  assert.deepEqual(h.updater.installs, [['0.3.2', true, false, 'install']], 'feed timed out (5 s) → the download is installed')
  assert.deepEqual(h.app.exits, [0])
  assert.equal(flushOnWillQuit, 1, 'will-quit listeners (office token flush) run before app.exit')
  assert.equal(h.flushes.length, 1, 'cookie store flushed')
  assert.equal(h.app.quits, 0)
})

test('wiring: manual check gives feedback; a hidden window gets an unparented box', async (t) => {
  const h = wiringHarness()
  h.updater.feed = '0.3.1'
  h.win.isVisible = () => false
  const mod = await loadGlue(t)
  mod.initAutoUpdate(() => h.win, { delayMs: 60_000 }) // background start far away
  mod.checkForUpdatesManually()
  await waitFor(() => h.boxes.length === 1, 'notice')
  assert.equal(h.boxes[0].opts.message, 'You’re up to date')
  assert.equal(h.boxes[0].parent, null)
})

test('wiring: SIGTERM (Linux logout/shutdown) quits without a hold and installs nothing', { skip: process.platform === 'win32' }, async (t) => {
  const h = wiringHarness()
  const mod = await loadGlue(t)
  mod.initAutoUpdate(() => h.win, { delayMs: 0 })
  await waitFor(() => h.boxes.length === 1, 'ready box')
  h.boxes[0].answer(1) // Later
  await sleep(0)
  assert.equal(mod.addedSignalListeners('SIGHUP').length, 1)
  const term = mod.addedSignalListeners('SIGTERM')
  assert.equal(term.length, 1)
  term[0]('SIGTERM')
  assert.equal(h.app.quits, 1, 'the signal still quits the app')
  let prevented = false
  h.app.emit('before-quit', { preventDefault: () => { prevented = true } })
  assert.equal(prevented, false)
  await sleep(20)
  assert.deepEqual(h.updater.installs, [])
})

test('wiring: .deb build — the box mentions the password and Later never holds the quit', async (t) => {
  const h = wiringHarness({ deb: true })
  const mod = await loadGlue(t)
  mod.initAutoUpdate(() => h.win, { delayMs: 0 })
  await waitFor(() => h.boxes.length === 1, 'ready box')
  assert.match(h.boxes[0].opts.detail, /asks for your password/)
  h.boxes[0].answer(1)
  await sleep(0)
  let prevented = false
  h.app.emit('before-quit', { preventDefault: () => { prevented = true } })
  assert.equal(prevented, false)
  assert.deepEqual(h.updater.installs, [])
})

test('wiring: Windows portable — no download, a "Download" box linking the new portable exe', async (t) => {
  const h = wiringHarness()
  const res = testDir('portable-res-')
  fs.writeFileSync(path.join(res, 'app-update.yml'), 'provider: generic\nurl: http://127.0.0.1:9/feed/\nupdaterCacheDirName: x\n')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const resources = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  Object.defineProperty(process, 'resourcesPath', { value: res, configurable: true, writable: true })
  process.env.PORTABLE_EXECUTABLE_DIR = res
  t.after(() => {
    Object.defineProperty(process, 'platform', platform)
    if (resources) Object.defineProperty(process, 'resourcesPath', resources)
    else delete (process as any).resourcesPath
    delete process.env.PORTABLE_EXECUTABLE_DIR
  })
  const mod = await loadGlue(t)
  mod.initAutoUpdate(() => h.win, { delayMs: 0 })
  await waitFor(() => h.boxes.length === 1, 'available box')
  assert.equal(h.updater.downloads, 0, 'the setup.exe is never downloaded')
  assert.equal(h.boxes[0].opts.message, 'AutoDev 0.3.2 is available')
  assert.deepEqual(h.boxes[0].opts.buttons, ['Download', 'Later'])
  h.boxes[0].answer(0)
  await waitFor(() => h.opened.length === 1, 'download opened')
  assert.deepEqual(h.opened, ['http://127.0.0.1:9/feed/AutoDev-0.3.2-portable.exe'])
  let prevented = false
  h.app.emit('before-quit', { preventDefault: () => { prevented = true } })
  assert.equal(prevented, false, 'no quit hold, no silent setup.exe')
  assert.deepEqual(h.updater.installs, [])
})

test('wiring: an $APPIMAGE inherited from another AppImage turns updates off (never replaces that file)', async (t) => {
  const h = wiringHarness({ appImage: true })
  const saved = { APPIMAGE: process.env.APPIMAGE, APPDIR: process.env.APPDIR }
  process.env.APPIMAGE = path.join(testDir('other-appimage-'), 'Other.AppImage')
  process.env.APPDIR = testDir('mount_Other-') // this process (node) does not run from it
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  })
  const mod = await loadGlue(t)
  mod.checkForUpdatesManually()
  await waitFor(() => h.boxes.length === 1, 'notice')
  assert.equal(h.boxes[0].opts.message, 'This copy of AutoDev can’t update itself')
  assert.equal(h.updater.checks, 0, 'the AppImage updater is never asked')
  assert.equal(h.updater.downloads, 0)
})

test('wiring: appimage-filename-updated keeps the old versioned name launching the new file', async (t) => {
  const h = wiringHarness()
  const dir = testDir('wiring-appimage-')
  const oldPath = path.join(dir, 'AutoDev-0.3.1-x86_64.AppImage')
  const newPath = path.join(dir, 'AutoDev-0.3.2-x86_64.AppImage')
  fs.writeFileSync(newPath, 'new')
  const prev = process.env.APPIMAGE
  process.env.APPIMAGE = oldPath
  t.after(() => { if (prev === undefined) delete process.env.APPIMAGE; else process.env.APPIMAGE = prev })
  const mod = await loadGlue(t)
  mod.checkForUpdatesManually() // wires the updater
  await waitFor(() => h.updater.listenerCount('appimage-filename-updated') === 1, 'listener')
  h.updater.emit('appimage-filename-updated', newPath)
  assert.equal(fs.readlinkSync(oldPath), 'AutoDev-0.3.2-x86_64.AppImage')
  const state = JSON.parse(fs.readFileSync(path.join(h.userData, 'appimage-links.json'), 'utf8'))
  assert.deepEqual(state, { links: { [oldPath]: 'AutoDev-0.3.2-x86_64.AppImage' } }, 'recorded as ours in userData')
})

// ── The real electron-updater against a local feed (Linux AppImage path) ──────

const linuxOnly = process.platform === 'linux' ? {} : { skip: 'AppImage updater runs on Linux only' }
const req = createRequire(import.meta.url)

// electron-updater require()s "electron" lazily (quitAndInstall emits on its
// autoUpdater). Register a stand-in so it runs in plain node.
function useFakeElectron(): EventEmitter {
  const id = req.resolve('electron')
  const fake = { autoUpdater: new EventEmitter() }
  const m = new Module(id)
  m.exports = fake
  m.loaded = true
  ;(req.cache as Record<string, unknown>)[id] = m
  return fake.autoUpdater
}

function startFeed() {
  const files = new Map<string, Buffer>()
  const hits: string[] = []
  let yml = ''
  const server = http.createServer((rq, rs) => {
    const p = decodeURIComponent(new URL(rq.url || '/', 'http://feed').pathname).replace(/^\//, '')
    hits.push(p)
    const body = /^latest.*\.yml$/.test(p) && yml ? Buffer.from(yml) : files.get(p)
    if (!body) { rs.writeHead(404); rs.end(); return }
    rs.writeHead(200, { 'content-length': body.length })
    rs.end(body)
  })
  return {
    hits,
    server,
    listen: () => new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port))),
    /** Publish a release: the "AppImage" is a tiny shell script that names its version. Payload first, yml last. */
    publish(version: string): void {
      const name = `AutoDev-${version}-x86_64.AppImage`
      const payload = Buffer.from(`#!/bin/sh\n# AutoDev ${version}\nexit 0\n`)
      const sha512 = createHash('sha512').update(payload).digest('base64')
      files.set(name, payload)
      yml = `version: ${version}\nfiles:\n  - url: ${name}\n    sha512: ${sha512}\n    size: ${payload.length}\npath: ${name}\nsha512: ${sha512}\nreleaseDate: '2026-12-22T00:00:00.000Z'\n`
    }
  }
}

async function realUpdater(dir: string, port: number, current: string) {
  const { AppImageUpdater } = req('electron-updater/out/AppImageUpdater')
  const { HttpExecutor, CancellationToken, configureRequestUrl, configureRequestOptions } = req('builder-util-runtime')
  // Plain-node HTTP for the updater (the app uses Electron's net).
  class NodeExec extends HttpExecutor {
    createRequest(options: any, callback: any): any { return http.request(options, callback) }
    download(url: URL, destination: string, options: any): Promise<string> {
      return options.cancellationToken.createPromise((resolve: any, reject: any, onCancel: any) => {
        const ro: any = { headers: options.headers || undefined }
        configureRequestUrl(url, ro)
        configureRequestOptions(ro)
        ;(this as any).doDownload(ro, { destination, options, onCancel, responseHandler: null,
          callback: (e: Error | null) => (e == null ? resolve(destination) : reject(e)) }, 0)
      })
    }
  }
  fs.writeFileSync(path.join(dir, 'app-update.yml'), `provider: generic\nurl: http://127.0.0.1:${port}/\nupdaterCacheDirName: autodev-updater-test\n`)
  const quits: number[] = []
  const exits: number[] = []
  const adapter = {
    version: current, name: 'AutoDev', isPackaged: true,
    appUpdateConfigPath: path.join(dir, 'app-update.yml'),
    userDataPath: path.join(dir, 'userData'),
    baseCachePath: path.join(dir, 'cache'),
    whenReady: () => Promise.resolve(),
    quit: () => { quits.push(Date.now()) },
    relaunch: () => {},
    onQuit: () => {}
  }
  const u = new AppImageUpdater(null, adapter)
  u.httpExecutor = new NodeExec()
  u.logger = null
  u.disableDifferentialDownload = true // the fake AppImage has no embedded blockmap
  u.autoDownload = false
  u.autoInstallOnAppQuit = false
  // As autoUpdate.ts wires it: a versioned name keeps launching the new file.
  u.on('appimage-filename-updated', (dest: string) => keepAppImageName(process.env.APPIMAGE ?? '', dest, { stateFile: path.join(dir, 'userData', 'appimage-links.json') }))
  return { u, quits, exits, CancellationToken, pendingDir: path.join(dir, 'cache', 'autodev-updater-test', 'pending') }
}

function realFlow(r: Awaited<ReturnType<typeof realUpdater>>, current: string) {
  const ui = new FakeUi()
  const flow = new UpdateFlow({
    updater: r.u, ui, currentVersion: current,
    newCancelToken: () => new r.CancellationToken(),
    fileExists: (p) => fs.existsSync(p),
    exitApp: () => { r.exits.push(Date.now()) },
    timing: { installFallbackMs: 10 * 60_000 }
  })
  r.u.on('update-downloaded', (i: { version: string }) => flow.onDownloaded(i.version))
  return { flow, ui }
}

async function appImageEnv(name: string, fileName = 'AutoDev.AppImage') {
  const dir = testDir(`au-${name}-`)
  const appImage = path.join(dir, fileName)
  fs.writeFileSync(appImage, '#!/bin/sh\n# AutoDev 0.3.1\nexit 0\n', { mode: 0o755 })
  process.env.APPIMAGE = appImage
  const feed = startFeed()
  const port = await feed.listen()
  return { dir, appImage, feed, port, done: () => new Promise<void>((r) => feed.server.close(() => r())) }
}
const installedVersion = (file: string): string | null => /# AutoDev (\S+)/.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? null

test('real electron-updater: quitAndInstall installs the stale pending file without asking the feed (the cause)', linuxOnly, async () => {
  useFakeElectron()
  const env = await appImageEnv('cause')
  try {
    const r = await realUpdater(env.dir, env.port, '0.3.1')
    env.feed.publish('0.3.2')
    await r.u.checkForUpdates()
    await r.u.downloadUpdate()
    env.feed.publish('0.3.3') // newer release out before the user clicks Restart
    const ymlHits = env.feed.hits.filter((h) => h.endsWith('.yml')).length
    r.u.quitAndInstall(false, true)
    await waitFor(() => r.quits.length === 1, 'quit')
    assert.equal(installedVersion(env.appImage), '0.3.2', 'electron-updater installed the intermediate version')
    assert.equal(env.feed.hits.filter((h) => h.endsWith('.yml')).length, ymlHits, 'it never asked the feed')
  } finally { await env.done() }
})

test('real electron-updater: stale 0.3.2 download + feed 0.3.3 → Restart now installs 0.3.3', linuxOnly, async () => {
  useFakeElectron()
  const env = await appImageEnv('restart')
  try {
    const r = await realUpdater(env.dir, env.port, '0.3.1')
    const { flow, ui } = realFlow(r, '0.3.1')
    env.feed.publish('0.3.2')
    await flow.check()
    assert.equal(ui.readies[0].version, '0.3.2')
    env.feed.publish('0.3.3')
    ui.readies[0].answer('restart')
    await waitFor(() => r.quits.length === 1, 'restart', 15_000)
    assert.deepEqual(ui.fetching.map((w) => w.version), ['0.3.3'])
    assert.equal(installedVersion(env.appImage), '0.3.3', 'the newest release is installed')
  } finally { await env.done() }
})

test('real electron-updater: a pending download left by an earlier launch is replaced by the feed newest', linuxOnly, async () => {
  useFakeElectron()
  const env = await appImageEnv('startup')
  try {
    // Launch 1: 0.3.2 downloads, the user quits without installing.
    const r1 = await realUpdater(env.dir, env.port, '0.3.1')
    const one = realFlow(r1, '0.3.1')
    env.feed.publish('0.3.2')
    await one.flow.check()
    assert.ok(fs.readdirSync(r1.pendingDir).includes('AutoDev-0.3.2-x86_64.AppImage'))
    // Launch 2, same feed: the cached file is reused (no second payload download).
    const r2 = await realUpdater(env.dir, env.port, '0.3.1')
    const two = realFlow(r2, '0.3.1')
    const payloadHits = (): number => env.feed.hits.filter((h) => h.endsWith('.AppImage')).length
    const before = payloadHits()
    await two.flow.check()
    assert.equal(payloadHits(), before, 'a still-newest pending download is reused')
    assert.equal(two.ui.readies[0].version, '0.3.2')
    // Launch 3, after 0.3.3 shipped: the 0.3.2 file is dropped, 0.3.3 is fetched, offered, installed.
    env.feed.publish('0.3.3')
    const r3 = await realUpdater(env.dir, env.port, '0.3.1')
    const three = realFlow(r3, '0.3.1')
    await three.flow.check()
    const pending = fs.readdirSync(r3.pendingDir).filter((f) => f.endsWith('.AppImage'))
    assert.deepEqual(pending, ['AutoDev-0.3.3-x86_64.AppImage'], 'the stale 0.3.2 file is gone')
    assert.deepEqual(three.ui.readies.map((b) => b.version), ['0.3.3'])
    three.ui.readies[0].answer('restart')
    await waitFor(() => r3.quits.length === 1, 'restart', 15_000)
    assert.equal(installedVersion(env.appImage), '0.3.3')
  } finally { await env.done() }
})

test('real electron-updater: Later, then 0.3.3 ships, then quit → 0.3.3 is installed silently', linuxOnly, async () => {
  useFakeElectron()
  const env = await appImageEnv('quit')
  try {
    const r = await realUpdater(env.dir, env.port, '0.3.1')
    const { flow, ui } = realFlow(r, '0.3.1')
    env.feed.publish('0.3.2')
    await flow.check()
    ui.readies[0].answer('later')
    await sleep(0)
    env.feed.publish('0.3.3')
    assert.equal(flow.onBeforeQuit(), 'hold')
    await flow.installOnQuit()
    assert.equal(ui.holds.length, 1, 'the hold box was up during the re-check')
    assert.deepEqual(ui.fetching.map((w) => [w.version, w.mode]), [['0.3.3', 'quit']])
    assert.equal(installedVersion(env.appImage), '0.3.3')
    assert.equal(r.exits.length, 1, 'exits right after the synchronous install')
    assert.equal(r.quits.length, 0, 'no second quit (before-quit) from electron-updater')
  } finally { await env.done() }
})

test('real electron-updater: a versioned AppImage name keeps launching the newest across two updates', linuxOnly, async () => {
  useFakeElectron()
  const env = await appImageEnv('versioned', 'AutoDev-0.3.1-x86_64.AppImage')
  const at = (n: string): string => path.join(env.dir, n)
  const appImages = (): string[] => fs.readdirSync(env.dir).filter((f) => f.endsWith('.AppImage')).sort()
  try {
    // 0.3.1 → 0.3.2 on quit after Later.
    const r1 = await realUpdater(env.dir, env.port, '0.3.1')
    const one = realFlow(r1, '0.3.1')
    env.feed.publish('0.3.2')
    await one.flow.check()
    one.ui.readies[0].answer('later')
    await sleep(0)
    await one.flow.installOnQuit()
    assert.equal(fs.lstatSync(at('AutoDev-0.3.2-x86_64.AppImage')).isSymbolicLink(), false, 'electron-updater wrote the new version under its own name')
    assert.equal(fs.readlinkSync(at('AutoDev-0.3.1-x86_64.AppImage')), 'AutoDev-0.3.2-x86_64.AppImage')
    assert.equal(installedVersion(at('AutoDev-0.3.1-x86_64.AppImage')), '0.3.2', 'a launcher pinned to the old name runs 0.3.2')
    // The AppImage runtime sets $APPIMAGE to the real file; 0.3.2 → 0.3.3 via Restart now.
    process.env.APPIMAGE = at('AutoDev-0.3.2-x86_64.AppImage')
    const r2 = await realUpdater(env.dir, env.port, '0.3.2')
    const two = realFlow(r2, '0.3.2')
    env.feed.publish('0.3.3')
    await two.flow.check()
    two.ui.readies[0].answer('restart')
    await waitFor(() => r2.quits.length === 1, 'restart', 15_000)
    assert.deepEqual(appImages(), ['AutoDev-0.3.1-x86_64.AppImage', 'AutoDev-0.3.3-x86_64.AppImage'], 'one real file + the original name')
    assert.equal(installedVersion(at('AutoDev-0.3.1-x86_64.AppImage')), '0.3.3')
  } finally { await env.done() }
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
