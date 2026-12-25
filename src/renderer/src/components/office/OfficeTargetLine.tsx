import React, { useEffect, useState } from 'react'
import { Icon } from '@renderer/ui'
import { DiskUsageInline } from '@renderer/components/DiskUsageButton'
import { TailPath } from '@renderer/components/TailPath'
import {
  formatSpace,
  spaceLevel,
  spaceColor,
  requestSettingsFocus,
  localizeHint,
  type OfficeTarget,
  type WorkspaceRootInfo,
  type DiskSpace
} from '@renderer/lib/workspace'

/**
 * Where an office's agent folders live — shown BEFORE anything is created, so a
 * user whose main drive is full sees the destination (and its free space) next to
 * the Spawn / Connect controls, with a one-click way to change it in Settings.
 */

/** "182 GB free" in the calm tier, amber/red with a short reason when the drive is low. */
export function FreeSpaceText({ space, prefix = ' · ' }: { space: DiskSpace | null | undefined; prefix?: string }): React.JSX.Element | null {
  const txt = formatSpace(space)
  if (!txt) return null
  const level = spaceLevel(space)
  const suffix = level === 'critical' ? ' — almost full' : level === 'low' ? ' — getting full' : ''
  return (
    <span style={{ color: spaceColor(level), fontWeight: level === 'ok' ? undefined : 600, whiteSpace: 'nowrap' }}>
      {prefix}
      {level !== 'ok' && <Icon name="warn" size={10} style={{ verticalAlign: '-1px', marginRight: 3 }} />}
      {txt}
      {suffix}
    </span>
  )
}

/** Quiet text link that opens Settings on the Workspace folder row. */
export function ChangeFolderLink({ onNavigate, strong = false, label = 'Change in Settings' }: { onNavigate: () => void; strong?: boolean; label?: string }): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        requestSettingsFocus('workspace-folder')
        onNavigate()
      }}
      style={{
        padding: 0, background: 'transparent', border: 'none', cursor: 'pointer', whiteSpace: 'nowrap',
        color: 'var(--accent)', fontFamily: 'var(--font-sans)', fontSize: 'inherit', fontWeight: strong ? 700 : 600
      }}
    >
      {label}
    </button>
  )
}

/** Mono path that keeps its tail visible, full path on hover; clickable when it exists. */
function PathText({ path, canOpen }: { path: string; canOpen: boolean }): React.JSX.Element {
  const text: React.CSSProperties = { fontSize: 'var(--fs-tiny)', color: 'var(--tx-2)' }
  if (!canOpen) return <TailPath path={path} style={text} />
  return (
    <button
      type="button"
      title={`Open ${path}`}
      onClick={(e) => { e.stopPropagation(); void window.api.openPath(path) }}
      style={{ minWidth: 0, padding: 0, background: 'transparent', border: 'none', cursor: 'pointer', textDecoration: 'underline dotted', textUnderlineOffset: 2, color: 'var(--tx-2)' }}
    >
      <TailPath path={path} title={`Open ${path}`} style={text} />
    </button>
  )
}

/**
 * Office header strip item: "Agents will be created in <dir> · 182 GB free" (or "Agent
 * folders are in …" once the office folder exists) + an on-demand Office size chip +
 * "Change in Settings". Re-reads whenever the office, visibility or `refreshKey`
 * changes (e.g. after a spawn).
 */
export function OfficeTargetLine({
  slug,
  visible,
  refreshKey,
  error,
  onOpenSettings
}: {
  slug: string
  visible: boolean
  refreshKey?: unknown
  /** A workspace-folder error from the last Spawn/Connect, shown right here by the
   *  spawn controls with the Settings link. */
  error?: string
  onOpenSettings: () => void
}): React.JSX.Element | null {
  const [target, setTarget] = useState<OfficeTarget | null>(null)
  const [failed, setFailed] = useState(false)
  // Re-read when the workspace folder changes in Settings (move / new-only / reset).
  const [rootRev, setRootRev] = useState(0)
  useEffect(() => window.api.onWorkspaceRootChanged(() => setRootRev((n) => n + 1)), [])

  useEffect(() => {
    if (!visible || !slug) return
    let alive = true
    setFailed(false)
    window.api.workspaceOfficeTarget(slug)
      .then((t) => { if (alive) setTarget(t) })
      .catch(() => { if (alive) { setTarget(null); setFailed(true) } })
    return () => { alive = false }
  }, [slug, visible, refreshKey, rootRev])

  // Drop a stale target the instant the office changes (never show A's folder for B).
  const t = target && target.slug === slug ? target : null
  if (error) {
    return (
      <div role="alert" style={{ flex: '1 1 100%', fontSize: 'var(--fs-desc)', color: 'var(--st-error-bright)', lineHeight: 1.45 }}>
        <Icon name="warn" size={11} style={{ verticalAlign: '-1px', marginRight: 5 }} />
        {localizeHint(error)}{' '}
        <ChangeFolderLink onNavigate={onOpenSettings} strong />
      </div>
    )
  }
  if (failed || !t) return null
  const level = spaceLevel(t.space)
  const low = level === 'low' || level === 'critical'

  return (
    <div
      // Reference, not a control: a small window (styles.css) drops this line so the
      // cards keep their height. A low disk is a warning and always stays.
      className={low ? undefined : 'ad-office-target'}
      style={{
        display: 'flex', alignItems: 'center', gap: 8, rowGap: 4, flexWrap: 'wrap', minWidth: 0,
        // A flex item of the office's strip under the header (OfficeView), which owns
        // the padding; it shares that line with the leader and team toolbar.
        flex: '1 1 320px', fontSize: 'var(--fs-tiny)', color: 'var(--tx-dim)'
      }}
    >
      {/* One line; never narrower than label + a readable path + free space, so on a
          tight row the "Change" link wraps below instead of being overlapped. */}
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 'min-content', flex: '1 1 260px' }}>
        <Icon name="folder" size={11} style={{ flex: 'none' }} />
        <span style={{ flex: 'none', whiteSpace: 'nowrap' }}>{t.exists ? 'Agent folders are in' : 'Agents will be created in'}</span>
        {/* Never squeezed to nothing on a narrow window: the folder name stays readable. */}
        <span style={{ display: 'inline-flex', minWidth: 96, flex: '1 1 96px', overflow: 'hidden', contain: 'inline-size' }}><PathText path={t.dir} canOpen={t.exists} /></span>
        <FreeSpaceText space={t.space} />
      </span>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10, flex: 'none' }}>
        {t.exists && (
          <DiskUsageInline
            key={slug}
            fetcher={(opts) => window.api.officeDiskUsage(slug, opts)}
            knownPath={t.dir}
            idleLabel="Office size"
            title="Office folder size"
            hint="Measure how much disk space all agent folders in this office use"
          />
        )}
        <ChangeFolderLink onNavigate={onOpenSettings} strong={low} label={low ? 'Use another drive' : 'Change in Settings'} />
      </span>
    </div>
  )
}

/**
 * One-line hint for the create-office form: "Agent folders will be created in
 * <root> · 182 GB free" (each office gets its own sub-folder there). Reads the
 * workspace root each time the form opens.
 */
export function NewOfficeFolderHint({ onOpenSettings }: { onOpenSettings: () => void }): React.JSX.Element | null {
  const [info, setInfo] = useState<WorkspaceRootInfo | null>(null)
  useEffect(() => {
    let alive = true
    window.api.workspaceRootInfo().then((i) => { if (alive) setInfo(i) }).catch(() => { /* hint is optional */ })
    const off = window.api.onWorkspaceRootChanged((i) => { if (alive) setInfo(i) })
    return () => { alive = false; off() }
  }, [])
  if (!info) return null
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 5, flexWrap: 'wrap', fontSize: 'var(--fs-desc)', color: 'var(--tx-dim)', lineHeight: 1.45 }}>
      <Icon name="folder" size={11} style={{ flex: 'none', alignSelf: 'center' }} />
      <span>Agent folders will be created in</span>
      {/* Tail-truncated on its own line: a deep root used to break-all over 4–5
          lines of the narrow rail. The folder name stays visible; full path in the
          tooltip. */}
      <TailPath path={info.root} style={{ flexBasis: '100%', fontSize: 'var(--fs-tiny)', color: 'var(--tx-2)' }} />
      <FreeSpaceText space={info.space} prefix="· " />
      <ChangeFolderLink onNavigate={onOpenSettings} />
    </div>
  )
}
