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

  const showStatus = !!(account || signedOut || unsupported)
  const showSwitches = !unsupported

  return (
    <div ref={sectionRef} style={card}>
      {view.state === 'loading' && !account && <div style={desc}>Checking your Pixel Office account…</div>}

      {view.state === 'error' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div role="alert" style={{ ...desc, color: 'var(--st-error-bright)', flex: '1 1 200px' }}>{view.message}</div>
          <Button variant="secondary" size="sm" onClick={() => void loadCloudAgents(key)}>Retry</Button>
        </div>
      )}

      {unsupported && (
        <div style={desc}>{UNSUPPORTED_SETTINGS_NOTE}</div>
      )}

      {signedOut && (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap', marginBottom: 4 }}>
          <div style={{ flex: '1 1 220px', ...desc, marginTop: 0 }}>
            Sign in to choose whether remote and ephemeral agents can run on your account.
          </div>
          <Button variant="primary" size="sm" onClick={() => actions.navigate('office')}>Sign in</Button>
        </div>
      )}

      {showStatus && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: signedOut || unsupported ? 12 : 0, marginBottom: showSwitches ? 10 : 0 }}>
          <KindStatus label="Remote agents" kind={account?.remote ?? (unsupported ? availableKind() : signedOutKind('remote'))} />
          <KindStatus label="Ephemeral agents" kind={account?.ephemeral ?? (unsupported ? availableKind() : signedOutKind('ephemeral'))} />
          {creditLine && (
            <div style={{ fontSize: 12.5, color: 'var(--tx-2)', lineHeight: 1.45 }}>{creditLine}</div>
          )}
        </div>
      )}

      {showSwitches && (
        <>
          <SwitchRow
            label="Allow remote agents"
            desc="Remote agents stay up between tasks on their own cloud VM. Saved on your account — off stops this app, the CLI, and team leaders from starting new ones."
            on={account ? account.remote.enabled : false}
            neutral={neutral}
            disabled={switchesDisabled}
            busy={busy === 'remote'}
            onToggle={() => void toggle('remote')}
          />
          <SwitchRow
            label="Allow ephemeral agents"
            desc="Ephemeral agents run one task on a cloud VM and are deleted when that work is done. Same account preference as remote agents."
            on={account ? account.ephemeral.enabled : false}
            neutral={neutral}
            disabled={switchesDisabled}
            busy={busy === 'ephemeral'}
            onToggle={() => void toggle('ephemeral')}
            last
          />
        </>
      )}
      {error && <div role="alert" style={{ color: 'var(--st-error-bright)', fontSize: 11, marginTop: 8 }}>{error}</div>}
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

function KindStatus({ label, kind }: { label: string; kind: CloudAgentKind }): JSX.Element {
  return (
    <div>
      <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--tx-1)' }}>{label}</div>
      <div style={{ fontSize: 11.5, marginTop: 2, color: kind.available ? 'var(--st-running)' : 'var(--tx-3)', lineHeight: 1.45 }}>
        {kind.available ? 'Available' : 'Not available'}
        {!kind.available && kind.reason ? ` — ${kind.reason}` : ''}
      </div>
    </div>
  )
}

function SwitchRow(props: {
  label: string
  desc: string
  on: boolean
  /** Loading or error: don't claim the switch is Off before the server answers. */
  neutral?: boolean
  disabled: boolean
  busy: boolean
  last?: boolean
  onToggle: () => void
}): JSX.Element {
  const active = props.on && !props.disabled && !props.neutral
  const knobLeft = props.neutral ? 9 : props.on ? 17 : 1
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18, padding: '12px 0', borderTop: '1px solid var(--bd-2)', borderBottom: props.last ? 'none' : undefined }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--tx-1)' }}>{props.label}</div>
        <div style={desc}>{props.desc}</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={props.neutral ? false : props.on}
        aria-label={props.label}
        disabled={props.disabled}
        onClick={props.onToggle}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 9, flexShrink: 0,
          background: 'transparent', border: 'none', padding: 0,
          cursor: props.disabled ? 'default' : 'pointer', opacity: props.disabled ? 0.55 : 1
        }}
      >
        <span style={{ fontSize: 11.5, color: active ? 'var(--st-running)' : 'var(--tx-4)', fontWeight: 600 }}>
          {props.busy ? 'Saving…' : props.neutral ? '…' : props.on ? 'On' : 'Off'}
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
            borderRadius: '50%', background: active ? 'var(--tx-onaccent)' : 'var(--tx-4)', transition: 'left .12s ease'
          }} />
        </span>
      </button>
    </div>
  )
}

const card: React.CSSProperties = {
  background: 'var(--bg-panel)',
  border: '1px solid var(--bd-nav)',
  borderRadius: 9,
  padding: 'var(--pad-card)'
}
const desc: React.CSSProperties = { fontSize: 11, color: 'var(--tx-5)', marginTop: 3, lineHeight: 1.45 }
