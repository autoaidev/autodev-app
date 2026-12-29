/**
 * The Modern sidebar's width mode, as pure rules (unit-tested in
 * test/modernSidebar.test.mts).
 *
 * Two modes: the full sidebar, and a 56px rail of icons. The owner's rule for the
 * layout: side panels are never stacked above or below the content — on a tall,
 * narrow (portrait) window the sidebar stays beside the content, only narrower. So
 * the width decides the mode, never the height:
 *   • at RAIL_BELOW px and wider, the user's own choice (the toggle) is kept across
 *     launches; the default is the full sidebar;
 *   • narrower than that the sidebar starts as the rail, and the toggle opens it
 *     for as long as the window stays narrow (not saved: the next narrow window
 *     starts as a rail again).
 */
export const RAIL_BELOW = 900
export const COLLAPSED_KEY = 'autodev.modern.sideCollapsed'

export interface SideState {
  /** The saved choice for wide windows. */
  collapsed: boolean
  /** Opened with the toggle while the window is narrow (session only). */
  narrowOpen: boolean
}

export function isRail(width: number, s: SideState): boolean {
  return width < RAIL_BELOW ? !s.narrowOpen : s.collapsed
}

/** What the toggle does at this width. Only the wide-window choice is persisted. */
export function toggleSide(width: number, s: SideState): SideState {
  if (width < RAIL_BELOW) return { ...s, narrowOpen: !s.narrowOpen }
  return { ...s, collapsed: !s.collapsed }
}

/** Leaving the narrow range forgets a narrow-only open, so the next narrow start is a rail. */
export function onWidth(width: number, s: SideState): SideState {
  return width >= RAIL_BELOW && s.narrowOpen ? { ...s, narrowOpen: false } : s
}

type Store = Pick<Storage, 'getItem' | 'setItem'> | null | undefined

export function readCollapsed(store: Store): boolean {
  try { return store?.getItem(COLLAPSED_KEY) === '1' } catch { return false }
}

export function writeCollapsed(store: Store, collapsed: boolean): void {
  try { store?.setItem(COLLAPSED_KEY, collapsed ? '1' : '0') } catch { /* session only */ }
}
