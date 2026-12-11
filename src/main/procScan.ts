/**
 * Incremental /proc scanner for local `autodev … start` (and `autodev harness serve|stdio`) loop detection.
 *
 * The app derives an agent's running status from a local loop process OR office
 * presence, so it walks /proc on a short cadence. A full walk reads
 * `/proc/<pid>/comm` for EVERY process (1,000+ on a shared box), and that was the
 * last measurable main-thread cost (~100 ms per 15 s). This scanner remembers which
 * pids are NOT loop candidates and skips them on later scans, so a steady-state
 * scan only lists /proc and reads the few new pids plus the known candidates.
 *
 * Correctness rules (detection must not get worse than the old full walk):
 *  - A pid is skipped only after TWO negative checks on two different scans. A
 *    freshly forked process can still carry its parent's comm/cmdline for a few
 *    ms before it execs into `node … autodev start`; the second check catches it.
 *  - Negative entries expire after `negativeTtlMs`, so a long-lived process that
 *    later execs into a loop (rare) is still found within that bound.
 *  - A pid that is missing from a listing is forgotten at once. A reused pid is a
 *    new process, so it starts from scratch on the next scan it appears in.
 *  - Candidates (cmdline mentions autodev + start) are re-read on EVERY scan,
 *    cmdline and cwd both, so their data is never stale. There are only a few.
 *
 * Pure apart from the injected fs, so tests drive it with a fake /proc.
 */

export interface ProcFs {
  /** Entries of /proc (sync). */
  readdir(dir: string): string[]
  /** Entries of /proc off the main thread (libuv pool). */
  readdirAsync(dir: string): Promise<string[]>
  /** File contents as utf8; throws when unreadable/gone. */
  readFile(path: string): string
  /** Symlink target; throws when unreadable/gone. */
  readlink(path: string): string
}

/** One process whose cmdline mentions `autodev` and `start` (the loose predicate). */
export interface ProcCandidate {
  pid: number
  /** Raw NUL-separated /proc/<pid>/cmdline. */
  cmdline: string
  /** /proc/<pid>/cwd target, undefined when unreadable (another user / gone). */
  cwd?: string
}

export interface ProcScanStats {
  /** Numeric entries in the listing. */
  pids: number
  /** comm/cmdline reads this scan (new or expired pids + candidates). */
  probed: number
  /** pids skipped from the negative cache. */
  skipped: number
}

interface NegEntry { checkedAt: number; checks: number }

export const DEFAULT_NEGATIVE_TTL_MS = 60_000

/**
 * The loose loop predicate (one pid's cmdline, NUL-separated): it mentions
 * `autodev` and either `start` or `harness serve` / `harness stdio`. CLI ≥1.6.0
 * harness hosts run the same task loop and hold the same workspace root lock
 * (.autodev/harness.lock) as `autodev start`, so the app must see them as the
 * workspace's live loop too. A harness CLIENT call (`autodev harness status`,
 * `… harness steer "start …"`) is short-lived and never owns the workspace —
 * excluded even when an argument happens to contain "start".
 */
export function isAutodevStartCmdline(raw: string): boolean {
  const joined = raw.replace(/\0/g, ' ')
  if (!/autodev/.test(joined)) return false
  if (/\bharness\s+(?:serve|stdio)\b/.test(joined)) return true
  if (/(?:^|[\\/\s])autodev(?:\.js)?\s+harness\s+/.test(joined)) return false
  return /\bstart\b/.test(joined)
}

/** Options that take a separate value argument (`start` + `harness serve|stdio`),
 *  so the workspace arg isn't mistaken for e.g. the `-p grok` value. */
const VALUE_FLAGS = new Set(['-p', '--provider', '-m', '--model', '--todo', '--session-name', '--port', '--token-file', '--allow-origin'])

export type LoopVerb = 'start' | 'harness serve' | 'harness stdio'

/**
 * The strict loop shape: `…/autodev(.js)` IMMEDIATELY followed by `start`, or by
 * `harness serve` / `harness stdio`. `dir` = the workspace argument (the first
 * positional after the verb, skipping option values), undefined when omitted —
 * the CLI then uses its cwd. null for anything else.
 */
export function parseLoopCmdline(raw: string): { verb: LoopVerb; dir?: string } | null {
  const args = raw.split('\0').filter(Boolean)
  for (let i = 1; i < args.length; i++) {
    if (!/(?:^|[\\/])autodev(?:\.js)?$/.test(args[i - 1])) continue
    let verb: LoopVerb | null = null
    let at = i + 1
    if (args[i] === 'start') verb = 'start'
    else if (args[i] === 'harness' && (args[i + 1] === 'serve' || args[i + 1] === 'stdio')) { verb = `harness ${args[i + 1]}` as LoopVerb; at = i + 2 }
    if (!verb) continue
    let dir: string | undefined
    for (let j = at; j < args.length; j++) {
      const a = args[j]
      if (VALUE_FLAGS.has(a)) { j++; continue }
      if (a.startsWith('-')) continue
      dir = a
      break
    }
    return { verb, dir }
  }
  return null
}

export class ProcScanner {
  private _neg = new Map<number, NegEntry>()
  private _lastStats: ProcScanStats = { pids: 0, probed: 0, skipped: 0 }

  private readonly fs: ProcFs
  /** comm values (lowercased, ≤15 chars) that could run a loop. */
  private readonly runnerComms: ReadonlySet<string>
  private readonly negativeTtlMs: number
  private readonly root: string

  constructor(fs: ProcFs, runnerComms: ReadonlySet<string>, negativeTtlMs = DEFAULT_NEGATIVE_TTL_MS, root = '/proc') {
    this.fs = fs
    this.runnerComms = runnerComms
    this.negativeTtlMs = negativeTtlMs
    this.root = root
  }

  get lastStats(): ProcScanStats { return this._lastStats }
  /** Number of pids currently remembered as non-candidates (tests/diagnostics). */
  get negativeSize(): number { return this._neg.size }

  /** Full synchronous scan (first call + force-fresh callers). */
  scan(now = Date.now()): ProcCandidate[] {
    let ents: string[]
    try { ents = this.fs.readdir(this.root) } catch { return [] }
    return this._classify(ents, now)
  }

  /** Same result, but the /proc listing (the bulk of a cold scan) runs off the
   *  main thread. The per-pid reads that remain are only for new pids. */
  async scanAsync(now?: number): Promise<ProcCandidate[]> {
    let ents: string[]
    try { ents = await this.fs.readdirAsync(this.root) } catch { return [] }
    return this._classify(ents, now ?? Date.now())
  }

  /** Drop all remembered negatives (e.g. tests, or a caller that wants a cold scan). */
  reset(): void { this._neg.clear() }

  private _classify(ents: string[], now: number): ProcCandidate[] {
    const out: ProcCandidate[] = []
    const seen = new Set<number>()
    let probed = 0, skipped = 0
    for (const ent of ents) {
      if (!/^\d+$/.test(ent)) continue
      const pid = Number(ent)
      seen.add(pid)
      const neg = this._neg.get(pid)
      if (neg && neg.checks >= 2 && now - neg.checkedAt < this.negativeTtlMs) { skipped++; continue }
      probed++
      const cand = this._probe(ent, pid)
      if (cand) {
        this._neg.delete(pid)
        out.push(cand)
      } else {
        this._neg.set(pid, { checkedAt: now, checks: (neg?.checks ?? 0) + 1 })
      }
    }
    // Forget pids that left /proc: a reused pid must be probed as a new process.
    for (const pid of this._neg.keys()) if (!seen.has(pid)) this._neg.delete(pid)
    this._lastStats = { pids: seen.size, probed, skipped }
    return out
  }

  /** The old full-walk predicate for one pid: cheap comm pre-filter (an unreadable
   *  comm falls through), then cmdline must mention autodev + start. */
  private _probe(ent: string, pid: number): ProcCandidate | null {
    try {
      const comm = this.fs.readFile(`${this.root}/${ent}/comm`).trim().toLowerCase()
      if (comm && !this.runnerComms.has(comm)) return null
    } catch { /* unreadable comm: fall through to the cmdline check */ }
    let raw: string
    try { raw = this.fs.readFile(`${this.root}/${ent}/cmdline`) } catch { return null }
    if (!isAutodevStartCmdline(raw)) return null
    let cwd: string | undefined
    try { cwd = this.fs.readlink(`${this.root}/${ent}/cwd`) } catch { /* cross-user / gone */ }
    return { pid, cmdline: raw, cwd }
  }
}

/** A loop candidate with a readable cwd, plus its realpath (symlinked homes).
 *  `dir`/`dirReal` = the workspace named on its command line (absolute), when
 *  given — a `harness serve <dir>` host need not run with cwd = workspace. */
export interface ExtCandidate { pid: number; cwd: string; cwdReal: string; dir?: string; dirReal?: string }

/** Does this candidate own the workspace `path` (realpath `target`)? */
export function candidateMatches(c: ExtCandidate, path: string, target: string): boolean {
  return c.cwd === path || c.cwdReal === target || (c.dir !== undefined && (c.dir === path || c.dirReal === target))
}

/** True when two candidate lists name the same pids with the same cwds. */
export function sameCandidates(a: readonly ExtCandidate[], b: readonly ExtCandidate[]): boolean {
  if (a.length !== b.length) return false
  const key = (c: ExtCandidate): string => `${c.pid}\0${c.cwd}\0${c.cwdReal}\0${c.dir ?? ''}\0${c.dirReal ?? ''}`
  const set = new Set(a.map(key))
  for (const c of b) if (!set.has(key(c))) return false
  return true
}

/** The pids whose cwd is this workspace (raw path or realpath), as a stable key so
 *  callers can compare two scans for one workspace. '' = no loop. */
export function matchCandidates(cands: readonly ExtCandidate[], path: string, target: string): string {
  const pids: number[] = []
  for (const c of cands) if (candidateMatches(c, path, target)) pids.push(c.pid)
  return pids.sort((x, y) => x - y).join(',')
}
