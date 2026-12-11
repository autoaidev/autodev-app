/**
 * eventsMerge — the BOUNDED, identity-preserving merge behind the office Events rail.
 *
 * WHY THIS EXISTS (0.3.129 CPU fix): the rail used to upsert every 4s poll page into
 * an ever-growing array that was never trimmed. Long-lived tenant windows reached
 * 10k–40k rows (~1 GB JS heap, 40k listeners) and every poll returned a NEW array, so
 * React re-rendered — and re-pretty-printed — every row, pinning the renderer main
 * thread at 40–100% of a core while nobody was even looking. Three rules fix it:
 *
 *   1. IDENTITY: a page that adds/changes nothing returns the SAME array, so React's
 *      state setter bails out and an idle office costs zero render work.
 *   2. CAP: the merged list never exceeds `cap` rows. `keep: 'newest'` (live head)
 *      evicts from the old end; `keep: 'oldest'` (deep history browsing) evicts from
 *      the new end. The caller is told how many rows were dropped so it can SAY so.
 *   3. SLIM: each kept row carries size-limited detail payloads (see `slimEvent`), so
 *      the cap is also a memory bound (~2k rows × a few KB), not 2k × whole tool dumps.
 *
 * Pure (no React/DOM) so it is unit-tested directly (test/eventsMerge.test.mts).
 */

export type EventRow = {
  id: string
  at: number
  evt: string
  tool?: string
  text: string
  agentName?: string
  /** Office agent id (office-wide feed only) — drives the cards' latest-event line. */
  agentId?: string
  toolInput?: unknown
  toolOutput?: unknown
  raw?: Record<string, unknown>
}

/** Rows kept while following the live head (no manual paging). */
export const HEAD_KEEP = 300
/** Hard ceiling on rows held in memory/DOM, including "Load older" pages. */
export const MAX_ROWS = 2000
/** Per-value ceiling (chars) for a kept detail payload (tool input/output/raw field). */
export const MAX_DETAIL_CHARS = 8000
/** Ceiling (chars) for the whole raw-row copy kept per event. */
export const MAX_RAW_CHARS = 16000

/** Newest-first order: time desc, id desc as the stable tiebreak. */
export function compareEvents(a: EventRow, b: EventRow): number {
  return b.at - a.at || b.id.localeCompare(a.id)
}

function sameRow(a: EventRow, b: EventRow): boolean {
  return a === b || (a.id === b.id && a.at === b.at && a.evt === b.evt && a.tool === b.tool && a.text === b.text && a.agentName === b.agentName)
}

/**
 * Upsert `incoming` into `existing` (both newest-first), bounded to `cap` rows.
 * Returns `existing` ITSELF (same reference) when nothing would change, so a React
 * state update bails out. `dropped` = rows evicted by the cap on this merge.
 */
export function mergeEvents(
  existing: EventRow[],
  incoming: EventRow[],
  cap: number,
  keep: 'newest' | 'oldest' = 'newest'
): { rows: EventRow[]; dropped: number } {
  const limit = Math.max(1, Math.floor(cap))
  if (incoming.length === 0 && existing.length <= limit) return { rows: existing, dropped: 0 }
  const byId = new Map<string, EventRow>()
  for (const e of existing) byId.set(e.id, e)
  let changed = false
  for (const e of incoming) {
    const prev = byId.get(e.id)
    if (prev && sameRow(prev, e)) continue // keep the OLD object → stable row identity for React.memo
    byId.set(e.id, e)
    changed = true
  }
  if (!changed && existing.length <= limit) return { rows: existing, dropped: 0 }
  const merged = Array.from(byId.values()).sort(compareEvents)
  if (merged.length <= limit) return { rows: merged, dropped: 0 }
  const dropped = merged.length - limit
  return { rows: keep === 'newest' ? merged.slice(0, limit) : merged.slice(dropped), dropped }
}

/** Back-compat name: the live-head merge (keep newest), bounded to MAX_ROWS. */
export function mergeById(existing: EventRow[], incoming: EventRow[], cap = MAX_ROWS): EventRow[] {
  return mergeEvents(existing, incoming, cap, 'newest').rows
}

/** The server `before=<id>` cursor for the page older than `rows`' oldest row
 *  (ids are `e-<numeric hook_events.id>`). null when it can't be derived. */
export function cursorBefore(rows: EventRow[]): number | null {
  const last = rows[rows.length - 1]
  if (!last) return null
  const n = Number(String(last.id).replace(/^e-/, ''))
  return Number.isFinite(n) && n > 0 ? n : null
}

/** Size-limit one detail value. Small values pass through untouched (same ref);
 *  oversized ones become a truncated string with an explicit marker. */
export function capDetail(v: unknown, max = MAX_DETAIL_CHARS): unknown {
  if (v == null) return v
  if (typeof v === 'string') return v.length > max ? `${v.slice(0, max)}\n… [truncated ${(v.length - max).toLocaleString()} chars]` : v
  if (typeof v !== 'object') return v
  let s: string
  try { s = JSON.stringify(v) ?? '' } catch { return '[unserializable]' }
  return s.length > max ? `${s.slice(0, max)}\n… [truncated ${(s.length - max).toLocaleString()} chars]` : v
}

/** Size-limited copy of a raw hook row: replaces `dupKeys` (fields already shown as
 *  Input / Output) with a marker, caps each remaining value, and caps the whole
 *  object. Returns `raw` itself when nothing needed trimming. */
export function capRaw(raw: Record<string, unknown> | undefined, dupKeys: readonly string[] = []): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return raw
  const out: Record<string, unknown> = {}
  let budget = MAX_RAW_CHARS
  let changed = false
  for (const [k, v] of Object.entries(raw)) {
    if (dupKeys.includes(k)) { changed = true; if (v != null && v !== '') out[k] = '[shown above]'; continue }
    const c = capDetail(v, Math.min(MAX_DETAIL_CHARS, Math.max(200, budget)))
    if (c !== v) changed = true
    let len = 0
    try { len = typeof c === 'string' ? c.length : (JSON.stringify(c) ?? '').length } catch { len = 0 }
    budget -= len
    out[k] = c
    if (budget <= 0) { out['…'] = '[raw event truncated]'; changed = true; break }
  }
  return changed ? out : raw
}

/** Bound one row's retained payload (defence in depth — the main process already
 *  trims before IPC). Returns `e` itself for already-small rows. */
export function slimEvent<T extends EventRow>(e: T): T {
  const toolInput = capDetail(e.toolInput)
  const toolOutput = capDetail(e.toolOutput)
  const raw = capRaw(e.raw)
  if (toolInput === e.toolInput && toolOutput === e.toolOutput && raw === e.raw) return e
  return { ...e, toolInput, toolOutput, raw }
}

/** Does a row have anything to expand? Cheap — never serializes the payload. */
export function hasDetail(e: EventRow): boolean {
  const present = (v: unknown): boolean => v != null && v !== '' && !(typeof v === 'object' && Object.keys(v as object).length === 0)
  return present(e.toolInput) || present(e.toolOutput) || present(e.raw) || e.text.length >= 400
}
