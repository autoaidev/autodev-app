import React from 'react'
import { Button, Icon, StatusDot } from '@renderer/ui'
import { providerAuthFor } from '@renderer/lib/providers'

/**
 * How to sign a provider in again, in one place for every screen that shows an
 * agent paused for it (the Agents detail banner, the office conversation).
 *
 * ReauthHint — one line: names the provider, shows the exact login command and
 * copies it; the feedback lands ON the Copy button.
 * ReauthBanner — the amber strip around it, with the "I've signed in — retry"
 * button, for a conversation pane. Before it, an office character waiting for a
 * sign-in only said "Needs you" and offered nothing to do about it.
 */
export function ReauthHint({ provider }: { provider?: string }): React.JSX.Element {
  const auth = providerAuthFor(provider || 'claude')
  const [copied, setCopied] = React.useState<'idle' | 'ok' | 'fail'>('idle')
  const copy = (): void => {
    void navigator.clipboard?.writeText(auth.cmd).then(
      () => { setCopied('ok'); setTimeout(() => setCopied('idle'), 1600) },
      () => { setCopied('fail'); setTimeout(() => setCopied('idle'), 2400) }
    )
  }
  return (
    <span style={{ display: 'block', marginTop: 4, fontWeight: 400, color: 'var(--tx-2)', lineHeight: 1.6 }}>
      Sign in to {auth.label} on this computer: open a terminal, run{' '}
      <code style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-desc)', padding: '1px 5px', borderRadius: 4, background: 'var(--bg-input)', border: '1px solid var(--bd-1)', color: 'var(--tx-1)' }}>
        {auth.cmd}
      </code>{' '}
      <button
        type="button"
        onClick={copy}
        aria-label={`Copy the ${auth.label} login command`}
        style={{ all: 'unset', cursor: 'pointer', fontSize: 'var(--fs-desc)', fontWeight: 600, color: copied === 'ok' ? 'var(--st-running)' : copied === 'fail' ? 'var(--st-error)' : 'var(--accent-ink)', textDecoration: copied === 'idle' ? 'underline' : 'none', textUnderlineOffset: 3 }}
      >
        {copied === 'ok' ? 'Copied ✓' : copied === 'fail' ? 'Copy blocked — type it' : 'Copy'}
      </button>
      {' '}and follow the login. The agent resumes once you retry.
    </span>
  )
}

export interface ReauthBannerProps {
  /** Who is waiting ("QA Tester"). */
  name: string
  /** The provider that asked for the sign-in. */
  provider?: string
  /** Restart the agent now that the user has signed in. */
  onRetry: () => void | Promise<void>
  /** A guided sign-in for this provider (grok's device-code terminal), when there is one. */
  onSignIn?: () => void
}

export function ReauthBanner({ name, provider, onRetry, onSignIn }: ReauthBannerProps): React.JSX.Element {
  const auth = providerAuthFor(provider || 'claude')
  const [busy, setBusy] = React.useState(false)
  const retry = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try { await onRetry() } finally { setBusy(false) }
  }
  return (
    <div
      role="alert"
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 12,
        flexWrap: 'wrap',
        padding: '12px 16px',
        background: 'var(--st-needsyou-wash)',
        borderBottom: '1px solid var(--st-needsyou-bd)'
      }}
    >
      <StatusDot status="needs-you" size={6} style={{ marginTop: 6 }} />
      <span style={{ flex: '1 1 280px', minWidth: 0, fontSize: 'var(--fs-meta)', color: 'var(--st-needsyou-ink)', fontWeight: 600 }}>
        {name} is paused: {auth.label} asked you to sign in again.
        {onSignIn
          ? <span style={{ display: 'block', marginTop: 4, fontWeight: 400, color: 'var(--tx-2)', lineHeight: 1.6 }}>Sign in, then retry. Its work carries on where it stopped.</span>
          : <ReauthHint provider={provider} />}
      </span>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {onSignIn && (
          <Button size="sm" variant="primary" onClick={onSignIn}>
            Sign in to {auth.label}…
          </Button>
        )}
        <Button size="sm" variant={onSignIn ? 'secondary' : 'primary'} disabled={busy} onClick={() => void retry()}>
          <Icon name="restart" size={11} color={onSignIn ? undefined : 'var(--tx-onaccent)'} /> {busy ? 'Restarting…' : "I've signed in — retry"}
        </Button>
      </div>
    </div>
  )
}

export default ReauthHint
