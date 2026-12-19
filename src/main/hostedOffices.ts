/**
 * hostedOffices — the pure, electron-free decision for keeping an office that THIS
 * app is hosting (the user clicked ⚡ Spawn office / Connect-all) in step with its
 * server roster, so a team leader's `spawn_agent` / `remove_agent` take effect here:
 *
 *   • a character that appeared on the roster AFTER hosting began, is offline, has
 *     no tracked loop/Operate session here and was not stopped by the user → START it;
 *   • a tracked loop whose character is gone from the roster → STOP + untrack it
 *     (the folder is kept — removal is non-destructive).
 *
 * Kept free of `electron` (pixelOffice.ts / agentManager.ts import it at module top)
 * so node:test can load it. index.ts gathers the inputs and applies the plan.
 *
 * WHY a "known" set: only characters added since hosting began auto-start. A
 * character that was already on the roster when the user spawned the office and is
 * offline was left out on purpose (deselected, run elsewhere, stopped) — it must
 * not be started behind the user's back on the next poll.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** One character from a SUCCESSFUL roster fetch of a hosted office. */
export interface HostedRosterEntry {
  /** Office agent id (stringified). Empty ⇒ malformed row. */
  id: string
  slug: string
  name: string
  online: boolean
  /** The scratch/loop dir this app would use for the character (null ⇒ unsafe id). */
  dir: string | null
  /** `<dir>/.autodev/stopped` exists — the user stopped it; never auto-start. */
  userStopped: boolean
  /** Runs on its own cloud VM (a leader's remote/ephemeral teammate…) — never started here. */
  cloud?: boolean
}

/** A workspace this app tracks inside the hosted office's folder. */
export interface HostedTrackedLoop {
  path: string
  /** Lower-cased office identities read from its settings (agent slug / id). */
  ids: string[]
  /** Driven by an interactive Operate PTY, not a loop — never touched here. */
  operating: boolean
  /** A live loop (ours or external) runs in it right now. */
  running: boolean
}

export interface HostedPlanInput {
  roster: HostedRosterEntry[]
  /** Agent ids already accounted for (on the roster when hosting began, or seen since). */
  known: ReadonlySet<string>
  tracked: HostedTrackedLoop[]
}

export interface HostedPlan {
  /** Newly added characters to prepare + start now. */
  start: HostedRosterEntry[]
  /** Tracked loops whose character left the roster — stop + untrack (keep folder). */
  remove: HostedTrackedLoop[]
  /** New roster ids that need no action (online elsewhere, tracked, user-stopped…). */
  markKnown: string[]
}

export function planHostedOfficeChanges(input: HostedPlanInput): HostedPlan {
  const { roster, known, tracked } = input
  const start: HostedRosterEntry[] = []
  const remove: HostedTrackedLoop[] = []
  const markKnown: string[] = []

  // A row without an id means the response isn't what we expect — act on nothing.
  if (roster.some((e) => !e || !e.id)) return { start, remove, markKnown }

  const trackedDirs = new Set(tracked.map((t) => t.path))
  // "Is the office actually being hosted right now?" — at least one live loop or
  // Operate session. After a Stop-all nothing runs, so nothing new is started.
  const anyLive = tracked.some((t) => t.running || t.operating)

  for (const e of roster) {
    if (known.has(e.id)) continue
    if (e.online || e.cloud || !e.dir || trackedDirs.has(e.dir) || e.userStopped || !anyLive) {
      markKnown.push(e.id)
      continue
    }
    start.push(e)
  }

  // Removals: never on an empty roster (a blip / permission change would otherwise
  // stop every loop at once).
  if (roster.length > 0) {
    const rosterDirs = new Set(roster.map((e) => e.dir).filter((d): d is string => !!d))
    const rosterKeys = new Set<string>()
    for (const e of roster) {
      rosterKeys.add(e.id.toLowerCase())
      if (e.slug) rosterKeys.add(e.slug.toLowerCase())
    }
    for (const t of tracked) {
      if (t.operating) continue
      if (rosterDirs.has(t.path)) continue
      // No identity on disk → we can't tell whose loop it is; leave it alone.
      if (!t.ids.length) continue
      if (t.ids.some((k) => rosterKeys.has(k))) continue
      remove.push(t)
    }
  }
  return { start, remove, markKnown }
}

/**
 * New characters that weren't started because the user's own session has their
 * conversation open. They stay "new", so every reconcile offers them again: told to the
 * user once, checked again at most every `everyMs`, started when the conflict is gone.
 */
export class RefusedStarts {
  private readonly _by = new Map<string, { path: string; provider: string; next: number }>()
  private readonly everyMs: number
  constructor(everyMs = 30_000) { this.everyMs = everyMs }
  /** true = the first time → tell the user. */
  refuse(id: string, a: { path: string; provider: string }, now = Date.now()): boolean {
    const first = !this._by.has(id)
    this._by.set(id, { ...a, next: now + this.everyMs })
    return first
  }
  /** Still not to be started? */
  async waiting(id: string, stillInUse: (path: string, provider: string) => Promise<boolean>, now = Date.now()): Promise<boolean> {
    const r = this._by.get(id)
    if (!r) return false
    if (now < r.next) return true
    r.next = now + this.everyMs
    return stillInUse(r.path, r.provider)
  }
  started(id: string): void { this._by.delete(id) }
}

/** The office identity + display name a bound workspace carries in its settings. */
export function readLoopIdentity(path: string): { ids: string[]; name?: string } {
  try {
    const f = join(path, '.autodev', 'settings.json')
    if (!existsSync(f)) return { ids: [] }
    const s = JSON.parse(readFileSync(f, 'utf8')) ?? {}
    const ids = new Set<string>()
    const add = (v: unknown): void => { if (typeof v === 'string' || typeof v === 'number') { const k = String(v).trim().toLowerCase(); if (k) ids.add(k) } }
    add(s.webhookSlug)
    add(s.agentId)
    if (typeof s.wsUrl === 'string') {
      const m = /[?&]endpoint=([^&#]+)/.exec(s.wsUrl)
      if (m) { try { add(decodeURIComponent(m[1])) } catch { add(m[1]) } }
    }
    const name = typeof s.sessionName === 'string' && s.sessionName.trim() ? s.sessionName.trim() : undefined
    return { ids: [...ids], name }
  } catch { return { ids: [] } }
}
