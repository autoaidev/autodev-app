/**
 * Pure helpers for the office "team leader" API (pixel-office
 * `POST /api/offices/{slug}/leader/ensure` + the `leader` block that
 * `POST /api/agents/generate` returns when called with `withLeader`).
 *
 * No imports on purpose: the node tests load this file directly.
 *
 * Failure policy: a leader is a nice-to-have. A 403 (not the owner), a 404 (an
 * older office server without the endpoint) or a network error turns into a short
 * human note; callers show it and carry on (never block a spawn or a team).
 */

export type EnsureLeaderOutcome = 'kept' | 'picked' | 'created' | 'empty'

export interface LeaderAgent {
  id: string
  name: string
  slug?: string
  emoji?: string
  color?: string
  role?: string
  personality?: string
}

export type EnsureLeaderResult =
  | { ok: true; leaderAgentId: string | null; outcome: EnsureLeaderOutcome; agent: LeaderAgent | null }
  | { error: string; status?: number; unsupported?: boolean }

const OUTCOMES: readonly EnsureLeaderOutcome[] = ['kept', 'picked', 'created', 'empty']

function str(v: unknown): string | undefined {
  return v == null || v === '' ? undefined : String(v)
}

/** Normalize the ensure endpoint's JSON (`{success, data:{…}}` or a bare `data`). */
export function normalizeEnsureLeader(json: unknown): EnsureLeaderResult {
  const root = (json && typeof json === 'object' ? json : {}) as Record<string, any>
  if (root.success === false) return { error: str(root.message) ?? str(root.error) ?? 'The office could not pick a team leader.' }
  const d = (root.data && typeof root.data === 'object' ? root.data : root) as Record<string, any>
  const outcome = OUTCOMES.includes(d.outcome) ? (d.outcome as EnsureLeaderOutcome) : null
  if (!outcome) return { error: 'The office returned an unexpected answer about the team leader.' }
  const a = d.agent && typeof d.agent === 'object' ? (d.agent as Record<string, any>) : null
  const agent: LeaderAgent | null = a && a.id != null
    ? {
        id: String(a.id),
        name: str(a.name) ?? str(a.slug) ?? 'Lead',
        slug: str(a.slug),
        emoji: str(a.emoji),
        color: str(a.color),
        role: str(a.role),
        personality: str(a.personality)
      }
    : null
  const leaderAgentId = str(d.leaderAgentId) ?? agent?.id ?? null
  return { ok: true, leaderAgentId, outcome, agent }
}

/** Map a thrown request error (`/api/… → 403`) to a short note for the user. */
export function ensureLeaderError(message: string): { error: string; status?: number; unsupported?: boolean } {
  const m = /→\s*(\d{3})\b/.exec(String(message ?? ''))
  const status = m ? Number(m[1]) : undefined
  if (status === 403) return { error: 'Only the office owner can choose a team leader.', status }
  if (status === 404 || status === 405) return { error: 'This office server doesn’t support team leaders yet.', status, unsupported: true }
  if (/expired/i.test(String(message))) return { error: 'Session expired — reconnect.' }
  return { error: `Couldn’t set a team leader — ${String(message || 'network error')}`, status }
}

/** The `leader` block of a generate (create-mode) response, or undefined when the
 *  server didn't send one (older server, or withLeader not requested). */
export function normalizeGenerateLeader(data: unknown): { agentId: string | null; outcome: EnsureLeaderOutcome } | undefined {
  const d = (data && typeof data === 'object' ? data : {}) as Record<string, any>
  const l = d.leader && typeof d.leader === 'object' ? (d.leader as Record<string, any>) : null
  if (!l || !OUTCOMES.includes(l.outcome)) return undefined
  return { agentId: str(l.agentId) ?? null, outcome: l.outcome as EnsureLeaderOutcome }
}

// ── Change the leader: PATCH /api/offices/{slug} { leaderAgentId } ──────────────

/** What a leader change came back with (main → renderer over `office:setLeader`). */
export type SetLeaderResult =
  | {
      ok: true
      /** The leader the office holds NOW (the server's answer; null = no leader). */
      leaderAgentId: string | null
      /** This request changed the leader (false for a no-op re-send or a lost race). */
      changed: boolean
      /** Someone else's change won the race: the office keeps `leaderAgentId`, not
       *  the one asked for. Show that, not "done". */
      lostRace: boolean
    }
  | { error: string; status?: number; unsupported?: boolean }

/** The request for a leader change. `agentId` null/'' clears the leader. Ids go as
 *  strings (the server only accepts a string id). */
export function setLeaderRequest(officeSlug: string, agentId: string | number | null | undefined): { path: string; body: { leaderAgentId: string | null } } {
  const id = agentId == null || String(agentId).trim() === '' ? null : String(agentId).trim()
  return { path: `/api/offices/${encodeURIComponent(String(officeSlug ?? '').trim())}`, body: { leaderAgentId: id } }
}

/** Normalize the PATCH reply (`{success, data:{office, leaderChanged, leaderApplied}}`).
 *  An older server that leaves the leader fields out is taken to have applied it. */
export function normalizeSetLeader(json: unknown, requested: string | null): SetLeaderResult {
  const root = (json && typeof json === 'object' ? json : {}) as Record<string, any>
  if (root.success === false) return { error: str(root.error) ?? str(root.message) ?? 'The office couldn’t change the team leader.' }
  const d = (root.data && typeof root.data === 'object' ? root.data : root) as Record<string, any>
  const office = d.office && typeof d.office === 'object' ? (d.office as Record<string, any>) : null
  const stored = office && 'leaderAgentId' in office ? (str(office.leaderAgentId) ?? null) : requested
  const applied = typeof d.leaderApplied === 'boolean' ? d.leaderApplied : stored === requested
  const changed = typeof d.leaderChanged === 'boolean' ? d.leaderChanged : applied
  return { ok: true, leaderAgentId: stored, changed, lostRace: !applied }
}

/** Map a thrown leader-change error (`/api/… → 403`) to a plain sentence. */
export function setLeaderError(message: string): { error: string; status?: number; unsupported?: boolean } {
  const m = /→\s*(\d{3})\b/.exec(String(message ?? ''))
  const status = m ? Number(m[1]) : undefined
  if (status === 403) return { error: 'Only the office owner can change the team leader.', status }
  if (status === 422) return { error: 'That character isn’t in this office any more. Refresh and pick another.', status }
  if (status === 404 || status === 405) return { error: 'This office server can’t change the team leader.', status, unsupported: true }
  if (/expired/i.test(String(message))) return { error: 'Session expired — reconnect.' }
  return { error: `Couldn’t change the team leader — ${String(message || 'network error')}`, status }
}
