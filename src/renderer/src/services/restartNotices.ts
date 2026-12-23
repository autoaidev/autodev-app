/**
 * What a bulk start / restart says when `actions.start` / `actions.restart` refuses.
 * Both return the refusal string (they do not throw) — callers that ignore the
 * return value look like a success ("Starting 4 agents…" while two were refused).
 */

/** Refusal strings from a series of starts or restarts (one after the other). A throw is a refusal too, and does not skip the rest. */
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
      refused.push(msg.trim() ? msg : 'it could not be started')
    }
  }
  return refused
}

/** How many different reasons a summary spells out before it says "and N more". */
const MAX_REASONS = 3

/**
 * "2 agents not started. Lead runs on another computer, so it is not started here. …",
 * or null when nothing was refused. `verb` is the past participle of what was asked
 * ("started", "restarted"). The same reason is said once, and at most three reasons
 * are spelled out: twenty agents refused for one reason is one sentence, not twenty.
 */
export function refusalSummary(verb: string, refusals: readonly string[]): string | null {
  const lines = refusals.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
  if (lines.length === 0) return null
  const n = lines.length
  const unique = [...new Set(lines)]
  const shown = unique.slice(0, MAX_REASONS).map((s) => (/[.!?…]$/.test(s) ? s : `${s}.`))
  const more = unique.length - shown.length
  const tail = more > 0 ? ` And ${more} more reason${more === 1 ? '' : 's'}.` : ''
  return `${n} agent${n === 1 ? '' : 's'} not ${verb}. ${shown.join(' ')}${tail}`
}

/** A bulk restart's summary — see refusalSummary. */
export function restartRefusalSummary(refusals: readonly string[]): string | null {
  return refusalSummary('restarted', refusals)
}
