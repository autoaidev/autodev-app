import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon, IconButton } from '@renderer/ui'
import { formatBytes, formatCount, agoShort, type DiskUsageResult } from '@renderer/lib/workspace'

/**
 * Disk usage — the shared, on-demand "how big is this folder?" affordance.
 *
 *   useDiskUsage(fetcher)  — state machine (idle → loading → done | error) over one
 *                            of the preload walkers (diskUsage / characterDiskUsage /
 *                            officeDiskUsage). Stale answers are dropped; a second
 *                            click while measuring cancels the walk when its path is
 *                            known (the call then resolves partial).
 *   DiskUsageIconButton    — the office agent card's icon button; the breakdown
 *                            floats in an anchored popover (the card never grows).
 *   DiskUsageInline        — a chip button + the same popover for headers
 *                            (Agents-tab detail, office header).
 *
 * Nothing measures until the user asks — a walk of node_modules isn't free.
 */

type Fetcher = (opts?: { refresh?: boolean }) => Promise<DiskUsageResult | { error: string }>

export interface DiskUsage {
  status: 'idle' | 'loading' | 'done' | 'error'
  result: DiskUsageResult | null
  error: string
  /** Start (or re-run, `refresh` bypasses the ~60s cache) a measurement. */
  run: (refresh?: boolean) => void
  /** Stop an in-flight walk (no-op until the folder's path is known). */
  cancel: () => void
  /** Hide the result and forget any in-flight answer. */
  dismiss: () => void
  /** Whether `cancel` can actually stop the current walk. */
  canCancel: boolean
}

export function useDiskUsage(fetcher: Fetcher, knownPath?: string, resolvePath?: () => Promise<string | null>): DiskUsage {
  const [status, setStatus] = useState<DiskUsage['status']>('idle')
  const [result, setResult] = useState<DiskUsageResult | null>(null)
  const [error, setError] = useState('')
  const seq = useRef(0)
  const lastPath = useRef<string | undefined>(knownPath)
  const fetchRef = useRef(fetcher)
  fetchRef.current = fetcher
  const resolveRef = useRef(resolvePath)
  resolveRef.current = resolvePath
  const [, setPathKnown] = useState(!!knownPath)
  if (knownPath) lastPath.current = knownPath

  const run = useCallback((refresh = false) => {
    const my = ++seq.current
    setStatus('loading')
    setError('')
    // Learn the folder's path up front (when the caller can resolve it) so a click
    // on the spinner can stop even the very first walk.
    if (!lastPath.current && resolveRef.current) {
      void resolveRef.current().then((p) => {
        if (p && !lastPath.current) { lastPath.current = p; setPathKnown(true) }
      }).catch(() => { /* cancel just stays unavailable */ })
    }
    void (async () => {
      try {
        const r = await fetchRef.current(refresh ? { refresh: true } : undefined)
        if (my !== seq.current) return
        if ('error' in r) {
          setResult(null)
          setError(r.error || 'Could not measure this folder.')
          setStatus('error')
        } else {
          if (r.path) lastPath.current = r.path
          setResult(r)
          setStatus('done')
        }
      } catch (e) {
        if (my !== seq.current) return
        setResult(null)
        setError(String((e as Error)?.message ?? e) || 'Could not measure this folder.')
        setStatus('error')
      }
    })()
  }, [])

  const cancel = useCallback(() => {
    const p = lastPath.current
    if (p) void window.api.cancelDiskUsage(p).catch(() => false)
  }, [])

  const dismiss = useCallback(() => {
    if (status === 'loading') cancel()
    seq.current++
    setStatus('idle')
    setResult(null)
    setError('')
  }, [status, cancel])

  return { status, result, error, run, cancel, dismiss, canCancel: !!lastPath.current }
}

/** Plain-English note under a result (partial / missing / cached), '' when none. */
function resultNote(r: DiskUsageResult): string {
  if (r.reason === 'missing') return ''
  if (r.partial && r.reason === 'cancelled') return 'Stopped early — the real size is larger.'
  if (r.partial) return `Partial — stopped after ${Math.max(1, Math.round(r.ms / 1000))}s. The real size is larger.`
  return ''
}

const MISSING_TEXT = 'No local folder yet — it’s created the first time this agent starts here.'

/** The per-folder breakdown: biggest top-level entries with proportional bars. */
function DiskUsageList({ r }: { r: DiskUsageResult }): React.JSX.Element | null {
  if (!r.top?.length) return null
  const max = Math.max(1, ...r.top.map((e) => e.bytes))
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      {r.top.map((e) => {
        const other = e.name === '(other)'
        const label = other ? 'Everything else' : e.dir ? `${e.name}/` : e.name
        return (
          <div key={e.name} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 54px auto', alignItems: 'center', gap: 8 }}>
            <span
              title={label}
              style={{
                minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                fontFamily: other ? 'var(--font-sans)' : 'var(--font-mono)', fontSize: 'var(--fs-tiny)',
                color: other ? 'var(--tx-dim)' : 'var(--tx-2)', fontStyle: other ? 'italic' : undefined
              }}
            >
              {label}
            </span>
            <span aria-hidden style={{ height: 4, borderRadius: 2, background: 'var(--st-track)', overflow: 'hidden' }}>
              <span style={{ display: 'block', height: '100%', width: `${Math.max(2, (e.bytes / max) * 100)}%`, background: other ? 'var(--tx-ghost)' : 'var(--accent)', borderRadius: 2 }} />
            </span>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-tiny)', color: 'var(--tx-3)', textAlign: 'right', whiteSpace: 'nowrap' }}>
              {formatBytes(e.bytes)}
            </span>
          </div>
        )
      })}
    </div>
  )
}

/** Small text-link button used inside the result surfaces. */
function LinkBtn(props: React.ButtonHTMLAttributes<HTMLButtonElement> & { children: React.ReactNode }): React.JSX.Element {
  const { style, children, ...rest } = props
  return (
    <button
      type="button"
      {...rest}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 4, padding: 0, background: 'transparent', border: 'none',
        color: 'var(--accent)', fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-tiny)', fontWeight: 600,
        cursor: rest.disabled ? 'default' : 'pointer', opacity: rest.disabled ? 0.5 : 1, whiteSpace: 'nowrap', ...style
      }}
    >
      {children}
    </button>
  )
}

/** Full breakdown body shared by the inline popover. */
function DiskUsageDetails({ du, title, onClose }: { du: DiskUsage; title: string; onClose: () => void }): React.JSX.Element {
  const r = du.result
  const loading = du.status === 'loading'
  const missing = r?.reason === 'missing'
  const note = r ? resultNote(r) : ''
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 'var(--fs-tiny)', color: 'var(--tx-dim)', fontWeight: 600 }}>{title}</div>
          {du.status === 'error' ? (
            <div style={{ marginTop: 3, fontSize: 'var(--fs-desc)', color: 'var(--st-error-bright)', lineHeight: 1.4 }}>Couldn’t measure: {du.error}</div>
          ) : missing ? (
            <div style={{ marginTop: 3, fontSize: 'var(--fs-desc)', color: 'var(--tx-2)', lineHeight: 1.4 }}>{MISSING_TEXT}</div>
          ) : r ? (
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 2 }}>
              <span style={{ fontSize: 18, fontWeight: 700, color: 'var(--tx-hi)', fontFeatureSettings: 'var(--fvn-tabular)' }}>{r.partial ? '≥ ' : ''}{formatBytes(r.bytes)}</span>
              <span style={{ fontSize: 'var(--fs-tiny)', color: 'var(--tx-dim)' }}>{formatCount(r.files)} file{r.files === 1 ? '' : 's'}</span>
            </div>
          ) : (
            <div style={{ marginTop: 3, fontSize: 'var(--fs-desc)', color: 'var(--tx-3)' }}>Measuring…</div>
          )}
        </div>
        <IconButton label="Close" icon="close" size={20} iconSize={9} onClick={onClose} />
      </div>
      {r && !missing && <DiskUsageList r={r} />}
      {note && <div style={{ fontSize: 'var(--fs-tiny)', color: 'var(--st-warn-ink)', lineHeight: 1.4 }}>{note}</div>}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, borderTop: '1px solid var(--bd-2)', paddingTop: 8 }}>
        <span style={{ flex: 1, minWidth: 0, fontSize: 'var(--fs-tiny)', color: 'var(--tx-ghost)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r?.path}>
          {loading ? 'Measuring…' : r && !missing ? `Measured ${agoShort(r.computedAt)}` : ''}
        </span>
        {loading ? (
          du.canCancel && <LinkBtn onClick={() => du.cancel()}>Stop</LinkBtn>
        ) : (
          <LinkBtn onClick={() => du.run(true)}><Icon name="refresh" size={10} /> {du.status === 'error' ? 'Try again' : 'Measure again'}</LinkBtn>
        )}
      </div>
    </div>
  )
}


const stop = (e: React.SyntheticEvent): void => e.stopPropagation()

/**
 * The floating breakdown, portalled to <body> and anchored under (or, near the
 * bottom of the window, above) its trigger, clamped to the viewport — so it never
 * grows or gets clipped by a card / scrolling grid / overflow:hidden header.
 * Outside click and Escape close it. Events are stopped so a click inside never
 * reaches the card underneath (React bubbles through portals).
 */
export function DiskUsagePopover({
  du, anchorRef, title, onClose
}: {
  du: DiskUsage
  anchorRef: React.RefObject<HTMLElement | null>
  title: string
  onClose: () => void
}): React.JSX.Element | null {
  const popRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const POP_W = 300
  const GAP = 6
  const M = 8

  const place = useCallback(() => {
    const b = anchorRef.current?.getBoundingClientRect()
    if (!b) return
    const h = popRef.current?.offsetHeight ?? 0
    const left = Math.max(M, Math.min(b.left, window.innerWidth - POP_W - M))
    let top = b.bottom + GAP
    // Flip above the trigger when it would run off the bottom and there's room above.
    if (h && top + h > window.innerHeight - M && b.top - GAP - h >= M) top = b.top - GAP - h
    else if (h) top = Math.max(M, Math.min(top, window.innerHeight - h - M))
    // Only update on a real move — this runs after every render (content height can
    // change), so an unconditional set would loop.
    setPos((p) => (p && p.top === top && p.left === left ? p : { top, left }))
  }, [anchorRef])

  // Re-place after every render: the first pass measures, the next uses the real
  // height; content changes (measuring → result) re-flip as needed.
  useLayoutEffect(() => { place() })

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node
      if (popRef.current?.contains(t) || anchorRef.current?.contains(t)) return
      onClose()
    }
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }
    const onMove = (): void => place()
    document.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', onMove)
    // Scrolling the grid under the popover keeps it attached to its button.
    window.addEventListener('scroll', onMove, true)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', onMove)
      window.removeEventListener('scroll', onMove, true)
    }
  }, [anchorRef, onClose, place])

  return createPortal(
    <div
      ref={popRef}
      role="dialog"
      aria-label={title}
      onClick={stop}
      onMouseDown={stop}
      onKeyDown={stop}
      style={{
        position: 'fixed', top: pos?.top ?? -9999, left: pos?.left ?? -9999, width: POP_W, maxWidth: `calc(100vw - ${2 * M}px)`,
        zIndex: 1000, padding: '12px 14px', background: 'var(--bg-elev)', border: '1px solid var(--bd-strong)',
        borderRadius: 'var(--r-screen)', boxShadow: 'var(--shadow-menu)', boxSizing: 'border-box',
        visibility: pos ? 'visible' : 'hidden', cursor: 'default', textAlign: 'left'
      }}
    >
      <DiskUsageDetails du={du} title={title} onClose={onClose} />
    </div>,
    document.body
  )
}

/** Opens the popover the moment a user-started measurement lands. */
function useAutoOpen(du: DiskUsage, setOpen: (v: boolean) => void): void {
  const wasLoading = useRef(false)
  useEffect(() => {
    if (wasLoading.current && du.status !== 'loading' && du.status !== 'idle') setOpen(true)
    wasLoading.current = du.status === 'loading'
  }, [du.status, setOpen])
}

/**
 * The agent card's disk button. Idle → disk glyph; measuring → spinner (click
 * stops the walk when possible); done → the breakdown floats in a popover anchored
 * here, so the card itself never changes height. Closing the popover clears the
 * result; clicking again measures again (cached for ~60s, so it's instant).
 */
export function DiskUsageIconButton({ du, name, size = 22, iconSize = 12 }: { du: DiskUsage; name: string; size?: number; iconSize?: number }): React.JSX.Element {
  const ref = useRef<HTMLSpanElement | null>(null)
  const [open, setOpen] = useState(false)
  useAutoOpen(du, setOpen)
  const loading = du.status === 'loading'
  const close = useCallback(() => { setOpen(false); du.dismiss() }, [du])
  const label = loading
    ? (du.canCancel ? `Measuring ${name}’s folder… (click to stop)` : `Measuring ${name}’s folder…`)
    : open ? 'Hide disk usage' : `Disk usage — how much space ${name}’s folder takes`
  return (
    <span ref={ref} style={{ display: 'inline-flex', flex: 'none' }}>
      <IconButton
        label={label}
        size={size}
        active={open || loading}
        onClick={(e) => {
          e.stopPropagation()
          if (loading) { if (du.canCancel) du.cancel(); return }
          if (open) { close(); return }
          du.run(false)
        }}
      >
        <Icon name={loading ? 'spinner' : 'disk'} size={iconSize} className={loading ? 'ad-spin' : undefined} />
      </IconButton>
      {open && du.status !== 'idle' && (
        <DiskUsagePopover du={du} anchorRef={ref} title={`${name} — folder size`} onClose={close} />
      )}
    </span>
  )
}

/**
 * Header chip: "Folder size" → spinner while measuring → "1.4 GB". Opens the same
 * floating breakdown; the size stays on the chip until the view changes.
 */
export function DiskUsageInline({
  fetcher,
  knownPath,
  idleLabel = 'Folder size',
  title = 'Folder size',
  hint = 'Measure how much disk space this folder uses'
}: {
  fetcher: Fetcher
  knownPath?: string
  idleLabel?: string
  title?: string
  hint?: string
}): React.JSX.Element {
  const du = useDiskUsage(fetcher, knownPath)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(false)
  useAutoOpen(du, setOpen)
  const close = useCallback(() => setOpen(false), [])

  const loading = du.status === 'loading'
  const r = du.result
  const label = loading
    ? 'Measuring…'
    : du.status === 'error'
      ? 'Size unavailable'
      : r
        ? (r.reason === 'missing' ? 'No folder yet' : `${r.partial ? '≥ ' : ''}${formatBytes(r.bytes)}`)
        : idleLabel

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          if (loading) { if (du.canCancel) du.cancel(); return }
          if (du.status === 'idle') { du.run(false); return }
          setOpen((o) => !o)
        }}
        title={loading ? (du.canCancel ? 'Measuring… click to stop' : 'Measuring…') : du.status === 'idle' ? hint : 'Show what’s using the space'}
        aria-expanded={du.status === 'idle' ? undefined : open}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 5, flex: 'none', padding: '3px 8px',
          borderRadius: 'var(--r-chip)', background: open ? 'var(--bg-accent-soft)' : 'var(--bg-input)',
          border: `1px solid ${open ? 'var(--bd-accent)' : 'var(--bd-1)'}`, cursor: 'pointer',
          fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-tiny)', fontWeight: 600,
          color: du.status === 'error' ? 'var(--st-error-bright)' : r ? 'var(--tx-1)' : 'var(--tx-dim)', whiteSpace: 'nowrap'
        }}
      >
        <Icon name={loading ? 'spinner' : 'disk'} size={11} className={loading ? 'ad-spin' : undefined} />
        {label}
      </button>
      {open && du.status !== 'idle' && <DiskUsagePopover du={du} anchorRef={btnRef} title={title} onClose={close} />}
    </>
  )
}
