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
}

let state: State = { el: null, query: '', activeNav: '', filled: false }
const subs = new Set<() => void>()
const newOfficeSubs = new Set<() => void>()

function set(patch: Partial<State>): void {
  const next = { ...state, ...patch }
  if (next.el === state.el && next.query === state.query && next.activeNav === state.activeNav && next.filled === state.filled) return
  state = next
  subs.forEach((f) => f())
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

/** { el, query, activeNav, filled } — re-renders when any of them changes. */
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
