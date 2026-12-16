/**
 * Where a floating menu / popover goes next to its trigger. Pure (no imports) so
 * the node tests load it directly.
 *
 * The menu opens below the trigger and flips above when it would run off the
 * bottom of the window. When neither side fits, it takes the roomier side and
 * scrolls (maxHeight). Horizontally it lines up with the trigger's right edge
 * ('end', the ⋯ default) or left edge ('start') and is shifted to stay inside the
 * window. Coordinates are viewport pixels, ready for `position: fixed`.
 */

export interface AnchorRect {
  top: number
  left: number
  right: number
  bottom: number
}

export interface PlaceMenuInput {
  anchor: AnchorRect
  /** Measured menu size. */
  menuW: number
  menuH: number
  /** Window size (innerWidth / innerHeight). */
  viewW: number
  viewH: number
  /** Space between trigger and menu (default 4). */
  gap?: number
  /** Minimum distance from the window edges (default 8). */
  margin?: number
  /** Which trigger edge the menu lines up with (default 'end' = right edges). */
  align?: 'start' | 'end'
}

export interface MenuPlacement {
  top: number
  left: number
  side: 'below' | 'above'
  /** Room on the chosen side; the menu scrolls if it is taller than this. */
  maxHeight: number
}

export function placeMenu(input: PlaceMenuInput): MenuPlacement {
  const gap = input.gap ?? 4
  const m = input.margin ?? 8
  const { anchor, menuW, menuH, viewW, viewH } = input

  // Horizontal: align, then shift back inside the window (left edge wins when the
  // menu is wider than the window).
  let left = input.align === 'start' ? anchor.left : anchor.right - menuW
  if (left + menuW > viewW - m) left = viewW - m - menuW
  if (left < m) left = m

  const below = Math.max(0, viewH - m - (anchor.bottom + gap))
  const above = Math.max(0, anchor.top - gap - m)

  if (menuH <= below) return { top: anchor.bottom + gap, left, side: 'below', maxHeight: below }
  if (menuH <= above) return { top: anchor.top - gap - menuH, left, side: 'above', maxHeight: above }
  // Fits neither way: use the roomier side and let the menu scroll.
  if (below >= above) return { top: anchor.bottom + gap, left, side: 'below', maxHeight: below }
  return { top: m, left, side: 'above', maxHeight: above }
}

/**
 * Next focus index for arrow-key navigation in a menu of `count` items, wrapping
 * at both ends. `current` -1 (nothing focused) starts at the first / last item.
 */
export function nextMenuIndex(current: number, count: number, key: 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'): number {
  if (count <= 0) return -1
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  if (current < 0) return key === 'ArrowDown' ? 0 : count - 1
  return key === 'ArrowDown' ? (current + 1) % count : (current - 1 + count) % count
}

/** True when the trigger has left the window (fully off any edge) — an open menu
 *  attached to it closes instead of floating next to nothing. */
export function anchorOutOfView(anchor: AnchorRect, viewW: number, viewH: number): boolean {
  return anchor.bottom <= 0 || anchor.top >= viewH || anchor.right <= 0 || anchor.left >= viewW
}

/** Whether two trigger rects differ by at least half a pixel (worth re-placing). */
export function anchorMoved(a: AnchorRect | null, b: AnchorRect): boolean {
  if (!a) return true
  return Math.abs(a.top - b.top) >= 0.5 || Math.abs(a.left - b.left) >= 0.5 || Math.abs(a.right - b.right) >= 0.5 || Math.abs(a.bottom - b.bottom) >= 0.5
}
