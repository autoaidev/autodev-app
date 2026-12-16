/**
 * LeaderGuard — keeps a just-changed team leader from being flipped back by a
 * roster poll that was requested BEFORE the change landed.
 *
 * Shared by the main process (its presence/roster sweep, which feeds the ★ badge
 * on local agents) and the renderer's office store (the Office grid, Chat sidebar,
 * Room default recipient). Pure and import-free so node tests load it directly.
 *
 * Same ordering rules as pixel-office's `useOfficeLeader.ts`, per office:
 *   • a local write shows its value at once (optimistic) and counts as in flight;
 *   • its reply is the server's answer (kept as the office's CONFIRMED leader); an
 *     error rolls the display back to the last confirmed leader — never to another
 *     optimistic value that also failed;
 *   • every write start and settle stamps the office ("newest touch"). A roster
 *     snapshot is believed only when it was REQUESTED at or after that stamp and no
 *     write is in flight; an older one — even one landing long after the change —
 *     shows the newest known leader instead. The stamp outlives the change, so a
 *     slow sweep from before it can never put the old ★ back.
 *
 * Usage: `const at = guard.mark()` right before requesting a snapshot; pass `at`
 * to pinLeaderRows when it lands.
 */

/** A leader value: an agent id, or null for "no leader". */
export type LeaderId = string | null

interface OfficeRecord {
  /** What to show now. undefined = no opinion (nothing confirmed is known): show
   *  whatever the snapshot says. */
  shown: LeaderId | undefined
  /** The newest leader the SERVER said (a reply or a believed snapshot);
   *  undefined = not known yet. An error rolls `shown` back to this. */
  confirmed: LeaderId | undefined
  /** Write stamp `confirmed` came from (an older write's late reply can't win). */
  confirmedStamp: number
  /** Clock stamp of the newest write start/settle on this office. */
  touch: number
  /** Stamp of the newest write. */
  write: number
  /** The newest write has not settled yet (its optimistic value shows). */
  newestPending: boolean
  inFlight: number
}

export interface LeaderTicket {
  office: string
  stamp: number
}

export type LeaderSettle = { ok: true; leaderId: LeaderId } | { ok: false }

const key = (office: string): string => String(office ?? '').trim().toLowerCase()

export class LeaderGuard {
  private clock = 0
  private offices = new Map<string, OfficeRecord>()

  /** Call right before requesting a roster snapshot; hand the value to resolve(). */
  mark(): number {
    return this.clock
  }

  /** True when any office was changed from here (lets callers skip work). */
  active(): boolean {
    return this.offices.size > 0
  }

  /** True when this office was changed from here (its snapshots are checked). */
  has(office: string): boolean {
    return this.offices.has(key(office))
  }

  /** What shows for an office now (undefined = untouched / no opinion). */
  pinned(office: string): LeaderId | undefined {
    return this.offices.get(key(office))?.shown
  }

  /** True when a snapshot requested at `at` predates this office's newest change
   *  (or one is in flight): its leader-related fields must not be trusted. */
  stale(office: string, at: number): boolean {
    const r = this.offices.get(key(office))
    return !!r && (r.inFlight > 0 || r.touch > at)
  }

  /** True while a change to this office awaits its reply. */
  pending(office: string): boolean {
    return (this.offices.get(key(office))?.inFlight ?? 0) > 0
  }

  /**
   * Start a local leader change: show `leaderId` now (optimistic). `prev` is the
   * leader shown before — taken as the confirmed value when this office has none
   * yet (omit it when unknown: an error then defers to the next snapshot).
   */
  begin(office: string, leaderId: LeaderId, prev?: LeaderId): LeaderTicket {
    const k = key(office)
    const stamp = ++this.clock
    let r = this.offices.get(k)
    if (!r) {
      r = { shown: leaderId, confirmed: prev, confirmedStamp: 0, touch: 0, write: 0, newestPending: false, inFlight: 0 }
      this.offices.set(k, r)
    }
    r.shown = leaderId
    r.touch = stamp
    r.write = stamp
    r.newestPending = true
    r.inFlight++
    return { office: k, stamp }
  }

  /**
   * Finish a change with the server's answer, or `{ ok:false }` on an error. A
   * reply updates the confirmed leader (unless a newer write's reply already did).
   * While a newer write is still pending its optimistic value keeps showing;
   * otherwise the confirmed leader shows — so a failed newest write rolls back to
   * what the server really has. Returns true when this was the newest write.
   */
  settle(t: LeaderTicket, res: LeaderSettle): boolean {
    const r = this.offices.get(t.office)
    if (!r) return false
    r.inFlight = Math.max(0, r.inFlight - 1)
    if (res.ok && t.stamp >= r.confirmedStamp) {
      r.confirmed = res.leaderId
      r.confirmedStamp = t.stamp
    }
    const newest = r.write === t.stamp
    if (newest) r.newestPending = false
    if (!r.newestPending) r.shown = r.confirmed
    // A snapshot requested while this write was in flight can't be trusted either.
    r.touch = ++this.clock
    return newest
  }

  /**
   * The leader to show for `office`, given a snapshot requested at `at` that
   * reports `server`. `fresh` = the snapshot really fetched this office (false for
   * a carried-over or merely re-rendered list). A fresh snapshot requested at or
   * after the newest touch, with nothing in flight, is believed (and becomes the
   * confirmed leader); anything else shows the newest known leader.
   */
  resolve(office: string, at: number, server: LeaderId, fresh = true): LeaderId {
    const r = this.offices.get(key(office))
    if (!r) return server
    if (fresh && r.inFlight === 0 && r.touch <= at) {
      r.shown = server
      r.confirmed = server
      return server
    }
    return r.shown === undefined ? server : r.shown
  }

  /** Forget everything (sign-out / switching servers). */
  clear(): void {
    this.offices.clear()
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
