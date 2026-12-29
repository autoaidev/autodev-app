import React from 'react'
import { useOfficeConnection } from '@renderer/services/officeService'
import { useAgent, useAgentElapsed, useFleetCounts } from '@renderer/services/agentStore'
import { useSelectedAgentPath } from '@renderer/services/agentSelection'
import { useAppActions } from '@renderer/services/appActions'
import { openFirstNeeds, useSidebar } from '@renderer/services/sidebarSlot'
import { agentHeadline } from '@renderer/services/model'
import type { NavId } from '@renderer/nav'
import { statusItems, type StatusItem } from './statusModel'

/**
 * ModernStatusBar — the thin bar along the bottom of the Modern skin: the office
 * connection, how many agents run and how many need you on the left; the open
 * conversation (time on its task, who, provider, model) on the right. Items with
 * nothing true to say are hidden (statusModel). Rendered once by App.
 */
export function ModernStatusBar({ activeNav, onNav }: { activeNav: NavId; onNav: (id: NavId) => void }): React.JSX.Element {
  const conn = useOfficeConnection()
  const counts = useFleetCounts()
  const { subject: officeSubject, needs } = useSidebar()
  const { focusAttention } = useAppActions()
  const selectedPath = useSelectedAgentPath()
  // useAgent, not useAgents().find: the bar is on every screen and should re-render
  // when the open agent changes, not on every change anywhere in the fleet.
  const agent = useAgent(activeNav === 'agents' ? selectedPath : undefined)
  const elapsed = useAgentElapsed(agent?.path)

  const subject = agent
    ? { name: agentHeadline(agent), provider: agent.effectiveProvider || agent.provider, model: agent.model, elapsedMs: elapsed }
    : activeNav === 'office' && officeSubject
      ? { name: officeSubject.name, where: officeSubject.office, provider: officeSubject.provider, model: officeSubject.model }
      : null
  // The sidebar's NEEDS YOU block counts office characters too; when it is there,
  // the bar says the same number.
  const { left, right } = statusItems({ conn, counts: needs >= 0 ? { ...counts, needsYou: needs } : counts, subject })

  const act = (it: StatusItem): void => {
    if (it.action === 'office') onNav('office')
    else if (it.action === 'fleet') onNav('fleet')
    else if (it.action === 'attention' && !openFirstNeeds()) focusAttention()
  }
  const item = (it: StatusItem): React.JSX.Element => {
    const body = (
      <>
        {it.dot && <span className={'md-status__dot is-' + it.tone} aria-hidden />}
        {it.text}
      </>
    )
    return it.action ? (
      <button key={it.key} type="button" className={'md-status__item is-action is-' + it.tone} title={it.title} onClick={() => act(it)}>
        {body}
      </button>
    ) : (
      <span key={it.key} className={'md-status__item is-' + it.tone} title={it.title}>
        {body}
      </span>
    )
  }

  return (
    <footer className="md-status" aria-label="Status">
      <div className="md-status__side">{left.map(item)}</div>
      <div className="md-status__side is-right">{right.map(item)}</div>
    </footer>
  )
}

export default ModernStatusBar
