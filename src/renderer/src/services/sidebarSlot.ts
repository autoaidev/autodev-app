import { useSyncExternalStore } from 'react'

/**
 * sidebarSlot — the seam between the Modern skin's app sidebar and the Office view.
 *
 * In Modern the sidebar IS the office navigator: offices as sections, their
 * characters as rows. All of that data, and every action on it (spawn, stop, select,
 * the per-office errors), already lives in OfficeView, which is always mounted. So
 * instead of copying that state out, the sidebar exposes an empty element here and
 * OfficeView renders its navigator INTO it through a React portal. One owner of the
 * data, no second copy of the logic.
 *
 * The sidebar also owns two things the navigator reads: the search text and which
 * top-level screen is showing (to decide which row is "current"). And it forwards
 * one request, "new office", whose form OfficeView owns.
 */
interface State {
  el: HTMLElement | null
  query: string
  activeNav: string
  /** The Office view's navigator is mounted in the slot right now. */
  filled: boolean
  /** The sidebar is the collapsed icon rail (components/modern/sidebarLayout). */
  rail: boolean
  /** The office character the navigator has open, for the status bar ('' = none). */
  subject: StatusSubject | null
  /** How many rows the navigator's NEEDS YOU block lists (-1 = no navigator). */
  needs: number
}

/** What the Modern status bar says about the conversation that is open. Only
 *  fields the office roster really carries; a missing one is not shown. */
export interface StatusSubject {
  name: string
  office: string
  provider?: string
  model?: string
}

let state: State = { el: null, query: '', activeNav: '', filled: false, rail: false, subject: null, needs: -1 }
const subs = new Set<() => void>()
const newOfficeSubs = new Set<() => void>()

function set(patch: Partial<State>): void {
  const next = { ...state, ...patch }
  if (
    next.el === state.el && next.query === state.query && next.activeNav === state.activeNav &&
    next.filled === state.filled && next.rail === state.rail && next.needs === state.needs &&
    sameSubject(next.subject, state.subject)
  ) return
  state = next
  subs.forEach((f) => f())
}

function sameSubject(a: StatusSubject | null, b: StatusSubject | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.name === b.name && a.office === b.office && a.provider === b.provider && a.model === b.model
}

const subscribe = (cb: () => void): (() => void) => {
  subs.add(cb)
  return () => {
    subs.delete(cb)
  }
}

export const setSidebarSlot = (el: HTMLElement | null): void => set({ el })
export const setSidebarQuery = (query: string): void => set({ query })
export const setSidebarNav = (activeNav: string): void => set({ activeNav })
/** Set by the navigator on mount / unmount. While false the sidebar shows its own
 *  plain list of local agents, so an Office-view crash never leaves it empty. */
export const setSidebarFilled = (filled: boolean): void => set({ filled })
export const setSidebarRail = (rail: boolean): void => set({ rail })
export const setSidebarSubject = (subject: StatusSubject | null): void => set({ subject })

/** The navigator's NEEDS YOU count, and how to open the first of them (the status
 *  bar's "N need you" says the same number and does the same thing). */
let needsOpener: (() => void) | null = null
export function setSidebarNeeds(count: number, open: (() => void) | null): void {
  needsOpener = open
  set({ needs: count })
}
export function openFirstNeeds(): boolean {
  if (!needsOpener) return false
  needsOpener()
  return true
}

/** { el, query, activeNav, filled, rail, subject, needs } — re-renders when any of them changes. */
export function useSidebar(): State {
  return useSyncExternalStore(subscribe, () => state)
}

/** Ask the Office view to open its "New office" form. */
export function requestNewOffice(): void {
  newOfficeSubs.forEach((f) => f())
}

export function onNewOfficeRequest(cb: () => void): () => void {
  newOfficeSubs.add(cb)
  return () => {
    newOfficeSubs.delete(cb)
  }
}

/**
 * A Settings section the sidebar asked for ("MCP servers"). Settings is mounted on
 * its first visit, so the request is kept until Settings takes it.
 */
let pendingSection = ''
const sectionSubs = new Set<() => void>()
export function requestSettingsSection(id: string): void {
  pendingSection = id
  sectionSubs.forEach((f) => f())
}
/** Take (and clear) the pending section; '' = none. */
export function takeSettingsSection(): string {
  const id = pendingSection
  pendingSection = ''
  return id
}
export function onSettingsSectionRequest(cb: () => void): () => void {
  sectionSubs.add(cb)
  return () => {
    sectionSubs.delete(cb)
  }
}
