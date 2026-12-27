/**
 * Which overflow menu is open, and the rules for dismissing it.
 *
 * One menu at a time. It opens on the pointer-down that starts a click and must
 * NOT close on that same gesture: the outside-click listener is "armed" only
 * after the opening gesture has finished (a later turn), so a document-level
 * mousedown/click handler cannot see the opening event and immediately dismiss
 * it. Later outside clicks, Escape, choosing an action, window blur, the trigger
 * unmounting or being replaced, and a route/view change all close it.
 *
 * Pure apart from the tiny store at the bottom — node tests load `reduceMenu`
 * directly. The store is what MenuButton subscribes to.
 */

export interface MenuState {
  openId: string | null
  /** timeStamp of the gesture that opened the menu. */
  gesture: number
  /** False until the opening click has finished. Outside dismissals are ignored. */
  armed: boolean
}

export const CLOSED_MENU: MenuState = { openId: null, gesture: 0, armed: false }

export type MenuSignal =
  | { type: 'toggle'; id: string; gesture: number }
  | { type: 'arm' }
  | { type: 'outside'; gesture: number }
  | { type: 'escape' }
  | { type: 'action' }
  | { type: 'blur' }
  | { type: 'unmount'; id: string }
  | { type: 'anchor'; id: string }
  | { type: 'route' }

function closed(): MenuState {
  return CLOSED_MENU
}

export function reduceMenu(state: MenuState, signal: MenuSignal): MenuState {
  switch (signal.type) {
    case 'toggle':
      // The same trigger again closes; a different one replaces it (only one open).
      if (state.openId === signal.id) return closed()
      return { openId: signal.id, gesture: signal.gesture, armed: false }
    case 'arm':
      if (!state.openId || state.armed) return state
      return { ...state, armed: true }
    case 'outside':
      // Not yet past the opening gesture, or this IS the opening gesture.
      if (!state.openId || !state.armed) return state
      if (signal.gesture === state.gesture) return state
      return closed()
    case 'escape':
    case 'action':
    case 'route':
      return state.openId ? closed() : state
    case 'blur':
      // Focusing the first item on open blurs the trigger. Ignore that until armed
      // so the menu is not closed by its own initial focus move.
      if (!state.openId || !state.armed) return state
      return closed()
    case 'unmount':
    case 'anchor':
      return state.openId === signal.id ? closed() : state
    default:
      return state
  }
}

type Listener = () => void

let state: MenuState = CLOSED_MENU
const listeners = new Set<Listener>()

function emit(): void {
  for (const l of listeners) l()
}

function commit(next: MenuState): void {
  if (next.openId === state.openId && next.gesture === state.gesture && next.armed === state.armed) return
  state = next
  emit()
}

export function menuState(): MenuState {
  return state
}

export function subscribeMenu(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function menuIsOpen(id: string): boolean {
  return state.openId === id
}

/**
 * The click that follows the pointerdown which already toggled. Acting on it
 * would open the menu and shut it in the same gesture. A keyboard click has
 * no preceding pointerdown (`openedGesture` stays 0) and still toggles.
 */
export function openingClick(openedGesture: number, clickGesture: number): boolean {
  return openedGesture !== 0 && Math.abs(clickGesture - openedGesture) < 1000
}

export function toggleMenu(id: string, gesture: number): void {
  commit(reduceMenu(state, { type: 'toggle', id, gesture }))
}

export function armMenu(id: string): void {
  if (state.openId !== id) return
  commit(reduceMenu(state, { type: 'arm' }))
}

export function outsideMenu(gesture: number): void {
  commit(reduceMenu(state, { type: 'outside', gesture }))
}

export function menuEscape(): void {
  commit(reduceMenu(state, { type: 'escape' }))
}

export function menuAction(): void {
  commit(reduceMenu(state, { type: 'action' }))
}

export function menuBlur(): void {
  commit(reduceMenu(state, { type: 'blur' }))
}

/** Route / view change, or an explicit "close every menu" (Stop, navigation). */
export function dismissMenus(): void {
  commit(reduceMenu(state, { type: 'route' }))
}

export function closeMenuFor(id: string, why: 'unmount' | 'anchor'): void {
  commit(reduceMenu(state, { type: why, id }))
}

/** Tests only — drop the open menu and tell subscribers. */
export function resetMenuSession(): void {
  if (state.openId === null && !state.armed && state.gesture === 0) return
  state = CLOSED_MENU
  emit()
}
