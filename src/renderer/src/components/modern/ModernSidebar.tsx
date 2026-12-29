import React from 'react'
import { Icon, MenuButton, type IconName, type ContextMenuEntry } from '@renderer/ui'
import { ProviderOutagePill } from '@renderer/ui/ProviderOutagePill'
import { AppVersionLabel, PixelMark } from '@renderer/ui/AppShell'
import {
  requestNewOffice,
  requestSettingsSection,
  setSidebarNav,
  setSidebarQuery,
  setSidebarRail,
  setSidebarSlot,
  useSidebar
} from '@renderer/services/sidebarSlot'
import { useAppActions } from '@renderer/services/appActions'
import { useOfficeConnection } from '@renderer/services/officeService'
import { SETTINGS_NAV, type NavId } from '@renderer/nav'
import { useAgents } from '@renderer/services/agentStore'
import { requestNewAgent, useSelectedAgentPath } from '@renderer/services/agentSelection'
import { agentHeadline } from '@renderer/services/model'
import { NavRow } from './OfficeNavigator'
import { nextFocus } from './navModel'
import { accountInitials, agentDot, filterRows, rowPreview } from './sidebarModel'
import { isRail, onWidth, readCollapsed, toggleSide, writeCollapsed, type SideState } from './sidebarLayout'
import './modern.css'

/**
 * ModernSidebar — the Modern skin's left column, rendered ONCE by App beside the
 * keep-alive view layers (the Classic skin has no such column; its navigation is
 * the top bar in AppShell).
 *
 * Top to bottom:
 *   • a slim top row: show / hide the sidebar, the AutoDev mark, and "+" (new
 *     agent / new office / generate a team);
 *   • the primary rows: New agent, Search, then the screens (Fleet, Sessions, Make
 *     app, MCP servers);
 *   • the office navigator — NOT rendered here: the Office view owns the offices,
 *     their state and every action on them, so it renders <OfficeNavigator> into
 *     the empty slot below through a portal (services/sidebarSlot). One owner, no
 *     copied state;
 *   • the signed-in Pixel Office account, Help and Settings.
 *
 * Narrow windows get a 56px rail of icons instead (sidebarLayout): the sidebar is
 * never stacked above or below the content, whatever the window's shape.
 * ↑ / ↓ / Home / End move between the rows; ← / → fold an office.
 */

interface Screen {
  id: NavId | 'mcp'
  label: string
  icon: IconName
}

/** The screens listed under Search. Office and Agents are not here: the navigator
 *  below opens an office, a character's conversation, or a local agent directly. */
const SCREENS: Screen[] = [
  { id: 'fleet', label: 'Fleet', icon: 'fleet' },
  { id: 'sessions', label: 'Sessions', icon: 'clock' },
  { id: 'makeapp', label: 'Make app', icon: 'sparkle' },
  { id: 'mcp', label: 'MCP servers', icon: 'plug' }
]

const store = (): Storage | null => {
  try { return window.localStorage } catch { return null }
}

/** The window's inner width, live. */
function useWindowWidth(): number {
  const [w, setW] = React.useState(() => (typeof window === 'undefined' ? 1440 : window.innerWidth))
  React.useEffect(() => {
    let raf = 0
    const on = (): void => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => setW(window.innerWidth))
    }
    window.addEventListener('resize', on)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', on)
    }
  }, [])
  return w
}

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
  const width = useWindowWidth()
  const [side, setSide] = React.useState<SideState>(() => ({ collapsed: readCollapsed(store()), narrowOpen: false }))
  React.useEffect(() => setSide((s) => onWidth(width, s)), [width])
  const rail = isRail(width, side)
  React.useEffect(() => setSidebarRail(rail), [rail])
  const searchRef = React.useRef<HTMLInputElement>(null)
  const [focusSearch, setFocusSearch] = React.useState(false)

  const toggleRail = (): void => {
    setSide((s) => {
      const next = toggleSide(width, s)
      if (next.collapsed !== s.collapsed) writeCollapsed(store(), next.collapsed)
      return next
    })
  }
  // Search from the rail: open the sidebar, then put the caret in the box.
  React.useEffect(() => {
    if (!focusSearch || rail) return
    searchRef.current?.focus()
    setFocusSearch(false)
  }, [focusSearch, rail])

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
    setSidebarRail(false)
  }, [])

  const account = conn.connected && conn.email ? conn.email : ''
  const initials = accountInitials(account)

  const newAgent = (): void => {
    onNav('agents')
    requestNewAgent()
  }
  const addMenu: ContextMenuEntry[] = [
    { label: 'New agent in a folder', icon: 'folder', onClick: newAgent },
    ...(conn.connected
      ? ([{ label: 'New office', icon: 'office', onClick: () => { onNav('office'); requestNewOffice() } }] as ContextMenuEntry[])
      : []),
    { label: 'Generate a team…', icon: 'sparkle', onClick: () => onNav('makeapp') }
  ]

  const openScreen = (s: Screen): void => {
    if (s.id === 'mcp') {
      requestSettingsSection('mcp')
      onNav('settings')
      return
    }
    onNav(s.id)
  }

  // Roving focus: ↑ / ↓ / Home / End step through every row of the sidebar. A
  // NATIVE listener on purpose: the office rows are rendered by OfficeView through a
  // portal, and React sends a portal's events up OfficeView's tree, not this one —
  // a React onKeyDown here never saw a key pressed on an office or character row.
  const asideRef = React.useRef<HTMLElement>(null)
  React.useEffect(() => {
    const el = asideRef.current
    if (!el) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return
      const t = e.target as HTMLElement
      if (t.tagName === 'INPUT' && e.key !== 'ArrowDown') return
      if (t.closest('[role="menu"]')) return // an open menu moves its own focus
      const items = [...el.querySelectorAll<HTMLElement>('[data-nav]')].filter((n) => n.offsetParent !== null)
      const i = nextFocus(items.indexOf(t), e.key, items.length)
      if (i < 0) return
      e.preventDefault()
      // Scroll by hand ('nearest' + the rows' scroll-margin), so the ring is not cut
      // off at the list's edge.
      items[i]?.focus({ preventScroll: true })
      items[i]?.scrollIntoView({ block: 'nearest' })
    }
    el.addEventListener('keydown', onKey)
    return () => el.removeEventListener('keydown', onKey)
  }, [])

  return (
    <aside ref={asideRef} className={'md-side' + (rail ? ' is-rail' : '')} aria-label="Offices, agents and navigation">
      <div className="md-top">
        <button
          type="button"
          className="md-icon"
          aria-label={rail ? 'Show the sidebar' : 'Hide the sidebar'}
          title={rail ? 'Show the sidebar' : 'Hide the sidebar'}
          aria-expanded={!rail}
          onClick={toggleRail}
        >
          <Icon name="sidebar" size={16} />
        </button>
        {!rail && (
          <span className="md-brand">
            <PixelMark size={16} />
            <span className="md-brand__word">AutoDev</span>
          </span>
        )}
        {!rail && (
          <MenuButton
            label="New agent, office or team"
            icon="plus"
            items={addMenu}
            size={30}
            iconSize={14}
            iconColor="var(--tx-3)"
            quiet
            minWidth={210}
            className="md-add"
          />
        )}
      </div>

      <nav className="md-primary" aria-label="Screens">
        <button type="button" data-nav="" className="md-nav__item" onClick={newAgent} title={rail ? 'New agent' : undefined} aria-label={rail ? 'New agent' : undefined}>
          <Icon name="compose" size={15} />
          <span className="md-nav__label">New agent</span>
        </button>
        {rail ? (
          <button
            type="button"
            data-nav=""
            className="md-nav__item"
            title="Search"
            aria-label="Search offices and agents"
            onClick={() => { toggleRail(); setFocusSearch(true) }}
          >
            <Icon name="search" size={15} />
          </button>
        ) : (
          <label className="md-nav__item md-search">
            <Icon name="search" size={15} />
            <input
              ref={searchRef}
              type="text"
              data-nav=""
              value={query}
              onChange={(e) => setSidebarQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape' && query) { e.preventDefault(); setSidebarQuery('') } }}
              placeholder="Search"
              aria-label="Search offices and agents"
            />
          </label>
        )}
        {SCREENS.map((s) => {
          const on = s.id === 'mcp' ? false : activeNav === s.id
          return (
            <button
              key={s.id}
              type="button"
              data-nav=""
              className={'md-nav__item' + (on ? ' is-active' : '')}
              aria-current={on ? 'page' : undefined}
              title={rail ? s.label : undefined}
              aria-label={rail ? s.label : undefined}
              onClick={() => openScreen(s)}
            >
              <Icon name={s.icon} size={15} />
              <span className="md-nav__label">{s.label}</span>
            </button>
          )
        })}
      </nav>

      {!rail && (
        <div className="md-side__pills">
          <ProviderOutagePill />
        </div>
      )}

      {/* The Office view renders the navigator into this element (a portal). */}
      <div className="md-list" ref={setSidebarSlot} style={filled || !waited ? undefined : { display: 'none' }} />
      {!filled && waited && <FallbackList activeNav={activeNav} rail={rail} />}

      <div className="md-side__foot">
        <button
          type="button"
          data-nav=""
          className="md-account"
          onClick={() => onNav('office')}
          title={account ? `Signed in to Pixel Office as ${account}` : 'Not signed in to a Pixel Office — open Office to connect'}
        >
          <span className="md-account__av" aria-hidden>
            {initials || <Icon name="agents" size={13} />}
          </span>
          {!rail && (
            <span className="md-account__text">
              <span className="md-account__name">{account || 'Not signed in'}</span>
              <AppVersionLabel />
            </span>
          )}
        </button>
        <button type="button" data-nav="" className="md-icon" title="Help & getting started" aria-label="Help & getting started" onClick={openHelp}>
          <Icon name="help" size={15} />
        </button>
        <button
          type="button"
          data-nav=""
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
function FallbackList({ activeNav, rail }: { activeNav: NavId; rail: boolean }): React.JSX.Element {
  const agents = useAgents()
  const { query } = useSidebar()
  const selectedPath = useSelectedAgentPath()
  const { openAgent } = useAppActions()
  const open = React.useCallback((path: string) => openAgent({ path }), [openAgent])
  const rows = filterRows(agents, query)
  if (rail) return <div className="md-list" />
  return (
    <div className="md-list">
      <div className="md-nav2">
        <div className="md-hint" role="status">
          <div className="md-hint__title">Offices can’t be shown</div>
          The list by office hit an error and is unavailable right now. Your agents on this computer are below.
        </div>
        <section className="md-sec" aria-label="Agents on this computer">
          <div className="md-label is-static">
            <span className="md-label__text">On this computer</span>
            <span className="md-label__count">{rows.length}</span>
          </div>
          <div role="list" className="md-sec__rows">
            {rows.map((a) => (
              <div key={a.path} role="listitem" className="md-list__item">
                <NavRow
                  pickKey={a.path}
                  onPick={open}
                  name={agentHeadline(a)}
                  dot={agentDot(a)}
                  status=''
                  tone={a.activity === 'working' ? 'working' : a.running ? 'idle' : 'offline'}
                  dim={!a.running}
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
