import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { ContextMenu, type ContextMenuEntry } from './ContextMenu'
import { IconButton, type IconButtonProps } from './IconButton'
import { placeMenu, anchorMoved, anchorOutOfView, type AnchorRect } from '../lib/menuPlacement'
import { isShown, LAYER_CHANGE_EVENT } from '../lib/visibility'
import {
  armMenu,
  closeMenuFor,
  dismissMenus,
  menuAction,
  menuBlur,
  menuEscape,
  menuIsOpen,
  menuState,
  subscribeMenu,
  outsideMenu,
  toggleMenu
} from '../lib/menuSession'

/**
 * FloatingMenu — a ContextMenu portalled to <body> and placed with fixed
 * coordinates next to its trigger, so no `overflow: hidden/auto` card, grid or
 * table can clip it. It opens below the trigger, flips above near the bottom of
 * the window, shifts left near the right edge, and scrolls when neither side has
 * room (lib/menuPlacement).
 *
 * It follows its trigger on a frame loop, so a card that moves on the same turn
 * the menu opens does not leave the menu at the old spot (or at -9999) until a
 * later poll. It closes when the trigger unmounts, is replaced, or is no longer
 * shown (the card re-rendered away, or the view was hidden).
 *
 * Outside clicks are ignored until the opening gesture has finished
 * (`menuSession` arms on the next turn). That is what stopped the first click
 * from opening and immediately closing: a document mousedown listener, added
 * while React flushed the open, was seeing the rest of the same click. A window
 * `blur` fired by focusing the first item (or by the window taking focus after
 * a modal) is ignored while focus is still inside the document.
 *
 * Clicks, key presses and mouse-downs inside are stopped so they never reach the
 * row / card the trigger lives in (React bubbles events through portals).
 */
export interface FloatingMenuProps {
  /** Stable id of this menu in the one-open-menu session. */
  menuId: string
  /** The element the menu is placed against (usually the trigger button). */
  anchorRef: React.RefObject<HTMLElement | null>
  items: ContextMenuEntry[]
  header?: string
  /** Close request. `restoreFocus` is true when focus should go back to the trigger. */
  onClose: (restoreFocus: boolean) => void
  /** Line up with the trigger's right edge ('end', default) or left edge. */
  align?: 'start' | 'end'
  minWidth?: number
  /** Accessible name for the menu. */
  label?: string
}

const stop = (e: React.SyntheticEvent): void => e.stopPropagation()

/** True when a scrolling / clipping ancestor no longer shows any of the trigger.
 *  Rect-based (not a hit-test), so an overlay above the trigger does not count. */
function clippedAway(anchor: HTMLElement, r: DOMRect): boolean {
  for (let el = anchor.parentElement; el && el !== document.body; el = el.parentElement) {
    const cs = getComputedStyle(el)
    if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue
    const c = el.getBoundingClientRect()
    if (r.bottom <= c.top || r.top >= c.bottom || r.right <= c.left || r.left >= c.right) return true
  }
  return false
}

export function FloatingMenu({ menuId, anchorRef, items, header, onClose, align = 'end', minWidth = 200, label }: FloatingMenuProps): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = React.useState<{ top: number; left: number; maxHeight: number } | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  // The opening click can land on an item once the menu is under the cursor.
  // Ignore item activation until that gesture's click has been dispatched.
  const armedRef = useRef(false)

  const lastAnchor = useRef<AnchorRect | null>(null)
  const anchorNode = useRef<HTMLElement | null>(null)
  const place = useCallback((): void => {
    const a = anchorRef.current?.getBoundingClientRect()
    const el = menuRef.current
    if (!a || !el || (a.width === 0 && a.height === 0)) return
    lastAnchor.current = { top: a.top, left: a.left, right: a.right, bottom: a.bottom }
    const p = placeMenu({
      anchor: a,
      menuW: el.offsetWidth,
      menuH: el.scrollHeight,
      viewW: window.innerWidth,
      viewH: window.innerHeight,
      align
    })
    setPos((prev) => (prev && prev.top === p.top && prev.left === p.left && prev.maxHeight === p.maxHeight ? prev : { top: p.top, left: p.left, maxHeight: p.maxHeight }))
  }, [anchorRef, align])
  useLayoutEffect(() => { place() })

  // Follow the trigger every frame while open. Close when the card re-renders
  // the button away (a different node), unmounts it, or hides it with the view.
  useEffect(() => {
    let raf = 0
    let frames = 0
    const tick = (): void => {
      raf = requestAnimationFrame(tick)
      frames += 1
      const anchor = anchorRef.current
      if (!anchor || !anchor.isConnected) { closeRef.current(false); return }
      if (!anchorNode.current) anchorNode.current = anchor
      else if (anchor !== anchorNode.current) { closeRef.current(false); return }
      // The first frames can report "not shown" before layout. After that, a
      // hidden view (route change, display:none card) dismisses the menu.
      if (frames > 2 && !isShown(anchor)) { closeRef.current(false); return }
      const r = anchor.getBoundingClientRect()
      // Scrolled out of the window, or out of the card list / panel that clips it:
      // the menu must not float on over other UI with its trigger out of sight.
      // Only re-checked when the trigger moved (a scroll moves it), not every frame.
      if (!anchorMoved(lastAnchor.current, r)) return
      if (anchorOutOfView(r, window.innerWidth, window.innerHeight) || clippedAway(anchor, r)) { closeRef.current(false); return }
      place()
    }
    raf = requestAnimationFrame(tick)
    const onResize = (): void => place()
    window.addEventListener('resize', onResize)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', onResize)
    }
  }, [anchorRef, place])

  // Arm outside-dismiss and move focus only after the opening click is over,
  // so that click cannot activate an item or count as an outside click.
  const placed = !!pos
  useEffect(() => {
    const t = window.setTimeout(() => {
      armedRef.current = true
      armMenu(menuId)
      if (placed) menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true })
    }, 0)
    return () => window.clearTimeout(t)
  }, [menuId, placed])

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node | null
      if (t && (menuRef.current?.contains(t) || anchorRef.current?.contains(t))) return
      outsideMenu(e.timeStamp)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (menuState().openId !== menuId) return
      if (e.key === 'Escape' || e.key === 'Tab') {
        e.preventDefault()
        e.stopPropagation()
        closeRef.current(true)
      }
    }
    // A real window blur leaves document.hasFocus() false on the next turn. The
    // blur fired by focusing a menu item (or by the window taking focus after a
    // modal) still has focus inside the document — that one must not close us.
    const openedAt = Date.now()
    const onBlur = (): void => {
      window.setTimeout(() => {
        if (Date.now() - openedAt < 400) return
        if (typeof document !== 'undefined' && document.hasFocus()) return
        menuBlur()
      }, 0)
    }
    const onRoute = (): void => { dismissMenus() }
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onBlur)
    window.addEventListener(LAYER_CHANGE_EVENT, onRoute)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener(LAYER_CHANGE_EVENT, onRoute)
    }
  }, [anchorRef, menuId])

  return createPortal(
    <div
      ref={menuRef}
      onClick={stop}
      onMouseDown={stop}
      onPointerDown={stop}
      onKeyDown={stop}
      onDoubleClick={stop}
      onClickCapture={(e) => {
        if (armedRef.current) return
        e.preventDefault()
        e.stopPropagation()
      }}
      style={{ position: 'fixed', zIndex: 1600, top: pos?.top ?? -9999, left: pos?.left ?? -9999, visibility: pos ? 'visible' : 'hidden' }}
    >
      <ContextMenu
        items={items}
        header={header}
        aria-label={label}
        backdrop={false}
        nowrap
        onClose={() => closeRef.current(true)}
        style={{ minWidth, maxHeight: pos?.maxHeight, overflowY: 'auto', boxSizing: 'border-box' }}
      />
    </div>,
    document.body
  )
}

/**
 * MenuButton — an IconButton (⋯ by default) that opens a FloatingMenu. Owns the
 * open state via the shared menu session (only one menu open), `aria-haspopup` /
 * `aria-expanded`, ArrowDown-to-open and focus return. Opens on pointerdown so
 * the first click registers even when a following click is swallowed, and ignores
 * the click of that same gesture so it cannot immediately toggle shut.
 *
 * `closeToken` changes when the card's lifecycle changes (running, stopping).
 * The menu closes — a Stop that re-renders the card must not leave it on screen.
 */
export interface MenuButtonProps extends Omit<IconButtonProps, 'onClick' | 'active'> {
  items: ContextMenuEntry[] | (() => ContextMenuEntry[])
  header?: string
  align?: 'start' | 'end'
  minWidth?: number
  anchorRef?: React.MutableRefObject<HTMLElement | null>
  /** Borderless at rest (matches neighbouring ghost icons); filled while open. */
  quiet?: boolean
  /** When this changes, an open menu closes (the card re-rendered its actions). */
  closeToken?: string | number
}

export function MenuButton({ items, header, align, minWidth, anchorRef, quiet = false, label, icon = 'more', onKeyDown, style, closeToken, ...rest }: MenuButtonProps): React.JSX.Element {
  const menuId = useId()
  const open = useSyncExternalStore(subscribeMenu, () => menuIsOpen(menuId), () => false)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const setRef = useCallback((el: HTMLButtonElement | null) => {
    btnRef.current = el
    if (anchorRef) anchorRef.current = el
  }, [anchorRef])
  const gestureRef = useRef(0)
  const close = useCallback((restoreFocus: boolean) => {
    if (menuIsOpen(menuId)) menuAction()
    if (restoreFocus) btnRef.current?.focus({ preventScroll: true })
  }, [menuId])
  // Card unmount — drop a menu that was anchored to this button.
  useEffect(() => () => { if (menuIsOpen(menuId)) closeMenuFor(menuId, 'unmount') }, [menuId])
  // Card re-rendered its actions (Stop, connect, failure). Close the leftover.
  const tokenRef = useRef(closeToken)
  useEffect(() => {
    if (Object.is(tokenRef.current, closeToken)) return
    tokenRef.current = closeToken
    if (menuIsOpen(menuId)) closeMenuFor(menuId, 'anchor')
  }, [closeToken, menuId])
  const list = open ? (typeof items === 'function' ? items() : items) : []
  const toggle = (gesture: number): void => {
    gestureRef.current = gesture
    toggleMenu(menuId, gesture)
  }
  return (
    <>
      <IconButton
        ref={setRef}
        label={label}
        icon={icon}
        active={open}
        {...rest}
        aria-pressed={undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        style={quiet && !open ? { background: 'transparent', borderColor: 'transparent', ...style } : style}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.stopPropagation()
          gestureRef.current = e.timeStamp
          toggle(e.timeStamp)
        }}
        onClick={(e) => {
          e.stopPropagation()
          e.preventDefault()
          // The pointerdown of this click already toggled. A second toggle here
          // is what made the menu flash open and shut on one click.
          // A pointer click (detail > 0) whose pointerdown already toggled is
          // consumed once, however long the press. A keyboard click (detail 0)
          // always toggles, even right after a mouse open/close.
          if (e.detail > 0 && gestureRef.current !== 0) { gestureRef.current = 0; return }
          toggleMenu(menuId, e.timeStamp)
        }}
        onKeyDown={(e) => {
          onKeyDown?.(e)
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault()
            e.stopPropagation()
            toggleMenu(menuId, e.timeStamp)
          }
          if (e.key === 'Escape' && open) {
            e.preventDefault()
            e.stopPropagation()
            menuEscape()
            btnRef.current?.focus({ preventScroll: true })
          }
        }}
      />
      {open && list.length > 0 && (
        <FloatingMenu menuId={menuId} anchorRef={btnRef} items={list} header={header} align={align} minWidth={minWidth} label={label} onClose={close} />
      )}
    </>
  )
}

export default FloatingMenu
