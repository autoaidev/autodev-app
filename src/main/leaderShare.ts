/**
 * Whether a grok leader may be reaped when a loop in a shared folder stops.
 *
 * The leader is per folder. Restart normally keeps it; a stuck grok backend
 * drops it. Either way, a second character that is still running in the same
 * folder keeps the leader — dropping it would kill their session too.
 * Electron-free so the decision can be tested without a bundle.
 */

export interface FolderSharer {
  id?: string
  name?: string
  running: boolean
}

/**
 * Another running character in this folder, as a short reason, or null.
 * `selfId` is skipped. When `selfId` is unknown, one running user is assumed
 * to be this stop; a second running user is someone else.
 */
export function sharedFolderReason(selfId: string | undefined, users: readonly FolderSharer[]): string | null {
  const running = users.filter((u) => u.running)
  const others = selfId
    ? running.filter((u) => u.id !== selfId)
    : running.length > 1 ? running.slice(1) : []
  const other = others[0]
  if (!other) return null
  const name = (other.name || '').trim() || 'another character'
  return `${name} still uses this folder`
}

export interface AttachedFolderUser {
  id: string
  name?: string
  slug?: string
  officeSlug?: string
}

/** Presence fields that decide whether an attached character is using this machine's leader. */
export interface AttachedPresence {
  online?: boolean
  hostPlace?: string
  name?: string
}

/**
 * Attached characters that share one folder. Fewer than two owners means this
 * stop is the only mapping — nobody else to protect. A character the office
 * places on another computer is not using the local leader.
 */
export function attachedFolderReason(
  selfId: string | undefined,
  owners: readonly AttachedFolderUser[],
  presenceOf: (owner: AttachedFolderUser) => AttachedPresence | undefined
): string | null {
  if (owners.length < 2) return null
  const users: FolderSharer[] = owners.map((o) => {
    const p = presenceOf(o)
    return {
      id: o.id,
      name: (p?.name || o.name || '').trim() || undefined,
      running: !!p?.online && p?.hostPlace !== 'elsewhere'
    }
  })
  return sharedFolderReason(selfId, users)
}

/**
 * How to stop one loop.
 * `keepLeader` — SIGTERM the loop only and leave its warm session up (a normal restart).
 * `spareLeader` — this stop must not reap the leader even though the loop itself
 *   is torn down (a user Stop, or a stuck restart, while someone else still runs here).
 */
export function leaderStopPlan(opts: {
  restart: boolean
  freshBackend: boolean
  leaderMode: boolean
  shared: string | null
}): { keepLeader: boolean; spareLeader: boolean; log: string | null } {
  if (!opts.leaderMode) return { keepLeader: opts.restart, spareLeader: false, log: null }
  if (opts.shared) {
    const dropForFresh = opts.restart && opts.freshBackend
    return {
      keepLeader: opts.restart,
      spareLeader: dropForFresh || !opts.restart,
      log: dropForFresh
        ? `keeping the grok leader: ${opts.shared} — restarting normally`
        : (!opts.restart ? `keeping the grok leader: ${opts.shared}` : null)
    }
  }
  if (opts.restart && opts.freshBackend) return { keepLeader: false, spareLeader: false, log: null }
  return { keepLeader: opts.restart, spareLeader: false, log: null }
}
