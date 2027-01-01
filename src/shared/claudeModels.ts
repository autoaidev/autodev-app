/**
 * Claude models the desktop pickers offer.
 *
 * The bundled CLI's `autodev models --json` list is the catalog for every other
 * family. Claude's static list in that CLI lags the models Claude actually
 * serves, so the app pins the current family here. Ids are the API strings with
 * no date suffix. Order is the picker order: current generation first, then the
 * older ids that are still served.
 *
 * A model id already saved on an agent is never rewritten. Older Claude ids stay
 * recognised (friendly label, not "unknown") so a saved setting still selects.
 */

export const ONE_M = 1_000_000
export const CONTEXT_200K = 200_000

export interface ClaudeModel {
  id: string
  label: string
  contextLimit: number
}

/** Current family, then older models that are still served. All are 1M except Haiku 4.5 (200K). */
export const CLAUDE_MODELS: readonly ClaudeModel[] = [
  { id: 'claude-fable-5-2', label: 'Fable 5.2', contextLimit: ONE_M },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', contextLimit: ONE_M },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', contextLimit: ONE_M },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', contextLimit: ONE_M },
  { id: 'claude-opus-5', label: 'Opus 5', contextLimit: ONE_M },
  { id: 'claude-opus-4-8', label: 'Opus 4.8', contextLimit: ONE_M },
  { id: 'claude-sonnet-5', label: 'Sonnet 5', contextLimit: ONE_M },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5', contextLimit: CONTEXT_200K }
]

/** House default when nothing cheaper was chosen on purpose. */
export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5'
/** Current-generation stand-in for a feature that deliberately defaults to Sonnet. */
export const DEFAULT_CLAUDE_SONNET = 'claude-sonnet-5-5'
/** Current-generation stand-in for a feature that deliberately defaults to Haiku. */
export const DEFAULT_CLAUDE_HAIKU = 'claude-haiku-5-5'

const ALIASES: Record<string, string> = {
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  fable: 'Fable'
}

/**
 * Strip a gateway prefix, a context tag (`[1m]`, `-1m`) and a `@`/`:` date so
 * recognition matches the id Claude was actually asked for. The saved string
 * itself is left alone.
 */
export function canonicalClaudeId(raw: string | null | undefined): string {
  let id = String(raw ?? '').trim()
  if (!id) return ''
  if (id.includes('/')) id = id.slice(id.lastIndexOf('/') + 1)
  id = id.replace(/\[.*$/, '')
  id = id.replace(/[:@].*$/, '')
  id = id.replace(/-1m$/i, '')
  return id.trim()
}

/**
 * A Claude id: family, one-digit major, optional one-digit minor, optional 8-digit
 * date (`claude-opus-4-1`, `claude-sonnet-4-5-20250929`). The minor may follow a
 * dot, as gateways write it (`anthropic/claude-sonnet-4.5`). Kept tight so a typo
 * such as `claude-opus-55` or `claude-opus-5-5-5` still warns.
 */
const VERSIONED = /^claude-(opus|sonnet|haiku|fable)-\d(?:[.-]\d)?(?:-\d{8})?$/
/** Pre-4.x ids such as `claude-3-5-sonnet` and `claude-3-opus-20240229`. */
const OLD_STYLE = /^claude-(\d)(?:[.-](\d))?-(opus|sonnet|haiku)(?:-\d{8})?$/

/** True for a current picker id, a bare alias, or an older dated/versioned Claude id. */
export function isRecognisedClaudeModel(raw: string | null | undefined): boolean {
  const id = canonicalClaudeId(raw).toLowerCase()
  if (!id) return false
  if (ALIASES[id]) return true
  if (CLAUDE_MODELS.some((m) => m.id === id)) return true
  return VERSIONED.test(id) || OLD_STYLE.test(id)
}

/**
 * The default to show for Claude. Opus 5.5, unless the previous default was a
 * Sonnet or Haiku — that cheaper choice stays on the current model of the same tier.
 */
export function claudeDefaultId(previous?: string | null): string {
  const id = canonicalClaudeId(previous).toLowerCase()
  if (id === 'haiku' || id.includes('haiku')) return DEFAULT_CLAUDE_HAIKU
  if (id === 'sonnet' || id.includes('sonnet')) return DEFAULT_CLAUDE_SONNET
  return DEFAULT_CLAUDE_MODEL
}

/** Friendly label for a recognised Claude id, or null when it is not one. */
export function claudeLabelFor(raw: string | null | undefined): string | null {
  const id = canonicalClaudeId(raw).toLowerCase()
  if (!id || !isRecognisedClaudeModel(raw)) return null
  const listed = CLAUDE_MODELS.find((m) => m.id === id)
  if (listed) return listed.label
  if (ALIASES[id]) return ALIASES[id]
  const m = id.match(/^claude-(opus|sonnet|haiku|fable)-(\d)(?:[.-](\d)(?!\d))?/)
  if (m) {
    const fam = m[1][0].toUpperCase() + m[1].slice(1)
    const ver = m[3] ? `${m[2]}.${m[3]}` : m[2]
    return `${fam} ${ver}`
  }
  const old = id.match(OLD_STYLE)
  if (!old) return null
  const fam = old[3][0].toUpperCase() + old[3].slice(1)
  const ver = old[2] ? `${old[1]}.${old[2]}` : old[1]
  return `${fam} ${ver}`
}

/**
 * Picker entry for a current id, or a label-only description of a saved legacy
 * id (its `id` is the trimmed saved string, so the setting is not rewritten).
 */
export function describeClaudeModel(raw: string | null | undefined): { id: string; label: string; contextLimit?: number } | null {
  const label = claudeLabelFor(raw)
  if (!label) return null
  const listed = CLAUDE_MODELS.find((m) => m.id === canonicalClaudeId(raw).toLowerCase())
  if (listed) return { id: listed.id, label: listed.label, contextLimit: listed.contextLimit }
  return { id: String(raw ?? '').trim(), label }
}
