/**
 * TODO.md task counts for an agent's state row (tasks total/remaining/done + the
 * "what is it on" line), memoised per file on (size, mtimeMs, ctimeMs, ino).
 *
 * readState() runs for EVERY agent on every `agents:list` poll and every watch /
 * scan tick. TODO.md files grow for the life of an autonomous run (seen at ~2 MB),
 * and the old code re-read the whole file + ran 5 regex passes each time — the top
 * main-process JS cost (multi-MB read per list, 20–57 ms sync blocks). An unchanged
 * file now costs one stat. The cache key mirrors agentManager `_outSnap`; `ino` is
 * added so an atomic tmp+rename replacement with an identical size/mtime still
 * misses. A file that vanishes is forgotten (and reads as zero counts, as before).
 *
 * RACY-GIT RULE: `- [ ]` → `- [x]` is a same-size in-place edit, and two writes in
 * one mtime tick (coarse FS timestamps, or a read racing the writer) leave size AND
 * mtime unchanged. So a snapshot taken less than RACY_MS after the file's mtime is
 * never trusted — the next call re-reads (and re-snapshots) until a read lands
 * RACY_MS past the mtime; only then can a later edit no longer share its stamp.
 */
import { statSync, readFileSync } from 'fs'

export type TodoCounts = { total: number; remaining: number; done: number; currentTask?: string }

const EMPTY: TodoCounts = Object.freeze({ total: 0, remaining: 0, done: 0 }) as TodoCounts

/** The counts for a TODO.md body. Pure — byte-for-byte the pre-memo logic. */
export function todoCountsFromText(t: string): TodoCounts {
  const pending = (t.match(/^- \[ \]/gm) || []).length
  const inProgress = (t.match(/^- \[~\]/gm) || []).length
  const done = (t.match(/^- \[x\]/gim) || []).length
  // What the agent is actually on: prefer an in-progress [~] item, else the
  // next pending [ ] item — so the fleet view can answer "what's it doing?".
  const cur = (t.match(/^- \[~\] (.+)$/m) || [])[1] ?? (t.match(/^- \[ \] (.+)$/m) || [])[1]
  const currentTask = cur ? cur.trim().replace(/\s+/g, ' ').slice(0, 140) : undefined
  return { total: pending + inProgress + done, remaining: pending + inProgress, done, currentTask }
}

/** A snapshot taken within this long of the file's mtime is "racily clean". */
export const RACY_MS = 2000

type Stat = { size: number; mtimeMs: number; ctimeMs: number; ino: number }
type Snap = Stat & { counts: TodoCounts; trusted: boolean }

export class TodoCountsCache {
  private _snap = new Map<string, Snap>()
  private readonly _now: () => number
  /** Full reads performed (tests / diagnostics). */
  reads = 0

  constructor(now: () => number = Date.now) { this._now = now }

  /** Counts for `file`; a fresh copy each call so callers can't mutate the cache. */
  get(file: string): TodoCounts {
    let st: Stat
    try { st = statSync(file) } catch { this._snap.delete(file); return { ...EMPTY } }
    const now = this._now()
    const hit = this._snap.get(file)
    if (hit && hit.trusted && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.ctimeMs === st.ctimeMs && hit.ino === st.ino) return { ...hit.counts }
    let counts: TodoCounts
    try {
      this.reads++
      counts = todoCountsFromText(readFileSync(file, 'utf8'))
    } catch { this._snap.delete(file); return { ...EMPTY } }
    // Keyed on the PRE-read stat: if the file changed between stat and read, the
    // next call sees a newer stat and re-reads — never a stale pin.
    // Trusted only when this read happened RACY_MS past BOTH stamps (racy-git rule).
    const trusted = now - Math.max(st.mtimeMs, st.ctimeMs) >= RACY_MS
    this._snap.set(file, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, counts, trusted })
    return { ...counts }
  }

  /** Forget every entry under a workspace (on untrack) — or everything. */
  forget(file?: string): void {
    if (file === undefined) this._snap.clear()
    else this._snap.delete(file)
  }

  get size(): number { return this._snap.size }
}
