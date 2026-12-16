import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ContextMenu, type ContextMenuEntry } from './ContextMenu'
import { IconButton, type IconButtonProps } from './IconButton'
import { placeMenu } from '../lib/menuPlacement'

/**
 * FloatingMenu — a ContextMenu portalled to <body> and placed with fixed
 * coordinates next to its trigger, so no `overflow: hidden/auto` card, grid or
 * table can clip it. It opens below the trigger, flips above near the bottom of
 * the window, shifts left near the right edge, and scrolls when neither side has
 * room (lib/menuPlacement).
 *
 * Closes on an outside click, Escape, Tab, a scroll outside the menu, or a window
 * resize. Escape / Tab / choosing an item put focus back on the trigger; the
 * first item is focused on open and the arrow keys move between items.
 *
 * Clicks, key presses and mouse-downs inside are stopped so they never reach the
 * row / card the trigger lives in (React bubbles events through portals).
 */
export interface FloatingMenuProps {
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

export function FloatingMenu({ anchorRef, items, header, onClose, align = 'end', minWidth = 200, label }: FloatingMenuProps): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  // Measure, then place. Runs after every render so a header / item change that
  // alters the height re-flips; only a real move sets state (no render loop).
  useLayoutEffect(() => {
    const a = anchorRef.current?.getBoundingClientRect()
    const el = menuRef.current
    if (!a || !el) return
    const p = placeMenu({
      anchor: a,
      menuW: el.offsetWidth,
      menuH: el.scrollHeight,
      viewW: window.innerWidth,
      viewH: window.innerHeight,
      align
    })
    setPos((prev) => (prev && prev.top === p.top && prev.left === p.left && prev.maxHeight === p.maxHeight ? prev : { top: p.top, left: p.left, maxHeight: p.maxHeight }))
  })

  // Focus the first item once placed (not before: focusing an off-screen element
  // would scroll the page).
  const placed = !!pos
  useEffect(() => {
    if (!placed) return
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true })
  }, [placed])

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node
      if (menuRef.current?.contains(t) || anchorRef.current?.contains(t)) return
      closeRef.current(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        e.preventDefault()
        e.stopPropagation()
        closeRef.current(true)
      }
    }
    const onScroll = (e: Event): void => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return
      closeRef.current(false)
    }
    const onResize = (): void => closeRef.current(false)
    document.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    window.addEventListener('blur', onResize)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('blur', onResize)
    }
  }, [anchorRef])

  return createPortal(
    <div ref={menuRef} onClick={stop} onMouseDown={stop} onKeyDown={stop} onDoubleClick={stop} style={{ position: 'fixed', zIndex: 1500, top: pos?.top ?? -9999, left: pos?.left ?? -9999, visibility: pos ? 'visible' : 'hidden' }}>
      <ContextMenu
        items={items}
        header={header}
        aria-label={label}
        backdrop={false}
        onClose={() => closeRef.current(true)}
        style={{ minWidth, maxHeight: pos?.maxHeight, overflowY: 'auto', boxSizing: 'border-box' }}
      />
    </div>,
    document.body
  )
}

/**
 * MenuButton — an IconButton (⋯ by default) that opens a FloatingMenu. Owns the
 * open state, `aria-haspopup` / `aria-expanded`, ArrowDown-to-open and focus
 * return. `anchorRef` (optional) receives the trigger element, e.g. to anchor a
 * follow-up popover opened from one of the items.
 */
export interface MenuButtonProps extends Omit<IconButtonProps, 'onClick' | 'active'> {
  items: ContextMenuEntry[] | (() => ContextMenuEntry[])
  header?: string
  align?: 'start' | 'end'
  minWidth?: number
  anchorRef?: React.MutableRefObject<HTMLElement | null>
  /** Borderless at rest (matches neighbouring ghost icons); filled while open. */
  quiet?: boolean
}

export function MenuButton({ items, header, align, minWidth, anchorRef, quiet = false, label, icon = 'more', onKeyDown, style, ...rest }: MenuButtonProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const setRef = useCallback((el: HTMLButtonElement | null) => {
    btnRef.current = el
    if (anchorRef) anchorRef.current = el
  }, [anchorRef])
  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) btnRef.current?.focus({ preventScroll: true })
  }, [])
  const list = open ? (typeof items === 'function' ? items() : items) : []
  return (
    <>
      <IconButton
        ref={setRef}
        label={label}
        icon={icon}
        active={open}
        aria-pressed={undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        style={quiet && !open ? { background: 'transparent', borderColor: 'transparent', ...style } : style}
        onClick={(e) => {
          e.stopPropagation()
          setOpen((o) => !o)
        }}
        onKeyDown={(e) => {
          onKeyDown?.(e)
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault()
            e.stopPropagation()
            setOpen(true)
          }
        }}
        {...rest}
      />
      {open && list.length > 0 && (
        <FloatingMenu anchorRef={btnRef} items={list} header={header} align={align} minWidth={minWidth} label={label} onClose={close} />
      )}
    </>
  )
}

export default FloatingMenu
