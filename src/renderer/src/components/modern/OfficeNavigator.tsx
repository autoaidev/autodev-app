import React from 'react'
import { AgentAvatar, Icon, MenuButton, type ContextMenuEntry } from '@renderer/ui'
import { memoRow } from '@renderer/lib/stableMemo'
import { type AgentState, agentHeadline, needsUserAttention } from '@renderer/services/model'
import { useSelectedAgentPath } from '@renderer/services/agentSelection'
import { setSidebarFilled, useSidebar } from '@renderer/services/sidebarSlot'
import type { OfficeAgent, OfficeGroup } from '@renderer/components/office/officeTypes'
import { buildSections, liveLabel } from './navModel'
import { filterRows, rowPreview, rowStatus } from './sidebarModel'

/**
 * OfficeNavigator — the body of the Modern sidebar: every office as a foldable
 * section (name · live count · ⋯ menu) with its characters as rows, then the local
 * agents that belong to no office. Agents that need the user are repeated in a
 * pinned block on top, each with its office named.
 *
 * Presentational. OfficeView owns the data and the actions and renders this into
 * the sidebar through a portal (services/sidebarSlot) — it is the Classic rail's
 * office cards and the Chat view's character list, merged into one column.
 *
 * Memoised (memoRow): OfficeView re-renders on every poll and keystroke, so this
 * takes DATA props that are stable while nothing changed (memoised by the caller)
 * and callbacks that memoRow keeps current; each row is a memo too, with primitive
 * props and one shared click handler.
 */

export type RowTone = 'working' | 'attention' | 'waiting' | 'idle' | 'offline'

export interface NavRowView {
  /** One status word: Working / Idle / Offline / Needs you / Waiting for Grok. */
  status: string
  tone: RowTone
  /** One line under the name; '' for none. */
  preview: string
  /**
   * Pin it in "Needs you": only what the USER can unblock (a sign-in, a question).
   * A provider outage is not that — it recovers by itself — so it is never pinned.
   */
  pin: boolean
}

/** Where the office list stands. */
export type NavState = 'loading' | 'error' | 'signedOut' | 'ready'

/** Key of one character's row view. */
export const rowKey = (officeSlug: string, id: string): string => `${officeSlug}\u0000${id}`

export interface OfficeNavigatorProps {
  /** Offices in display order (this machine first — OfficeView's sections, flattened). */
  offices: OfficeGroup[]
  selectedSlug: string
  /** The focused character of the selected office. */
  focusedId: string
  /** rowKey(office, id) → what the row says. */
  rows: ReadonlyMap<string, NavRowView>
  /** The ⋯ menu of one office (the office-level actions). Built when it opens. */
  officeMenu: (g: OfficeGroup) => ContextMenuEntry[]
  /** office slug → a short note shown instead of the live count ("Starting…"). */
  notes: Readonly<Record<string, string>>
  onSelectOffice: (g: OfficeGroup) => void
  onSelectCharacter: (a: OfficeAgent) => void
  /** Local agents that are no office character. */
  loose: AgentState[]
  onOpenLoose: (path: string) => void
  state: NavState
  /** Not signed in to a Pixel Office → opens the sign-in screen. */
  onConnect: () => void
  /** Errors / "no offices yet" from the office list (OfficeView's own). */
  notices?: React.ReactNode
}

const OPEN_KEY = 'autodev.modern.navOpen'
const LOOSE = '\u0000loose'

function readOpen(): Record<string, boolean> {
  try {
    const v = JSON.parse(window.localStorage.getItem(OPEN_KEY) || '{}') as unknown
    return v && typeof v === 'object' ? (v as Record<string, boolean>) : {}
  } catch {
    return {}
  }
}

export interface NavRowProps {
  /** Handed back to onPick. */
  pickKey: string
  onPick: (key: string) => void
  name: string
  idKey: string
  provider?: string
  avatarUrl?: string
  avatarColor?: string
  dim: boolean
  status: string
  tone: RowTone
  preview: string
  /** Shown in the pinned "Needs you" block: which office the agent is in. */
  where?: string
  selected: boolean
  leader?: boolean
}

/** One row. No `title`: a native tooltip would pop up over the list wherever the
 *  pointer rests; the name is readable and the status is beside it. */
export const NavRow = React.memo(function NavRow(p: NavRowProps): React.JSX.Element {
  const amber = p.tone === 'attention'
  return (
    <button
      type="button"
      className={'md-row' + (p.selected ? ' is-selected' : '')}
      aria-current={p.selected ? 'true' : undefined}
      onClick={() => p.onPick(p.pickKey)}
    >
      <AgentAvatar
        name={p.name}
        idKey={p.idKey}
        provider={p.provider}
        size={38}
        ring={false}
        avatarUrl={p.avatarUrl}
        avatarColor={p.avatarColor}
        showOffline
        dim={p.dim}
      />
      <span className="md-row__body">
        <span className="md-row__top">
          <span className="md-row__name">
            {p.name}
            {p.leader && <span className="md-row__lead" role="img" aria-label="Team leader">★</span>}
          </span>
          {p.status && (
            <span className={'md-row__status is-' + p.tone}>
              {p.tone === 'working' && <span className="md-row__dot" aria-hidden />}
              {p.status}
            </span>
          )}
        </span>
        {(p.where || p.preview) && (
          <span className={'md-row__preview' + (amber ? ' is-attention' : '')}>
            {/* The reason first: a narrow sidebar cuts this line, and "Needs sign-in" is
                the part the user has to read (it used to end "Test Office 2 · Nee…"). */}
            {p.where ? (p.preview ? `${p.preview} · ${p.where}` : p.where) : p.preview}
          </span>
        )}
      </span>
    </button>
  )
})

function looseTone(a: AgentState): RowTone {
  if (needsUserAttention(a)) return 'attention'
  if (a.activity === 'working') return 'working'
  if (a.activity === 'provider-wait') return 'waiting'
  return a.running ? 'idle' : 'offline'
}

const IDLE_VIEW: NavRowView = { status: '', tone: 'idle', preview: '', pin: false }

function OfficeNavigatorView({
  offices,
  selectedSlug,
  focusedId,
  rows,
  officeMenu,
  notes,
  onSelectOffice,
  onSelectCharacter,
  loose,
  onOpenLoose,
  state,
  onConnect,
  notices
}: OfficeNavigatorProps): React.JSX.Element {
  const { query, activeNav } = useSidebar()
  const selectedPath = useSelectedAgentPath()
  const [saved, setSaved] = React.useState<Record<string, boolean>>(readOpen)
  const toggle = React.useCallback((slug: string, open: boolean): void => {
    setSaved((prev) => {
      const next = { ...prev, [slug]: open }
      try { window.localStorage.setItem(OPEN_KEY, JSON.stringify(next)) } catch { /* not persisted */ }
      return next
    })
  }, [])

  // Tell the sidebar the navigator is here; if this view ever goes away (the Office
  // view crashed) the sidebar shows its own plain list instead of an empty column.
  React.useEffect(() => {
    setSidebarFilled(true)
    return () => setSidebarFilled(false)
  }, [])

  // One stable click handler for every row: `c:<office>\0<id>` or `l:<path>`.
  const latest = React.useRef({ offices, onSelectCharacter, onOpenLoose })
  latest.current = { offices, onSelectCharacter, onOpenLoose }
  const pick = React.useCallback((key: string): void => {
    const cur = latest.current
    if (key.startsWith('l:')) return cur.onOpenLoose(key.slice(2))
    const [slug, id] = key.slice(2).split('\u0000')
    const a = cur.offices.find((g) => g.slug === slug)?.agents.find((x) => x.id === id)
    if (a) cur.onSelectCharacter(a)
  }, [])

  const q = query.trim()
  const inOffice = activeNav === 'office'
  const sections = React.useMemo(
    () => buildSections(offices, { selectedSlug: inOffice ? selectedSlug : '', saved, query }),
    [offices, inOffice, selectedSlug, saved, query]
  )
  const bySlug = React.useMemo(() => new Map(offices.map((g) => [g.slug, g])), [offices])
  // While the office list is loading nobody can be said to be "in no office".
  const showLoose = state !== 'loading'
  const looseRows = React.useMemo(() => (showLoose ? filterRows(loose, query) : []), [showLoose, loose, query])
  const looseOpen = q ? true : saved[LOOSE] ?? true

  // Pinned on top: everyone who is waiting for the USER, with their office named.
  const needs = React.useMemo(() => {
    const out: NavRowProps[] = []
    if (q) return out
    for (const g of offices) {
      for (const a of g.agents) {
        const v = rows.get(rowKey(g.slug, a.id))
        if (!v?.pin) continue
        out.push({
          pickKey: `c:${g.slug}\u0000${a.id}`, onPick: pick, name: a.name, idKey: a.id, provider: a.provider,
          avatarUrl: a.avatarUrl, avatarColor: a.color, dim: false, status: '', tone: 'attention', preview: v.preview,
          where: g.name, selected: false
        })
      }
    }
    if (showLoose) {
      for (const a of loose) {
        if (!needsUserAttention(a)) continue
        out.push({
          pickKey: `l:${a.path}`, onPick: pick, name: agentHeadline(a), idKey: a.path, provider: a.provider, dim: false,
          status: '', tone: 'attention', preview: rowPreview(a).text, where: state === 'ready' ? 'Not in an office' : 'On this computer', selected: false
        })
      }
    }
    return out
  }, [q, offices, rows, loose, showLoose, pick, state])

  const nothing = sections.length === 0 && looseRows.length === 0

  return (
    <div className="md-nav2">
      {needs.length > 0 && (
        <section className="md-sec md-sec--needs" aria-label="Agents that need you">
          <div className="md-sec__label">
            <span className="md-needs__dot" aria-hidden />
            Needs you
            <span className="md-sec__count">{needs.length}</span>
          </div>
          <div role="list">
            {needs.map((n) => (
              <div key={n.pickKey} role="listitem" className="md-list__item">
                <NavRow {...n} />
              </div>
            ))}
          </div>
        </section>
      )}

      {notices}

      {state === 'loading' && (
        <div className="md-loading" role="status" aria-live="polite">
          <span className="md-loading__bar" aria-hidden />
          <span className="md-loading__bar" aria-hidden />
          <span className="md-loading__bar" aria-hidden />
          <span className="md-loading__text">Loading your offices…</span>
        </div>
      )}

      {state === 'signedOut' && (
        <div className="md-hint">
          <div className="md-hint__title">Offices</div>
          An office is a shared room where your agents work as a team. Sign in to Pixel Office to see yours here.
          {/* On the Office screen the sign-in card is already open beside this: a
              button that goes there would do nothing when pressed. */}
          {!inOffice && (
            <button type="button" className="md-hint__btn" onClick={onConnect}>
              Sign in to Pixel Office
            </button>
          )}
        </div>
      )}

      {sections.map((s) => {
        const g = bySlug.get(s.slug) as OfficeGroup
        const current = inOffice && s.slug === selectedSlug
        return (
          <section key={s.slug} className={'md-sec' + (current ? ' is-current' : '')} aria-label={`Office ${s.name}`}>
            <div className="md-sec__head">
              <button
                type="button"
                className="md-sec__fold"
                aria-expanded={s.open}
                aria-label={s.open ? `Hide the characters of ${s.name}` : `Show the characters of ${s.name}`}
                onClick={() => toggle(s.slug, !s.open)}
              >
                <Icon name="chevron" size={10} style={{ transform: s.open ? 'none' : 'rotate(-90deg)' }} />
              </button>
              <button
                type="button"
                className="md-sec__name"
                aria-current={current ? 'page' : undefined}
                aria-label={`Open the office ${s.name}, ${liveLabel(s.live, s.total)}`}
                onClick={() => onSelectOffice(g)}
              >
                <span className="md-sec__title">{s.name}</span>
                <span className={'md-sec__live' + (s.live > 0 ? ' is-live' : '')}>
                  {s.live > 0 && <span className="md-row__dot" aria-hidden />}
                  {notes[s.slug] || liveLabel(s.live, s.total)}
                </span>
              </button>
              <MenuButton
                label={`Actions for the office ${s.name}`}
                items={() => officeMenu(g)}
                size={28}
                iconSize={14}
                iconColor="var(--tx-3)"
                quiet
                minWidth={210}
              />
            </div>
            {s.open && (
              <div role="list" className="md-sec__rows">
                {s.rows.map((a) => {
                  const v = rows.get(rowKey(s.slug, a.id)) ?? IDLE_VIEW
                  return (
                    <div key={a.id} role="listitem" className="md-list__item">
                      <NavRow
                        pickKey={`c:${s.slug}\u0000${a.id}`}
                        onPick={pick}
                        name={a.name}
                        idKey={a.id}
                        provider={a.provider}
                        avatarUrl={a.avatarUrl}
                        avatarColor={a.color}
                        dim={!a.online}
                        status={v.status}
                        tone={v.tone}
                        preview={v.preview}
                        leader={a.isLeader}
                        selected={current && a.id === focusedId}
                      />
                    </div>
                  )
                })}
                {s.rows.length === 0 && <div className="md-sec__empty">No characters yet. Use ⋯ to add one.</div>}
              </div>
            )}
          </section>
        )
      })}

      {looseRows.length > 0 && (
        <section className="md-sec" aria-label="Agents that are not in an office">
          <div className="md-sec__head">
            <button
              type="button"
              className="md-sec__fold"
              aria-expanded={looseOpen}
              aria-label={looseOpen ? 'Hide these agents' : 'Show these agents'}
              onClick={() => toggle(LOOSE, !looseOpen)}
            >
              <Icon name="chevron" size={10} style={{ transform: looseOpen ? 'none' : 'rotate(-90deg)' }} />
            </button>
            <div className="md-sec__name is-static">
              {/* Only a loaded office list can say an agent is in NO office. */}
              <span className="md-sec__title">{state === 'ready' ? 'Not in an office' : 'On this computer'}</span>
              <span className="md-sec__live">{looseRows.length} {looseRows.length === 1 ? 'agent' : 'agents'}</span>
            </div>
          </div>
          {looseOpen && (
            <div role="list" className="md-sec__rows">
              {looseRows.map((a) => (
                <div key={a.path} role="listitem" className="md-list__item">
                  <NavRow
                    pickKey={`l:${a.path}`}
                    onPick={pick}
                    name={agentHeadline(a)}
                    idKey={a.path}
                    provider={a.provider}
                    avatarUrl={a.officeAvatarUrl}
                    avatarColor={a.officeColor}
                    dim={!a.running}
                    status={rowStatus(a)}
                    tone={looseTone(a)}
                    // A folder that lives in an office's folder, yet is no office's
                    // character: its office (or character) is gone.
                    preview={state === 'ready' && a.folderOffice ? `No longer in an office · ${rowPreview(a).text}` : rowPreview(a).text}
                    selected={activeNav === 'agents' && a.path === selectedPath}
                  />
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {nothing && q !== '' && <div className="md-list__empty">Nothing matches “{q}”.</div>}
      {nothing && q === '' && state === 'ready' && !notices && <div className="md-list__empty">No offices or agents yet.</div>}
    </div>
  )
}

export const OfficeNavigator = memoRow(OfficeNavigatorView, { displayName: 'OfficeNavigator' })

export default OfficeNavigator
