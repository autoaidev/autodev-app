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
 *   • `cancel()` drops a pending write (sign-out must CLEAR the file, never be
 *     re-created by a late debounce);
 *   • every write is atomic: a 0600 temp file in the same dir, then rename.
 */
import { closeSync, fsyncSync, openSync, readdirSync, renameSync, unlinkSync, writeSync, chmodSync } from 'node:fs'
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
export function atomicWriteFileSync(file: string, data: string, mode = 0o600): void {
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`)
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
 * CookiePersister — WHEN the sign-in reaches disk. `write()` persists the current
 * jar and returns the entries it wrote (or null when it refused, e.g. signed out).
 *   • saveNow()  — login / re-auth: write at once.
 *   • rotated(entries) — a response changed the jar: at once if its DURABLE part
 *     differs from what is on disk, else trailing-debounced (session rotation).
 *   • flush()    — quit: write a pending debounced change synchronously.
 *   • clear()    — sign-out: drop any pending write and forget what was saved.
 */
export class CookiePersister {
  private _saved = ''
  private readonly _w: DebouncedWriter
  private readonly _write: () => ReadonlyArray<readonly [string, string]> | null

  constructor(write: () => ReadonlyArray<readonly [string, string]> | null, delayMs: number, timers?: TimerApi) {
    this._write = write
    this._w = new DebouncedWriter(() => this._do(), delayMs, timers)
  }

  private _do(): void {
    const written = this._write()
    if (written) this._saved = durableCookieSig(written)
  }

  get pending(): boolean { return this._w.pending }
  saveNow(): void { this._w.now() }
  rotated(entries: ReadonlyArray<readonly [string, string]>): void {
    if (durableCookieSig(entries) !== this._saved) this._w.now()
    else this._w.later()
  }
  flush(): void { this._w.flush() }
  clear(): void {
    this._w.cancel()
    this._saved = ''
  }
}
