/**
 * Team-leader helpers shared by the Make-app funnel and ⚡ Spawn office.
 * Pure (no imports) so the node tests can load it directly.
 *
 * Default rule (same as pixel-office `defaultWithLeader` in utils/leaderRank.ts):
 * an explicit choice wins, then the office's saved preference, then team size —
 * ON for 2+ agents, OFF for a single agent.
 */

export const LEADER_HELP = 'A lead agent gets Room messages and hands tasks to the team.'

export function defaultWithLeader(opts: { explicit?: boolean | null; officePref?: boolean | null; teamSize: number }): boolean {
  if (typeof opts.explicit === 'boolean') return opts.explicit
  if (typeof opts.officePref === 'boolean') return opts.officePref
  return (Number(opts.teamSize) || 0) >= 2
}

export type LeaderOutcome = 'kept' | 'picked' | 'created' | 'empty'

/**
 * One short line describing what happened, for the note under the switch.
 * `name` is the leader's current display name (may be undefined when the leader
 * isn't in the visible roster).
 */
export function leaderResultLine(outcome: LeaderOutcome, name?: string): string {
  const who = name?.trim()
  switch (outcome) {
    case 'created': return who ? `A dedicated lead was added — ★ ${who} leads the team.` : 'A dedicated lead was added to the team.'
    case 'picked': return who ? `★ ${who} leads the team.` : 'A team leader was picked.'
    case 'kept': return who ? `★ ${who} leads — kept.` : 'This office already has a leader — kept.'
    case 'empty': return 'No leader yet — the office has no agents.'
  }
}

/**
 * Shrink a roster to `n` rows from the end, but never drop the leader row: the
 * leader stays a real office character either way, so trimming it locally would
 * leave a team whose lead never runs. Non-leader rows are removed last-first.
 */
export function trimKeepingLeader<T>(rows: readonly T[], n: number, isLeader: (row: T) => boolean): T[] {
  const want = Math.max(0, n)
  if (rows.length <= want) return rows.slice()
  const out = rows.slice()
  for (let i = out.length - 1; i >= 0 && out.length > want; i--) {
    if (!isLeader(out[i])) out.splice(i, 1)
  }
  return out
}

/**
 * Leader-first ordering for every list of office agents (Office grid, Chat
 * sidebar, Room, Fleet, the Agents rail, spawned-office tabs, the Make-app
 * roster). The leader row(s) move to the top; every other row keeps its existing
 * relative order, and so do the leaders among themselves (a cross-office list can
 * hold one leader per office). Stable and non-mutating: always returns a new
 * array, and a list with no leader comes back in the same order.
 */
export function leaderFirst<T>(rows: readonly T[], isLeader: (row: T) => boolean): T[] {
  const leaders: T[] = []
  const rest: T[] = []
  for (const r of rows) (isLeader(r) ? leaders : rest).push(r)
  return leaders.length ? leaders.concat(rest) : rest
}

/** The common case: rows that carry an `isLeader` flag (office agents, AgentState). */
export const isLeaderRow = (row: { isLeader?: boolean }): boolean => row.isLeader === true
