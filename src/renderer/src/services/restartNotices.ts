/**
 * What a bulk restart says when `actions.restart` refuses.
 * `actions.restart` returns the refusal string (it does not throw) — callers
 * that ignore the return value look like a successful restart.
 */

/** Refusal strings from a series of restarts. A throw is a refusal too, and does not skip the rest. */
export async function collectRestartRefusals(
  keys: readonly string[],
  restart: (key: string) => Promise<string | void>
): Promise<string[]> {
  const refused: string[] = []
  for (const key of keys) {
    try {
      const err = await restart(key)
      if (typeof err === 'string' && err.trim()) refused.push(err)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      refused.push(msg.trim() ? msg : 'restart failed')
    }
  }
  return refused
}

/** "2 agents not restarted: …", or null when every restart was accepted. */
export function restartRefusalSummary(refusals: readonly string[]): string | null {
  const lines = refusals.filter((s) => typeof s === 'string' && s.trim())
  if (lines.length === 0) return null
  const n = lines.length
  return `${n} agent${n === 1 ? '' : 's'} not restarted: ${lines.join('; ')}`
}
