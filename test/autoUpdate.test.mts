// Auto-update: always install the feed's NEWEST version (src/main/updateFlow.ts) and
// the electron wiring around it (src/main/autoUpdate.ts).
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
import { compareVersions, decideUpdate, UpdateFlow, type FeedCheck, type UpdateState } from '../src/main/updateFlow.ts'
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

// ── decideUpdate ───────────────────────────────────────────────────────────────

test('compareVersions: numeric parts, prerelease below release, v-prefix', () => {
  assert.ok(compareVersions('0.3.10', '0.3.9') > 0)
  assert.ok(compareVersions('0.3.164', '0.3.165') < 0)
  assert.ok(compareVersions('1.0.0', '1.0.0-beta.1') > 0)
  assert.equal(compareVersions('v0.3.2', '0.3.2'), 0)
  assert.equal(compareVersions('0.3', '0.3.0'), 0)
})

test('decideUpdate: the feed newest is the only install target; offline installs what is downloaded', () => {
  const S = (downloaded: string | null, downloading: string | null = null): UpdateState => ({ current: '0.3.1', downloaded, downloading })
  const OK = (v: string): FeedCheck => ({ ok: true, version: v })
  const DOWN: FeedCheck = { ok: false, reason: 'offline' }
  const rows: Array<[string, UpdateState, FeedCheck, 'background' | 'install', unknown]> = [
    ['up to date', S(null), OK('0.3.1'), 'background', { kind: 'none' }],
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
    ['release pulled (feed back to current) → drop it', S('0.3.2'), OK('0.3.1'), 'install', { kind: 'discard' }],
    ['feed older than current → drop it', S('0.3.2'), OK('0.3.0'), 'background', { kind: 'discard' }],
    ['nothing downloaded, offline, install → none', S(null), DOWN, 'install', { kind: 'none' }],
    ['numeric compare 0.3.9 → 0.3.10', S('0.3.9'), OK('0.3.10'), 'install', { kind: 'download', version: '0.3.10' }],
    ['a "download" of the running version is ignored', S('0.3.1'), OK('0.3.2'), 'background', { kind: 'download', version: '0.3.2' }]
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
  checkForUpdates(): Promise<{ updateInfo: { version: string } }> {
    this.checks++
    if (this.hang) return new Promise(() => {})
    if (this.fail) return Promise.reject(this.fail)
    if (compareVersions(this.feed, this.current) > 0) this.lastAvailable = this.feed
    return Promise.resolve({ updateInfo: { version: this.feed } })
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

interface Box { version: string; signal: AbortSignal; answered: boolean; answer: (r: 'restart' | 'later') => void }
interface Wait { version: string; mode: 'restart' | 'quit'; signal: AbortSignal; press: () => void }
class FakeUi {
  readies: Box[] = []
  fetching: Wait[] = []
  notices: Array<[string, string]> = []
  progressed: Array<number | null> = []
  ready(version: string, signal: AbortSignal): Promise<'restart' | 'later'> {
    return new Promise((resolve) => {
      const box: Box = { version, signal, answered: false, answer: (r) => { box.answered = true; resolve(r) } }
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
  notice(kind: string, version: string): void { this.notices.push([kind, version]) }
  progress(f: number | null): void { this.progressed.push(f) }
  /** Boxes still on screen: neither answered nor closed by the flow. */
  openReady(): Box[] { return this.readies.filter((b) => !b.signal.aborted && !b.answered) }
}

function setup(o: { current?: string; feed?: string; now?: () => number; timing?: Record<string, number>; noSyncInstall?: boolean } = {}) {
  const current = o.current ?? '0.3.1'
  const up = new FakeUpdater(current)
  up.feed = o.feed ?? current
  const ui = new FakeUi()
  let exits = 0
  const logs: string[] = []
  if (o.noSyncInstall) (up as { install?: unknown }).install = undefined
  const flow = new UpdateFlow({
    updater: up,
    ui,
    currentVersion: current,
    newCancelToken: () => new Token(),
    exitApp: () => { exits++ },
    log: (m) => logs.push(m),
    now: o.now,
    timing: { installFallbackMs: 10 * 60_000, ...(o.timing ?? {}) }
  })
  up.onDownloaded = (v) => flow.onDownloaded(v)
  up.onProgress = (p) => flow.onProgress(p)
  return { up, ui, flow, exits: () => exits, logs }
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
  const { up, ui, flow } = setup({ feed: '0.3.2' })
  await flow.check()
  ui.readies[0].answer('later')
  await sleep(0)
  assert.equal(flow.shouldHoldQuit(), true, 'Later arms install-on-quit')
  up.feed = '0.3.3'
  await flow.check()
  assert.equal(ui.readies.length, 1, 'no second box after Later')
  await flow.installOnQuit()
  assert.deepEqual(up.installs, [{ version: '0.3.3', silent: true, forceRun: false, via: 'install' }])
})

test('flow: on quit a newer release on the feed is fetched first, then installed silently', async () => {
  const { up, ui, flow, exits } = setup({ feed: '0.3.2' })
  await flow.check()
  ui.readies[0].answer('later')
  await sleep(0)
  up.feed = '0.3.3' // no background check saw it yet
  await flow.installOnQuit()
  assert.deepEqual(ui.fetching.map((w) => [w.version, w.mode]), [['0.3.3', 'quit']])
  assert.deepEqual(up.installs, [{ version: '0.3.3', silent: true, forceRun: false, via: 'install' }])
  assert.equal(exits(), 1, 'installed, then exit without a second before-quit')
  assert.equal(flow.shouldHoldQuit(), false, 'nothing holds the quit again')
})

test('flow: on quit with the feed unreachable the download is installed', async () => {
  const { up, ui, flow } = setup({ feed: '0.3.2' })
  await flow.check()
  ui.readies[0].answer('later')
  await sleep(0)
  up.fail = new Error('offline')
  await flow.installOnQuit()
  assert.deepEqual(up.installs, [{ version: '0.3.2', silent: true, forceRun: false, via: 'install' }])
})

test('flow: "Quit without updating" cancels the newer download and quits plainly', async () => {
  const { up, ui, flow, exits } = setup({ feed: '0.3.2' })
  await flow.check()
  ui.readies[0].answer('later')
  await sleep(0)
  up.feed = '0.3.3'
  up.holdDownloads = true
  const q = flow.installOnQuit()
  await waitFor(() => ui.fetching.length === 1 && up.holds.length === 1, 'downloading box')
  ui.fetching[0].press()
  await q
  assert.equal(exits(), 1)
  assert.equal(up.installs.length, 0)
  assert.equal(flow.shouldHoldQuit(), false, 'our own quit goes through')
})

test('flow: on quit a newer download that takes too long is abandoned', async () => {
  const { up, ui, flow, exits } = setup({ feed: '0.3.2', timing: { quitDownloadMs: 30 } })
  await flow.check()
  ui.readies[0].answer('later')
  await sleep(0)
  up.feed = '0.3.3'
  up.holdDownloads = true
  await alive(flow.installOnQuit())
  assert.equal(exits(), 1)
  assert.equal(up.installs.length, 0)
})

test('flow: an updater without install() (macOS) uses quitAndInstall; if that does not quit, the app exits', async () => {
  const { up, ui, flow, exits } = setup({ feed: '0.3.2', timing: { installFallbackMs: 20 }, noSyncInstall: true })
  await flow.check()
  ui.readies[0].answer('later')
  await sleep(0)
  await flow.installOnQuit()
  assert.deepEqual(up.installs, [{ version: '0.3.2', silent: true, forceRun: false, via: 'quitAndInstall' }])
  assert.equal(exits(), 0)
  await waitFor(() => exits() === 1, 'fallback exit')
})

test('flow: the quit is never held during an OS shutdown / log-off, nor without Later', async () => {
  const { ui, flow } = setup({ feed: '0.3.2' })
  await flow.check()
  assert.equal(flow.shouldHoldQuit(), false, 'box unanswered: no install on quit')
  ui.readies[0].answer('later')
  await sleep(0)
  flow.systemShuttingDown()
  assert.equal(flow.shouldHoldQuit(), false)
})

test('flow: a manual check after Later shows the ready box again', async () => {
  const { ui, flow } = setup({ feed: '0.3.2' })
  await flow.check()
  ui.readies[0].answer('later')
  await sleep(0)
  await flow.check()
  assert.equal(ui.readies.length, 1, 'background checks stay quiet after Later')
  await flow.check({ manual: true })
  assert.deepEqual(ui.readies.map((b) => b.version), ['0.3.2', '0.3.2'])
})

test('flow: manual check feedback — up to date, unreachable, downloading', async () => {
  const a = setup({ feed: '0.3.1' })
  await a.flow.check({ manual: true })
  assert.deepEqual(a.ui.notices, [['up-to-date', '0.3.1']])
  const b = setup({ feed: '0.3.1' })
  b.up.fail = new Error('offline')
  await b.flow.check({ manual: true })
  assert.deepEqual(b.ui.notices, [['check-failed', '0.3.1']])
  const c = setup({ feed: '0.3.2' })
  await c.flow.check({ manual: true })
  assert.deepEqual(c.ui.notices, [['downloading', '0.3.2']])
  assert.equal(c.ui.readies[0].version, '0.3.2')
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

// ── autoUpdate.ts wiring (electron + electron-updater stubbed) ────────────────

const ELECTRON_STUB = `
  const T = globalThis.__autoUpdateTest
  export const app = T.app
  export const dialog = T.dialog
  export const powerMonitor = T.powerMonitor
  export const BrowserWindow = class {}
  export default { app, dialog, powerMonitor, BrowserWindow }
`
const UPDATER_STUB = `
  const T = globalThis.__autoUpdateTest
  export const autoUpdater = T.updater
  export const CancellationToken = T.CancellationToken
  export default { autoUpdater, CancellationToken }
`

function wiringHarness() {
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, quits: 0, exits: [] as number[], getVersion: () => '0.3.1',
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
  const updater = Object.assign(new EventEmitter(), {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    logger: null as unknown,
    feed: '0.3.2',
    checks: 0,
    notifyCalls: 0,
    pending: null as string | null,
    installs: [] as Array<[string | null, boolean, boolean, string]>,
    checkForUpdates() { updater.checks++; return Promise.resolve({ updateInfo: { version: updater.feed } }) },
    checkForUpdatesAndNotify() { updater.notifyCalls++; return Promise.resolve(null) },
    downloadUpdate() {
      updater.pending = updater.feed
      updater.emit('update-downloaded', { version: updater.feed })
      return Promise.resolve([])
    },
    quitAndInstall(s: boolean, f: boolean) { updater.installs.push([updater.pending, s, f, 'quitAndInstall']) },
    install(s: boolean, f: boolean) { updater.installs.push([updater.pending, s, f, 'install']); return true }
  })
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isVisible: () => true,
    webContents: { isLoading: () => false, once() {} },
    progress: [] as number[],
    setProgressBar(f: number) { win.progress.push(f) }
  })
  ;(globalThis as any).__autoUpdateTest = { app, dialog, powerMonitor: new EventEmitter(), updater, CancellationToken: Token }
  return { app, dialog, boxes, updater, win, powerMonitor: (globalThis as any).__autoUpdateTest.powerMonitor as EventEmitter }
}

test('wiring: no auto-download, no electron-updater install-on-quit, checkForUpdates only, our box names the version', async () => {
  const h = wiringHarness()
  const mod = await importBundled('src/main/autoUpdate.ts', { stubs: { electron: ELECTRON_STUB, 'electron-updater': UPDATER_STUB } })
  mod.initAutoUpdate(() => h.win, { delayMs: 0 })
  await waitFor(() => h.boxes.length === 1, 'ready box')
  assert.equal(h.updater.autoDownload, false)
  assert.equal(h.updater.autoInstallOnAppQuit, false)
  assert.equal(h.updater.checks, 1)
  assert.equal(h.updater.notifyCalls, 0, 'no checkForUpdatesAndNotify → no duplicate OS notification')
  assert.equal(h.boxes[0].opts.message, 'AutoDev 0.3.2 is ready')
  assert.deepEqual(h.boxes[0].opts.buttons, ['Restart now', 'Later'])
  assert.equal(h.boxes[0].parent, h.win, 'parented to the visible window')
  // Hooks for focus / resume / quit / Windows session end are in place.
  assert.equal(h.app.listenerCount('browser-window-focus'), 1)
  assert.equal(h.powerMonitor.listenerCount('resume'), 1)
  assert.equal(h.app.listenerCount('before-quit'), 1)
  assert.equal(h.win.listenerCount('session-end'), 1)
  assert.equal(h.powerMonitor.listenerCount('shutdown'), 0, 'no logind shutdown inhibitor on Linux')

  // Later, then a newer release, then quit: the quit is held, the newer one fetched + installed.
  h.boxes[0].answer(1)
  await sleep(0)
  h.updater.feed = '0.3.3'
  let prevented = false
  h.app.emit('before-quit', { preventDefault: () => { prevented = true } })
  assert.equal(prevented, true, 'quit held for the feed re-check')
  await waitFor(() => h.updater.installs.length === 1, 'install on quit')
  assert.deepEqual(h.updater.installs, [['0.3.3', true, false, 'install']])
  assert.deepEqual(h.app.exits, [0], 'ends with app.exit: the app cleanup in before-quit is not run twice')
  assert.equal(h.app.quits, 0)
  assert.ok(h.boxes.some((b) => b.opts.message === 'A newer version, AutoDev 0.3.3, is available — downloading…' &&
    b.opts.buttons[0] === 'Quit without updating'))
  let preventedAgain = false
  h.app.emit('before-quit', { preventDefault: () => { preventedAgain = true } })
  assert.equal(preventedAgain, false, "the install's own quit goes through")
})

test('wiring: manual check gives feedback; a hidden window gets an unparented box', async () => {
  const h = wiringHarness()
  h.updater.feed = '0.3.1'
  h.win.isVisible = () => false
  const mod = await importBundled('src/main/autoUpdate.ts', { stubs: { electron: ELECTRON_STUB, 'electron-updater': UPDATER_STUB } })
  mod.initAutoUpdate(() => h.win, { delayMs: 60_000 }) // background start far away
  mod.checkForUpdatesManually()
  await waitFor(() => h.boxes.length === 1, 'notice')
  assert.equal(h.boxes[0].opts.message, 'You’re up to date')
  assert.equal(h.boxes[0].parent, null)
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
  return { u, quits, exits, CancellationToken, pendingDir: path.join(dir, 'cache', 'autodev-updater-test', 'pending') }
}

function realFlow(r: Awaited<ReturnType<typeof realUpdater>>, current: string) {
  const ui = new FakeUi()
  const flow = new UpdateFlow({
    updater: r.u, ui, currentVersion: current,
    newCancelToken: () => new r.CancellationToken(),
    exitApp: () => { r.exits.push(Date.now()) },
    timing: { installFallbackMs: 10 * 60_000 }
  })
  r.u.on('update-downloaded', (i: { version: string }) => flow.onDownloaded(i.version))
  return { flow, ui }
}

async function appImageEnv(name: string) {
  const dir = testDir(`au-${name}-`)
  const appImage = path.join(dir, 'AutoDev.AppImage') // no version in the name → replaced in place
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
    assert.equal(flow.shouldHoldQuit(), true)
    await flow.installOnQuit()
    assert.equal(r.exits.length, 1, 'exits right after the synchronous install')
    assert.equal(r.quits.length, 0, 'no second quit (before-quit) from electron-updater')
    assert.deepEqual(ui.fetching.map((w) => [w.version, w.mode]), [['0.3.3', 'quit']])
    assert.equal(installedVersion(env.appImage), '0.3.3')
  } finally { await env.done() }
})
