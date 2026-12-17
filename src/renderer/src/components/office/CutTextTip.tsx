import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { placeMenu, type AnchorRect } from '@renderer/lib/menuPlacement'

/**
 * Shows table text in full where the cell cuts it: the cell under the mouse, or every cut
 * cell of the row that has keyboard focus. One for the whole table, with its own state, so
 * showing it renders no row. Screen readers already have the full text in the cell.
 */
interface Line { label: string; text: string }
const DELAY_MS = 350

const isCut = (c: HTMLElement): boolean => c.scrollHeight > c.clientHeight + 1 || c.scrollWidth > c.clientWidth + 1
/** What the cell leaves out, or null. A shortened path counts as cut. */
function cutLine(c: HTMLElement): Line | null {
  const full = c.dataset.full
  const cut = isCut(c) || (!!full && c.closest('table')?.dataset.folder !== 'full' && /^…/.test(c.querySelector('.ad-at-path-short')?.textContent ?? ''))
  return cut ? { label: c.dataset.cell ?? '', text: full ?? c.textContent ?? '' } : null
}

export function CutTextTip({ boxRef }: { boxRef: React.RefObject<HTMLElement | null> }): React.JSX.Element | null {
  const [tip, setTip] = useState<{ anchor: AnchorRect; lines: Line[] } | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let over: HTMLElement | null = null
    const hide = (): void => { clearTimeout(timer); over = null; setTip(null) }
    const show = (at: HTMLElement, cells: HTMLElement[]): void => {
      const lines = cells.map(cutLine).filter((l): l is Line => !!l)
      if (!lines.length) { setTip(null); return }
      const r = at.getBoundingClientRect(), b = box.getBoundingClientRect()
      setPos(null)
      setTip({ lines, anchor: { top: r.top, bottom: r.bottom, left: Math.max(r.left, b.left + 8), right: Math.min(r.right, b.right) } })
    }
    const onOver = (e: MouseEvent): void => {
      const c = (e.target as HTMLElement).closest<HTMLElement>('td')?.querySelectorAll<HTMLElement>('[data-cell]')
      const td = c?.length ? c[0].closest('td') : null
      if (td === over) return
      clearTimeout(timer)
      over = td
      setTip(null)
      if (td) timer = setTimeout(() => show(td, [...c!]), DELAY_MS)
    }
    const onFocus = (e: FocusEvent): void => {
      const t = e.target as HTMLElement
      if (!t.matches(':focus-visible')) return
      const at = t.matches('tr[data-row]') ? t : t.closest<HTMLElement>('td')
      if (at) show(at, [...at.querySelectorAll<HTMLElement>('[data-cell]')]); else setTip(null)
    }
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') hide() }
    box.addEventListener('mouseover', onOver)
    box.addEventListener('mouseleave', hide)
    box.addEventListener('focusin', onFocus)
    box.addEventListener('focusout', hide)
    box.addEventListener('pointerdown', hide)
    box.addEventListener('keydown', onKey)
    window.addEventListener('scroll', hide, true)
    window.addEventListener('resize', hide)
    return () => {
      clearTimeout(timer)
      box.removeEventListener('mouseover', onOver)
      box.removeEventListener('mouseleave', hide)
      box.removeEventListener('focusin', onFocus)
      box.removeEventListener('focusout', hide)
      box.removeEventListener('pointerdown', hide)
      box.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('resize', hide)
    }
  }, [boxRef])

  useLayoutEffect(() => {
    const el = ref.current
    if (!tip || !el) return
    setPos(placeMenu({ anchor: tip.anchor, menuW: el.offsetWidth, menuH: el.offsetHeight, viewW: window.innerWidth, viewH: window.innerHeight, align: 'start' }))
  }, [tip])

  if (!tip) return null
  return createPortal(
    <div ref={ref} className="ad-at-tip" aria-hidden="true" style={{ top: pos?.top ?? 0, left: pos?.left ?? 0, visibility: pos ? 'visible' : 'hidden' }}>
      {tip.lines.map((l) => <div key={l.label}><span>{l.label}</span>{l.text}</div>)}
    </div>,
    document.body
  )
}
