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

/**
 * Tee console.log/info/warn/error into `<dir>/main.log`. Idempotent; returns the
 * paths, or null when the folder can't be created (logging then stays stdout-only).
 */
export function installFileLog(dir: string, opts: { maxBytes?: number; now?: () => Date } = {}): { dir: string; file: string } | null {
  if (installed) return installed
  const maxBytes = opts.maxBytes ?? MAX_BYTES
  const now = opts.now ?? (() => new Date())
  const file = join(dir, LOG_NAME)
  let stream: WriteStream
  try {
    mkdirSync(dir, { recursive: true })
    try {
      if (existsSync(file) && statSync(file).size > maxBytes) renameSync(file, join(dir, 'main.old.log'))
    } catch { /* keep appending to the old file */ }
    stream = createWriteStream(file, { flags: 'a' })
    stream.on('error', () => { /* disk gone / permissions — stop silently */ })
  } catch {
    return null
  }
  let written = 0
  let capped = false
  const write = (level: Level, args: unknown[]): void => {
    if (capped) return
    try {
      const line = `${now().toISOString()} [${level}] ${redactSecrets(format(...args))}\n`
      written += Buffer.byteLength(line)
      if (written > maxBytes) {
        capped = true
        stream.write(`${now().toISOString()} [info] log size limit reached — further output only goes to stdout\n`)
        return
      }
      stream.write(line)
    } catch { /* never let logging throw */ }
  }
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const orig = console[level].bind(console)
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
