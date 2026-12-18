/**
 * providerOutageView — the renderer side of "provider is down" (shared/providerOutage
 * holds the pure parse / adapter / aggregation / wording). Joins the two sources:
 *   - LOCAL: AgentState.providerWait, read by main from each loop's hooks file —
 *     works with the office unreachable;
 *   - OFFICE: OfficeAgent.providerWait, mapped main-side by the
 *     officeAgentProviderWait adapter.
 * A local loop's own verdict always beats the office's (the office may lag).
 */
import { useMemo } from 'react'
import { aggregateOutages, type ProviderOutage, type ProviderWait } from '../../../shared/providerOutage'
import type { OfficeAgent } from '../components/office/officeTypes'
import type { AgentState } from './model'
import { useAgents } from './agentStore'
import { useOfficeAgentsPassive } from './officeService'

/** Local states that prove the loop is NOT waiting on its provider right now. */
const LOCAL_NOT_WAITING = new Set(['working', 'needs-auth', 'rate-limited'])

/**
 * A character's provider wait: the local loop's when it has one; none when the local
 * loop says it is working / paused for the user; else what the office reports.
 */
export function characterProviderWait(
  a: Pick<OfficeAgent, 'providerWait'>,
  local?: { activity: string; providerWait?: ProviderWait }
): ProviderWait | undefined {
  if (local?.activity === 'provider-wait' && local.providerWait) return local.providerWait
  if (local && LOCAL_NOT_WAITING.has(local.activity)) return undefined
  return a.providerWait ?? undefined
}

/** Outages across one office's characters (the office banner). */
export function officeOutages(agents: readonly OfficeAgent[], waitFor: (a: OfficeAgent) => ProviderWait | undefined): ProviderOutage[] {
  return aggregateOutages(agents.map((a) => ({ key: `${a.officeSlug}/${a.id}`, wait: waitFor(a) })))
}

/**
 * App-wide outages (the top-bar pill): every local agent's wait plus every office
 * character's that has no local loop here. One count per agent.
 */
export function fleetOutages(local: readonly AgentState[], office: readonly OfficeAgent[]): ProviderOutage[] {
  const entries: Array<{ key: string; wait?: ProviderWait }> = []
  const localIds = new Set<string>()
  for (const a of local) {
    const id = (a.officeAgentId || '').toLowerCase()
    const slug = (a.officeAgentSlug || '').toLowerCase()
    if (id) localIds.add('id:' + id)
    if (slug && a.officeSlug) localIds.add(`slug:${a.officeSlug.toLowerCase()}/${slug}`)
    if (a.activity === 'provider-wait' && a.providerWait) entries.push({ key: id ? 'id:' + id : 'path:' + a.path, wait: a.providerWait })
  }
  for (const a of office) {
    if (!a.providerWait) continue
    const id = 'id:' + String(a.id).toLowerCase()
    if (localIds.has(id) || localIds.has(`slug:${a.officeSlug.toLowerCase()}/${String(a.slug).toLowerCase()}`)) continue
    entries.push({ key: id, wait: a.providerWait })
  }
  return aggregateOutages(entries)
}

/** Live app-wide outages for the top bar (passive: starts no office polling). */
export function useFleetOutages(): ProviderOutage[] {
  const local = useAgents()
  const office = useOfficeAgentsPassive()
  return useMemo(() => fleetOutages(local, office), [local, office])
}
