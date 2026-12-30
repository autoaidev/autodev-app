import React from 'react'
import { StatusDot } from '@renderer/ui'
import { providerAccent } from '@renderer/services/identity'
import { agentHeadline } from '@renderer/services/model'
import { AgentState, dotStatus, needsYouCardTitle, needsYouReason, providerFamily } from './fleet-helpers'

/** Uppercase section label shared by all three tiles. */
function SectionLabel({
  children,
  tone = 'default',
  right
}: {
  children: React.ReactNode
  tone?: 'default' | 'amber'
  right?: React.ReactNode
}): React.JSX.Element {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'baseline',
        justifyContent: 'space-between',
        gap: 8,
        marginBottom: 6
      }}
    >
      <span
        style={{
          fontFamily: 'var(--font-sans)',
          fontSize: 'var(--fs-section)',
          fontWeight: 700,
          letterSpacing: 'var(--ls-section)',
          textTransform: 'uppercase',
          color: tone === 'amber' ? 'var(--st-needsyou)' : 'var(--tx-section)'
        }}
      >
        {children}
      </span>
      {right}
    </div>
  )
}

// Lifted CARD (rung 4): a top-lit gradient fill + composite depth shadow + inset
// top-highlight, so the stat tiles read as raised cards on the stage rather than
// flat sheets sharing the background.
const tileBase: React.CSSProperties = {
  background: 'var(--grad-card)',
  border: '1px solid var(--bd-card)',
  borderRadius: 'var(--r-screen)',
  // Compact strip: halved vertical padding so the three stat cards cost far less of
  // the fleet's vertical budget (the biggest fit-to-viewport win — ADD 1; R3 trims
  // one more px to help the table clear 12 visible rows at 1456×759).
  padding: '7px 12px',
  boxShadow: 'var(--depth-card)'
}

/* --------------------------------- NEEDS YOU -------------------------------- */

export interface AttentionAction {
  label: string
  onClick: () => void
}

export interface NeedsYouTileProps {
  agents: AgentState[]
  actionFor: (a: AgentState) => AttentionAction
  /**
   * Modern: this card lists agents on this computer, while the status bar counts
   * every office. Say so in the title. Classic leaves this off.
   */
  onThisComputer?: boolean
}

export function NeedsYouTile({ agents, actionFor, onThisComputer = false }: NeedsYouTileProps): React.JSX.Element {
  const title = needsYouCardTitle(agents.length, onThisComputer)
  // Empty state: collapse to a slim, non-growing reassurance strip so THROUGHPUT
  // and PROVIDERS split the freed width evenly instead of leaving half the band
  // reserved for "nothing needs you".
  if (agents.length === 0) {
    return (
      <div
        style={{
          ...tileBase,
          flex: '0 0 auto',
          display: 'flex',
          alignItems: 'center',
          gap: 9,
          padding: '8px 14px',
          border: '1px solid var(--bd-nav)',
          background: 'var(--bg-panel)'
        }}
      >
        <StatusDot status="idle" />
        <span
          style={{
            fontFamily: 'var(--font-sans)',
            fontSize: 'var(--fs-meta)',
            color: 'var(--tx-4)',
            whiteSpace: 'nowrap'
          }}
        >
          {title}
        </span>
      </div>
    )
  }
  return (
    <div
      style={{
        ...tileBase,
        // Dominant but capped — grows twice as fast as the two info tiles rather
        // than swallowing the whole band. needs-you is the ONE tile allowed to
        // shout: the loud amber wash (louder than the .05 state washes elsewhere).
        // A basis, so in a narrow pane this tile takes its own row (the band wraps)
        // rather than being squeezed until its "Sign in" link is cut off.
        flex: '2 1 320px',
        minWidth: 0,
        border: `1px solid var(--st-needsyou-bd)`,
        background: 'var(--st-needsyou-loud)'
      }}
    >
      <SectionLabel tone="amber">
        {title}
      </SectionLabel>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {agents.slice(0, 4).map((a) => {
            const act = actionFor(a)
            return (
              <div
                key={a.path}
                style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}
              >
                <StatusDot status={dotStatus(a)} />
                <span
                  style={{
                    fontFamily: 'var(--font-sans)',
                    fontSize: 'var(--fs-meta)',
                    fontWeight: 600,
                    color: 'var(--tx-1)',
                    whiteSpace: 'nowrap'
                  }}
                >
                  {/* Same human headline as the table row below (was the raw folder id). */}
                  {agentHeadline(a)}
                </span>
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontFamily: 'var(--font-sans)',
                    fontSize: 'var(--fs-desc)',
                    color: 'var(--tx-4)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis'
                  }}
                  title={needsYouReason(a)}
                >
                  {needsYouReason(a)}
                </span>
                <button
                  type="button"
                  className="fleet-linkbtn"
                  style={{ fontSize: 'var(--fs-desc)', flex: 'none' }}
                  onClick={act.onClick}
                >
                  {act.label}
                </button>
              </div>
            )
          })}
          {agents.length > 4 && (
            <div
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: 'var(--fs-tiny)',
                color: 'var(--tx-ghost)'
              }}
            >
              +{agents.length - 4} more below
            </div>
          )}
        </div>
    </div>
  )
}

/* -------------------------------- THROUGHPUT ------------------------------- */

export interface ThroughputTileProps {
  /** 10 sampled values (oldest → newest) of cumulative closed tasks. */
  bars: number[]
  closed: number
}

const SPARK_H = 24

export function ThroughputTile({ bars, closed }: ThroughputTileProps): React.JSX.Element {
  const n = bars.length
  const nz = bars.filter((v) => v > 0)
  // LOADING: the sampler seeds the window with zeros and rolls one real value in per
  // poll, so on first mount nothing real exists yet. Rather than paint that as a row
  // of solid accent blocks (the Round-1 defect — it read as broken), show a calm flat
  // baseline skeleton until real, VARIED data has arrived (F3).
  const loading = nz.length === 0
  const minNz = nz.length ? Math.min(...nz) : 0
  const maxNz = nz.length ? Math.max(...nz) : 0
  // A cumulative counter barely moves sample-to-sample, so an early/flat series has no
  // spread — every bar hugs max and the green→blue ramp lights them all up as if the
  // fleet just closed a burst. Only apply the ramp when there is genuine variation;
  // otherwise draw a quiet, uniform baseline that reads as "steady", not "loading".
  const hasVariation = nz.length > 1 && maxNz > minNz
  const max = Math.max(1, ...bars)

  return (
    <div style={{ ...tileBase, flex: '1 1 224px', minWidth: 200 }}>
      {/* Not "Throughput · 24h": the bars are samples since the app opened and the
          figure is every ticked task. */}
      <SectionLabel>Tasks done</SectionLabel>
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          gap: 3,
          height: SPARK_H,
          marginBottom: 6
        }}
        aria-hidden
      >
        {loading
          ? // Skeleton: a flat muted baseline of equal, short bars — no misleading
            // colour, no fake movement, just "no data yet".
            new Array(n).fill(0).map((_, i) => (
              <div
                key={i}
                style={{
                  flex: 1,
                  height: 6,
                  borderRadius: 'var(--r-checkbox)',
                  background: 'var(--st-track-bg)'
                }}
              />
            ))
          : bars.map((v, i) => {
              const isLast = i === n - 1
              if (!hasVariation) {
                // Steady/flat series → a calm uniform baseline in the muted track
                // colour (present samples a touch taller than empty ones), never the
                // alarming accent ramp.
                return (
                  <div
                    key={i}
                    style={{
                      flex: 1,
                      height: v > 0 ? 12 : 6,
                      borderRadius: 'var(--r-checkbox)',
                      background: v > 0 ? 'var(--st-track)' : 'var(--st-track-bg)'
                    }}
                  />
                )
              }
              const h = Math.max(3, Math.round((v / max) * SPARK_H))
              // Gradient across time: older bars green (--st-done) ramping to accent
              // blue at the newest, with the latest bar bright + softly glowing so the
              // eye lands on "right now". Empty samples stay a faint track.
              const pct = n > 1 ? Math.round((i / (n - 1)) * 100) : 100
              const background =
                v === 0
                  ? 'var(--st-track-bg)'
                  : isLast
                    ? 'var(--accent)'
                    : `color-mix(in srgb, var(--st-done), var(--accent) ${pct}%)`
              return (
                <div
                  key={i}
                  style={{
                    flex: 1,
                    height: h,
                    borderRadius: 'var(--r-checkbox)',
                    background,
                    boxShadow: isLast && v > 0 ? '0 0 6px rgba(74,158,255,.55)' : undefined
                  }}
                />
              )
            })}
      </div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
        <span
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: 18,
            fontWeight: 700,
            lineHeight: 1,
            color: 'var(--tx-hi)',
            letterSpacing: 'var(--ls-tight)',
            fontFeatureSettings: 'var(--fvn-tabular)'
          }}
        >
          {closed.toLocaleString()}
        </span>
        <span
          style={{
            fontFamily: 'var(--font-sans)',
            fontSize: 'var(--fs-desc)',
            color: 'var(--tx-dim)'
          }}
        >
          in all
        </span>
      </div>
    </div>
  )
}

/* -------------------------------- PROVIDERS ------------------------------- */

export interface ProvidersTileProps {
  agents: AgentState[]
}

export function ProvidersTile({ agents }: ProvidersTileProps): React.JSX.Element {
  const counts = new Map<string, number>()
  for (const a of agents) {
    const fam = providerFamily(a.provider)
    counts.set(fam, (counts.get(fam) ?? 0) + 1)
  }
  const rows = Array.from(counts.entries()).sort((x, y) => y[1] - x[1])
  const max = Math.max(1, ...rows.map(([, c]) => c))

  return (
    <div style={{ ...tileBase, flex: '1 1 224px', minWidth: 200 }}>
      <SectionLabel>Providers</SectionLabel>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
        {rows.length === 0 && (
          <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-4)' }}>No agents</div>
        )}
        {rows.map(([fam, count]) => {
          // Per-provider colored bar (answers "which tools are running my fleet"):
          // the bar width is proportional to the count and painted in the tool's
          // brand hue, so the mix is legible at a glance instead of a number list.
          const accent = providerAccent(fam)
          const width = `${Math.round((count / max) * 100)}%`
          return (
            <div key={fam} style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <span
                style={{
                  width: 62,
                  flex: 'none',
                  fontFamily: 'var(--font-sans)',
                  fontSize: 'var(--fs-desc)',
                  fontWeight: 600,
                  color: accent.ink,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis'
                }}
              >
                {accent.label}
              </span>
              <span
                style={{
                  position: 'relative',
                  flex: 1,
                  minWidth: 0,
                  height: 6,
                  borderRadius: 'var(--r-bar)',
                  background: 'var(--st-track-bg)',
                  overflow: 'hidden'
                }}
                aria-hidden
              >
                <span
                  style={{
                    position: 'absolute',
                    inset: 0,
                    width,
                    borderRadius: 'var(--r-bar)',
                    background: accent.fg
                  }}
                />
              </span>
              <span
                style={{
                  flex: 'none',
                  fontFamily: 'var(--font-mono)',
                  fontSize: 'var(--fs-meta)',
                  fontWeight: 500,
                  color: 'var(--tx-hi)',
                  fontFeatureSettings: 'var(--fvn-tabular)'
                }}
              >
                {count}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
