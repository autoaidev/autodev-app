import React, { useCallback, useEffect, useRef, useState } from 'react'

/**
 * A size (px) that survives restarts via localStorage, clamped to [min, max].
 * Storage can be unavailable (sandbox / private profile) — then it's per-session.
 */
export function usePersistedSize(key: string, initial: number, min: number, max: number): [number, (n: number) => void] {
  const clamp = useCallback((n: number) => Math.round(Math.min(max, Math.max(min, n))), [min, max])
  const [size, setSize] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem(key))
      return v > 0 ? clamp(v) : initial
    } catch { return initial }
  })
  const set = useCallback((n: number) => {
    const next = clamp(n)
    setSize(next)
    try { localStorage.setItem(key, String(next)) } catch { /* ignore */ }
  }, [key, clamp])
  return [size, set]
}

export interface SplitterProps {
  /** 'col' = a vertical bar that resizes widths; 'row' = a horizontal bar that resizes heights. */
  direction: 'col' | 'row'
  /** Size of the panel being resized when the drag starts (read lazily so it can be measured). */
  getSize: () => number
  onResize: (size: number) => void
  /** +1 when dragging right/down GROWS the panel, -1 when it shrinks it (panel sits after the bar). */
  sign?: 1 | -1
  /** Double-click restores this size. */
  defaultSize?: number
  label: string
}

/**
 * Drag handle between two panels. 6px hit area over a 1px hairline that lights up
 * on hover/drag; arrow keys nudge by 16px for keyboard users; double-click resets.
 */
export function Splitter({ direction, getSize, onResize, sign = 1, defaultSize, label }: SplitterProps): React.JSX.Element {
  const [dragging, setDragging] = useState(false)
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  const start = useRef<{ pos: number; size: number } | null>(null)
  const isCol = direction === 'col'

  useEffect(() => {
    if (!dragging) return
    const move = (e: PointerEvent): void => {
      if (!start.current) return
      const delta = (isCol ? e.clientX : e.clientY) - start.current.pos
      onResize(start.current.size + sign * delta)
    }
    const up = (): void => { start.current = null; setDragging(false) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    // Keep the resize cursor and stop text selection / iframe-terminal capture mid-drag.
    const prevCursor = document.body.style.cursor
    const prevSelect = document.body.style.userSelect
    document.body.style.cursor = isCol ? 'col-resize' : 'row-resize'
    document.body.style.userSelect = 'none'
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevSelect
    }
  }, [dragging, isCol, sign, onResize])

  const lit = dragging || hover || focused
  return (
    <div
      role="separator"
      aria-orientation={isCol ? 'vertical' : 'horizontal'}
      aria-label={label}
      title={`${label} — drag to resize, double-click to reset`}
      tabIndex={0}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        start.current = { pos: isCol ? e.clientX : e.clientY, size: getSize() }
        setDragging(true)
      }}
      onDoubleClick={() => { if (defaultSize != null) onResize(defaultSize) }}
      onKeyDown={(e) => {
        const grow = isCol ? 'ArrowRight' : 'ArrowDown'
        const shrink = isCol ? 'ArrowLeft' : 'ArrowUp'
        if (e.key !== grow && e.key !== shrink) return
        e.preventDefault()
        onResize(getSize() + (e.key === grow ? 16 : -16) * sign)
      }}
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={{
        flex: 'none',
        position: 'relative',
        zIndex: 2,
        ...(isCol
          ? { width: 6, margin: '0 -3px', cursor: 'col-resize', alignSelf: 'stretch' }
          : { height: 6, margin: '-3px 0', cursor: 'row-resize' }),
        outline: 'none',
        touchAction: 'none'
      }}
    >
      <div
        style={{
          position: 'absolute',
          ...(isCol
            ? { top: 0, bottom: 0, left: 2, width: 2 }
            : { left: 0, right: 0, top: 2, height: 2 }),
          background: lit ? 'var(--accent)' : 'transparent',
          transition: 'background var(--dur) var(--ease)'
        }}
      />
    </div>
  )
}
