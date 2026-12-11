/**
 * services/officeEventsFeed.ts — ONE live poll per office events feed, shared by
 * every view that shows it (speed audit 2026-12-11, items 3 + 4).
 *
 * Before: the Events rail polled `officeEvents(slug, 200)` every 4 s and the Office
 * view polled `officeEvents(slug, 120)` every 5 s for the cards' latest-event line —
 * the same feed twice, the full page across IPC each time (~1.5 MB per 15 s), and
 * neither poll stopped when nobody was at the machine.
 *
 * Now a feed is keyed by (office slug, agent ref — '' = the whole office). While
 * at least one subscriber is ACTIVE it polls every POLL_MS through
 * `officeEventsFeed`, which returns only rows new since this feed's previous
 * response (main keeps the diff; see PixelOfficeClient.eventsFeed). Rows are
 * merged into a bounded, identity-preserving head (eventsMerge). The poll skips
 * while the window isn't active (isWindowActive: blurred, hidden, or the user is
 * away) and catches up immediately when it becomes active again.
 *
 * Snapshot identity changes only when something visible changed, so subscribers
 * re-render only on real news.
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { EventRow, HEAD_KEEP, mergeEvents, slimEvent } from '@renderer/components/office/eventsMerge'
import { isWindowActive, subscribeWindowActive } from './windowFocus'

export const FEED_POLL_MS = 4000
/** Page depth asked of the server (matches the pixel-office web activity view). */
export const FEED_LIMIT = 200

export interface FeedSnapshot {
  /** Feed identity (`<officeSlug>|<agentRef>`) — '' when no feed. */
  key: string
  /** Newest-first live head, bounded to HEAD_KEEP. */
  rows: EventRow[]
  total: number
  nextBefore: number | null
  hasMore: boolean
  /** The last poll failed (rows are kept). */
  stale: boolean
  /** At least one poll has finished (ok or not). */
  loaded: boolean
  /** Bumped on every snapshot change — an effect dependency for consumers. */
  seq: number
}

type FeedResponse =
  | { ok: true; events: EventRow[]; nextBefore: number | null; hasMore: boolean; total: number; token: string; delta: boolean }
  | { error: string }

type Api = { officeEventsFeed: (slug: string, agentRef: string, limit?: number, token?: string | null) => Promise<FeedResponse> }
const api = (): Api => (window as unknown as { api: Api }).api

interface Feed {
  slug: string
  agentRef: string
  snap: FeedSnapshot
  token: string | null
  activeSubs: number
  timer: ReturnType<typeof setTimeout> | null
  inflight: boolean
  listeners: Set<() => void>
}

const EMPTY: FeedSnapshot = { key: '', rows: [], total: 0, nextBefore: null, hasMore: false, stale: false, loaded: false, seq: 0 }
const feeds = new Map<string, Feed>()
const MAX_IDLE_FEEDS = 8

const feedKey = (slug: string, agentRef: string): string => `${slug.toLowerCase()}|${agentRef.toLowerCase()}`

function getFeed(slug: string, agentRef: string): Feed {
  const key = feedKey(slug, agentRef)
  let f = feeds.get(key)
  if (!f) {
    f = { slug, agentRef, snap: { ...EMPTY, key }, token: null, activeSubs: 0, timer: null, inflight: false, listeners: new Set() }
    feeds.set(key, f)
    // Bound memory: forget the oldest feeds nobody is watching.
    if (feeds.size > MAX_IDLE_FEEDS) {
      for (const [k, other] of feeds) {
        if (feeds.size <= MAX_IDLE_FEEDS) break
        if (other !== f && other.activeSubs === 0 && other.listeners.size === 0) feeds.delete(k)
      }
    }
  }
  return f
}

function publish(f: Feed, patch: Partial<FeedSnapshot>): void {
  const cur = f.snap
  const next = { ...cur, ...patch }
  if (
    next.rows === cur.rows && next.total === cur.total && next.nextBefore === cur.nextBefore &&
    next.hasMore === cur.hasMore && next.stale === cur.stale && next.loaded === cur.loaded
  ) return
  f.snap = { ...next, seq: cur.seq + 1 }
  f.listeners.forEach((cb) => cb())
}

/** Arm the next poll — only while someone watches AND the window is active. While
 *  inactive the timer is left CLEARED (it used to keep re-arming every 4 s just to
 *  skip); the window-active listener below kicks a catch-up tick on return. */
function schedule(f: Feed, ms = FEED_POLL_MS): void {
  if (f.timer) clearTimeout(f.timer)
  f.timer = f.activeSubs > 0 && isWindowActive() ? setTimeout(() => void tick(f), ms) : null
}

async function tick(f: Feed): Promise<void> {
  f.timer = null
  if (f.activeSubs === 0) return
  // Nobody looking (blurred / hidden / away): don't fetch, don't re-arm.
  if (!isWindowActive()) return
  if (f.inflight) { schedule(f); return }
  f.inflight = true
  try {
    const r = await api().officeEventsFeed(f.slug, f.agentRef, FEED_LIMIT, f.token)
    if (r && 'ok' in r) {
      f.token = r.token
      const incoming = r.events.map(slimEvent)
      const { rows } = mergeEvents(f.snap.rows, incoming, HEAD_KEEP, 'newest')
      publish(f, { rows, total: r.total, nextBefore: r.nextBefore, hasMore: r.hasMore, stale: false, loaded: true })
    } else {
      f.token = null
      publish(f, { stale: true, loaded: true })
    }
  } catch {
    f.token = null
    publish(f, { stale: true, loaded: true })
  } finally {
    f.inflight = false
    schedule(f)
  }
}

/** Poll now (cancelling the pending timer so there is only ever one loop). */
function kick(f: Feed): void {
  if (f.inflight) return
  if (f.timer) { clearTimeout(f.timer); f.timer = null }
  void tick(f)
}

function retain(f: Feed): void {
  f.activeSubs++
  if (f.activeSubs === 1) kick(f) // immediate refresh on (re)activation
}

function release(f: Feed): void {
  f.activeSubs = Math.max(0, f.activeSubs - 1)
  if (f.activeSubs === 0 && f.timer) { clearTimeout(f.timer); f.timer = null }
}

// Catch up every active feed as soon as the window is active again.
subscribeWindowActive(() => {
  const on = isWindowActive()
  for (const f of feeds.values()) {
    if (on && f.activeSubs > 0) kick(f)
    else if (!on && f.timer) { clearTimeout(f.timer); f.timer = null }
  }
})

/**
 * useOfficeEventsFeed(officeSlug, agentRef, active) → FeedSnapshot
 * `agentRef` '' = the whole office. Polls only while `active` (and the window is
 * active); an inactive subscriber still reads the last snapshot. Empty slug → EMPTY.
 */
export function useOfficeEventsFeed(officeSlug: string, agentRef: string, active: boolean): FeedSnapshot {
  const f = officeSlug ? getFeed(officeSlug, agentRef) : null
  const subscribe = useCallback((cb: () => void) => {
    if (!f) return () => {}
    f.listeners.add(cb)
    return () => { f.listeners.delete(cb) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [f])
  const snap = useSyncExternalStore(subscribe, () => (f ? f.snap : EMPTY))
  useEffect(() => {
    if (!f || !active) return
    retain(f)
    return () => release(f)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [f, active])
  return snap
}

