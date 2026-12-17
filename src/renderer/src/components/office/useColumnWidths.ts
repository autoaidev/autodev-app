import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { clampWidth, COLUMNS, hasWishes, layoutColumns, MAX_WIDTH, MIN_WIDTH, NO_WISHES, parseWishes, resizeColumn, widest, type ColumnKey, type ColumnWishes, type Layout } from './agentTableColumns'

/**
 * Applies agentTableColumns to the real table. Widths are written straight to the <col>s
 * — never rendered — so a drag moves one column per frame and no row re-renders.
 *
 * Content is measured in the DOM (one unwrapped, auto-layout pass, undone before paint),
 * only when `contentKey` changes: text that changes all the time (the current task) is
 * not part of it, so columns don't twitch while agents work.
 */
const STORE = 'autodev.officeTableColumns'
/** What a column of changing task texts asks for. */
const TASK_WANTS = 300

function load(): ColumnWishes { try { return parseWishes(localStorage.getItem(STORE)) } catch { return NO_WISHES } }
function save(w: ColumnWishes): void {
  try { if (hasWishes(w)) localStorage.setItem(STORE, JSON.stringify(w)); else localStorage.removeItem(STORE) } catch { /* for this session then */ }
}

export interface ColumnWidths {
  boxRef: React.MutableRefObject<HTMLDivElement | null>
  tableRef: React.RefObject<HTMLTableElement>
  /** The user changed something → a reset makes sense. */
  custom: boolean
  reset: () => void
  /** Props of the handle on a column's right edge. */
  handle: (key: ColumnKey) => React.HTMLAttributes<HTMLSpanElement>
}

export function useColumnWidths(contentKey: string, taskEmpty: boolean): ColumnWidths {
  const boxRef = useRef<HTMLDivElement | null>(null)
  const tableRef = useRef<HTMLTableElement>(null)
  const wishes = useRef<ColumnWishes | null>(null)
  wishes.current ??= load()
  const [custom, setCustom] = useState(() => hasWishes(wishes.current!))
  const natural = useRef<{ key: string; cols: Record<ColumnKey, number>; select: number; actions: number } | null>(null)
  const layout = useRef<Layout | null>(null)
  /** Valid for one window width and content. */
  const hold = useRef<{ avail: number; key: string; cols: Partial<Record<ColumnKey, number>> } | null>(null)
  const drag = useRef<{ stop: () => void } | null>(null)
  const contentRef = useRef(contentKey)
  contentRef.current = contentKey
  const empty = useRef(taskEmpty)
  empty.current = taskEmpty

  const col = (k: string): HTMLElement | null => tableRef.current?.querySelector<HTMLElement>(`col[data-col="${k}"]`) ?? null
  const write = useCallback((l: Layout): void => {
    const t = tableRef.current, n = natural.current
    if (!t || !n) return
    for (const k of COLUMNS) {
      const c = col(k)
      if (c) c.style.width = `${l.width[k]}px`
      const h = t.querySelector(`[data-resize="${k}"]`)
      h?.setAttribute('aria-valuenow', String(Math.round(l.width[k])))
    }
    const s = col('select'), a = col('actions')
    if (s) s.style.width = `${n.select}px`
    if (a) a.style.width = `${n.actions + l.spare}px`
    t.style.width = `${l.total}px`
    t.dataset.folder = l.width.folder >= Math.floor(n.cols.folder) ? 'full' : 'short'
  }, [])

  const apply = useCallback((): void => {
    const box = boxRef.current, n = natural.current
    if (!box || !n || drag.current || !box.clientWidth) return
    const cols = empty.current || wishes.current!.set.task === 'fit' ? n.cols : { ...n.cols, task: TASK_WANTS }
    if (hold.current && (hold.current.avail !== box.clientWidth || hold.current.key !== contentRef.current)) hold.current = null
    layout.current = layoutColumns({ hold: hold.current?.cols, natural: cols, avail: box.clientWidth, fixed: n.select + n.actions, pinned: n.actions, wishes: wishes.current!, taskEmpty: empty.current })
    write(layout.current)
  }, [write])

  const measure = useCallback((key: string): void => {
    const t = tableRef.current
    if (!t || !t.offsetParent) return
    const was = t.style.width
    t.classList.add('is-measuring')
    t.style.width = ''
    const cells = [...t.querySelectorAll<HTMLElement>('thead th')]
    const w = (k: string): number => Math.ceil(cells.find((c) => c.dataset.col === k)?.getBoundingClientRect().width ?? 0)
    const cols = Object.fromEntries(COLUMNS.map((k) => [k, w(k)])) as Record<ColumnKey, number>
    natural.current = { key, cols, select: w('select'), actions: w('actions') }
    t.classList.remove('is-measuring')
    t.style.width = was
  }, [])

  useLayoutEffect(() => {
    if (natural.current?.key !== contentKey && !drag.current) measure(contentKey)
    apply()
  })
  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return
    let seen = box.clientWidth
    const ro = new ResizeObserver(() => {
      if (natural.current?.key !== contentRef.current) measure(contentRef.current)
      if (box.clientWidth === seen && layout.current) return
      seen = box.clientWidth
      apply()
    })
    ro.observe(box)
    // Text measured before the fonts arrived is the wrong width.
    let live = true
    void document.fonts?.ready.then(() => { if (live) { measure(contentRef.current); apply() } })
    return () => { live = false; ro.disconnect(); drag.current?.stop() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const commit = useCallback((w: ColumnWishes): void => {
    wishes.current = w
    save(w)
    setCustom(hasWishes(w))
    apply()
  }, [apply])
  const resize = useCallback((k: ColumnKey, to: number | 'fit'): void => {
    if (!layout.current) return
    if (to === 'fit') measure(contentRef.current)
    const r = resizeColumn(wishes.current!, k, to, layout.current.width)
    hold.current = { avail: boxRef.current?.clientWidth ?? 0, key: contentRef.current, cols: r.hold }
    commit(r.wishes)
  }, [commit, measure])

  const start = useCallback((k: ColumnKey, e: React.PointerEvent<HTMLSpanElement>): void => {
    const from = layout.current
    if (e.button !== 0 || !from || drag.current) return
    e.preventDefault()
    const el = e.currentTarget
    el.focus({ preventScroll: true })
    try { el.setPointerCapture(e.pointerId) } catch { /* the window listeners still work */ }
    const x0 = e.clientX
    const most = widest(k, boxRef.current?.clientWidth ?? 0, natural.current?.actions ?? 0)
    let to = from.width[k]
    let frame = 0
    let moved = false
    const draw = (): void => {
      frame = 0
      // Everything else keeps its width; what this column gives or takes, the end does.
      const spare = Math.max(0, from.spare - (to - from.width[k]))
      const others = from.total - from.width[k] - from.spare
      write({ width: { ...from.width, [k]: to }, spare, total: others + to + spare })
    }
    const move = (ev: PointerEvent): void => {
      if (!moved && Math.abs(ev.clientX - x0) < 3) return
      moved = true
      to = Math.min(most, clampWidth(k, from.width[k] + ev.clientX - x0))
      frame ||= requestAnimationFrame(draw)
    }
    const stop = (): void => {
      cancelAnimationFrame(frame)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('keydown', esc, true)
      delete el.dataset.dragging
      document.body.style.cursor = cursor
      drag.current = null
    }
    const up = (): void => { stop(); if (moved) resize(k, to); else apply() }
    const cancel = (): void => { stop(); apply() }
    const esc = (ev: KeyboardEvent): void => { if (ev.key === 'Escape') { ev.stopPropagation(); cancel() } }
    const cursor = document.body.style.cursor
    document.body.style.cursor = 'col-resize'
    el.dataset.dragging = ''
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('keydown', esc, true)
    drag.current = { stop }
  }, [apply, resize, write])

  const handle = useCallback((k: ColumnKey): React.HTMLAttributes<HTMLSpanElement> => ({
    onPointerDown: (e) => { e.stopPropagation(); start(k, e as React.PointerEvent<HTMLSpanElement>) },
    onClick: (e) => e.stopPropagation(),
    onDoubleClick: (e) => { e.stopPropagation(); resize(k, 'fit') },
    onKeyDown: (e) => {
      const now = layout.current?.width[k]
      if (now === undefined) return
      const step = e.shiftKey ? 48 : 12
      const to = e.key === 'ArrowRight' ? now + step
        : e.key === 'ArrowLeft' ? now - step
          : e.key === 'Home' ? MIN_WIDTH[k]
            : e.key === 'End' ? MAX_WIDTH
              : e.key === 'Enter' ? 'fit' as const : null
      if (to === null) return
      e.preventDefault(); e.stopPropagation()
      resize(k, to)
    }
  }), [resize, start])

  return { boxRef, tableRef, custom, reset: useCallback(() => { hold.current = null; commit(NO_WISHES) }, [commit]), handle }
}
