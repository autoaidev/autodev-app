import React from 'react'
import { Icon, type IconName } from '@renderer/ui'

/**
 * Modern skin — the one empty state of a content pane: a quiet glyph, a title that
 * names the situation, a sentence that says what to do, and (when there is one) the
 * action itself. Replaces the bare one-line notes ("Select an office…") that left a
 * new user with nothing to press. Rendered only while the Modern skin is on.
 */
export function ModernEmpty({ icon, title, children, action }: {
  icon: IconName
  title: string
  children?: React.ReactNode
  /** The next step, usually one primary Button. */
  action?: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="md-empty" role="status">
      <div className="md-empty__glyph" aria-hidden><Icon name={icon} size={22} /></div>
      <div className="md-empty__title">{title}</div>
      {children ? <div className="md-empty__body">{children}</div> : null}
      {action ? <div className="md-empty__action">{action}</div> : null}
    </div>
  )
}

export default ModernEmpty
