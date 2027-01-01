import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '@renderer/ui'
import { OfficeAgent } from './officeTypes'
import { EventRow, HEAD_KEEP, MAX_ROWS, cursorBefore, hasDetail as rowHasDetail, mergeEvents, slimEvent } from './eventsMerge'
import { useOfficeEventsFeed } from '@renderer/services/officeEventsFeed'
import { formatDateTime } from '@renderer/lib/dateFormat'
import { useSkin } from '@renderer/services/skin'
import { eventText } from './eventText'

/**
 * EventsPanel — the office's LIVE server-side activity stream, with two views:
 *
 *   • "All events" (DEFAULT): the WHOLE-OFFICE stream — every agent's events,
 *     newest-first, each row labeled with its agent NAME (like the pixel-office
 *     web "Hook Events" All tab / Room stream). Fetched office-wide via
 *     `officeEvents(officeSlug)` → `GET /api/hooks/events?office_id=…` (no agent_id).
 *   • "Agent events": only the FOCUSED character's events, via `officeAgentEvents`
 *     → `…&agent_id=…`. Requires a focused agent.
 *
 * Source of truth is the office's authoritative `hook_events` (the same feed the
 * pixel-office web "Events" tab renders) — NOT the local `.autodev/hooks-events.jsonl`
 * (grok-tui headless loops don't write it reliably). So the user SEES what working
 * agents are actually doing — tool calls, narration, status, task lifecycle.
 *
 * DEPTH + PAGING (parity with the web activity view): the first fetch pulls a DEEP
 * page (matching the web depth), and "Load older events" walks the FULL history
 * back via the server's `before=<id>` cursor (returned as `nextBefore` / `hasMore`),
 * merging older pages below the live head. A text SEARCH filters the loaded rows.
 *
 * Parameterized so the sidebar AND the per-agent events MODAL (a card icon) share
 * ONE implementation: `lockAgent` forces agent-only mode for `agent` and hides the
 * toggle; `embedded` drops the fixed rail width/border so it fills a modal.
 *
 * Live head via the SHARED feed (services/officeEventsFeed — one poll per office/agent
 * for all views, delta IPC, paused while the window isn't active), keyed on the
 * stable primitives (officeSlug, mode, focused slug). Resilient: a transient fetch failure
 * keeps the last events and shows a subtle "reconnecting…" hint. Newest-first;
 * auto-follows the top when the reader is already there.
 *
 * BOUNDED (0.3.129 CPU fix — see eventsMerge.ts): the live head keeps HEAD_KEEP rows,
 * "Load older" grows that up to MAX_ROWS, an unchanged poll keeps the SAME array (no
 * re-render), rows are memoized, and pretty-JSON is computed only for EXPANDED rows.
 * Before this, long-lived windows held 10k–40k rows and re-pretty-printed all of them
 * every 4s (40–100% CPU, ~1 GB heap). Past the cap, paging older slides the window
 * (live updates pause until "Jump to latest"); a live merge that unloads paged rows
 * says so and keeps "Load older" working from the oldest kept row.
 */

// Deep first page so the panel matches the pixel-office web activity depth
// immediately; older history is reachable via the `before` cursor below.
const DEEP_LIMIT = 200

type Mode = 'all' | 'agent'

/** Compact relative "ago" label from epoch-ms: "just now" / "Nm ago" / "Nh ago" /
 *  "Nd ago". Empty when unknown so we never render a stray "NaN ago". `now` comes
 *  from the panel's 30s clock (rows are memoized, so they re-render only on a tick). */
function agoLabel(ts: number | undefined, now: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const s = Math.max(0, Math.floor((now - ts) / 1000))
  if (s < 45) return 'just now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

/** Absolute local date+time for a row's hover title (kept alongside the relative
 *  label so the exact timestamp is one hover away). Empty when unknown. */
function absLabel(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const d = new Date(ts)
  return isNaN(d.getTime()) ? '' : formatDateTime(d)
}

/** Pretty-print an event detail value (tool input/output / raw row) for the
 *  expanded view: parse a JSON string, else stringify, else coerce — never throws. */
function prettyJson(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'string') {
    const t = v.trim()
    if (t.startsWith('{') || t.startsWith('[')) { try { return JSON.stringify(JSON.parse(t), null, 2) } catch { /* not JSON */ } }
    return v
  }
  try { return JSON.stringify(v, null, 2) } catch { return String(v) }
}

/** A concise, human label for an event-type token ('tool_start' → 'Tool'). Falls
 *  back to a Title-Cased version of the raw token for anything unmapped. */
function evtLabel(evt: string): string {
  const map: Record<string, string> = {
    tool_start: 'Tool', tool_end: 'Tool ✓', pre_tool_use: 'Tool', post_tool_use: 'Tool ✓',
    agent_message: 'Says', notification: 'Note', user_prompt_submit: 'Prompt',
    task_start: 'Task ▶', task_complete: 'Task ✓', task_assigned: 'Task +',
    stop: 'Turn end', session_start: 'Start', status: 'Status', reasoning: 'Thinks'
  }
  return map[evt] ?? evt.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

/** Accent color for an event row's type chip — tools blue, narration neutral,
 *  task lifecycle green, prompts ink. Keeps the stream scannable at a glance. */
function evtColor(evt: string): string {
  if (evt.includes('tool')) return 'var(--accent)'
  if (evt.startsWith('task')) return 'var(--st-running)'
  if (evt === 'user_prompt_submit') return 'var(--accent-ink)'
  if (evt === 'notification' || evt === 'agent_message' || evt === 'reasoning') return 'var(--tx-3)'
  return 'var(--tx-dim)'
}

/** Ago-label clock granularity. Rows re-render at most this often for freshness. */
const NOW_TICK_MS = 30_000

/** Shared style for the expanded detail's pretty-JSON / text blocks — mono, wrapped,
 *  scrollable, capped in height so a huge payload never blows out the row. */
const detailPre: React.CSSProperties = {
  margin: 0, padding: '6px 8px', background: 'var(--bg-panel)', border: '1px solid var(--bd-2)',
  borderRadius: 'var(--r-input)', color: 'var(--tx-2)', fontFamily: 'var(--font-mono)',
  fontSize: 'var(--fs-tiny)', lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
  overflowX: 'auto', maxHeight: 260, overflowY: 'auto'
}

/** One event row. MEMOIZED: with a stable `onToggle` and identity-preserving merges,
 *  a poll that brings nothing new re-renders no rows at all. Pretty-JSON (the old
 *  70%-of-CPU hot spot) is computed ONLY while the row is expanded. */
const EventItem = memo(function EventItem({
  e, isOpen, showAgent, now, plain, onToggle
}: {
  e: EventRow
  isOpen: boolean
  showAgent: boolean
  now: number
  /** Classic: say what a tool call did instead of its machine label (eventText). */
  plain: boolean
  onToggle: (id: string) => void
}): React.JSX.Element {
  const abs = absLabel(e.at)
  const expandable = rowHasDetail(e)
  const inputStr = isOpen ? prettyJson(e.toolInput) : ''
  const outputStr = isOpen ? prettyJson(e.toolOutput) : ''
  const rawStr = isOpen && e.raw ? prettyJson(e.raw) : ''
  return (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={isOpen}
      // No `title` on the row: a native tooltip with the date popped up over the
      // list wherever the pointer rested. The exact time is on the time cell.
      className="ev-row"
      onClick={() => onToggle(e.id)}
      onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onToggle(e.id) } }}
      style={{
        display: 'flex', gap: 9, alignItems: 'baseline', padding: '5px 14px',
        borderBottom: '1px solid var(--bd-3, var(--bd-2))', cursor: 'pointer',
        background: isOpen ? 'var(--bg-input)' : 'transparent'
      }}
    >
      <span
        title={abs}
        className="ev-time"
        style={{ flex: 'none', fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-tiny)', color: 'var(--tx-dim)', minWidth: 52, textAlign: 'right' }}
      >
        {agoLabel(e.at, now)}
      </span>
      <div style={{ minWidth: 0, flex: 1 }}>
        {/* Wraps inside the panel: tool names can be long and have no spaces. */}
        <span
          title={e.tool || undefined}
          className="ev-chip"
          style={{
            display: 'inline-block', boxSizing: 'border-box', maxWidth: '100%', marginRight: 6, padding: '0 6px', borderRadius: 'var(--r-input)',
            fontSize: 'var(--fs-tiny)', fontWeight: 700, color: evtColor(e.evt),
            background: 'var(--bg-input)', overflowWrap: 'anywhere'
          }}
        >
          {evtLabel(e.evt)}{e.tool ? ` · ${e.tool}` : ''}
        </span>
        {/* A subtle disclosure caret when there's expandable detail. */}
        {expandable && (
          <span aria-hidden style={{ marginRight: 5, fontSize: 'var(--fs-tiny)', color: 'var(--tx-dim)', display: 'inline-block', transform: isOpen ? 'rotate(90deg)' : 'none', transition: 'transform var(--dur) var(--ease)' }}>▸</span>
        )}
        <span className="ev-text" style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-2)', wordBreak: 'break-word', whiteSpace: isOpen ? 'pre-wrap' : 'normal' }}>{plain ? eventText(e) : e.text}</span>
        {/* In All-events mode, tag each row with its agent name (muted, right-aligned). */}
        {showAgent && e.agentName && (
          <span className="ev-agent" style={{ display: 'block', marginTop: 1, textAlign: 'right', fontSize: 'var(--fs-tiny)', color: 'var(--tx-dim)', fontWeight: 600 }}>
            {e.agentName}
          </span>
        )}
        {/* EXPANDED detail: tool call input/output (pretty JSON) + a native
            raw-JSON toggle. Matches how pixel-office renders expandable
            events. Clicks inside must not re-collapse the row. */}
        {isOpen && (
          <div onClick={(ev) => ev.stopPropagation()} style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {e.tool && (
              <div style={{ fontSize: 'var(--fs-tiny)', color: 'var(--tx-dim)' }}>
                Tool <span style={{ color: 'var(--tx-2)', fontWeight: 600 }}>{e.tool}</span>
              </div>
            )}
            {inputStr && (
              <div>
                <div style={{ fontSize: 'var(--fs-tiny)', fontWeight: 700, color: 'var(--tx-dim)', marginBottom: 2 }}>Input</div>
                <pre style={detailPre}>{inputStr}</pre>
              </div>
            )}
            {outputStr && (
              <div>
                <div style={{ fontSize: 'var(--fs-tiny)', fontWeight: 700, color: 'var(--tx-dim)', marginBottom: 2 }}>Output</div>
                <pre style={detailPre}>{outputStr}</pre>
              </div>
            )}
            {rawStr && (
              <details>
                <summary style={{ fontSize: 'var(--fs-tiny)', fontWeight: 700, color: 'var(--tx-dim)', cursor: 'pointer', userSelect: 'none' }}>Raw event JSON</summary>
                <pre style={detailPre}>{rawStr}</pre>
              </details>
            )}
            {!inputStr && !outputStr && !rawStr && (
              <div style={{ fontSize: 'var(--fs-tiny)', color: 'var(--tx-4)' }}>No further detail for this event.</div>
            )}
          </div>
        )}
      </div>
    </div>
  )
})

const noticeStyle: React.CSSProperties = {
  padding: '6px 14px', fontSize: 'var(--fs-tiny)', color: 'var(--tx-4)', textAlign: 'center'
}
const linkBtn: React.CSSProperties = {
  background: 'transparent', border: 'none', padding: 0, marginLeft: 6, color: 'var(--accent)',
  fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-tiny)', fontWeight: 600, cursor: 'pointer'
}

export function EventsPanel({
  agent,
  active,
  officeSlug: officeSlugProp,
  lockAgent = false,
  embedded = false,
  width = 320
}: {
  agent: OfficeAgent | null
  active: boolean
  officeSlug?: string
  lockAgent?: boolean
  embedded?: boolean
  /** Rail width in px (the office view makes it user-resizable). */
  width?: number
}): React.JSX.Element {
  const [mode, setMode] = useState<Mode>(lockAgent ? 'agent' : 'all')
  // Classic words a tool event by what it did (eventText); Modern keeps its own text.
  const plain = useSkin().skin !== 'modern'
  const [events, setEvents] = useState<EventRow[]>([])
  const [loaded, setLoaded] = useState(false)
  const [stale, setStale] = useState(false) // last poll failed → show "reconnecting…"
  const [query, setQuery] = useState('')
  // Paging state for "Load older": the oldest-boundary cursor + whether more exist,
  // and whether the user has loaded any older page yet (so the live head poll only
  // seeds the cursor before any manual paging, never resets it afterwards).
  const [cursor, setCursor] = useState<number | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [total, setTotal] = useState(0)
  const [loadingOlder, setLoadingOlder] = useState(false)
  // BOUNDS UI: `browsing` = the user paged older past MAX_ROWS, so the window slid off
  // the live head and live merges are paused (banner + "Jump to latest"). `trimmed` =
  // a live merge unloaded previously-paged older rows (notice + "Load older" resumes
  // from the oldest kept row) — never a silent loss.
  const [browsing, setBrowsing] = useState(false)
  const [trimmed, setTrimmed] = useState(false)
  const [epoch, setEpoch] = useState(0) // bump → re-arm the live poll (Jump to latest)
  // Which event rows are expanded (tool details + raw payload). Keyed by event id
  // so multiple can be open at once and the set survives live merges/re-sorts.
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  // Stable identity so memoized rows don't all re-render on every panel render.
  const toggleExpanded = useCallback((id: string): void =>
    setExpanded((prev) => { const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next }), [])
  const loadedOlderRef = useRef(false)
  const browsingRef = useRef(false)
  // Mirror of `events` so merges are computed OUTSIDE the state updater (pure, no
  // side effects in updaters) and an unchanged result is never committed.
  const eventsRef = useRef<EventRow[]>([])
  const bodyRef = useRef<HTMLDivElement>(null)
  const atTopRef = useRef(true)

  const commit = (rows: EventRow[]): void => {
    if (rows === eventsRef.current) return // identity-preserved → no re-render
    eventsRef.current = rows
    setEvents(rows)
  }

  // Relative-time clock for the "Nm ago" labels — only ticks while the panel is active.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), NOW_TICK_MS)
    return () => clearInterval(id)
  }, [active])

  const slug = agent?.slug ?? ''
  const officeSlug = agent?.officeSlug || officeSlugProp || ''

  // "Agent events" needs a focused character; with none, we can only show All.
  // `lockAgent` pins agent mode for the per-agent modal (toggle hidden).
  const effectiveMode: Mode = lockAgent ? 'agent' : (mode === 'agent' && slug ? 'agent' : 'all')

  // Fresh scope = fresh view: drop the previous rows immediately so stale events
  // never bleed across an office / agent / mode change (or a "Jump to latest").
  useEffect(() => {
    eventsRef.current = []
    setEvents([]); setLoaded(false); setStale(false)
    setCursor(null); setHasMore(false); setTotal(0); loadedOlderRef.current = false
    browsingRef.current = false; setBrowsing(false); setTrimmed(false)
    setExpanded(new Set())
    atTopRef.current = true
  }, [officeSlug, slug, effectiveMode, epoch])

  // The LIVE head comes from the shared feed (services/officeEventsFeed): ONE poll
  // per (office, agent) for every view that shows it, only new rows across IPC,
  // paused while the window isn't active and caught up when it is. Here we merge
  // each feed update into this panel's own list (which may also hold "Load older"
  // pages). Keeps the last events on a transient error ("reconnecting…").
  const feedOn = active && !!officeSlug && !(effectiveMode === 'agent' && !slug)
  const feed = useOfficeEventsFeed(feedOn ? officeSlug : '', effectiveMode === 'agent' ? slug : '', feedOn)
  useEffect(() => {
    if (!feedOn || !feed.loaded) return
    setLoaded(true)
    if (feed.stale) { setStale(true); return }
    setStale(false)
    setTotal(feed.total)
    // Browsing deep history (window slid off the head): don't merge the head in —
    // it would evict what the reader is looking at. "Jump to latest" resumes.
    if (browsingRef.current) return
    const paged = loadedOlderRef.current
    const { rows, dropped } = mergeEvents(eventsRef.current, feed.rows, paged ? MAX_ROWS : HEAD_KEEP, 'newest')
    commit(rows)
    if (!paged) {
      // Head-only: the cursor follows the oldest KEPT row (the head window is
      // bounded, so older rows may have scrolled out of it).
      setCursor(cursorBefore(rows) ?? feed.nextBefore)
      setHasMore(feed.hasMore || dropped > 0)
    } else if (dropped > 0) {
      // The live head pushed previously-paged older rows out of the cap.
      setCursor(cursorBefore(rows)); setHasMore(true); setTrimmed(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feed.seq, feed.key, feedOn, epoch])

  // "Load older events" — fetch the next page back via the server `before` cursor,
  // merge below the head, and advance the oldest boundary. Past MAX_ROWS the window
  // SLIDES (newest rows unload) and live merging pauses until "Jump to latest".
  const loadOlder = async (): Promise<void> => {
    if (loadingOlder || cursor == null) return
    setLoadingOlder(true)
    try {
      const r = effectiveMode === 'agent'
        ? await window.api.officeAgentEvents(officeSlug, slug, DEEP_LIMIT, cursor)
        : await window.api.officeEvents(officeSlug, DEEP_LIMIT, cursor)
      if (r && 'ok' in r) {
        loadedOlderRef.current = true
        const { rows, dropped } = mergeEvents(eventsRef.current, r.events.map(slimEvent), MAX_ROWS, 'oldest')
        commit(rows)
        if (dropped > 0) { browsingRef.current = true; setBrowsing(true) }
        setTrimmed(false)
        setCursor(r.nextBefore ?? cursorBefore(rows))
        setHasMore(r.hasMore)
        if (r.total) setTotal(r.total)
      }
    } catch { /* transient — the button stays, user can retry */ }
    finally { setLoadingOlder(false) }
  }

  const jumpToLatest = (): void => setEpoch((n) => n + 1)

  // Client-side SEARCH over the loaded rows (label + tool + text + agent name).
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return events
    return events.filter((e) =>
      e.text.toLowerCase().includes(q) ||
      // …and what the row actually shows, so a search for a command or a file finds it.
      (plain && eventText(e).toLowerCase().includes(q)) ||
      (e.tool ?? '').toLowerCase().includes(q) ||
      evtLabel(e.evt).toLowerCase().includes(q) ||
      (e.agentName ?? '').toLowerCase().includes(q)
    )
  }, [events, query, plain])

  // Newest-first: "follow newest" == stay pinned to the TOP. Only snap up when the
  // reader is already near the top, so a poll can't yank scrollback mid-read.
  const onScroll = (): void => { const el = bodyRef.current; if (el) atTopRef.current = el.scrollTop < 40 }
  useEffect(() => { if (atTopRef.current && bodyRef.current) bodyRef.current.scrollTop = 0 }, [filtered.length && filtered[0]?.id])

  const seg = (m: Mode, label: string, disabled: boolean): React.JSX.Element => (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={mode === m}
      onClick={() => setMode(m)}
      style={{
        flex: 1, padding: '4px 8px', border: 'none', cursor: disabled ? 'default' : 'pointer',
        fontSize: 'var(--fs-tiny)', fontWeight: 700, borderRadius: 'var(--r-input)',
        color: mode === m ? 'var(--tx-hi)' : 'var(--tx-4)',
        background: mode === m ? 'var(--bg-panel)' : 'transparent',
        boxShadow: mode === m ? '0 1px 2px rgba(0,0,0,.12)' : 'none',
        opacity: disabled ? 0.45 : 1
      }}
    >
      {label}
    </button>
  )

  return (
    <div
      aria-label="Office events"
      className="ev-panel"
      style={{
        ...(embedded
          ? { width: '100%', flex: 1 }
          : { width, flex: 'none', borderLeft: '1px solid var(--bd-2)' }),
        display: 'flex', flexDirection: 'column', minHeight: 0,
        background: 'var(--bg-panel)'
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '11px 14px 8px', borderBottom: '1px solid var(--bd-2)', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
          <Icon name="bolt" size={12} />
          <div style={{ flex: 1, fontSize: 'var(--fs-panel-title)', fontWeight: 700, color: 'var(--tx-hi)' }}>
            Events{total ? <span style={{ marginLeft: 6, fontWeight: 600, color: 'var(--tx-dim)', fontSize: 'var(--fs-tiny)' }}>{total.toLocaleString()}</span> : null}
          </div>
          {stale && loaded && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 'var(--fs-tiny)', color: 'var(--tx-4)' }}>
              <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--tx-dim)' }} />reconnecting…
            </span>
          )}
        </div>
        {/* 2-segment view toggle: All events (whole office) vs Agent events (focused).
            Hidden when the panel is locked to one agent (per-agent modal). */}
        {!lockAgent && (
          <div style={{ display: 'flex', gap: 2, width: '100%', padding: 2, borderRadius: 'var(--r-input)', background: 'var(--bg-input)' }}>
            {seg('all', 'All events', false)}
            {seg('agent', 'Agent events', !slug)}
          </div>
        )}
        {/* SEARCH over the loaded rows. */}
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search events…"
          aria-label="Search events"
          style={{
            width: '100%', background: 'var(--bg-input)', border: '1px solid var(--bd-1)',
            borderRadius: 'var(--r-input)', color: 'var(--tx-1)', fontFamily: 'var(--font-sans)',
            fontSize: 'var(--fs-meta)', padding: '5px 9px', outline: 'none'
          }}
        />
      </div>
      <div
        ref={bodyRef}
        onScroll={onScroll}
        style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', overflowWrap: 'anywhere', padding: '6px 0' }}
      >
        {!officeSlug ? (
          <div style={{ padding: '18px 14px', color: 'var(--tx-4)', fontSize: 'var(--fs-meta)' }}>No office open.</div>
        ) : !loaded ? (
          <div style={{ padding: '18px 14px', color: 'var(--tx-4)', fontSize: 'var(--fs-meta)' }}>Loading events…</div>
        ) : filtered.length === 0 ? (
          <div style={{ padding: '18px 14px', color: 'var(--tx-4)', fontSize: 'var(--fs-meta)' }}>
            {query.trim() ? 'No events match your search.' : 'No events yet.'}
          </div>
        ) : (
          <>
            {browsing && (
              <div style={noticeStyle}>
                Browsing older history · live updates paused
                <button type="button" style={linkBtn} onClick={jumpToLatest}>Jump to latest</button>
              </div>
            )}
            {filtered.map((e) => (
              <EventItem key={e.id} e={e} isOpen={expanded.has(e.id)} showAgent={effectiveMode === 'all'} now={now} plain={plain} onToggle={toggleExpanded} />
            ))}
            {trimmed && !query.trim() && (
              <div style={noticeStyle}>
                Showing the latest {events.length.toLocaleString()} events — older ones were unloaded to keep the app fast.
              </div>
            )}
            {/* PAGING — walk the full history back. Hidden once the server reports no
                older events. Disabled/labeled while a page is in flight. */}
            {hasMore && !query.trim() && (
              <div style={{ padding: '8px 14px 4px', textAlign: 'center' }}>
                <button
                  type="button"
                  onClick={() => void loadOlder()}
                  disabled={loadingOlder || cursor == null}
                  style={{
                    background: 'transparent', border: '1px solid var(--bd-1)', borderRadius: 'var(--r-input)',
                    color: 'var(--accent)', fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-desc)',
                    fontWeight: 600, padding: '5px 12px', cursor: loadingOlder ? 'default' : 'pointer'
                  }}
                >
                  {loadingOlder ? 'Loading…' : 'Load older events'}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
