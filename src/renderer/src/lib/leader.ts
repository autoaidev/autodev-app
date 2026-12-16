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

// ── Changing the leader (any character, any time) ───────────────────────────────

/** Why the leader controls are off for a shared office. */
export const LEADER_OWNER_ONLY = 'Only the office owner can change the team leader.'

/**
 * May this user change the office's leader? Only the owner (the PATCH is
 * owner-only). An older server that doesn't report the role (null/undefined) is
 * given the benefit of the doubt — a 403 then comes back as LEADER_OWNER_ONLY.
 */
export function canChangeLeader(role: 'owner' | 'member' | null | undefined): boolean {
  return role !== 'member'
}

/** Copy for an office server without team leaders (older pixel-office). */
export const LEADER_UNSUPPORTED = 'This office server doesn’t support team leaders yet — update Pixel Office to use them.'

/**
 * Which leader controls an office gets: 'ok' (change freely), 'not-owner' (show
 * the reason, no buttons) or 'unsupported' (the server has no team leaders — the
 * controls are hidden; the settings section says why). A role or support flag the
 * server didn't report counts as ok — a 403 / old-server reply then explains.
 */
export function leaderControlsState(group: { role?: 'owner' | 'member' | null; leaderSupported?: boolean } | null | undefined): 'ok' | 'not-owner' | 'unsupported' {
  if (group?.leaderSupported === false) return 'unsupported'
  return canChangeLeader(group?.role) ? 'ok' : 'not-owner'
}

/**
 * The confirmation after a leader change. `requested` is what the user picked
 * (null = "No leader"); `result` is the server's answer. `nameOf` resolves an id
 * to the character's name; `prevName` is who led before (for "no longer").
 */
export function leaderChangeLine(opts: {
  requested: string | null
  result: { leaderAgentId: string | null; lostRace: boolean }
  nameOf: (id: string) => string | undefined
  prevName?: string
}): string {
  const { requested, result, nameOf, prevName } = opts
  if (result.lostRace) {
    const now = result.leaderAgentId ? nameOf(result.leaderAgentId) : undefined
    const lead = !result.leaderAgentId ? 'no one leads now' : now ? `${now} now leads` : 'another character now leads'
    return `Someone else just changed the leader — ${lead}.`
  }
  if (requested === null) return prevName ? `${prevName} is no longer the team leader.` : 'This office has no team leader now.'
  return `${nameOf(requested) ?? 'That character'} is now the team leader.`
}
