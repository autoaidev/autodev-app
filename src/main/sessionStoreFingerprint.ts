/**
 * sessionStoreFingerprint — a cheap "did ANY session store change?" signature for
 * the Sessions tab, so the app can skip re-running `autodev sessions --all --json`
 * (a ~360 ms Node process start) when nothing on disk moved.
 *
 * It stats EXACTLY the files the bundled CLI reads for `sessions --all`
 * (autodev-cli `collectAllSessions`):
 *   • claude   — $CLAUDE_CONFIG_DIR|~/.claude: history.jsonl (titles) and every
 *                projects/<folder>/*.jsonl that isn't `agent-*` (size + mtime)
 *   • grok     — $GROK_HOME|~/.grok/sessions/session_search.sqlite (+ -wal)
 *   • opencode — ($XDG_DATA_HOME|~/.local/share)/opencode/opencode.db (+ -wal)
 *   • copilot  — ~/.copilot/session-state/<uuid>/{events.jsonl,workspace.yaml} + dir
 * SQLite `-shm` files are deliberately ignored: readers (including the CLI itself)
 * touch them, which would make every scan look like a change.
 *
 * Async fs only (never blocks the Electron main thread) and never throws: any
 * unexpected failure yields `null`, which callers treat as "changed".
 * Pure Node — unit-tested in test/sessionStoreFingerprint.test.mts.
 */
import { promises as fsp } from 'fs'
import { join } from 'path'
import { createHash } from 'crypto'

export interface FingerprintEnv {
  home: string
  env: Record<string, string | undefined>
}

async function statSig(p: string): Promise<string> {
  try {
    const st = await fsp.stat(p)
    return `${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch { return '-' }
}

async function listDir(p: string): Promise<string[] | null> {
  try { return (await fsp.readdir(p)).sort() } catch { return null }
}

async function claudePart(claudeDir: string): Promise<string[]> {
  const out = [`hist=${await statSig(join(claudeDir, 'history.jsonl'))}`]
  const projects = join(claudeDir, 'projects')
  const folders = await listDir(projects)
  if (!folders) return [...out, 'projects=-']
  const perFolder = await Promise.all(folders.map(async (folder) => {
    const files = await listDir(join(projects, folder))
    if (!files) return `${folder}=-`
    const sessions = files.filter((f) => f.endsWith('.jsonl') && !f.startsWith('agent-'))
    const sigs = await Promise.all(sessions.map(async (f) => `${f}@${await statSig(join(projects, folder, f))}`))
    return `${folder}=[${sigs.join(',')}]`
  }))
  return [...out, ...perFolder]
}

async function copilotPart(stateDir: string): Promise<string[]> {
  const uuids = await listDir(stateDir)
  if (!uuids) return ['copilot=-']
  return Promise.all(uuids.map(async (u) => {
    const d = join(stateDir, u)
    const [dir, ev, ws] = await Promise.all([statSig(d), statSig(join(d, 'events.jsonl')), statSig(join(d, 'workspace.yaml'))])
    return `cp:${u}=${dir}/${ev}/${ws}`
  }))
}

/**
 * Signature of every session store `autodev sessions --all` reads. Equal strings ⇒
 * the CLI would return the same rows (modulo the time-derived `live` flag, which
 * callers recompute). `null` when the scan itself failed unexpectedly.
 */
export async function sessionStoresFingerprint(opts: FingerprintEnv): Promise<string | null> {
  try {
    const { home, env } = opts
    const claudeDir = env['CLAUDE_CONFIG_DIR'] ?? join(home, '.claude')
    const grokSessions = join(env['GROK_HOME'] || join(home, '.grok'), 'sessions')
    const ocDb = join(env['XDG_DATA_HOME'] ?? join(home, '.local', 'share'), 'opencode', 'opencode.db')
    const [claude, grokDb, grokWal, oc, ocWal, copilot] = await Promise.all([
      claudePart(claudeDir),
      statSig(join(grokSessions, 'session_search.sqlite')),
      statSig(join(grokSessions, 'session_search.sqlite-wal')),
      statSig(ocDb),
      statSig(`${ocDb}-wal`),
      copilotPart(join(home, '.copilot', 'session-state'))
    ])
    const parts = [
      `claudeDir=${claudeDir}`, ...claude,
      `grok=${grokDb}/${grokWal}`,
      `oc=${oc}/${ocWal}`,
      ...copilot
    ]
    return createHash('sha1').update(parts.join('\n')).digest('hex')
  } catch {
    return null
  }
}

/**
 * A fingerprint-gated scan: re-runs `scan()` only when the stores' fingerprint
 * changed, `force` is set, the last scan is older than `maxAgeMs` (safety net for
 * changes a stat can't see), or the fingerprint couldn't be computed. Otherwise it
 * returns the cached rows passed through `refresh` (e.g. to recompute a time-based
 * `live` flag). Concurrent callers share one in-flight run.
 */
export interface GatedScanDeps<T> {
  fingerprint: () => Promise<string | null>
  scan: () => Promise<T[]>
  refresh?: (rows: T[]) => T[]
  now?: () => number
  maxAgeMs?: number
}

export class GatedScan<T> {
  private _fp: string | null = null
  private _rows: T[] | null = null
  private _at = 0
  private _inflight: Promise<T[]> | null = null
  /** Number of real scans run (diagnostics + tests). */
  scans = 0

  private readonly deps: GatedScanDeps<T>

  constructor(deps: GatedScanDeps<T>) { this.deps = deps }

  run(force = false): Promise<T[]> {
    if (this._inflight) return this._inflight
    this._inflight = this._run(force).finally(() => { this._inflight = null })
    return this._inflight
  }

  /** Drop the cache so the next run always scans. */
  invalidate(): void { this._fp = null; this._rows = null }

  private async _run(force: boolean): Promise<T[]> {
    const now = this.deps.now ?? Date.now
    const maxAge = this.deps.maxAgeMs ?? 5 * 60_000
    const fp = await this.deps.fingerprint()
    const fresh = now() - this._at < maxAge
    if (!force && fp !== null && fp === this._fp && this._rows && fresh) {
      return this.deps.refresh ? this.deps.refresh(this._rows) : this._rows
    }
    // Fingerprint is taken BEFORE the scan: a write landing mid-scan changes the
    // next fingerprint, so it is picked up on the following run rather than lost.
    const rows = await this.deps.scan()
    this.scans++
    this._fp = fp
    this._rows = rows
    this._at = now()
    return rows
  }
}
