/**
 * ownSessionPresence — is the user's OWN session, which runs a character in its
 * attached folder, really there? Answered from this machine: the agent process in that
 * folder (runningAgents.ts) and its conversation (folderSession.ts).
 *
 * The office can't tell: such a session talks to it over plain http, so the office only
 * hears from it when it calls a tool and shows it offline 45 s later. So here the local
 * answer replaces the office's for these characters (everything that counts or offers
 * to connect characters derives from `online`), and the app reports it to the office,
 * for the web view and other computers, for as long as it can see the session running.
 *
 * Read-only towards the session. Electron-free; every effect is injected, so it is
 * tested directly (test/ownSessionPresence.test.mts).
 */

export interface OwnSessionRef { officeSlug: string; agentId: string; folder: string }

/** What is known about the session in one folder. */
export interface OwnSessionView {
  folder: string
  /** See OwnSessionInfo.setUp. */
  setUp: boolean
  running: boolean
  here: boolean
  place?: string
  /** false = this OS doesn't let us see a process's folder (Windows): `running` then
   *  only means "a message in the last minutes", and the office's word counts too. */
  certain: boolean
  /** A turn is going on (only while running). */
  busy: boolean
  lastMessageAt?: number
}

/** How a row carries it to the renderer. */
export interface OwnSessionInfo {
  folder: string
  /** A session of the user's is running there now (outside this app). */
  running: boolean
  /** A terminal of this app runs it (the card's "Connect"). Together with `running`:
   *  the same folder is open twice. */
  here?: boolean
  /** Where the outside one runs, only when known ("VS Code", "a terminal"). */
  place?: string
  /** The character is set up to be run by it ("your own session" in its settings).
   *  false = the user's session merely runs in the folder this character uses. */
  setUp: boolean
  lastMessageAt?: number
}

interface Proc { pid?: number; pids?: number[]; cwd: string; startedAt?: number; place?: string }
interface Conversation { id?: string; lastMessageAt?: number; inTurn?: boolean }

export interface OwnSessionDeps {
  /** Characters run by the user's own session (re-read every time: cheap, cached). */
  attached: () => OwnSessionRef[]
  /** Every agent session process on this machine; null when this OS can't tell; rejects
   *  when it just didn't work out this time (a busy machine). */
  processes: () => Promise<Proc[] | null>
  stillIn: (pid: number, folder: string) => Promise<boolean>
  conversation: (folder: string, currentId: string | undefined) => Promise<Conversation>
  sameFolder: (a: string, b: string) => boolean
  /** When this app's own terminal for the folder's session started (undefined = none). */
  startedHere?: (folder: string) => number | undefined
  now?: () => number
  /** Least time between full process scans while a session isn't found. */
  scanEveryMs?: () => number
}

/** Without process information: a message this recent means the session is there. */
export const RECENT_MS = 5 * 60_000
/** An unfinished turn with nothing written for this long isn't "working" any more. */
export const TURN_MAX_QUIET_MS = 30 * 60_000
/** Stores that don't record turns (grok): writing this recently = working. */
export const WRITE_BUSY_MS = 45_000
/** Full rescan even while the known process lives (it may not be the only one). */
const FULL_SCAN_MS = 5 * 60_000
/** …and at this pace when only default folders are being looked at. */
const OTHERS_SCAN_MS = 60_000

const keyOf = (officeSlug: string, agentId: string): string => `${String(officeSlug).toLowerCase()}\u0000${agentId}`

export class OwnSessionPresence {
  private _views = new Map<string, OwnSessionView>()
  private _procs = new Map<string, { pids: number[]; startedAt?: number; place?: string }>()
  private _conv = new Map<string, string | undefined>()
  private _scannedAt = -Infinity
  /** Whether a process list was ever read (or this OS can't give one). */
  private _certain = false
  private _inflight: Promise<void> | null = null
  private _at = -Infinity
  /** Characters on their default folder, by office (see consider). */
  private _others = new Map<string, OwnSessionRef[]>()
  private readonly d: OwnSessionDeps
  private readonly now: () => number

  constructor(deps: OwnSessionDeps) { this.d = deps; this.now = deps.now ?? Date.now }

  /** Null = not run by the user's own session (or not looked at yet). */
  view(officeSlug: string, agentId: string): OwnSessionView | null {
    const v = this._views.get(keyOf(officeSlug, agentId))
    if (v) return v
    // Set up this way but not looked at yet: nothing certain, so the office's word counts.
    const r = this.d.attached().find((x) => keyOf(x.officeSlug, x.agentId) === keyOf(officeSlug, agentId))
    return r ? { folder: r.folder, setUp: true, running: false, here: false, certain: false, busy: false } : null
  }

  /**
   * Characters of an office that AutoDev would run in their default folder but isn't
   * running now. When the user's own session is already working in that folder,
   * starting an agent there would be a second one — view() says so.
   */
  consider(officeSlug: string, refs: OwnSessionRef[]): void {
    if (refs.length) this._others.set(officeSlug.toLowerCase(), refs)
    else this._others.delete(officeSlug.toLowerCase())
  }

  /** Something changed (our terminal opened / closed): the next refresh looks again. */
  invalidate(): void { this._at = -Infinity; this._scannedAt = -Infinity }

  /** Look again, unless that was done less than `maxAgeMs` ago. Shared while running. */
  refresh(maxAgeMs = 0): Promise<void> {
    if (this._inflight) return this._inflight
    if (this.now() - this._at < maxAgeMs) return Promise.resolve()
    this._inflight = this._refresh().catch(() => { /* keep the last views */ }).finally(() => { this._inflight = null; this._at = this.now() })
    return this._inflight
  }

  private async _refresh(): Promise<void> {
    const refs = this.d.attached()
    const own = new Set(refs.map((r) => keyOf(r.officeSlug, r.agentId)))
    const others = [...this._others.values()].flat().filter((r) => !own.has(keyOf(r.officeSlug, r.agentId)))
    if (!refs.length && !others.length) { this._views.clear(); this._procs.clear(); this._conv.clear(); return }
    const folders = [...new Set(refs.map((r) => r.folder))]
    await this._findProcesses(folders, [...new Set(others.map((r) => r.folder))])
    const byFolder = new Map<string, OwnSessionView>()
    for (const folder of folders) byFolder.set(folder, await this._look(folder))
    const views = new Map(refs.map((r) => [keyOf(r.officeSlug, r.agentId), { ...(byFolder.get(r.folder) as OwnSessionView), setUp: true }]))
    // The others only matter while a session is seen running there.
    for (const r of others) if (this._procs.has(r.folder)) views.set(keyOf(r.officeSlug, r.agentId), { ...(byFolder.get(r.folder) ?? await this._look(r.folder)), setUp: false })
    this._views = views
  }

  private async _findProcesses(folders: string[], others: string[]): Promise<void> {
    let missing = false
    for (const f of new Set([...folders, ...others])) {
      const known = this._procs.get(f)
      const alive: number[] = []
      for (const pid of known?.pids ?? []) if (await this.d.stillIn(pid, f)) alive.push(pid)
      if (known && alive.length) this._procs.set(f, { ...known, pids: alive })
      else { this._procs.delete(f); missing ||= folders.includes(f) }
    }
    const since = this.now() - this._scannedAt
    if (since < (missing ? this.d.scanEveryMs?.() ?? 15_000 : others.length ? OTHERS_SCAN_MS : FULL_SCAN_MS)) return
    let all: Proc[] | null
    // A failed look says nothing: what is known stands, and the next refresh tries again.
    try { all = await this.d.processes() } catch { return }
    this._scannedAt = this.now()
    this._certain = all !== null
    for (const f of new Set([...folders, ...others])) {
      const here = (all ?? []).filter((p) => this.d.sameFolder(p.cwd, f))
      const pids = [...new Set(here.flatMap((p) => p.pids ?? (p.pid != null ? [p.pid] : [])))]
      if (!pids.length) continue
      const starts = here.map((p) => p.startedAt).filter((x): x is number => typeof x === 'number')
      this._procs.set(f, { pids, ...(starts.length ? { startedAt: Math.min(...starts) } : {}), ...(here.find((p) => p.place) ? { place: here.find((p) => p.place)?.place } : {}) })
    }
  }

  private async _look(folder: string): Promise<OwnSessionView> {
    let c: Conversation = {}
    try { c = await this.d.conversation(folder, this._conv.get(folder)) } catch { /* unreadable: presence still stands */ }
    this._conv.set(folder, c.id)
    const proc = this._procs.get(folder)
    const quiet = c.lastMessageAt ? this.now() - c.lastMessageAt : Infinity
    const hereSince = this.d.startedHere?.(folder)
    const here = hereSince !== undefined
    // Without process information our own terminal's messages can't be told from another's.
    const running = this._certain ? !!proc : !here && quiet < RECENT_MS
    // A turn the running process can't be in: cut off when an earlier one ended.
    const since = proc ? proc.startedAt : hereSince
    const fromBefore = since !== undefined && c.lastMessageAt !== undefined && c.lastMessageAt < since - 1000
    const busy = (running || here) && !fromBefore && (c.inTurn === undefined ? quiet < WRITE_BUSY_MS : c.inTurn && quiet < TURN_MAX_QUIET_MS)
    return { folder, setUp: true, running, here, ...(proc?.place ? { place: proc.place } : {}), certain: this._certain, busy, ...(c.lastMessageAt ? { lastMessageAt: c.lastMessageAt } : {}) }
  }
}

/** An office row for a character run by the user's own session: what this machine sees
 *  decides whether it is online and working. Other characters pass through untouched. */
export function applyOwnSession<T extends { online: boolean; status?: string }>(
  row: T, v: OwnSessionView | null
): T & { ownSession?: OwnSessionInfo } {
  if (!v) return row
  const info = (at: boolean): OwnSessionInfo => ({
    folder: v.folder, running: v.running, setUp: v.setUp,
    ...(v.here ? { here: true } : {}), ...(v.running && v.place ? { place: v.place } : {}),
    // The time only where it is shown (idle / offline), so a busy session doesn't make
    // the row look changed on every message.
    ...(at && v.lastMessageAt ? { lastMessageAt: v.lastMessageAt } : {})
  })
  // Not its session by setup: the office still decides about the character itself.
  if (!v.setUp) return v.running ? { ...row, ownSession: info(false) } : row
  const online = v.here || (v.certain ? v.running : v.running || row.online)
  // What the session itself told the office ("waiting for you") stays while it's fresh.
  const said = row.online && /wait|ask|need|block|approv/i.test(row.status ?? '') ? row.status : 'idle'
  return { ...row, online, status: !online ? 'offline' : v.busy ? 'working' : said, ownSession: { ...info(!v.busy), running: online && !v.here ? true : v.running } }
}

// ── telling the office ───────────────────────────────────────────────────────

export interface ReportDeps {
  refs: () => OwnSessionRef[]
  view: (officeSlug: string, agentId: string) => OwnSessionView | null
  /** Resolves 'unsupported' when the office server has no such endpoint. */
  send: (agentId: string, body: { running: boolean; busy: boolean }) => Promise<'ok' | 'unsupported'>
  now?: () => number
}

/** Repeat while running. The office forgets a report after 45 s. */
export const REPORT_EVERY_MS = 15_000
const RETRY_UNSUPPORTED_MS = 60 * 60_000
const RETRY_ERROR_MS = 60_000

/**
 * Reports each running session to the office and says so once when it stops. Never
 * reports anything it can't see: no certain process, no report. Nothing is sent once
 * the app is gone, so the office's own expiry ends it.
 */
export class OwnSessionReporter {
  private _told = new Map<string, { at: number; busy: boolean }>()
  private _pauseUntil = -Infinity
  private readonly d: ReportDeps
  constructor(deps: ReportDeps) { this.d = deps }

  async tick(): Promise<void> {
    const now = (this.d.now ?? Date.now)()
    if (now < this._pauseUntil) return
    const running = new Set<string>()
    for (const r of this.d.refs()) {
      const v = this.d.view(r.officeSlug, r.agentId)
      if (!v || !v.setUp || !(v.here || (v.certain && v.running))) continue
      running.add(r.agentId)
      const last = this._told.get(r.agentId)
      if (last && last.busy === v.busy && now - last.at < REPORT_EVERY_MS - 1000) continue
      if (!(await this._send(r.agentId, { running: true, busy: v.busy }, now))) return
      this._told.set(r.agentId, { at: now, busy: v.busy })
    }
    for (const id of [...this._told.keys()]) if (!running.has(id)) {
      if (!(await this._send(id, { running: false, busy: false }, now))) return
      this._told.delete(id)
    }
  }

  /** The app is quitting or signing out: best effort, the office expires it anyway. */
  stop(): void {
    for (const id of this._told.keys()) void this.d.send(id, { running: false, busy: false }).catch(() => { /* expires */ })
    this._told.clear()
  }

  private async _send(id: string, body: { running: boolean; busy: boolean }, now: number): Promise<boolean> {
    try {
      if (await this.d.send(id, body) === 'ok') return true
      this._pauseUntil = now + RETRY_UNSUPPORTED_MS
    } catch { this._pauseUntil = now + RETRY_ERROR_MS }
    return false
  }
}
