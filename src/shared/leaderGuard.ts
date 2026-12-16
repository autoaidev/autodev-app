/**
 * LeaderGuard — keeps a just-changed team leader from being flipped back by a
 * roster poll that was requested BEFORE the change landed.
 *
 * Shared by the main process (its presence/roster sweep, which feeds the ★ badge
 * on local agents) and the renderer's office store (the Office grid, Chat sidebar,
 * Room default recipient). Pure and import-free so node tests load it directly.
 *
 * Same ordering rules as pixel-office's `useOfficeLeader.ts`, per office:
 *   • a local write PINS its value at once (optimistic) and counts as in flight;
 *   • when it settles, the pin takes the server's answer (or rolls back on an
 *     error) and is stamped;
 *   • a roster snapshot may replace the pin only when it was REQUESTED after the
 *     newest stamp and no write is in flight — an older snapshot just shows the
 *     pinned value (it predates the change, so its leader is stale).
 *
 * Usage: `const at = guard.mark()` right before requesting a snapshot; pass `at`
 * to pinLeaderRows when it lands.
 */

/** A leader value: an agent id, or null for "no leader". */
export type LeaderId = string | null

interface Pin {
  /** What to show while the pin holds. undefined = no opinion (a failed write
   *  without a known previous value): show whatever the snapshot says. */
  leaderId: LeaderId | undefined
  /** Clock stamp of the newest event on this office (a write starting or settling). */
  touch: number
  /** Stamp of the newest write — only that write's reply may set the value. */
  write: number
  inFlight: number
}

export interface LeaderTicket {
  office: string
  stamp: number
  prev: LeaderId | undefined
}

export type LeaderSettle = { ok: true; leaderId: LeaderId } | { ok: false }

const key = (office: string): string => String(office ?? '').trim().toLowerCase()

export class LeaderGuard {
  private clock = 0
  private pins = new Map<string, Pin>()

  /** Call right before requesting a roster snapshot; hand the value to resolve(). */
  mark(): number {
    return this.clock
  }

  /** True when any office has a pin (lets callers skip work in the common case). */
  active(): boolean {
    return this.pins.size > 0
  }

  /** True when this office has a pin (a change in flight or not yet confirmed). */
  has(office: string): boolean {
    return this.pins.has(key(office))
  }

  /** The pinned value for an office (undefined = no pin / no opinion). */
  pinned(office: string): LeaderId | undefined {
    return this.pins.get(key(office))?.leaderId
  }

  /**
   * Start a local leader change: pin `leaderId` now (optimistic). `prev` is the
   * leader shown before the change — what an error rolls back to (omit it when
   * unknown: an error then defers to the next snapshot).
   */
  begin(office: string, leaderId: LeaderId, prev?: LeaderId): LeaderTicket {
    const k = key(office)
    const stamp = ++this.clock
    const p = this.pins.get(k) ?? { leaderId, touch: 0, write: 0, inFlight: 0 }
    p.leaderId = leaderId
    p.touch = stamp
    p.write = stamp
    p.inFlight++
    this.pins.set(k, p)
    return { office: k, stamp, prev }
  }

  /**
   * Finish a change with the server's answer, or `{ ok:false }` on an error (the
   * pin rolls back to the ticket's `prev`). Only the NEWEST write may set the
   * value; an older one's reply is dropped. Returns true when this write was
   * still the newest (its outcome is what shows now).
   */
  settle(t: LeaderTicket, r: LeaderSettle): boolean {
    const p = this.pins.get(t.office)
    if (!p) return false
    p.inFlight = Math.max(0, p.inFlight - 1)
    const newest = p.write === t.stamp
    if (newest) p.leaderId = r.ok ? r.leaderId : t.prev
    // A snapshot requested while this write was in flight can't be trusted either.
    p.touch = ++this.clock
    return newest
  }

  /**
   * The leader to show for `office`, given a snapshot requested at `at` that
   * reports `server`. `fresh` = the snapshot really fetched this office (false for
   * a carried-over or merely re-rendered list): it may then retire the pin. A stale
   * snapshot (requested before the newest write settled) shows the pin instead.
   */
  resolve(office: string, at: number, server: LeaderId, fresh = true): LeaderId {
    const k = key(office)
    const p = this.pins.get(k)
    if (!p) return server
    if (fresh && p.inFlight === 0 && p.touch <= at) {
      this.pins.delete(k)
      return server
    }
    return p.leaderId === undefined ? server : p.leaderId
  }

  /** Forget everything (sign-out / switching servers). */
  clear(): void {
    this.pins.clear()
  }
}

/** The leader id among one office's rows (the first row flagged isLeader), or null. */
export function leaderIdOf(rows: ReadonlyArray<{ id: string | number; isLeader?: boolean }>): LeaderId {
  const r = rows.find((a) => a.isLeader === true)
  return r ? String(r.id) : null
}

/**
 * Apply the guard to a flat, multi-office agent list: each office's rows get
 * `isLeader` set from guard.resolve(). Rows whose flag doesn't change keep their
 * object; when nothing changes the SAME array comes back (cheap equality for
 * memoised lists). `isFresh(officeSlug)` says whether the snapshot fetched that
 * office (see resolve).
 */
export function pinLeaderRows<T extends { id: string | number; officeSlug: string; isLeader?: boolean }>(
  guard: LeaderGuard,
  rows: T[],
  at: number,
  isFresh: (officeSlug: string) => boolean = () => true
): T[] {
  if (!guard.active() || !rows.length) return rows
  const byOffice = new Map<string, T[]>()
  for (const r of rows) {
    const k = key(r.officeSlug)
    const list = byOffice.get(k)
    if (list) list.push(r)
    else byOffice.set(k, [r])
  }
  const want = new Map<string, LeaderId>()
  for (const [k, list] of byOffice) {
    if (!guard.has(k)) continue // untouched office: rows stay exactly as the server sent them
    want.set(k, guard.resolve(k, at, leaderIdOf(list), isFresh(list[0].officeSlug)))
  }
  let changed = false
  const out = rows.map((r) => {
    const lead = want.get(key(r.officeSlug))
    if (lead === undefined) return r
    const is = lead !== null && String(r.id) === lead
    if (!!r.isLeader === is) return r
    changed = true
    return { ...r, isLeader: is }
  })
  return changed ? out : rows
}
