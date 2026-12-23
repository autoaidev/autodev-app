import React from 'react'
import { Icon } from './Icon'
import { Button } from './Button'

/**
 * ErrorBoundary — the resilience seam for the keep-alive shell.
 *
 * A single render throw anywhere in a React tree unmounts the WHOLE tree back to
 * the nearest boundary. In this app that would white-screen every screen at once
 * and — because unmounting a live TerminalPane runs ptyKill — SIGKILL every live
 * PTY across every view. Wrapping each keep-alive view layer in its own boundary
 * contains the blast radius: the crashing view shows a local fallback card while
 * its SIBLING layers stay mounted and their child shells keep running.
 *
 * Pass a `resetKey` (we feed it `nav`): when it changes, a previously caught
 * error is cleared so the view re-renders on the next navigation. `resetKey` is a
 * plain prop, NOT React `key`, so a healthy boundary never remounts its children
 * on navigation — that would be exactly the PTY teardown we are avoiding.
 */
export interface ErrorBoundaryProps {
  children: React.ReactNode
  /** Changing this clears a caught error (we pass the active nav id). */
  resetKey?: unknown
  /** Optional screen name shown in the fallback ("Agents ran into a problem"). */
  label?: string
  /**
   * A way out. Two screens bring their own top bar, so when one of them crashes the
   * navigation is gone with it and "Try again" was the only control on the window —
   * a dead end when the retry crashes again. Give it somewhere else to go.
   */
  onLeave?: () => void
  /** Label for that button, e.g. "Go to Office". */
  leaveLabel?: string
}

interface ErrorBoundaryState {
  error: Error | null
  /** How many times in a row the screen crashed (a retry that crashes again counts). */
  attempts: number
}

/** The fallback's words — plain, and honest about what a retry did. Exported for tests. */
export function errorFallbackCopy(label: string | undefined, attempts: number): { title: string; body: string } {
  const what = label ? `The ${label} screen` : 'This screen'
  return attempts > 1
    ? {
        title: `${what} still can’t be shown`,
        body: 'Trying again did not help. The rest of the app works, and agents that are running keep running. Open another screen, or quit and reopen AutoDev.'
      }
    : {
        title: `${what} ran into a problem`,
        body: 'Something went wrong while drawing this screen. The rest of the app works, and agents that are running keep running.'
      }
}

/** What a navigation leaves behind: no error, and no memory of earlier crashes. Exported for tests. */
export function stateAfterNavigation(): { error: null; attempts: 0 } {
  return { error: null, attempts: 0 }
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, attempts: 0 }
  private healthyTimer: number | undefined

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // Fallback owns the UI; log for diagnosis so the throw isn't swallowed silently.
    console.error('[ErrorBoundary] render crashed:', error, info.componentStack)
    window.clearTimeout(this.healthyTimer)
    this.setState((s) => ({ attempts: s.attempts + 1 }))
  }

  componentDidUpdate(prev: ErrorBoundaryProps): void {
    // Navigation is a fresh start: clear the error AND the crash count. Left as it
    // was, the next, unrelated crash opened with "Trying again did not help".
    if (prev.resetKey !== this.props.resetKey && (this.state.error || this.state.attempts)) {
      window.clearTimeout(this.healthyTimer)
      this.setState(stateAfterNavigation())
    }
  }

  componentWillUnmount(): void {
    window.clearTimeout(this.healthyTimer)
  }

  private reset = (): void => {
    this.setState({ error: null })
    // A screen that then stays up is healthy again: the next crash is a first one.
    window.clearTimeout(this.healthyTimer)
    this.healthyTimer = window.setTimeout(() => {
      if (!this.state.error) this.setState({ attempts: 0 })
    }, 10_000)
  }

  render(): React.ReactNode {
    const { error, attempts } = this.state
    if (!error) return this.props.children

    const { title, body } = errorFallbackCopy(this.props.label, attempts)
    const again = attempts > 1
    return (
      <div
        role="alert"
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
          background: 'var(--bg-0)'
        }}
      >
        <div
          style={{
            maxWidth: 440,
            width: '100%',
            display: 'flex',
            flexDirection: 'column',
            gap: 16,
            background: 'var(--bg-elev)',
            border: '1px solid var(--bd-1)',
            borderRadius: 'var(--r-card)',
            padding: 24
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Icon name="warn" size={16} color="var(--st-needsyou)" />
              <span style={{ fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-panel-title)', fontWeight: 600, color: 'var(--tx-hi)' }}>
                {title}
              </span>
            </div>
            <div style={{ fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-body)', color: 'var(--tx-2)', lineHeight: 1.5 }}>
              {body}
            </div>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {/* After a retry that crashed again, the way out is the main action. */}
            <Button variant={again && this.props.onLeave ? 'secondary' : 'primary'} onClick={this.reset}>
              <Icon name="refresh" size={12} /> Try again
            </Button>
            {this.props.onLeave && (
              <Button variant={again ? 'primary' : 'secondary'} onClick={this.props.onLeave}>
                {this.props.leaveLabel || 'Open another screen'}
              </Button>
            )}
          </div>
          {/* The raw error helps support, not the user: one click away, never the headline. */}
          <details>
            <summary style={{ fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-desc)', color: 'var(--tx-3)', cursor: 'pointer' }}>
              Technical details
            </summary>
            <div
              style={{
                marginTop: 8,
                fontFamily: 'var(--font-mono)',
                fontSize: 'var(--fs-tiny)',
                color: 'var(--tx-3)',
                wordBreak: 'break-word',
                lineHeight: 1.5,
                userSelect: 'text'
              }}
            >
              {error.message || String(error)}
            </div>
          </details>
        </div>
      </div>
    )
  }
}

export default ErrorBoundary
