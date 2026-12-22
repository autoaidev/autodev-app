import React from 'react'
import { Pill, Button, Icon } from '@renderer/ui'
import { identityTokens } from '@renderer/services/identity'
import { useAdvancedMode } from '@renderer/services/advancedMode'
import { OfficeGroup, tickFor, TickState } from './officeTypes'
import { officeActions } from './officeActions'

/**
 * OfficeCard — one office in the 282px rail (2c).
 *
 * Shows the office name, a LIVE badge (`8/12 LIVE`), one 4px segment tick per
 * character (green live / amber needs-you / grey not-connected), and footer
 * half-buttons. Selected card = accent border + inset blue rail.
 */

// Live/needs-you carry STATE color; an idle seat is no longer dead grey — it
// takes the character's own IDENTITY hue (muted tile bg), so an office at rest
// still shows a row of distinct colored seats instead of a grey ladder.
const STATE_TICK: Record<Exclude<TickState, 'idle'>, string> = {
  live: 'var(--st-running)',
  'needs-you': 'var(--st-needsyou)'
}
function tickColor(state: TickState, id: string): string {
  return state === 'idle' ? identityTokens(id).bg : STATE_TICK[state]
}

export interface OfficeCardProps {
  group: OfficeGroup
  selected: boolean
  running: boolean
  /** Offline characters "Connect all" would start (default: every offline one). */
  startable?: number
  busy: '' | 'spawning' | 'stopping'
  onSelect: () => void
  onSpawn: () => void
  onStop: () => void
  onOpenBrowser: () => void
  /** Office agent ids that are actively WORKING right now (merged local + office
   *  signal from OfficeView). Their rail segment tick breathes in the running hue so
   *  the rail — not just the open office — shows something is happening. */
  workingIds?: ReadonlySet<string>
  /** The office has live characters but NONE are managed from this app (no local
   *  session, and same-host loop discovery matched none) — a neutral hint that it's
   *  watch-only here (not an assertion it's on another machine), so the user isn't
   *  surprised its characters can't be operated from this app. */
  liveElsewhere?: boolean
  /** The office lives on this computer under ANOTHER OS account (named here). It runs
   *  there, not as this user: no Spawn/Stop (that would start a second copy) — Open map
   *  and watching only. */
  otherAccount?: string
  /** "Run it here anyway" for an otherAccount office (asks first; offline offices only). */
  onRunHereAnyway?: () => void
}

export function OfficeCard({
  group,
  selected,
  running,
  startable,
  busy,
  onSelect,
  onSpawn,
  onStop,
  onOpenBrowser,
  workingIds,
  liveElsewhere: liveElsewhereProp = false,
  otherAccount,
  onRunHereAnyway
}: OfficeCardProps): React.JSX.Element {
  // Another account's office is watch-only here, like one managed elsewhere.
  const liveElsewhere = liveElsewhereProp && !otherAccount
  const total = group.agents.length
  const online = group.onlineCount
  const toStart = startable ?? group.agents.length - online
  // ☁ cloud characters run on their own VM, never from here: the tooltip counts
  // only the ones this computer can start.
  const localTotal = group.agents.filter((a) => !a.cloud).length
  // 8/12 green · 2/12 amber (partial) · 0/5 grey (none) — per spec.
  const badgeVariant = online === 0 ? 'neutral' : online >= total ? 'green' : 'amber'
  // Basic keeps the card to name + LIVE + ONE button: the per-character rainbow tick
  // strip is dropped (the LIVE count already conveys it) and "Open map" leaves the
  // footer (it lives in the selected office's detail header as "Open in browser").
  // Advanced restores both.
  const { advanced } = useAdvancedMode()
  // Which buttons show — the same rule the Modern sidebar's office menu uses.
  const can = officeActions({ running, liveElsewhere, otherAccount, toStart, online, localTotal, total, advanced, canRunAnyway: !!onRunHereAnyway })

  return (
    <div
      onClick={onSelect}
      role="button"
      aria-pressed={selected}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect()
        }
      }}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--gap-oc)',
        padding: 'var(--pad-card)',
        borderRadius: 'var(--r-card)',
        // Lifted card (top-lit gradient + composite depth) so the office reads as a
        // raised object on the rail. At rest it carries a per-office identity hue on
        // its left edge (inset rail); selected swaps in the accent rail.
        background: 'var(--grad-card)',
        border: `1px solid ${selected ? 'var(--bd-panel-sel)' : 'var(--bd-card)'}`,
        boxShadow: selected
          ? 'inset 2px 0 0 var(--accent), var(--depth-card)'
          : `inset 3px 0 0 ${identityTokens(group.slug).fg}, var(--depth-card)`,
        cursor: 'pointer'
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 'var(--fs-office-label)',
            fontWeight: 700,
            color: selected ? 'var(--tx-hi)' : 'var(--tx-1)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis'
          }}
        >
          {group.name}
        </div>
        <Pill variant={badgeVariant} mono>
          {online}/{total} LIVE
        </Pill>
      </div>

      {/* Online here, but none of this office's live characters are managed from this
          app (no local session, and same-host loop discovery matched none) — a quiet,
          neutral hint that it's watch-only from this PC (NOT an assertion it's on
          another machine). */}
      {liveElsewhere && (
        <div
          className="ad-compact-hide"
          title="Online, but not managed from this app — watch-only here"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--fs-tiny)', color: 'var(--tx-dim)' }}
        >
          <Icon name="external" size={10} /> online · not managed here
        </div>
      )}

      {otherAccount && (
        <div
          title={`This office belongs to the ${otherAccount} account on this computer and runs under it. Start or stop it from that account; here you can open the map and watch.`}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--fs-tiny)', color: 'var(--tx-dim)' }}
        >
          <Icon name="external" size={10} /> {otherAccount}'s office · runs under that account
        </div>
      )}

      {/* per-character segment ticks — Advanced only (the LIVE count conveys it) */}
      {advanced && (
        <div className="ad-compact-hide" style={{ display: 'flex', gap: 3 }} aria-hidden>
          {group.agents.map((a) => {
            const working = !!workingIds?.has(a.id)
            const state = tickFor(a)
            return (
              <span
                key={a.id}
                title={`${a.name} — ${working ? 'working' : state}`}
                // A working seat breathes in the running hue (ad-live-dot, auto-stilled
                // under prefers-reduced-motion); otherwise the plain state tick.
                className={working ? 'ad-live-dot' : undefined}
                style={{
                  flex: 1,
                  height: 4,
                  borderRadius: 'var(--r-bar)',
                  background: working ? 'var(--st-running)' : tickColor(state, a.id)
                }}
              />
            )
          })}
          {total === 0 && (
            <span style={{ flex: 1, height: 4, borderRadius: 'var(--r-bar)', background: 'var(--st-track)' }} />
          )}
        </div>
      )}

      {/* footer half-buttons — BOTH show by state (mirrors OfficeView's header, the
          0.3.48 both-buttons fix): a running office can still spawn its offline
          characters, so "Spawn" is disabled only by the spawning-busy state, never
          by online>0. onSpawn already filters to offline agents. */}
      {/* WRAP + ~50% flex basis so the buttons never overflow the narrow sidebar:
          a lone button grows to fill the row, two split it 50/50, and a third
          ("Open map" in Advanced) wraps to a second line instead of being clipped.
          minWidth:0 lets each button's label shrink rather than push past the card. */}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }} onClick={(e) => e.stopPropagation()}>
        {/* Compact density: the "not managed here" hint shares the button row. */}
        {liveElsewhere && (
          <div className="ad-oc-hint-inline" title="Online, but not managed from this app — watch-only here">
            <Icon name="external" size={10} /> not managed here
          </div>
        )}
        {/* Stop + Spawn operate on loops running on THIS machine. When the office is
            online but not managed from this app (liveElsewhere), it's watch-only here
            — hide both so you can't try to stop or double-spawn an office this app
            doesn't run. A fully-offline office has liveElsewhere=false, so "Spawn
            office" to start it locally still shows. */}
        {can.stop && (
          <div style={{ flex: '1 1 calc(50% - 3px)', minWidth: 0 }}>
            <Button
              variant="secondary"
              size="sm"
              danger
              block
              disabled={busy === 'stopping'}
              onClick={onStop}
              title="Stop every character of this office that runs on this computer"
            >
              {busy === 'stopping' ? 'Stopping…' : 'Stop all'}
            </Button>
          </div>
        )}
        {can.spawn && (
          <div style={{ flex: '1 1 calc(50% - 3px)', minWidth: 0 }}>
            <Button
              variant="primary"
              size="sm"
              block
              disabled={busy === 'spawning'}
              onClick={onSpawn}
              title={
                toStart < localTotal
                  ? `Start the ${toStart} character${toStart === 1 ? '' : 's'} of this office that ${toStart === 1 ? 'is' : 'are'} not running yet`
                  : 'Start every character of this office on this computer'
              }
            >
              {busy === 'spawning' ? 'Connecting…' : can.connectLabel}
            </Button>
          </div>
        )}
        {/* Another account's office, fully offline: a clear SECONDARY override for when
            the machine match is wrong (cloned VM, shared machine-id, sudo). It asks
            first, and is not offered while any character is live (second copy). */}
        {can.runAnyway && (
          <div style={{ flex: '1 1 calc(50% - 3px)', minWidth: 0 }}>
            <Button
              variant="secondary"
              size="sm"
              block
              disabled={busy === 'spawning'}
              onClick={onRunHereAnyway}
              title="Asks first. Use it when this computer only looks like the other account's (cloned VM, container, copied Windows) or you ran it with sudo."
            >
              {busy === 'spawning' ? 'Starting…' : 'Run it here anyway'}
            </Button>
          </div>
        )}
        {/* "Open map" — Advanced only; in Basic the office's detail header carries the
            equivalent "Open in browser", so the card stays to ONE primary action. */}
        {can.openMap && (
          <div style={{ flex: '1 1 calc(50% - 3px)', minWidth: 0 }}>
            <Button variant="secondary" size="sm" block onClick={onOpenBrowser} title="Open this office in your browser">
              Open map
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

export default OfficeCard
