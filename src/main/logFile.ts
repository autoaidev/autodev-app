/**
 * logFile — keep a copy of the main process's console output on disk, so
 * Settings → "Open logs folder" leads somewhere useful. Before this the app logged
 * only to stdout, which a desktop launch throws away, and the Settings "Logs" row
 * was a dead end ("managed by the app").
 *
 *  • `<logsDir>/main.log`, appended asynchronously (a write stream — never blocks).
 *  • Rotated once at start-up when over MAX_BYTES (→ main.old.log), and writing
 *    stops for the session past MAX_BYTES so a chatty loop can't fill the disk.
 *  • Token-shaped strings are masked before they hit the file (defence in depth;
 *    the app never logs credentials on purpose).
 * Pure Node (no electron) — unit-tested in test/logFile.test.mts.
 */
import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, type WriteStream } from 'fs'
import { join } from 'path'
import { format } from 'util'

export const MAX_BYTES = 5 * 1024 * 1024
export const LOG_NAME = 'main.log'

/** Whole match is a secret. */
const TOKEN_RES: RegExp[] = [
  /\b(?:agt|pat)_[A-Za-z0-9]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bxai-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g
]
/** Group 1 is a label to keep; what follows it is the secret. */
const LABELLED_RES: RegExp[] = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /((?:XSRF-TOKEN|laravel_session|password|token|api_?key)["']?\s*[:=]\s*["']?)[^\s"';,]{6,}/gi
]

/** Mask credential-looking substrings. */
export function redactSecrets(s: string): string {
  let out = s
  for (const re of TOKEN_RES) out = out.replace(re, '[redacted]')
  for (const re of LABELLED_RES) out = out.replace(re, (_m, label: string) => `${label}[redacted]`)
  return out
}

type Level = 'log' | 'info' | 'warn' | 'error'
let installed: { dir: string; file: string } | null = null
let stream: WriteStream | null = null
/** Resolves when every line passed to `stream.write` has flushed. */
let pending: Promise<void> = Promise.resolve()
let restoreConsole: { level: Level; fn: typeof console.log }[] = []
/** One list, not a listener per line — a burst must not trip MaxListeners. */
let drainers: Array<() => void> = []

function finishDrainer(finish: () => void): void {
  const i = drainers.indexOf(finish)
  if (i >= 0) drainers.splice(i, 1)
  finish()
}

function failDrainers(): void {
  const all = drainers
  drainers = []
  for (const finish of all) finish()
}

function writeFlushed(s: WriteStream, line: string): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    drainers.push(finish)
    try {
      s.write(line, () => finishDrainer(finish))
    } catch {
      finishDrainer(finish)
    }
  })
}

/** Wait until lines already handed to the log have reached the file. */
export function flushFileLog(): Promise<void> {
  return pending
}

/**
 * Restore the console and close the stream. The next `installFileLog` starts
 * clean — tests need that, because install is otherwise once per process.
 */
export function closeFileLog(): Promise<void> {
  for (const saved of restoreConsole) console[saved.level] = saved.fn
  restoreConsole = []
  installed = null
  const s = stream
  stream = null
  const waited = pending
  pending = Promise.resolve()
  return waited.then(() => new Promise((resolve) => {
    if (!s || s.destroyed || s.closed) { resolve(); return }
    const done = (): void => resolve()
    s.once('error', done)
    s.end(done)
  }))
}

/**
 * Tee console.log/info/warn/error into `<dir>/main.log`. Idempotent; returns the
 * paths, or null when the folder can't be created (logging then stays stdout-only).
 */
export function installFileLog(dir: string, opts: { maxBytes?: number; now?: () => Date } = {}): { dir: string; file: string } | null {
  if (installed) return installed
  const maxBytes = opts.maxBytes ?? MAX_BYTES
  const now = opts.now ?? (() => new Date())
  const file = join(dir, LOG_NAME)
  try {
    mkdirSync(dir, { recursive: true })
    try {
      if (existsSync(file) && statSync(file).size > maxBytes) renameSync(file, join(dir, 'main.old.log'))
    } catch { /* keep appending to the old file */ }
    stream = createWriteStream(file, { flags: 'a' })
    stream.on('error', () => { failDrainers() /* disk gone / permissions — stop silently */ })
  } catch {
    stream = null
    return null
  }
  const active = stream
  let written = 0
  let capped = false
  const enqueue = (line: string): void => {
    const job = writeFlushed(active, line)
    pending = pending.then(() => job, () => job)
  }
  const write = (level: Level, args: unknown[]): void => {
    if (capped) return
    try {
      const line = `${now().toISOString()} [${level}] ${redactSecrets(format(...args))}\n`
      written += Buffer.byteLength(line)
      if (written > maxBytes) {
        capped = true
        enqueue(`${now().toISOString()} [info] log size limit reached — further output only goes to stdout\n`)
        return
      }
      enqueue(line)
    } catch { /* never let logging throw */ }
  }
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const orig = console[level].bind(console)
    restoreConsole.push({ level, fn: console[level] })
    console[level] = (...args: unknown[]): void => {
      orig(...args)
      write(level, args)
    }
  }
  installed = { dir, file }
  return installed
}

/** Where the log lives (null before install / when it couldn't be created). */
export function fileLogInfo(): { dir: string; file: string } | null {
  return installed
}
