/**
 * tokenPersist — how the office sign-in (cookie jar) reaches disk (round-3 speed
 * audit, item 4). Electron-free so it is unit-tested (test/tokenPersist.test.mts).
 *
 * Laravel re-encrypts `laravel_session` / `XSRF-TOKEN` on EVERY response, so the
 * old "save whenever the Cookie header changed" rewrote the credential file ~170×/min
 * (encrypt + writeFileSync + chmod on the main thread each time) and a crash
 * mid-write could truncate the stored sign-in. Now:
 *   • a change to a DURABLE cookie (`remember_web_*`, or any cookie that is not the
 *     rotating session/XSRF pair) is written at once;
 *   • a plain session-cookie rotation is written at most once per `delayMs`
 *     (trailing) — losing it on a crash costs nothing: the remember cookie re-auths;
 *   • `flush()` writes a pending change synchronously (before-quit / will-quit);
 *   • `clear()` drops a pending write (sign-out must CLEAR the file, never be
 *     re-created by a late debounce or by an async write still in flight);
 *   • every write is atomic: a 0600 temp file in the same dir, then rename.
 *
 * Normal writes are OFF the main thread: the temp file is opened/written/closed with
 * fs/promises and NOT fsync'd (the old fsyncSync cost ~90–110 ms/min of main-thread
 * time under session rotation). Rename atomicity is all this cache needs: a crash
 * leaves the old file or the new one, and a lost rotation is re-authed by the
 * remember cookie. Only the synchronous quit flush still fsyncs (the process is
 * about to exit, often ahead of a shutdown).
 */
import { closeSync, fsyncSync, openSync, readdirSync, renameSync, unlinkSync, writeSync, chmodSync } from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** Cookies that rotate on every response and carry no durable credential. */
export function isRotatingCookie(name: string): boolean {
  return /^XSRF-TOKEN$/i.test(name) || /_session$/i.test(name)
}

/** Signature of the jar's DURABLE part (sorted; rotating cookies excluded). */
export function durableCookieSig(entries: ReadonlyArray<readonly [string, string]>): string {
  return entries
    .filter(([k]) => !isRotatingCookie(k))
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join('; ')
}

/**
 * Write `data` to `file` atomically with owner-only permissions: the temp file is
 * created 0600 (O_EXCL — never follows / reuses an existing path), fsync'd, then
 * renamed over the target, so a reader sees either the old or the new file, never
 * a torn one. chmod after rename tightens a target that pre-existed world-readable
 * on platforms where rename keeps the temp's mode anyway (best effort).
 */
/** A fresh temp path beside `file` (matched by removeStaleTemps). */
export function tempPathFor(file: string): string {
  return join(dirname(file), `.${basename(file)}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`)
}

export function atomicWriteFileSync(file: string, data: string, mode = 0o600): void {
  const tmp = tempPathFor(file)
  let fd: number | null = null
  try {
    fd = openSync(tmp, 'wx', mode)
    writeSync(fd, data)
    try { fsyncSync(fd) } catch { /* best effort (some FS don't support it) */ }
    closeSync(fd)
    fd = null
    renameSync(tmp, file)
  } catch (e) {
    if (fd !== null) { try { closeSync(fd) } catch { /* */ } }
    try { unlinkSync(tmp) } catch { /* */ }
    throw e
  }
  try { chmodSync(file, mode) } catch { /* best effort */ }
}

/** Remove temp files a crashed atomicWriteFileSync(file) left behind (they hold the
 *  same credential). Best effort; returns how many were removed. */
export function removeStaleTemps(file: string): number {
  const dir = dirname(file)
  const prefix = `.${basename(file)}.`
  let n = 0
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue
      try { unlinkSync(join(dir, name)); n++ } catch { /* */ }
    }
  } catch { /* dir missing */ }
  return n
}

type TimerApi = {
  set: (fn: () => void, ms: number) => unknown
  clear: (h: unknown) => void
}
const realTimers: TimerApi = {
  set: (fn, ms) => {
    const h = setTimeout(fn, ms)
    // Never keep the process alive just to persist a rotated session cookie.
    ;(h as { unref?: () => void }).unref?.()
    return h
  },
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

/** Immediate / trailing-debounced / flushable calls of one `write` function. */
export class DebouncedWriter {
  private _timer: unknown = null
  private readonly _write: () => void
  private readonly _delay: number
  private readonly _timers: TimerApi

  constructor(write: () => void, delayMs: number, timers: TimerApi = realTimers) {
    this._write = write
    this._delay = delayMs
    this._timers = timers
  }

  /** Is a debounced write waiting? */
  get pending(): boolean { return this._timer !== null }

  /** Write right now (a durable change); supersedes any pending debounced write. */
  now(): void {
    this.cancel()
    this._write()
  }

  /** Write within `delayMs` (trailing): further calls before then coalesce. */
  later(): void {
    if (this._timer !== null) return
    this._timer = this._timers.set(() => { this._timer = null; this._write() }, this._delay)
  }

  /** Write a pending change synchronously (quit); no-op when nothing is pending. */
  flush(): void {
    if (this._timer === null) return
    this.now()
  }

  /** Drop a pending write (sign-out). */
  cancel(): void {
    if (this._timer === null) return
    this._timers.clear(this._timer)
    this._timer = null
  }
}

/**
 * The file operations CookiePersister uses (injectable for tests).
 *   • writeTemp — create `tmp` exclusively (O_EXCL, `mode`) and write `data`; async,
 *     off the main thread, no fsync.
 *   • commit — rename `tmp` over `file`. Deliberately SYNC: it is a metadata-only
 *     syscall (µs), and doing the "is this write still wanted?" check and the rename
 *     in ONE JS turn is what guarantees a sign-out can never be overtaken by an
 *     in-flight write (an async rename could land after logout's unlink and
 *     resurrect the token file).
 *   • discard — best-effort removal of an abandoned temp.
 *   • writeSync — the synchronous quit flush (fsync'd atomic write).
 */
export interface TokenFs {
  writeTemp: (tmp: string, data: string, mode: number) => Promise<void>
  commit: (tmp: string, file: string) => void
  discard: (tmp: string) => Promise<void>
  /** Sign-out: the temp holds the old sign-in — gone before anything else runs. */
  discardSync: (tmp: string) => void
  writeSync: (file: string, data: string, mode: number) => void
}
export const realTokenFs: TokenFs = {
  writeTemp: async (tmp, data, mode) => {
    const fh = await open(tmp, 'wx', mode)
    try { await fh.writeFile(data, 'utf8') } finally { await fh.close() }
  },
  commit: (tmp, file) => { renameSync(tmp, file) },
  discard: (tmp) => unlink(tmp).then(() => undefined, () => undefined),
  discardSync: (tmp) => { try { unlinkSync(tmp) } catch { /* already gone */ } },
  writeSync: (file, data, mode) => atomicWriteFileSync(file, data, mode)
}

/** What to persist: the file contents and the jar entries they hold. */
export interface TokenSnapshot {
  data: string
  entries: ReadonlyArray<readonly [string, string]>
}

export interface CookiePersisterOptions {
  /** Target file (e.g. userData/pixel-office.json). */
  file: string
  /** The current sign-in to write, or null to refuse (signed out). Called when a
   *  write STARTS, so a debounced write persists the latest jar. */
  snapshot: () => TokenSnapshot | null
  delayMs: number
  mode?: number
  timers?: TimerApi
  fs?: Partial<TokenFs>
}

/**
 * CookiePersister — WHEN (and how) the sign-in reaches disk.
 *   • saveNow()  — login / re-auth: write at once (async).
 *   • rotated(entries) — a response changed the jar: at once if its DURABLE part
 *     differs from what was last written, else trailing-debounced (session rotation).
 *   • flush()    — quit: if a debounced write is pending OR an async write has not
 *     committed yet, write synchronously now (fsync'd).
 *   • clear()    — sign-out: drop any pending write, and bump the generation so an
 *     async write already in flight discards its temp instead of committing.
 * Writes are ordered by a sequence number: an older write that finishes after a
 * newer one has committed is discarded, never renamed over it.
 */
export class CookiePersister {
  private _saved = ''
  private _gen = 0
  private _seq = 0
  private _committed = 0
  private readonly _inflight = new Set<Promise<void>>()
  private readonly _w: DebouncedWriter
  private readonly _o: CookiePersisterOptions
  private readonly _fs: TokenFs
  private readonly _mode: number

  constructor(o: CookiePersisterOptions) {
    this._o = o
    this._fs = { ...realTokenFs, ...o.fs }
    this._mode = o.mode ?? 0o600
    this._w = new DebouncedWriter(() => this._startAsync(), o.delayMs, o.timers)
  }

  /** Is a debounced write waiting? */
  get pending(): boolean { return this._w.pending }
  /** How many async writes have started but not settled. */
  get inFlight(): number { return this._inflight.size }

  saveNow(): void { this._w.now() }
  rotated(entries: ReadonlyArray<readonly [string, string]>): void {
    if (durableCookieSig(entries) !== this._saved) this._w.now()
    else this._w.later()
  }

  flush(): void {
    if (!this._w.pending && this._inflight.size === 0) return
    this._w.cancel()
    const snap = this._o.snapshot()
    if (!snap) return
    const seq = ++this._seq
    try {
      this._fs.writeSync(this._o.file, snap.data, this._mode)
      this._committed = seq
      this._saved = durableCookieSig(snap.entries)
    } catch { this._saved = '' }
  }

  clear(): void {
    this._w.cancel()
    this._gen++
    this._saved = ''
  }

  /** Resolves once every async write started so far has settled (tests). */
  async idle(): Promise<void> {
    while (this._inflight.size) await Promise.allSettled([...this._inflight])
  }

  private _startAsync(): void {
    const snap = this._o.snapshot()
    if (!snap) return
    const p = this._writeAsync(snap, this._gen, ++this._seq)
    this._inflight.add(p)
    void p.finally(() => this._inflight.delete(p))
  }

  private async _writeAsync(snap: TokenSnapshot, gen: number, seq: number): Promise<void> {
    // Optimistic: what is being written counts as saved, so the rotations that
    // follow while this is in flight debounce instead of re-writing at once.
    this._saved = durableCookieSig(snap.entries)
    const tmp = tempPathFor(this._o.file)
    try {
      await this._fs.writeTemp(tmp, snap.data, this._mode)
      // Check + rename in ONE turn (commit is sync): nothing can sign out between.
      // Signed out meanwhile: unlink NOW (sync) so a quit right after logout can't
      // leave the old sign-in behind in a temp file.
      if (gen !== this._gen) { this._fs.discardSync(tmp); return }
      if (seq < this._committed) { await this._fs.discard(tmp); return }
      this._fs.commit(tmp, this._o.file)
      this._committed = seq
    } catch {
      await this._fs.discard(tmp)
      // Not on disk: let the next rotation write at once (unless a newer write
      // already owns that, or we were signed out meanwhile).
      if (gen === this._gen && seq === this._seq) this._saved = ''
    }
  }
}
