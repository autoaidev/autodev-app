/**
 * Pure helpers for the Modern skin's agent sidebar — what one row says, how the
 * list is ordered and filtered. No React, no window: unit-tested in
 * test/skins.test.mts.
 *
 * Every string here comes from data the fleet store already has (AgentState). The
 * sidebar never reads `lastOutput`: that field is only shipped for the one agent a
 * view is watching, so using it would either show stale text or make main stream
 * every agent's output.
 */
import {
  type AgentState,
  agentHeadline,
  attentionSummary,
  isAttention,
  needsUserAttention,
  rowMeta,
  stateLabelForAgent,
  stripTaskHash
} from '@renderer/services/model'

export type RowTone = 'default' | 'attention' | 'error'

/** The one-line preview under an agent's name. */
export function rowPreview(a: AgentState): { text: string; tone: RowTone } {
  if (isAttention(a)) {
    // The short reason the rail already uses ("waiting on you", "timed out"…);
    // the full sentence stays in the tooltip (rowTitle).
    const m = rowMeta(a, undefined, false)
    return { text: m.text || stateLabelForAgent(a), tone: m.tone === 'red' ? 'error' : 'attention' }
  }
  if (a.activity === 'working' && a.currentTask) return { text: stripTaskHash(a.currentTask), tone: 'default' }
  const { total, done, remaining } = a.tasks
  if (total > 0 && remaining === 0) return { text: `All ${total} task${total === 1 ? '' : 's'} done`, tone: 'default' }
  if (total > 0) return { text: `${done} of ${total} tasks done`, tone: 'default' }
  return { text: a.running ? 'Waiting for a task' : 'No tasks yet', tone: 'default' }
}

/** The short label in the row's top-right corner: the agent's state, in the app's
 *  one status vocabulary. Deliberately not a running timer — a number that ticks
 *  in every working row is noise — and the fleet data has no last-activity time to
 *  show instead. */
export function rowStatus(a: AgentState): string {
  return stateLabelForAgent(a)
}

export function rowTitle(a: AgentState): string {
  return attentionSummary(a) ?? `${agentHeadline(a)} — ${stateLabelForAgent(a)}`
}

/** Case-insensitive match on the name, folder, office and provider. */
export function filterRows(agents: readonly AgentState[], query: string): AgentState[] {
  const q = query.trim().toLowerCase()
  if (!q) return agents.slice()
  return agents.filter((a) =>
    [agentHeadline(a), a.name, a.path, a.officeSlug, a.provider].some((v) => (v || '').toLowerCase().includes(q))
  )
}

/** Two-letter initials for the signed-in account ("avery.kim@x.com" → "AK"). */
export function accountInitials(email: string): string {
  const local = (email || '').split('@')[0]
  const parts = local.split(/[._\-+\s]+/).filter(Boolean)
  if (parts.length === 0) return ''
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[1][0]).toUpperCase()
}

/**
 * The status dot of a local agent's row — the same six states as an office
 * character's (navModel.DotKind): needs you (a sign-in, a rate limit) is amber, a
 * crash or a stall is red while the loop lives (an exited crash reads Stopped, like
 * its label, so it has no dot), a provider outage waits by itself, a running loop is
 * green while it works and grey while it waits for a task.
 */
export function agentDot(a: AgentState): 'working' | 'idle' | 'attention' | 'error' | 'waiting' | 'offline' {
  if (needsUserAttention(a)) return 'attention'
  if ((a.activity === 'crashed' || a.activity === 'stalled') && a.running) return 'error'
  if (a.activity === 'provider-wait') return 'waiting'
  if (a.activity === 'working') return 'working'
  return a.running ? 'idle' : 'offline'
}
