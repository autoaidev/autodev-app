import React from 'react'

/**
 * LeaderBadge — the "★ Leader" pill that marks an office's team leader (the main
 * agent: it gets Room messages and hands tasks to the team). One look everywhere
 * the leader shows up — office cards, the Chat sidebar, Fleet + Agents rows,
 * spawned-office tabs and the Make-app roster — matching pixel-office's
 * `.leader-badge`. Colours come only from the `--leader*` tokens in theme.css.
 *
 * A labelled pill (not a bare ★) on purpose: the office cards already use an
 * accent ★ for "pinned", so the word is what tells the two apart.
 */
export const LEADER_TITLE = 'Team leader — gets Room messages and hands tasks to the team'

export interface LeaderBadgeProps {
  /** Tooltip override (defaults to LEADER_TITLE). */
  title?: string
  /** ★ only, no word — for a narrow list (the Agents rail) where the pill left the
   *  agent's NAME one letter wide ("L…"). Only where no "pinned" ★ can sit next to
   *  it; the tooltip and the accessible name still say "Team leader". */
  compact?: boolean
  style?: React.CSSProperties
}

export function LeaderBadge({ title = LEADER_TITLE, compact = false, style }: LeaderBadgeProps): React.JSX.Element {
  return (
    <span
      role="img"
      aria-label="Team leader"
      title={title}
      data-leader-badge
      style={{
        flex: 'none',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        // Fixed 16px tall so it never grows the row it sits in (table rows stay even).
        height: 16,
        boxSizing: 'border-box',
        padding: compact ? '0 4px' : '0 6px',
        borderRadius: 'var(--r-chip)',
        background: 'var(--leader-tint)',
        border: '1px solid var(--leader-bd)',
        color: 'var(--leader-ink)',
        fontFamily: 'var(--font-sans)',
        fontSize: 'var(--fs-micro)',
        fontWeight: 700,
        lineHeight: 1,
        letterSpacing: '.02em',
        whiteSpace: 'nowrap',
        ...style
      }}
    >
      <span aria-hidden style={{ color: 'var(--leader)' }}>★</span>
      {!compact && 'Leader'}
    </span>
  )
}

export default LeaderBadge
