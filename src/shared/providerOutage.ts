/**
 * providerOutage — "the provider is down, the agent is waiting" (e.g. a Grok 503
 * outage). Pure and import-free so main, renderer and the node tests share it.
 *
 * Since CLI 1.10.3 a loop does not fail its task when the provider is unavailable:
 * it keeps retrying and appends to `<ws>/.autodev/hooks-events.jsonl`
 *   - `provider_unavailable` once at outage start, then at most every ~4 min
 *     (heartbeat) while it lasts: provider, providerFamily, providerLabel, since,
 *     nextTryAt, nextTryInSec, attempt, message, timestamp;
 *   - `provider_recovered` when it is back (recoveredAt, downForSec).
 * Any later task_start / tool activity also means it is no longer waiting.
 *
 * Two sources feed the same ProviderWait shape:
 *   1. LOCAL hooks (providerWaitFromHooks) — works with no office server at all.
 *   2. The OFFICE state (officeAgentProviderWait) — the ADAPTER below, mapping the
 *      agent row's `providerOutage` (pixel-office 4ca484a) in one place.
 * aggregateOutages folds both into one entry per provider family for the office
 * banner and the top-bar pill (outageBannerText / outagePillText).
 */

export interface ProviderWait {
  /** The exact provider id, e.g. 'grok-acp'. */
  provider?: string
  /** Vendor family, e.g. 'grok' — what outages are grouped by. */
  family: string
  /** Human label, e.g. 'Grok'. */
  label: string
  /** ISO time the outage started (as the loop saw it). */
  since?: string
  /** ISO time of the next retry. */
  nextTryAt?: string
  attempt?: number
  /** Short error text from the provider (≤200 chars). */
  message?: string
  /** When this state was last confirmed (ms) — the heartbeat line's own time. */
  seenAt: number
}

/** A wait with no heartbeat for this long is stale (the CLI re-announces every ~4 min). */
export const PROVIDER_WAIT_STALE_MS = 10 * 60 * 1000

const FAMILY_LABEL: Record<string, string> = {
  grok: 'Grok',
  claude: 'Claude',
  opencode: 'OpenCode',
  copilot: 'Copilot',
  openai: 'OpenAI',
  codex: 'Codex',
  gemini: 'Gemini',
  ollama: 'Ollama'
}

/** 'grok-acp' → 'grok'. */
export function familyOf(provider?: string): string {
  const f = String(provider ?? '').trim().toLowerCase().split('-')[0]
  return f || 'provider'
}

/** 'grok' → 'Grok'; an unknown family is capitalised. */
export function familyLabel(family: string): string {
  const f = family.toLowerCase()
  return FAMILY_LABEL[f] ?? (f ? f[0].toUpperCase() + f.slice(1) : 'The provider')
}

function str(v: unknown, max = 200): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return t ? t.slice(0, max) : undefined
}

function timeMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') {
    const t = Date.parse(v)
    if (Number.isFinite(t)) return t
  }
  return undefined
}

function isoOf(v: unknown): string | undefined {
  const t = timeMs(v)
  return t === undefined ? undefined : new Date(t).toISOString()
}

/** Build a ProviderWait from any object carrying the contract's fields. */
function waitFromFields(o: any, seenAt: number): ProviderWait {
  const provider = str(o.provider, 60)
  const family = (str(o.providerFamily ?? o.provider_family ?? o.family, 40) ?? familyOf(provider)).toLowerCase()
  return {
    provider,
    family,
    label: str(o.providerLabel ?? o.provider_label ?? o.label, 40) ?? familyLabel(family),
    since: isoOf(o.since ?? o.down_since ?? o.downSince),
    nextTryAt: isoOf(o.nextTryAt ?? o.next_try_at),
    attempt: typeof o.attempt === 'number' && Number.isFinite(o.attempt) ? o.attempt : undefined,
    message: str(o.message),
    seenAt
  }
}

// Hook lines that mean the provider answered: work started or a tool ran.
const PROVIDER_ALIVE_ETYPES = new Set(['task_start', 'tool_start', 'tool_end', 'agent_message'])
const TOOL_HOOKS = new Set(['PreToolUse', 'PostToolUse'])
// Office-MCP idle polls are not proof of anything (mirrors hookActivity.POLL_TOOL_RE).
const POLL_TOOL_RE = /(?:get_tasks|wait_for_events|get_events|list_tasks)$/

/**
 * The agent's current provider wait from the tail of its hooks-events.jsonl, or
 * null. Scans newest-first:
 *   - provider_recovered, task_start, real tool activity, agent output → null;
 *   - reauth_required / rate_limit → null (a different pause owns the agent);
 *   - provider_unavailable → the wait, unless its own timestamp is older than
 *     PROVIDER_WAIT_STALE_MS (no heartbeat: the loop died or moved on).
 * Lines older than `sinceMs` (when the running loop started) are ignored — what an
 * earlier loop left behind says nothing about this one. Retry noise in between
 * (UserPromptSubmit, StopFailure, SessionStart…) neither sets nor clears it.
 */
export function providerWaitFromHooks(tailText: string, nowMs: number, sinceMs?: number): ProviderWait | null {
  const lines = tailText.trim().split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]
    if (!raw || raw[0] !== '{') continue
    let ev: any
    try { ev = JSON.parse(raw) } catch { continue }
    const at = timeMs(ev.timestamp ?? ev.ts)
    if (sinceMs !== undefined && at !== undefined && at < sinceMs) break
    const name = ev.hook_event_name || ev.hook || ev.type
    const et = ev.event_type || ev.event
    if (name === 'provider_recovered' || et === 'provider_recovered') return null
    if (name === 'reauth_required' || et === 'reauth_required' || name === 'rate_limit' || et === 'rate_limit' || name === 'rate_limited' || et === 'rate_limited') return null
    if (PROVIDER_ALIVE_ETYPES.has(et)) return null
    if (TOOL_HOOKS.has(name)) {
      const tool = ev.tool_name || ev.tool || ''
      if (typeof tool === 'string' && POLL_TOOL_RE.test(tool)) continue
      return null
    }
    if (name === 'provider_unavailable' || et === 'provider_unavailable') {
      if (at === undefined || nowMs - at > PROVIDER_WAIT_STALE_MS) return null
      return waitFromFields(ev, at)
    }
  }
  return null
}

/**
 * ADAPTER — the office server's view of one character → ProviderWait | null.
 *
 * Primary shape (pixel-office 4ca484a): `providerOutage` on the agent row (from
 * /api/offices/<slug>/agents). For older/interim servers it also understands an
 * object under any of
 *   providerWait · provider_wait · providerUnavailable · provider_unavailable ·
 *   waitingForProvider · waiting_for_provider
 * carrying the same fields as the hook line (provider, providerFamily,
 * providerLabel, since, nextTryAt, attempt, message, + optional updatedAt /
 * lastSeenAt for staleness), or a bare `status: 'provider_unavailable'` with the
 * provider fields on the row itself. Anything else → null.
 */
export function officeAgentProviderWait(row: any, nowMs: number): ProviderWait | null {
  if (!row || typeof row !== 'object') return null
  // pixel-office 4ca484a (final): `attention: 'provider-down'` + `providerOutage:
  // {provider: family, providerId, label, since, nextTryAt, attempt, message}`; both
  // null when not waiting or when the report is >10 min old (the server ages it out).
  const po = row.providerOutage
  if (po && typeof po === 'object') {
    return waitFromFields({
      provider: po.providerId, providerFamily: po.provider ?? familyOf(po.providerId), providerLabel: po.label,
      since: po.since, nextTryAt: po.nextTryAt, attempt: po.attempt, message: po.message
    }, nowMs)
  }
  // Older / interim shapes (harmless guesses kept from before the names were final).
  const o =
    row.providerWait ?? row.provider_wait ?? row.providerUnavailable ?? row.provider_unavailable ??
    row.waitingForProvider ?? row.waiting_for_provider ??
    (row.status === 'provider_unavailable' || row.state === 'provider_unavailable' ? row : null)
  if (!o || typeof o !== 'object') return null
  if (o.active === false || o.waiting === false) return null
  const seen = timeMs(o.updatedAt ?? o.updated_at ?? o.lastSeenAt ?? o.last_seen_at ?? o.timestamp) ?? nowMs
  if (nowMs - seen > PROVIDER_WAIT_STALE_MS) return null
  const w = waitFromFields(o, seen)
  // A row-level fallback may carry the character's own provider, not the wait's.
  if (o === row && !w.provider) w.provider = str(row.provider, 60)
  return w
}

/** True when two waits would render the same (for memo/equality checks). */
export function sameWait(a?: ProviderWait | null, b?: ProviderWait | null): boolean {
  if (!a || !b) return !a === !b
  return a.family === b.family && a.label === b.label && a.since === b.since && a.provider === b.provider &&
    a.nextTryAt === b.nextTryAt && a.attempt === b.attempt && a.message === b.message
}

export interface ProviderOutage {
  family: string
  label: string
  /** Earliest ISO `since` across the waiting agents (undefined when none said). */
  since?: string
  /** Number of distinct agents waiting on this provider. */
  waiting: number
}

/**
 * Fold per-agent waits into one outage per provider family. `key` identifies the
 * agent so the same character reported by both the local hooks and the office is
 * counted once. Sorted by most agents waiting, then label.
 */
export function aggregateOutages(entries: Iterable<{ key: string; wait?: ProviderWait | null }>): ProviderOutage[] {
  const byFamily = new Map<string, { label: string; since?: number; keys: Set<string> }>()
  for (const { key, wait } of entries) {
    if (!wait) continue
    let g = byFamily.get(wait.family)
    if (!g) { g = { label: wait.label, keys: new Set() }; byFamily.set(wait.family, g) }
    g.keys.add(key)
    const s = timeMs(wait.since)
    if (s !== undefined && (g.since === undefined || s < g.since)) g.since = s
  }
  return [...byFamily.entries()]
    .map(([family, g]) => ({ family, label: g.label, since: g.since === undefined ? undefined : new Date(g.since).toISOString(), waiting: g.keys.size }))
    .sort((a, b) => b.waiting - a.waiting || a.label.localeCompare(b.label))
}

/** Local "HH:MM" of an ISO time ('' when unparseable). */
export function clockHHMM(iso?: string): string {
  const t = timeMs(iso)
  if (t === undefined) return ''
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const waitingPhrase = (n: number): string => (n === 1 ? '1 agent is waiting' : `${n} agents are waiting`)

/** "⚠ Grok is unavailable since 16:37 — 4 agents are waiting and will continue automatically". */
export function outageBannerText(o: ProviderOutage): string {
  const at = clockHHMM(o.since)
  return `⚠ ${o.label} is unavailable${at ? ` since ${at}` : ''} — ${waitingPhrase(o.waiting)} and will continue automatically`
}

/** "⚠ Grok down · 4 waiting". */
export function outagePillText(o: ProviderOutage): string {
  return `⚠ ${o.label} down · ${o.waiting} waiting`
}

/** Per-agent status words: "Waiting for Grok". */
export function waitingLabel(w: Pick<ProviderWait, 'label'>): string {
  return `Waiting for ${w.label}`
}

/** Per-agent explanation for a tooltip / detail line. */
export function waitDetail(w: ProviderWait): string {
  const at = clockHHMM(w.since)
  const next = clockHHMM(w.nextTryAt)
  return `${w.label} is unavailable${at ? ` since ${at}` : ''} — continues automatically when it recovers${next ? ` (next try ${next})` : ''}.`
}
