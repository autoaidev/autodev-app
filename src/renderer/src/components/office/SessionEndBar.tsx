import type React from 'react'
import { useAppActions } from '@renderer/services/appActions'
import { providerAuthFor } from '@renderer/lib/providers'
import type { SessionEnd, SessionEndAction } from '../../../../shared/sessionEnd'
import { NODE_DOWNLOAD_URL } from '../../../../shared/sessionEnd'

const LABEL: Record<SessionEndAction, string> = {
  'sign-in': 'Sign in',
  'install-node': 'Install Node 22.12+',
  restart: 'Restart',
  'open-logs': 'Open logs'
}

/**
 * The buttons for a pane that just ended. The same row is used in the terminal
 * status line, on the character card, and in the agents table. Grok opens the
 * sign-in dialog. Every other provider is told its own command — the dialog is
 * grok's, and must not open for them.
 */
export function SessionEndBar({
  end,
  provider,
  onSignIn,
  onRestart,
  compact = false
}: {
  end: SessionEnd
  /** The character's provider id, used when the end text did not name one. */
  provider?: string
  onSignIn?: () => void
  onRestart?: () => void
  compact?: boolean
}): React.JSX.Element | null {
  const actions = useAppActions()
  if (!end.actions.length) return null
  const click = (action: SessionEndAction) => (e: React.MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    if (action === 'sign-in') {
      // 'other' means the tail did not name a provider. Use the character's.
      const named = end.provider && end.provider !== 'other' ? end.provider : null
      const grok = named === 'grok' || (named == null && /grok/i.test(provider || ''))
      if (grok) {
        onSignIn?.()
        return
      }
      const auth = providerAuthFor(named || provider || '')
      actions.toast(`${auth.label} needs sign-in. Run \`${auth.cmd}\`, then connect again.`)
      return
    }
    if (action === 'install-node') {
      void window.api?.openExternal?.(NODE_DOWNLOAD_URL)
      return
    }
    if (action === 'open-logs') {
      void window.api?.openLogsFolder?.()
      return
    }
    if (action === 'restart') onRestart?.()
  }
  return (
    <span
      style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}
      onClick={(e) => e.stopPropagation()}
    >
      {end.actions.map((action) => (
        <button
          key={action}
          type="button"
          onClick={click(action)}
          style={{
            padding: compact ? '2px 8px' : '4px 10px',
            borderRadius: 6,
            border: '1px solid var(--bd-strong)',
            background: 'var(--bg3)',
            color: action === 'sign-in' ? 'var(--st-needsyou-ink)' : 'var(--fg)',
            cursor: 'pointer',
            fontSize: compact ? 'var(--fs-tiny)' : 12,
            fontWeight: 650,
            whiteSpace: 'nowrap'
          }}
        >
          {LABEL[action]}
        </button>
      ))}
    </span>
  )
}
