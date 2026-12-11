import { lazy, Suspense, type ComponentProps } from 'react'
import type TerminalPaneImpl from './TerminalPane'

/**
 * TerminalPane, code-split: xterm (+ its CSS, ~390 KB) is the single largest part
 * of the renderer bundle and is only needed once a terminal is actually shown, so
 * it loads on first use instead of at app start-up. Once the chunk has loaded it
 * never suspends again, so a kept-alive pane (and its PTY) is never remounted.
 */
const Impl = lazy(() => import('./TerminalPane'))

export default function TerminalPane(props: ComponentProps<typeof TerminalPaneImpl>): JSX.Element {
  return (
    <Suspense fallback={<div style={{ width: '100%', height: '100%', background: 'var(--surface-stage, #050608)' }} />}>
      <Impl {...props} />
    </Suspense>
  )
}
