import { LEADER_HELP } from '@renderer/lib/leader'

/**
 * "Include a team leader" switch — shared by the Make-app funnel and ⚡ Spawn office.
 * Same switch look as Settings (pill track + knob, accent when on).
 *
 * When the office already has a leader (`keptName`), there is nothing to choose:
 * the row reads "★ <name> leads — kept" (or `leadVerb`) and offers no way to remove it (an
 * existing leader is never cleared from here). `note` is the outcome line shown
 * right under the switch (what happened after the last Generate / Spawn).
 */
export function LeaderToggle({
  checked,
  onChange,
  disabled,
  keptName,
  leadVerb = 'leads — kept',
  note,
  noteTone = 'ok',
  compact
}: {
  checked: boolean
  onChange: (v: boolean) => void
  disabled?: boolean
  keptName?: string
  /** Words after the name on the read-only line ("leads — kept" / "leads the team"). */
  leadVerb?: string
  note?: string
  noteTone?: 'ok' | 'warn'
  /** Smaller type for tight spots (office header strip). */
  compact?: boolean
}): JSX.Element {
  const fs = compact ? 'var(--fs-meta)' : 'var(--fs-desc)'
  const noteEl = note ? (
    <div role="status" style={{ fontSize: fs, marginTop: 4, lineHeight: 1.45, color: noteTone === 'warn' ? 'var(--st-needsyou)' : 'var(--st-running)' }}>
      {note}
    </div>
  ) : null

  if (keptName) {
    return (
      <div style={{ fontSize: fs, color: 'var(--tx-2)', lineHeight: 1.45 }}>
        <span title={LEADER_HELP}>
          <span aria-hidden style={{ color: 'var(--leader)' }}>★</span> <strong>{keptName}</strong> {leadVerb}
        </span>
        <span className="ad-compact-hide" style={{ color: 'var(--tx-dim)' }}> · {LEADER_HELP}</span>
        {noteEl}
      </div>
    )
  }

  return (
    <div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label="Include a team leader"
        title={LEADER_HELP}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 9,
          background: 'transparent',
          border: 'none',
          padding: 0,
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.6 : 1,
          fontFamily: 'var(--font-sans)'
        }}
      >
        <span
          aria-hidden
          style={{
            position: 'relative',
            flex: '0 0 auto',
            width: 34,
            height: 18,
            borderRadius: 'var(--r-pill)',
            background: checked ? 'var(--accent)' : 'var(--bg-input)',
            border: `1px solid ${checked ? 'var(--accent)' : 'var(--bd-1)'}`,
            transition: 'background var(--dur) var(--ease)'
          }}
        >
          <span
            style={{
              position: 'absolute',
              top: 1,
              left: checked ? 17 : 1,
              width: 14,
              height: 14,
              borderRadius: '50%',
              background: checked ? 'var(--tx-onaccent)' : 'var(--tx-4)',
              transition: 'left var(--dur) var(--ease)'
            }}
          />
        </span>
        <span style={{ fontSize: fs, fontWeight: 600, color: 'var(--tx-2)' }}>Include a team leader</span>
      </button>
      <div className="ad-compact-hide" style={{ fontSize: fs, color: 'var(--tx-dim)', marginTop: 2, paddingLeft: 43, lineHeight: 1.45 }}>{LEADER_HELP}</div>
      {noteEl && <div style={{ paddingLeft: 43 }}>{noteEl}</div>}
    </div>
  )
}
