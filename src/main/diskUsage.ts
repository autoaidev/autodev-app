/**
 * On-demand size of one workspace folder — never blocks the main process.
 *
 *  - async walk with `fs.promises.lstat` + `readdir({ withFileTypes })`, bounded
 *    concurrency (~32 ops in flight), so every step yields to the event loop;
 *  - NEVER follows symlinks: a link is counted as itself (its own lstat size), so a
 *    link to a huge file / dir outside the workspace adds nothing;
 *  - `bytes` = apparent size (sum of `st.size` of every non-directory entry —
 *    directory inode sizes are FS-specific noise and are left out);
 *  - stops early on timeout (default 15s) or cancel → `partial:true` + `reason`;
 *  - `top` = the largest top-level entries (max 6, the rest folded into "(other)");
 *  - results cached per normalized path for 60s (`cached:true` on a hit, `refresh`
 *    bypasses); concurrent calls for the same path share one walk.
 *
 * Electron-free so it is unit-testable under `node --test`.
 */
import { promises as fsp } from 'fs'
import * as nodePath from 'path'

export interface DiskUsageEntry { name: string; bytes: number; dir: boolean }
export interface DiskUsageResult {
  path: string
  bytes: number
  files: number
  dirs: number
  top: DiskUsageEntry[]
  partial: boolean
  reason?: 'timeout' | 'cancelled' | 'missing'
  ms: number
  computedAt: number
  cached: boolean
}

export interface DiskUsageWalkOpts {
  /** Stop after this long and return a partial result (default 15000). */
  timeoutMs?: number
  signal?: AbortSignal
  /** Max fs ops in flight (default 32). */
  concurrency?: number
  /** How many top-level entries to keep before folding into "(other)" (default 6). */
  topN?: number
}

export const DISK_USAGE_CACHE_MS = 60_000
export const DISK_USAGE_TIMEOUT_MS = 15_000

/** Walk `root` and total it. Uncached — see `getDiskUsage` for the cached entry. */
export async function computeDiskUsage(root: string, opts: DiskUsageWalkOpts = {}): Promise<DiskUsageResult> {
  const started = Date.now()
  const path = nodePath.resolve(root)
  const timeoutMs = opts.timeoutMs ?? DISK_USAGE_TIMEOUT_MS
  const concurrency = Math.max(1, opts.concurrency ?? 32)
  const topN = Math.max(1, opts.topN ?? 6)
  const base = (): Omit<DiskUsageResult, 'bytes' | 'files' | 'dirs' | 'top' | 'partial'> => ({
    path, ms: Date.now() - started, computedAt: Date.now(), cached: false
  })

  let rootSt
  try { rootSt = await fsp.lstat(path) } catch {
    return { ...base(), bytes: 0, files: 0, dirs: 0, top: [], partial: false, reason: 'missing' }
  }
  if (!rootSt.isDirectory()) {
    return { ...base(), bytes: rootSt.size, files: 1, dirs: 0, top: [], partial: false }
  }

  let bytes = 0
  let files = 0
  let dirs = 0
  const topMap = new Map<string, DiskUsageEntry>()
  // Work items: a path to lstat, attributed to a top-level entry name.
  const queue: Array<{ p: string; top: string }> = []
  let active = 0
  let stopped: null | 'timeout' | 'cancelled' = null

  return await new Promise<DiskUsageResult>((resolveWalk) => {
    let finished = false
    const finish = (): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      const all = [...topMap.values()].sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
      let top = all
      if (all.length > topN) {
        const rest = all.slice(topN)
        top = [...all.slice(0, topN), { name: '(other)', bytes: rest.reduce((s, e) => s + e.bytes, 0), dir: true }]
      }
      resolveWalk({
        ...base(), bytes, files, dirs, top,
        partial: stopped !== null,
        ...(stopped ? { reason: stopped } : {})
      })
    }
    const stop = (why: 'timeout' | 'cancelled'): void => {
      if (stopped || finished) return
      stopped = why
      queue.length = 0
      finish()
    }
    const onAbort = (): void => stop('cancelled')
    const timer = setTimeout(() => stop('timeout'), timeoutMs)
    if (opts.signal) {
      if (opts.signal.aborted) { stop('cancelled'); return }
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    const handle = async (it: { p: string; top: string }): Promise<void> => {
      let st
      try { st = await fsp.lstat(it.p) } catch { return }
      if (stopped) return
      const t = topMap.get(it.top)
      if (st.isDirectory()) {
        dirs++
        let ents
        try { ents = await fsp.readdir(it.p, { withFileTypes: true }) } catch { return }
        if (stopped) return
        for (const e of ents) queue.push({ p: nodePath.join(it.p, e.name), top: it.top })
      } else {
        // Regular file, symlink (counted as itself), socket/fifo — apparent size.
        files++
        bytes += st.size
        if (t) t.bytes += st.size
      }
    }

    const pump = (): void => {
      while (!stopped && active < concurrency && queue.length) {
        const it = queue.pop() as { p: string; top: string }
        active++
        handle(it).catch(() => { /* per-entry errors are skipped */ }).finally(() => {
          active--
          if (stopped) return
          if (queue.length === 0 && active === 0) finish()
          else pump()
        })
      }
    }

    // Seed: the root's direct children, each its own top-level bucket.
    fsp.readdir(path, { withFileTypes: true }).then((ents) => {
      if (stopped) return
      for (const e of ents) {
        topMap.set(e.name, { name: e.name, bytes: 0, dir: e.isDirectory() })
        queue.push({ p: nodePath.join(path, e.name), top: e.name })
      }
      if (queue.length === 0) finish()
      else pump()
    }).catch(() => finish())
  })
}

// ── cache + dedupe + cancel ──────────────────────────────────────────────────
const _cache = new Map<string, { result: DiskUsageResult; at: number }>()
const _inflight = new Map<string, { promise: Promise<DiskUsageResult>; ctrl: AbortController }>()

function cacheKey(p: string): string {
  const r = nodePath.resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

/**
 * Cached + deduped disk usage. A fresh (<60s) cached result is returned with
 * `cached:true` unless `refresh`; a walk already in flight for the same path is
 * shared. Timeout results are cached (a re-click shouldn't re-hammer the disk —
 * `refresh` retries); cancelled and missing-folder results are not.
 */
export function getDiskUsage(p: string, opts: { refresh?: boolean; timeoutMs?: number; cacheMs?: number } = {}): Promise<DiskUsageResult> {
  const key = cacheKey(p)
  const ttl = opts.cacheMs ?? DISK_USAGE_CACHE_MS
  if (!opts.refresh) {
    const hit = _cache.get(key)
    if (hit && Date.now() - hit.at < ttl) return Promise.resolve({ ...hit.result, top: hit.result.top.map((e) => ({ ...e })), cached: true })
  }
  const running = _inflight.get(key)
  if (running) return running.promise
  const ctrl = new AbortController()
  const promise = computeDiskUsage(p, { timeoutMs: opts.timeoutMs, signal: ctrl.signal })
    .then((r) => {
      // Cancelled walks aren't cached; neither is 'missing' (the folder may be
      // created a moment later — e.g. Open folder — and must show up at once).
      if (r.reason !== 'cancelled' && r.reason !== 'missing') _cache.set(key, { result: r, at: Date.now() })
      return r
    })
    .finally(() => { if (_inflight.get(key)?.promise === promise) _inflight.delete(key) })
  _inflight.set(key, { promise, ctrl })
  return promise
}

/** Abort an in-flight walk for `p` (its pending call resolves partial/cancelled). */
export function cancelDiskUsage(p: string): boolean {
  const r = _inflight.get(cacheKey(p))
  if (!r) return false
  r.ctrl.abort()
  return true
}

/** Drop cached results (all, or one path) — e.g. after a move or delete. */
export function clearDiskUsageCache(p?: string): void {
  if (p) _cache.delete(cacheKey(p))
  else _cache.clear()
}
