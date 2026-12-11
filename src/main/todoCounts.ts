/**
 * TODO.md task counts for an agent's state row (tasks total/remaining/done + the
 * "what is it on" line), memoised per file on (size, mtimeMs, ino).
 *
 * readState() runs for EVERY agent on every `agents:list` poll and every watch /
 * scan tick. TODO.md files grow for the life of an autonomous run (seen at ~2 MB),
 * and the old code re-read the whole file + ran 5 regex passes each time — the top
 * main-process JS cost (multi-MB read per list, 20–57 ms sync blocks). An unchanged
 * file now costs one stat. The cache key mirrors agentManager `_outSnap`; `ino` is
 * added so an atomic tmp+rename replacement with an identical size/mtime still
 * misses. A file that vanishes is forgotten (and reads as zero counts, as before).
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

type Snap = { size: number; mtimeMs: number; ino: number; counts: TodoCounts }

export class TodoCountsCache {
  private _snap = new Map<string, Snap>()
  /** Full reads performed (tests / diagnostics). */
  reads = 0

  /** Counts for `file`; a fresh copy each call so callers can't mutate the cache. */
  get(file: string): TodoCounts {
    let st: { size: number; mtimeMs: number; ino: number }
    try { st = statSync(file) } catch { this._snap.delete(file); return { ...EMPTY } }
    const hit = this._snap.get(file)
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.ino === st.ino) return { ...hit.counts }
    let counts: TodoCounts
    try {
      this.reads++
      counts = todoCountsFromText(readFileSync(file, 'utf8'))
    } catch { this._snap.delete(file); return { ...EMPTY } }
    // Keyed on the PRE-read stat: if the file changed between stat and read, the
    // next call sees a newer stat and re-reads — never a stale pin.
    this._snap.set(file, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, counts })
    return { ...counts }
  }

  /** Forget every entry under a workspace (on untrack) — or everything. */
  forget(file?: string): void {
    if (file === undefined) this._snap.clear()
    else this._snap.delete(file)
  }

  get size(): number { return this._snap.size }
}
