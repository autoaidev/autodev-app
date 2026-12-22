/**
 * spawnCount — which characters "Spawn N more" / "Connect N more" still has to start,
 * and what a click's answer means. Import-free apart from ownSession, so the node
 * tests load it directly.
 *
 * A character this app has started or is starting is not "more": a tracked loop that
 * is up (it may not show online yet), a same-host loop, one the hosted-office
 * reconcile just auto-started, and one the user's own session runs.
 */
import { bulkStartable, type OwnSession } from './ownSession'

/** What this app knows locally about one character. */
export interface StartedHereInfo {
  /** Activity of the tracked loop/operate workspace bound to it, if any. */
  localActivity?: string
  /** A loop on this machine is bound to it (same-host discovery). */
  sameHostLoop?: boolean
  /** The hosted-office reconcile auto-started it a moment ago. */
  autoStarting?: boolean
}

/** Activities of a tracked workspace whose loop is NOT running. */
const NOT_RUNNING = new Set(['stopped', 'crashed'])

/** True when this app already runs (or is bringing up) the character. */
export function startedHere(info: StartedHereInfo): boolean {
  if (info.autoStarting || info.sameHostLoop) return true
  return info.localActivity != null && !NOT_RUNNING.has(info.localActivity)
}

export interface SpawnCandidate { id: string; online: boolean; ownSession?: OwnSession; cloud?: boolean }

/** The characters a spawn/connect click should start now. */
export function spawnPending<T extends SpawnCandidate>(agents: readonly T[], isStartedHere: (a: T) => boolean): T[] {
  return agents.filter((a) => bulkStartable(a) && !isStartedHere(a))
}

/**
 * The label of the office's start action in the detail header AND in the Modern
 * sidebar menu — one wording for one action: "Connect all" when everything is left
 * to start, "Connect N more" when some already run, "Connect N" otherwise.
 */
export function connectLabel(toStart: number, total: number, online: number): string {
  return toStart < total ? `Connect ${toStart} ${online > 0 ? 'more' : ''}`.trim() : 'Connect all'
}

/** The spawn button label: "Spawn office" when nothing runs yet, else "Spawn N more". */
export function spawnLabel(toStart: number, total: number): string {
  return toStart < total ? `Spawn ${toStart} more` : 'Spawn office'
}

export type SpawnReply =
  | { ok: true; agents: unknown[]; skipped?: unknown[] }
  | { error: string; online?: string[]; onlineIds?: string[] }

/**
 * What to do with main's answer to a spawn of `selectedIds`.
 * - `started`: fine (agents may be empty when everything was skipped).
 * - `already-running`: every selected character came online meanwhile — not an error.
 * - `retry`: some came online meanwhile; start just `ids` (the rest).
 * - `error`: a real failure, shown to the user.
 */
export function spawnOutcome(r: SpawnReply, selectedIds: readonly string[]):
  | { kind: 'started' }
  | { kind: 'already-running' }
  | { kind: 'retry'; ids: string[] }
  | { kind: 'error'; message: string } {
  if (!('error' in r)) return { kind: 'started' }
  const onlineIds = r.onlineIds ?? []
  if (onlineIds.length && onlineIds.every((id) => selectedIds.includes(id))) {
    const rest = selectedIds.filter((id) => !onlineIds.includes(id))
    return rest.length ? { kind: 'retry', ids: rest } : { kind: 'already-running' }
  }
  const who = r.online && r.online.length ? ` (online: ${r.online.join(', ')})` : ''
  return { kind: 'error', message: r.error + who }
}

/**
 * "Run it here anyway" for an office whose characters last ran on this computer
 * under ANOTHER OS account. The machine match can be wrong (cloned VMs, containers
 * sharing /etc/machine-id, Windows clones, a sudo run), so the user may override it —
 * but never while any character is live: that would start a second copy of an office
 * that is running under the other account right now. Returns why it is refused, or
 * null when it may be offered.
 */
export function runHereAnywayBlock(agents: readonly { online: boolean; name?: string }[], owner: string): string | null {
  const live = agents.filter((a) => a.online)
  if (!live.length) return null
  const who = live.map((a) => a.name).filter(Boolean).slice(0, 3).join(', ')
  return `It is running right now${who ? ` (${who})` : ''}, most likely under the ${owner} account. Stop it there first, so it doesn't run twice.`
}

/** The confirmation shown before "Run it here anyway". */
export function runHereAnywayConfirm(officeName: string, owner: string, me?: string): { title: string; detail: string } {
  return {
    title: `Run ${officeName} here as ${me || 'this account'}?`,
    detail: `${officeName} normally runs under the ${owner} account on this computer. `
      + `If that is right, start it from that account instead: running it here too would make a second copy. `
      + `If this computer only looks the same (a cloned VM, a container or a copied Windows install) or you ran it with sudo, it is safe to run it here.`
  }
}
