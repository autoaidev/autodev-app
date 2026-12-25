import React from 'react'
import { Button, Icon } from '@renderer/ui'
import type { IconName } from '@renderer/ui'
import { useAgents } from '@renderer/services/agentStore'
import { officeCountOf } from './fleet-helpers'

/**
 * A compact header stat: a small hairline-tinted icon tile + a tabular number and
 * its label. Replaces the flat mono subtitle string with scannable stat cards
 * (beautifui.dev), so office / open / closed each read as a small metric.
 */
function HeaderStat({
  icon,
  value,
  label,
  tone = 'default'
}: {
  icon: IconName
  value: number
  label: string
  tone?: 'default' | 'good'
}): React.JSX.Element {
  const ink = tone === 'good' ? 'var(--st-good-ink)' : 'var(--tx-dim)'
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
      <span
        aria-hidden
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 18,
          height: 18,
          borderRadius: 'var(--r-tiny)',
          background: 'var(--bg-chip-idle)',
          border: '1px solid var(--bd-1)',
          color: ink,
          flex: 'none'
        }}
      >
        <Icon name={icon} size={11} />
      </span>
      <span
        style={{
          fontFamily: 'var(--font-mono)',
          fontSize: 'var(--fs-desc)',
          fontWeight: 600,
          color: 'var(--tx-1)',
          fontFeatureSettings: 'var(--fvn-tabular)'
        }}
      >
        {value.toLocaleString()}
      </span>
      <span style={{ fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-desc)', color: 'var(--tx-dim)' }}>
        {label}
      </span>
    </span>
  )
}

/**
 * FleetHeader — the summary-band title row: page title + a mono one-line
 * subtitle ("29 agents · 3 offices · 118 open · 37 closed today") and the two
 * fleet-wide secondary actions on the right.
 */
export interface FleetHeaderProps {
  agentCount: number
  /**
   * Pre-computed office count from the caller. Kept for compatibility, but the
   * subtitle prefers a count DERIVED from the grouped folders/slugs of the live
   * fleet (see `officeCountOf`) — the caller's `officeSlug`-only tally reads
   * "0 offices" next to 29 folder-grouped agents, which this fixes.
   */
  officeCount?: number
  openTasks: number
  closedToday: number
  onStartAllIdle: () => void
  onStopAll: () => void
  busy?: boolean
  /** Which bulk verb is in flight — its button reads "Starting…"/"Stopping…" so the
   *  feedback sits on the control that was clicked. */
  busyAction?: 'start' | 'stop' | null
  /** Agents Start-all-idle would start. 0 disables it with a reason (never a
   *  silent no-op click). Omitted = always enabled (back-compat). */
  idleCount?: number
}

export function FleetHeader({
  agentCount,
  officeCount,
  openTasks,
  closedToday,
  onStartAllIdle,
  onStopAll,
  busy = false,
  busyAction = null,
  idleCount
}: FleetHeaderProps): React.JSX.Element {
  // Derive the office count the same way the rail groups agents (subfolder/slug),
  // so it can never read "0 offices" beside a screen full of grouped agents. The
  // store is the same live snapshot the Fleet view already renders — reading it
  // here is a subscribe, not a mutation, so it's keep-alive safe.
  const fleet = useAgents()
  const derivedOffices = officeCountOf(fleet)
  const offices = derivedOffices > 0 ? derivedOffices : (officeCount ?? 0)

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 16
      }}
    >
      {/* ONE compact line: label + focal count + inline office/open/closed stats —
          collapsed from the old 44px display hero + a separate counts row so the
          summary band costs one line, not three (ADD 1). */}
      <div style={{ minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
        <h1
          className="ad-dup-title"
          style={{
            margin: 0,
            fontFamily: 'var(--font-sans)',
            fontSize: 'var(--fs-section)',
            fontWeight: 700,
            letterSpacing: 'var(--ls-section)',
            textTransform: 'uppercase',
            color: 'var(--tx-4)'
          }}
        >
          Fleet
        </h1>
        <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6 }}>
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 'var(--fs-metric)',
              fontWeight: 'var(--fw-display)',
              lineHeight: 1,
              letterSpacing: 'var(--ls-display)',
              // Colored focal count — still the ONE number that wins the blur test,
              // now at the compact metric tier (28px) instead of the 44px display hero.
              color: 'var(--accent)',
              fontFeatureSettings: 'var(--fvn-tabular)'
            }}
          >
            {agentCount}
          </span>
          <span style={{ fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-body)', color: 'var(--tx-dim)' }}>
            {agentCount === 1 ? 'agent' : 'agents'}
          </span>
        </span>
        <span aria-hidden style={{ width: 1, alignSelf: 'stretch', background: 'var(--bd-2)' }} />
        <HeaderStat icon="office" value={offices} label={offices === 1 ? 'office' : 'offices'} />
        {/* The noun is part of the label: "4 open · 3 closed today" did not say what. */}
        <HeaderStat icon="clock" value={openTasks} label={openTasks === 1 ? 'open task' : 'open tasks'} />
        {/* Not "today": the figure is every ticked task in the agents' task lists
            (FleetView has no dated source), so the label must not promise a day. */}
        <HeaderStat icon="check" value={closedToday} label={closedToday === 1 ? 'task done' : 'tasks done'} tone="good" />
      </div>

      {/* No agents at all → no fleet-wide verbs (the empty state below offers the
          way in); two inert buttons over an empty table read as broken. */}
      {agentCount > 0 && (
      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flex: 'none' }}>
        {/* ONE primary CTA per view — Start all idle is the accent-gradient hero;
            Stop all is demoted to ghost. */}
        <Button
          variant="cta"
          size="sm"
          onClick={onStartAllIdle}
          disabled={busy || idleCount === 0}
          aria-busy={busyAction === 'start' || undefined}
          title={
            idleCount === 0
              ? agentCount === 0
                ? 'No agents yet — add one on the Agents tab'
                : 'Every agent is already running'
              : idleCount != null
                ? `Start the ${idleCount} agent${idleCount === 1 ? '' : 's'} that ${idleCount === 1 ? 'is' : 'are'} not running`
                : undefined
          }
        >
          {/* "Start all", as on the Agents rail: the rows it starts read "Stopped", not idle. */}
          {busyAction === 'start' ? 'Starting…' : idleCount ? `Start all (${idleCount})` : agentCount > 0 && idleCount === 0 ? 'All running' : 'Start all'}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={onStopAll}
          // Stays enabled with nothing local running: it also stops Office
          // terminals (appActions.stopAll), which this view can't count.
          disabled={busy}
          aria-busy={busyAction === 'stop' || undefined}
        >
          {busyAction === 'stop' ? 'Stopping…' : 'Stop all'}
        </Button>
      </div>
      )}
    </div>
  )
}

export default FleetHeader
