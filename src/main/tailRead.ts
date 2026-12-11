/**
 * tailRead — bounded reads of the END of a (possibly huge) file, for the agent
 * "last output" snapshot. Pure Node (no electron) so it is unit-tested directly
 * (test/tailRead.test.mts).
 *
 * WHY (speed audit 2026-12-11): `AgentManager._latestOutput` used to
 * `readFileSync` the agent's WHOLE output file on every state refresh and then
 * keep only the last 4,000 characters — ~9 ms per 4 MB file, up to 122 ms of
 * main-thread blocking per 5 s poll with 6 idle agents, ~0.5 s per 15 s with one
 * agent writing a hook line per second. Reading just the tail window costs the
 * same no matter how big the file grows.
 */
import { openSync, readSync, closeSync, fstatSync } from 'fs'

/** Bytes read from the end of the file on the first try. */
export const TAIL_WINDOW = 16 * 1024
/** Largest window we ever widen to when the tail is mostly escape codes. */
export const TAIL_MAX_WINDOW = 256 * 1024
/** Characters of cleaned output the snapshot keeps (unchanged from before). */
export const OUTPUT_KEEP_CHARS = 4000

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g
export function stripAnsi(s: string): string { return s.replace(ANSI_RE, '') }

/**
 * Read the last `max` bytes of `file` as UTF-8. Returns the text, the file size,
 * and whether the read started mid-file (`truncated`). When it did, any leading
 * UTF-8 continuation bytes are skipped so a multi-byte character cut in half never
 * renders as U+FFFD. Throws on I/O errors (callers decide how to degrade).
 */
export function readTail(file: string, max = TAIL_WINDOW): { text: string; size: number; truncated: boolean } {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const len = Math.min(size, Math.max(0, Math.floor(max)))
    if (len === 0) return { text: '', size, truncated: size > 0 }
    const start = size - len
    const buf = Buffer.alloc(len)
    const n = readSync(fd, buf, 0, len, start)
    let off = 0
    if (start > 0) while (off < n && off < 4 && (buf[off] & 0xc0) === 0x80) off++
    return { text: buf.toString('utf8', off, n), size, truncated: start > 0 }
  } finally {
    try { closeSync(fd) } catch { /* ignore */ }
  }
}

/**
 * The agent's latest-output snapshot: the last OUTPUT_KEEP_CHARS characters of
 * the file with ANSI colour codes removed, prefixed with '…' when cut — the exact
 * shape the old whole-file read produced. Reads TAIL_WINDOW bytes, widening (×4,
 * up to TAIL_MAX_WINDOW) only when the tail is so escape-code heavy that it holds
 * fewer than OUTPUT_KEEP_CHARS clean characters.
 */
export function latestOutputSnapshot(file: string, keep = OUTPUT_KEEP_CHARS): string {
  let win = TAIL_WINDOW
  for (;;) {
    const { text, truncated } = readTail(file, win)
    // A window that starts mid-file may also start mid-escape-sequence; the
    // leftover would be at most a few chars of the very oldest text, which the
    // `keep` slice below discards anyway whenever the window is wide enough.
    const clean = stripAnsi(text)
    if (clean.length > keep) return '…' + clean.slice(-keep)
    if (!truncated) return clean
    if (win >= TAIL_MAX_WINDOW) return '…' + clean
    win = Math.min(TAIL_MAX_WINDOW, win * 4)
  }
}
