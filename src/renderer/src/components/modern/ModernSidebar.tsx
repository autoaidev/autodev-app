import React from 'react'
import { AgentAvatar, Icon, type IconName } from '@renderer/ui'
import { ProviderOutagePill } from '@renderer/ui/ProviderOutagePill'
import { AppVersionLabel } from '@renderer/ui/AppShell'
import { useAgents, useAgentsLoaded, useFleetCounts } from '@renderer/services/agentStore'
import { useSelectedAgentPath, requestNewAgent } from '@renderer/services/agentSelection'
import { useAppActions } from '@renderer/services/appActions'
import { useOfficeConnection } from '@renderer/services/officeService'
import { type AgentState, agentHeadline } from '@renderer/services/model'
import { MAIN_NAV, SETTINGS_NAV, type NavId } from '@renderer/nav'
import { accountInitials, filterRows, orderRows, rowPreview, rowStatus, rowTitle } from './sidebarModel'
import './modern.css'

/**
 * ModernSidebar — the Modern skin's left column, rendered ONCE by App beside the
 * keep-alive view layers (the Classic skin has no such column; its navigation is
 * the top bar in AppShell).
 *
 * Top to bottom: a search pill and "+" (new agent), the list of agents (the same
 * fleet the Agents view and Fleet show — services/agentStore), the app's other
 * destinations, and the signed-in Pixel Office account.
 *
 * It owns no agent state. Opening an agent goes through the typed app-actions bus
 * (openAgent → App brings the Agents view forward, AgentsView selects it); the
 * highlighted row is read back from services/agentSelection.
 */

/** Sidebar destinations: every top-nav item except Agents, which the list above
 *  already is. */
const DESTINATIONS = MAIN_NAV.filter((n) => n.id !== 'agents')

const Row = React.memo(function Row({
  agent,
  selected,
  onOpen
}: {
  agent: AgentState
  selected: boolean
  onOpen: (path: string) => void
}): React.JSX.Element {
  const preview = rowPreview(agent)
  const working = agent.activity === 'working'
  return (
    <button
      type="button"
      className={'md-row' + (selected ? ' is-selected' : '')}
      aria-current={selected ? 'true' : undefined}
      title={rowTitle(agent)}
      onClick={() => onOpen(agent.path)}
    >
      <AgentAvatar
        name={agent.name}
        idKey={agent.path}
        provider={agent.provider}
        size={44}
        ring={false}
        avatarUrl={agent.officeAvatarUrl}
        avatarColor={agent.officeColor}
        online={agent.online}
        // An offline character keeps its face, dimmed, instead of falling back to
        // initials — the list stays recognisable whoever is connected.
        showOffline
        dim={!agent.running || agent.online === false}
      />
      <span className="md-row__body">
        <span className="md-row__top">
          <span className="md-row__name">{agentHeadline(agent)}</span>
          <span className={'md-row__status' + (working ? ' is-working' : '')}>
            {working && <span className="md-row__dot" aria-hidden />}
            {rowStatus(agent)}
          </span>
        </span>
        <span className={'md-row__preview is-' + preview.tone}>{preview.text}</span>
      </span>
    </button>
  )
})

export function ModernSidebar({
  activeNav,
  onNav
}: {
  activeNav: NavId
  onNav: (id: NavId) => void
}): React.JSX.Element {
  const agents = useAgents()
  const loaded = useAgentsLoaded()
  const selectedPath = useSelectedAgentPath()
  const { needsYou } = useFleetCounts()
  const { openAgent, openHelp, focusAttention } = useAppActions()
  const conn = useOfficeConnection()
  const [query, setQuery] = React.useState('')

  const rows = React.useMemo(() => filterRows(orderRows(agents), query), [agents, query])
  const open = React.useCallback((path: string) => openAgent({ path }), [openAgent])

  const account = conn.connected && conn.email ? conn.email : ''
  const initials = accountInitials(account)

  return (
    <aside className="md-side" aria-label="Agents and navigation">
      <div className="md-side__head">
        <label className="md-search">
          <Icon name="search" size={13} />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search"
            aria-label="Search agents"
          />
        </label>
        <button
          type="button"
          className="md-icon"
          title="New agent"
          aria-label="New agent"
          onClick={() => {
            onNav('agents')
            requestNewAgent()
          }}
        >
          <Icon name="plus" size={14} />
        </button>
      </div>

      {needsYou > 0 && (
        <button type="button" className="md-needs" onClick={focusAttention}>
          <span className="md-needs__dot" aria-hidden />
          {needsYou === 1 ? '1 agent needs you' : `${needsYou} agents need you`}
        </button>
      )}
      <div className="md-side__pills">
        <ProviderOutagePill />
      </div>

      <div className="md-list" role="list">
        {rows.map((a) => (
          <div key={a.path} role="listitem" className="md-list__item">
            <Row agent={a} selected={activeNav === 'agents' && a.path === selectedPath} onOpen={open} />
          </div>
        ))}
        {loaded && agents.length === 0 && (
          <div className="md-list__empty">
            No agents yet. Use + to add one, or Make app to generate a team.
          </div>
        )}
        {agents.length > 0 && rows.length === 0 && <div className="md-list__empty">No agent matches “{query.trim()}”.</div>}
      </div>

      <nav className="md-nav" aria-label="Sections">
        {DESTINATIONS.map((n) => (
          <button
            key={n.id}
            type="button"
            className={'md-nav__item' + (activeNav === n.id ? ' is-active' : '')}
            aria-current={activeNav === n.id ? 'page' : undefined}
            onClick={() => onNav(n.id as NavId)}
          >
            {n.icon && <Icon name={n.icon as IconName} size={14} />}
            {n.label}
          </button>
        ))}
      </nav>

      <div className="md-side__foot">
        <button
          type="button"
          className="md-account"
          onClick={() => onNav('office')}
          title={account ? `Signed in to Pixel Office as ${account}` : 'Not signed in to a Pixel Office — open Office to connect'}
        >
          <span className="md-account__av" aria-hidden>
            {initials || <Icon name="agents" size={13} />}
          </span>
          <span className="md-account__text">
            <span className="md-account__name">{account || 'Not signed in'}</span>
            <AppVersionLabel />
          </span>
        </button>
        <button type="button" className="md-icon" title="Help & getting started" aria-label="Help & getting started" onClick={openHelp}>
          <Icon name="help" size={14} />
        </button>
        <button
          type="button"
          className={'md-icon' + (activeNav === SETTINGS_NAV.id ? ' is-active' : '')}
          title="Settings"
          aria-label="Settings"
          aria-current={activeNav === SETTINGS_NAV.id ? 'page' : undefined}
          onClick={() => onNav(SETTINGS_NAV.id as NavId)}
        >
          <Icon name="gear" size={15} />
        </button>
      </div>
    </aside>
  )
}

export default ModernSidebar
