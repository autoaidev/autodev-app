/**
 * services/hostedOffice.ts — the renderer half of "hosted offices".
 *
 * When this app hosts an office (⚡ Spawn office / Connect-all), main reconciles it
 * on every presence poll: a character the team leader adds is prepared + started,
 * one it removes is stopped (folder kept). Main broadcasts `office:hosted`; this
 * module (module-level, so it works whichever view is mounted) mirrors the manual
 * spawn's renderer wiring — open the new loops' read-only log panes, close a
 * removed loop's pane — and keeps a one-line note per office for OfficeView.
 */
import { useSyncExternalStore } from 'react'
import * as termRegistry from './termRegistry'

export interface HostedNote { text: string; tone: 'ok' | 'warn'; at: number }

/** How long a note stays on screen. */
const NOTE_TTL_MS = 90_000

let notes: Readonly<Record<string, HostedNote>> = {}
const listeners = new Set<() => void>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()

function emit(): void { listeners.forEach((cb) => cb()) }

/** A one-line note under the office's header; gone after a while. */
export function setNote(slug: string, text: string, tone: 'ok' | 'warn'): void {
  notes = { ...notes, [slug]: { text, tone, at: Date.now() } }
  const old = timers.get(slug)
  if (old) clearTimeout(old)
  timers.set(slug, setTimeout(() => {
    timers.delete(slug)
    if (!notes[slug]) return
    const next = { ...notes }
    delete next[slug]
    notes = next
    emit()
  }, NOTE_TTL_MS))
  emit()
}

/** "Ada", "Ada and Bob", "Ada, Bob and 2 more". */
function names(list: string[]): string {
  if (list.length <= 1) return list[0] ?? 'A character'
  if (list.length === 2) return `${list[0]} and ${list[1]}`
  return `${list[0]}, ${list[1]} and ${list.length - 2} more`
}

/** Characters the reconcile auto-started, until the fleet shows their loop (agentId → when). */
const autoStarted = new Map<string, number>()
const AUTO_STARTING_MS = 60_000

/** True for a moment after the reconcile auto-started this character, so "Spawn N
 *  more" doesn't offer it before its loop shows up in the fleet. */
export function isAutoStarting(agentId: string, now = Date.now()): boolean {
  const at = autoStarted.get(String(agentId))
  if (at == null) return false
  if (now - at < AUTO_STARTING_MS) return true
  autoStarted.delete(String(agentId))
  return false
}

let started = false
/** Subscribe to main's `office:hosted` events once (idempotent). */
export function ensureHostedOfficeListener(): void {
  if (started) return
  const api = (window as unknown as { api?: Window['api'] }).api
  if (!api?.onOfficeHosted) return
  started = true
  api.onOfficeHosted((ev) => {
    if (ev.kind === 'started') {
      const now = Date.now()
      for (const a of ev.agents) autoStarted.set(String(a.agentId), now)
      // Same as a manual spawn's success wiring, but without stealing focus from a
      // pane the user may be reading.
      termRegistry.openLogs(ev.officeSlug, ev.officeName, ev.agents, { focus: false })
      setNote(ev.officeSlug, `Auto-started ${names(ev.agents.map((a) => a.name))} — just added to the office.`, 'ok')
    } else if (ev.kind === 'removed') {
      const closed = termRegistry.closeLogsForPaths(ev.agents.map((a) => a.path))
      // Prefer the name the pane showed ("Ada · Acme" → "Ada").
      const label = (path: string, fallback: string): string =>
        closed.find((t) => t.path === path)?.name.split(' · ')[0] || fallback
      const who = ev.agents.map((a) => label(a.path, a.name))
      setNote(ev.officeSlug, `${names(who)} ${who.length === 1 ? 'was' : 'were'} removed from the office — stopped here, folder kept.`, 'ok')
    } else if (ev.kind === 'failed') {
      setNote(ev.officeSlug, `Couldn't auto-start ${ev.name}: ${ev.error}`, 'warn')
    }
  })
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}
const snapshot = (): Readonly<Record<string, HostedNote>> => notes

/** The latest hosted-office note per office slug (empty when nothing happened recently). */
export function useHostedNotes(): Readonly<Record<string, HostedNote>> {
  return useSyncExternalStore(subscribe, snapshot)
}
