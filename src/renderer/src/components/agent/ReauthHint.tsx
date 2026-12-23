import React from 'react'
import { Button, Icon, Modal, StatusDot } from '@renderer/ui'
import { RUNS_ELSEWHERE_NOTE, UNSEEN_LOOP_LOCK_NOTE, reauthNoFolderText } from '@renderer/services/model'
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
 * SignInHelpModal — the same help as a dialog, for a list (Fleet) with no pane.
 *
 * Retry never starts a loop for a character that runs on another computer: the
 * caller's onRetry is agentStore.retryAfterSignIn, which looks again first, and
 * `elsewhere` shows "Running on another computer" with no button at all.
 */
export function ReauthHint({ provider, noFolder = false }: { provider?: string; noFolder?: boolean }): React.JSX.Element {
  const auth = providerAuthFor(provider || 'claude')
  const [copied, setCopied] = React.useState<'idle' | 'ok' | 'fail'>('idle')
  if (noFolder) {
    return (
      <span style={{ display: 'block', marginTop: 4, fontWeight: 400, color: 'var(--tx-2)', lineHeight: 1.6 }}>
        {reauthNoFolderText(auth.label)}
      </span>
    )
  }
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
      {' '}and follow the login. It carries on by itself once the login is back; if it does not, retry.
    </span>
  )
}

/** What a retry did (agentStore.retryAfterSignIn). */
export type RetryOutcome = 'restarted' | 'resumed' | 'elsewhere' | 'locked'

export interface ReauthBannerProps {
  /** Who is waiting ("QA Tester"). */
  name: string
  /** The provider that asked for the sign-in. */
  provider?: string
  /** It runs on another computer: explain, and offer nothing to start here. */
  elsewhere?: boolean
  /** Restart the agent now that the user has signed in. Leave out when nothing of
   *  this app runs it (no folder here): no command and no retry — it may run elsewhere. */
  onRetry?: () => void | RetryOutcome | Promise<void | RetryOutcome>
  /** A guided sign-in for this provider (grok's device-code terminal), when there is one. */
  onSignIn?: () => void
  /** Keep the content in the chat column (Modern: 860px, centred) instead of the full pane. */
  column?: boolean
}

function useRetry(onRetry: ReauthBannerProps['onRetry']): { busy: boolean; outcome: RetryOutcome | null; error: string; retry: () => Promise<void> } {
  const [busy, setBusy] = React.useState(false)
  const [outcome, setOutcome] = React.useState<RetryOutcome | null>(null)
  const [error, setError] = React.useState('')
  const retry = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setOutcome(null)
    setError('')
    try { setOutcome((await onRetry?.()) || null) }
    catch (e) { setError(String((e as Error)?.message ?? e)) }
    finally { setBusy(false) }
  }
  return { busy, outcome, error, retry }
}

function ElsewhereText({ name, label }: { name: string; label: string }): React.JSX.Element {
  return (
    <>
      {RUNS_ELSEWHERE_NOTE}: {name} is not started from this one.
      <span style={{ display: 'block', marginTop: 4, fontWeight: 400, color: 'var(--tx-2)', lineHeight: 1.6 }}>
        Sign in to {label} on the computer that runs it. There is nothing to restart here.
      </span>
    </>
  )
}

export function ReauthBanner({ name, provider, elsewhere = false, onRetry, onSignIn, column = false }: ReauthBannerProps): React.JSX.Element {
  const auth = providerAuthFor(provider || 'claude')
  const { busy, outcome, error, retry } = useRetry(onRetry)
  const away = elsewhere || outcome === 'elsewhere'
  return (
    <div role="alert" style={{ background: 'var(--st-needsyou-wash)', borderBottom: '1px solid var(--st-needsyou-bd)' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: 12,
          flexWrap: 'wrap',
          padding: '12px 16px',
          boxSizing: 'border-box',
          // The text and its button stay together in the reading column on a wide window.
          ...(column ? { maxWidth: 908, margin: '0 auto' } : {})
        }}
      >
        <StatusDot status="needs-you" size={6} style={{ marginTop: 6 }} />
        <span style={{ flex: '1 1 280px', minWidth: 0, fontSize: 'var(--fs-meta)', color: 'var(--st-needsyou-ink)', fontWeight: 600 }}>
          {away ? (
            <ElsewhereText name={name} label={auth.label} />
          ) : (
            <>
              {name} is paused: {auth.label} asked you to sign in again.
              {onSignIn
                ? <span style={{ display: 'block', marginTop: 4, fontWeight: 400, color: 'var(--tx-2)', lineHeight: 1.6 }}>Sign in, then retry. Its work carries on where it stopped.</span>
                : <ReauthHint provider={provider} noFolder={!onRetry} />}
              {outcome === 'resumed' && <span role="status" style={{ display: 'block', marginTop: 4, fontWeight: 400, color: 'var(--tx-2)' }}>It is already running again. Nothing to restart.</span>}
              {outcome === 'locked' && <span role="status" style={{ display: 'block', marginTop: 4, fontWeight: 400, color: 'var(--tx-2)' }}>{UNSEEN_LOOP_LOCK_NOTE}</span>}
              {error && <span role="status" style={{ display: 'block', marginTop: 4, fontWeight: 400, color: 'var(--tx-2)' }}>{error}</span>}
            </>
          )}
        </span>
        {!away && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {onSignIn && (
              <Button size="sm" variant="primary" onClick={onSignIn}>
                Sign in to {auth.label}…
              </Button>
            )}
            {onRetry && (
              <Button size="sm" variant={onSignIn ? 'secondary' : 'primary'} disabled={busy} onClick={() => void retry()}>
                <Icon name="restart" size={11} color={onSignIn ? undefined : 'var(--tx-onaccent)'} /> {busy ? 'Checking…' : "I've signed in — retry"}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export interface SignInHelpModalProps {
  open: boolean
  onClose: () => void
  name?: string
  provider?: string
  elsewhere?: boolean
  onRetry: () => void | RetryOutcome | Promise<void | RetryOutcome>
  /** "Open agent" — the full page, for the log. */
  onOpenAgent?: () => void
}

/** The sign-in help as a dialog: provider, command + Copy, and the checked retry. */
export function SignInHelpModal({ open, onClose, name = 'This agent', provider, elsewhere = false, onRetry, onOpenAgent }: SignInHelpModalProps): React.JSX.Element {
  const auth = providerAuthFor(provider || 'claude')
  const { busy, outcome, error, retry } = useRetry(onRetry)
  const away = elsewhere || outcome === 'elsewhere'
  React.useEffect(() => { if (outcome === 'restarted') onClose() }, [outcome]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={away ? RUNS_ELSEWHERE_NOTE : `Sign in to ${auth.label}`}
      subtitle={away ? undefined : `${name} is paused until you do`}
      width={480}
      footer={
        <div style={{ display: 'flex', gap: 8, width: '100%', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          {onOpenAgent && <Button variant="ghost" size="sm" onClick={onOpenAgent}>Open agent</Button>}
          {away
            ? <Button variant="primary" size="sm" onClick={onClose}>OK</Button>
            : (
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void retry()}>
                <Icon name="restart" size={11} color="var(--tx-onaccent)" /> {busy ? 'Checking…' : "I've signed in — retry"}
              </Button>
            )}
        </div>
      }
    >
      <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-1)', lineHeight: 1.55 }}>
        {away ? (
          <>{name} is online from another computer, so this one will not start it. Sign in to {auth.label} on the computer that runs it.</>
        ) : (
          <>
            {auth.label} asked {name} to sign in again.
            <ReauthHint provider={provider} />
            {outcome === 'resumed' && <div role="status" style={{ marginTop: 8, color: 'var(--st-good-ink)' }}>✓ It is already running again. Nothing to restart.</div>}
            {outcome === 'locked' && <div role="status" style={{ marginTop: 8, color: 'var(--tx-2)' }}>{UNSEEN_LOOP_LOCK_NOTE}</div>}
            {error && <div role="status" style={{ marginTop: 8, color: 'var(--tx-2)' }}>{error}</div>}
          </>
        )}
      </div>
    </Modal>
  )
}

export default ReauthHint
