import React, { useEffect, useState } from 'react'
import { Button } from '@renderer/ui'
import { useAppActions } from '@renderer/services/appActions'
import { loadCloudAgents, refreshCloudAgents, saveCloudAgents, useCloudAgentsAccount } from '@renderer/services/cloudAgentsAccount'
import { onSettingsFocus, takeSettingsFocus } from '@renderer/lib/workspace'
import { formatCreditLine, SIGN_IN_EPHEMERAL, SIGN_IN_REMOTE, UNSUPPORTED_SETTINGS_NOTE, type CloudAgentKind } from '../../../../shared/cloudAgentsAccount'

/**
 * Settings → Remote & ephemeral agents. The switches are the account preference
 * (`PUT /api/account/cloud-agents`), not a local setting. Availability and the
 * reason come from the server. Signed out: the section stays, with Sign in and
 * the switches disabled. An older Pixel Office (404) shows a neutral note and
 * no switches — both kinds stay available to the pickers.
 */
export function CloudAgentsSection({ active = true }: { active?: boolean }): JSX.Element {
  const actions = useAppActions()
  const { key, view } = useCloudAgentsAccount()
  const [busy, setBusy] = useState<'remote' | 'ephemeral' | null>(null)
  const [error, setError] = useState('')
  const sectionRef = React.useRef<HTMLDivElement | null>(null)

  // Re-read when Settings is actually on screen. The section stays mounted, so
  // mount alone would keep the answer from the first visit.
  useEffect(() => {
    if (!active) return
    refreshCloudAgents()
  }, [active, key])

  // "Turned off in settings" in Add character lands on this section.
  useEffect(() => {
    if (!active) return
    const scroll = (): void => {
      sectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
    const onFocus = (t: string): void => {
      if (t !== 'cloud-agents') return
      takeSettingsFocus('cloud-agents')
      window.setTimeout(scroll, 90)
    }
    if (takeSettingsFocus('cloud-agents')) window.setTimeout(scroll, 90)
    return onSettingsFocus(onFocus)
  }, [active])

  const account = view.state === 'ok' ? view.account : null
  const signedOut = view.state === 'signed-out'
  const unsupported = view.state === 'unsupported'
  const neutral = view.state === 'loading' || view.state === 'error'
  const switchesDisabled = !account || busy !== null || neutral
  const creditLine = account ? formatCreditLine(account.credit) : null

  const toggle = async (which: 'remote' | 'ephemeral'): Promise<void> => {
    if (!account || busy) return
    const next = {
      remote_enabled: which === 'remote' ? !account.remote.enabled : account.remote.enabled,
      ephemeral_enabled: which === 'ephemeral' ? !account.ephemeral.enabled : account.ephemeral.enabled
    }
    setBusy(which)
    setError('')
    const r = await saveCloudAgents(next, key).catch((e: unknown) => ({ error: String((e as Error)?.message ?? e) }))
    setBusy(null)
    if ('error' in r) setError(r.error)
  }

  const remote = account?.remote ?? (unsupported ? availableKind() : signedOut ? signedOutKind('remote') : null)
  const ephemeral = account?.ephemeral ?? (unsupported ? availableKind() : signedOut ? signedOutKind('ephemeral') : null)
  const credit = account?.credit ?? null

  return (
    <div ref={sectionRef} style={card}>
      {view.state === 'loading' && !account && <div style={{ ...body, marginTop: 0, marginBottom: 16 }}>Checking your Pixel Office account…</div>}

      {view.state === 'error' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', marginBottom: 16 }}>
          <div role="alert" style={{ ...body, marginTop: 0, color: 'var(--st-error-bright)', flex: '1 1 200px' }}>
            Couldn’t read these settings from your Pixel Office: {view.message}
          </div>
          <Button variant="secondary" size="sm" onClick={() => void loadCloudAgents(key)}>Retry</Button>
        </div>
      )}

      {unsupported && (
        <div style={{ ...body, marginTop: 0, marginBottom: 16 }}>{UNSUPPORTED_SETTINGS_NOTE} Both kinds can be used; each office decides.</div>
      )}

      {signedOut && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', marginBottom: 16 }}>
          <div style={{ ...body, flex: '1 1 220px', marginTop: 0, color: 'var(--tx-2)' }}>
            These run on your Pixel Office account. Sign in to use them and to change the switches below.
          </div>
          <Button variant="primary" size="sm" onClick={() => actions.navigate('office')}>Sign in</Button>
        </div>
      )}

      {/* Included cloud time: a labelled meter, so "how much is left" is one glance. */}
      {credit && creditLine && <CreditMeter used={credit.used_minutes} included={credit.included_minutes} line={creditLine} />}

      {/* One row per kind: what it is, whether you can use it (and why not), its switch. */}
      <KindRow
        label="Remote agents"
        what="Stay up between tasks on their own cloud computer."
        kind={remote}
        showSwitch={!unsupported}
        neutral={neutral}
        disabled={switchesDisabled}
        busy={busy === 'remote'}
        signedOut={signedOut}
        first={!(credit && creditLine)}
        onToggle={() => void toggle('remote')}
      />
      <KindRow
        label="Ephemeral agents"
        what="Run one task on a cloud computer, then are deleted."
        kind={ephemeral}
        showSwitch={!unsupported}
        neutral={neutral}
        disabled={switchesDisabled}
        busy={busy === 'ephemeral'}
        signedOut={signedOut}
        onToggle={() => void toggle('ephemeral')}
      />
      {/* The answer to a click, right under the switches. */}
      {error && <div role="alert" style={{ ...body, color: 'var(--st-error-bright)', marginTop: 8 }}>Not saved: {error}</div>}
      {account && (
        <div style={{ ...note, marginTop: 8 }}>
          The switches are saved on your Pixel Office account. Off stops this app, the command line and team leaders from starting new ones.
        </div>
      )}
    </div>
  )
}

function signedOutKind(which: 'remote' | 'ephemeral'): CloudAgentKind {
  return which === 'remote'
    ? { available: false, enabled: false, reason: SIGN_IN_REMOTE }
    : { available: false, enabled: false, reason: SIGN_IN_EPHEMERAL }
}

function availableKind(): CloudAgentKind {
  return { available: true, enabled: true, reason: null }
}

/**
 * Included cloud time. It reads as TIME LEFT: the label says "left", the big figure
 * is what remains, and the bar is a tank that EMPTIES toward the left edge (the fill
 * is what is left; the track is what was used), with "used up" / "full" under its ends.
 */
function CreditMeter({ used, included, line }: { used: number; included: number; line: string }): JSX.Element {
  const left = included > 0 ? Math.max(0, Math.min(1, (included - used) / included)) : 0
  const low = left <= 0.1
  // "1 h 15 min of 2 h left · resets Dec 31" → the figure, and the rest as a note.
  const [figure, ...rest] = line.split(' · ')
  return (
    <div style={{ marginBottom: 16 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
        <span style={rowLabel}>Cloud time left this period</span>
        <span style={{ ...rowLabel, color: low ? 'var(--st-needsyou-ink)' : 'var(--tx-1)', fontVariantNumeric: 'tabular-nums' }}>{figure}</span>
      </div>
      <div
        role="progressbar"
        aria-label="Cloud time left"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(left * 100)}
        aria-valuetext={figure}
        style={{ marginTop: 8, height: 8, borderRadius: 'var(--r-pill)', background: 'var(--bg-input)', border: '1px solid var(--bd-1)', overflow: 'hidden' }}
      >
        <div style={{ width: `${left * 100}%`, height: '100%', background: low ? 'var(--st-needsyou)' : 'var(--accent)', transition: 'width .25s ease-out' }} />
      </div>
      <div style={{ ...note, marginTop: 4, display: 'flex', justifyContent: 'space-between', gap: 16 }}>
        <span>{left === 0 ? 'Used up — agents on this computer are not affected' : `${Math.round(left * 100)}% left`}</span>
        <span>{rest.join(' · ')}</span>
      </div>
    </div>
  )
}

function KindRow(props: {
  label: string
  what: string
  /** null while the first answer is loading or after an error. */
  kind: CloudAgentKind | null
  showSwitch: boolean
  /** Loading or error: don't claim the switch is Off before the server answers. */
  neutral?: boolean
  disabled: boolean
  busy: boolean
  signedOut: boolean
  first?: boolean
  onToggle: () => void
}): JSX.Element {
  const { kind } = props
  const on = kind ? kind.enabled : false
  const active = on && !props.disabled && !props.neutral
  const knobLeft = props.neutral ? 9 : on ? 17 : 1
  // Why it can't be used, in words. The server's reason wins; the two cases the
  // app can explain itself (switched off here, signed out) get a next step.
  let status: React.ReactNode = null
  if (kind) {
    if (kind.available) status = <span style={{ color: 'var(--st-good-ink)' }}>✓ Ready to use</span>
    // Signed out: the line above the rows already says it once, with the button.
    else if (props.signedOut) status = null
    else if (!kind.enabled) status = <span style={{ color: 'var(--tx-3)' }}>Off — turn the switch on to use them</span>
    else status = <span style={{ color: 'var(--st-needsyou-ink)' }}>Can’t be used right now{kind.reason ? ` — ${kind.reason}` : ''}</span>
  }
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 16, padding: '16px 0', borderTop: props.first ? 'none' : '1px solid var(--bd-2)' }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={rowLabel}>{props.label}</div>
        <div style={body}>{props.what}</div>
        {status && <div style={{ ...body, color: undefined }}>{status}</div>}
      </div>
      {props.showSwitch && (
        <button
          type="button"
          role="switch"
          aria-checked={props.neutral ? false : on}
          aria-label={`Allow ${props.label.toLowerCase()}`}
          disabled={props.disabled}
          title={props.signedOut ? 'Sign in to change this' : undefined}
          onClick={props.onToggle}
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0,
            background: 'transparent', border: 'none', padding: 0,
            cursor: props.disabled ? 'default' : 'pointer', opacity: props.disabled ? 0.55 : 1
          }}
        >
          <span style={{ fontSize: 12, color: active ? 'var(--st-good-ink)' : 'var(--tx-4)', fontWeight: 600 }}>
            {props.busy ? 'Saving…' : props.neutral ? '…' : on ? 'On' : 'Off'}
          </span>
          <span
            aria-hidden
            style={{
              position: 'relative', width: 34, height: 18, borderRadius: 'var(--r-pill)',
              background: active ? 'var(--accent)' : 'var(--bg-input)',
              border: `1px solid ${active ? 'var(--accent)' : 'var(--bd-1)'}`
            }}
          >
            <span style={{
              position: 'absolute', top: 1, left: knobLeft, width: 14, height: 14,
              borderRadius: '50%', background: active ? 'var(--tx-onaccent)' : 'var(--tx-4)', transition: 'left .2s ease-out'
            }} />
          </span>
        </button>
      )}
    </div>
  )
}

/* Three type levels for the whole card: label, body, note. */
const rowLabel: React.CSSProperties = { fontSize: 13, fontWeight: 600, color: 'var(--tx-1)', lineHeight: 1.4 }
const body: React.CSSProperties = { fontSize: 12, color: 'var(--tx-3)', marginTop: 4, lineHeight: 1.5 }
const note: React.CSSProperties = { fontSize: 11, color: 'var(--tx-4)', lineHeight: 1.45 }
const card: React.CSSProperties = {
  background: 'var(--bg-panel)',
  border: '1px solid var(--bd-nav)',
  borderRadius: 9,
  padding: 'var(--pad-card)'
}
