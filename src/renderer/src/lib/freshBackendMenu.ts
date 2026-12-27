/**
 * Fleet menu: "Restart with fresh backend" drops the grok leader so a stuck
 * session can come up clean. Show it only when that leader exists.
 *
 * The runner is the effective one the main process already resolved (the
 * folder's provider, or the default runner when the folder has none) — the
 * same value needsFreshBackend uses. Always-open off means there is no leader
 * to drop, so the item stays hidden.
 */
export function showFreshBackendRestart(agent: {
  effectiveProvider?: string | null
  alwaysOpenSessions?: boolean | null
}): boolean {
  if (agent.alwaysOpenSessions === false) return false
  return String(agent.effectiveProvider ?? '').trim().toLowerCase().startsWith('grok')
}
