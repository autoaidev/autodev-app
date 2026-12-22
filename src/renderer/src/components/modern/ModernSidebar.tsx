import React from 'react'
import { Icon, MenuButton, type IconName, type ContextMenuEntry } from '@renderer/ui'
import { ProviderOutagePill } from '@renderer/ui/ProviderOutagePill'
import { AppVersionLabel } from '@renderer/ui/AppShell'
import { requestNewOffice, setSidebarNav, setSidebarQuery, setSidebarSlot, useSidebar } from '@renderer/services/sidebarSlot'
import { useAppActions } from '@renderer/services/appActions'
import { useOfficeConnection } from '@renderer/services/officeService'
import { MAIN_NAV, SETTINGS_NAV, type NavId } from '@renderer/nav'
import { useAgents } from '@renderer/services/agentStore'
import { requestNewAgent, useSelectedAgentPath } from '@renderer/services/agentSelection'
import { agentHeadline } from '@renderer/services/model'
import { NavRow } from './OfficeNavigator'
import { accountInitials, filterRows, rowPreview, rowStatus } from './sidebarModel'
import './modern.css'

/**
 * ModernSidebar — the Modern skin's left column, rendered ONCE by App beside the
 * keep-alive view layers (the Classic skin has no such column; its navigation is
 * the top bar in AppShell).
 *
 * It is the app's office navigator. Top to bottom:
 *   • search and "+" (new agent / new office / generate a team);
 *   • the navigator itself — offices as foldable sections with their characters,
 *     then the agents that are in no office. That part is NOT rendered here: the
 *     Office view owns the offices, their state and every action on them, so it
 *     renders <OfficeNavigator> into the empty slot below through a portal
 *     (services/sidebarSlot). One owner, no copied state;
 *   • the other screens (Fleet, Sessions, Make app);
 *   • the signed-in Pixel Office account, Help and Settings.
 */

/** Screens listed at the bottom. Office and Agents are not here: the navigator
 *  above opens an office, a character's conversation, or a local agent directly. */
const DESTINATIONS = MAIN_NAV.filter((n) => n.id !== 'agents' && n.id !== 'office')

export function ModernSidebar({
  activeNav,
  onNav
}: {
  activeNav: NavId
  onNav: (id: NavId) => void
}): React.JSX.Element {
  const { openHelp } = useAppActions()
  const conn = useOfficeConnection()
  const { query, filled } = useSidebar()
  // The navigator normally arrives within a frame. Only when it stays away (the
  // Office view crashed and shows its error card) does the plain list step in.
  const [waited, setWaited] = React.useState(false)
  React.useEffect(() => {
    if (filled) { setWaited(false); return }
    const id = window.setTimeout(() => setWaited(true), 1200)
    return () => window.clearTimeout(id)
  }, [filled])

  // Tell the navigator which screen is showing (it decides which row is current).
  React.useEffect(() => {
    setSidebarNav(activeNav)
  }, [activeNav])
  React.useEffect(() => () => {
    setSidebarSlot(null)
    setSidebarQuery('')
  }, [])

  const account = conn.connected && conn.email ? conn.email : ''
  const initials = accountInitials(account)

  const addMenu: ContextMenuEntry[] = [
    {
      label: 'New agent in a folder',
      icon: 'folder',
      onClick: () => {
        onNav('agents')
        requestNewAgent()
      }
    },
    ...(conn.connected
      ? ([{ label: 'New office', icon: 'office', onClick: () => { onNav('office'); requestNewOffice() } }] as ContextMenuEntry[])
      : []),
    { label: 'Generate a team…', icon: 'sparkle', onClick: () => onNav('makeapp') }
  ]

  return (
    <aside className="md-side" aria-label="Offices, agents and navigation">
      <div className="md-side__head">
        <label className="md-search">
          <Icon name="search" size={13} />
          <input
            type="text"
            value={query}
            onChange={(e) => setSidebarQuery(e.target.value)}
            placeholder="Search"
            aria-label="Search offices and agents"
          />
        </label>
        <MenuButton
          label="New agent, office or team"
          icon="plus"
          items={addMenu}
          size={32}
          iconSize={14}
          iconColor="var(--tx-2)"
          quiet
          minWidth={210}
          className="md-add"
        />
      </div>

      <div className="md-side__pills">
        <ProviderOutagePill />
      </div>

      {/* The Office view renders the navigator into this element (a portal). */}
      <div className="md-list" ref={setSidebarSlot} style={filled || !waited ? undefined : { display: 'none' }} />
      {!filled && waited && <FallbackList activeNav={activeNav} />}

      <nav className="md-nav" aria-label="Screens">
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

/**
 * The sidebar's own list, shown only while the Office view's navigator is not there
 * (it, or the Office view that renders it, hit an error): the local agents, straight from the shared fleet store,
 * so the agents stay reachable. No office grouping — that data lives in the view
 * that is down.
 */
function FallbackList({ activeNav }: { activeNav: NavId }): React.JSX.Element {
  const agents = useAgents()
  const { query } = useSidebar()
  const selectedPath = useSelectedAgentPath()
  const { openAgent } = useAppActions()
  const open = React.useCallback((path: string) => openAgent({ path }), [openAgent])
  const rows = filterRows(agents, query)
  return (
    <div className="md-list">
      <div className="md-nav2">
        <div className="md-hint" role="status">
          <div className="md-hint__title">Offices can’t be shown</div>
          The list by office hit an error and is unavailable right now. Your agents on this computer are below.
        </div>
        <section className="md-sec" aria-label="Agents on this computer">
          <div className="md-sec__head">
            <div className="md-sec__name is-static">
              <span className="md-sec__title">On this computer</span>
              <span className="md-sec__live">{rows.length} {rows.length === 1 ? 'agent' : 'agents'}</span>
            </div>
          </div>
          <div role="list" className="md-sec__rows">
            {rows.map((a) => (
              <div key={a.path} role="listitem" className="md-list__item">
                <NavRow
                  pickKey={a.path}
                  onPick={open}
                  name={agentHeadline(a)}
                  idKey={a.path}
                  provider={a.provider}
                  avatarUrl={a.officeAvatarUrl}
                  avatarColor={a.officeColor}
                  dim={!a.running}
                  status={rowStatus(a)}
                  tone={a.activity === 'working' ? 'working' : a.running ? 'idle' : 'offline'}
                  preview={rowPreview(a).text}
                  selected={activeNav === 'agents' && a.path === selectedPath}
                />
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  )
}

export default ModernSidebar
