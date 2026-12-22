import React from 'react'
import { AgentAvatar, Icon, MenuButton, type ContextMenuEntry } from '@renderer/ui'
import { type AgentState, agentHeadline, needsUserAttention } from '@renderer/services/model'
import { useSelectedAgentPath } from '@renderer/services/agentSelection'
import { useSidebar } from '@renderer/services/sidebarSlot'
import type { OfficeAgent, OfficeGroup } from '@renderer/components/office/officeTypes'
import { buildSections, liveLabel } from './navModel'
import { filterRows, rowPreview, rowStatus, rowTitle } from './sidebarModel'

/**
 * OfficeNavigator — the body of the Modern sidebar: every office as a foldable
 * section (name · live count · ⋯ menu) with its characters as rows, then the local
 * agents that belong to no office. Agents that need you are repeated in a pinned
 * block on top, each with its office named.
 *
 * Presentational. OfficeView owns the data and the actions and renders this into
 * the sidebar through a portal (services/sidebarSlot) — it is the Classic rail's
 * office cards and the Chat view's character list, merged into one column.
 */

export type RowTone = 'working' | 'attention' | 'idle' | 'offline'

export interface NavRowView {
  /** One status word: Working / Idle / Offline / Needs you. */
  status: string
  tone: RowTone
  /** One line under the name; '' for none. */
  preview: string
}

export interface OfficeNavigatorProps {
  /** Offices in display order (this machine first — OfficeView's sections, flattened). */
  offices: OfficeGroup[]
  selectedSlug: string
  /** The focused character of the selected office. */
  focusedId: string
  rowView: (a: OfficeAgent) => NavRowView
  /** The ⋯ menu of one office (the office-level actions). */
  officeMenu: (g: OfficeGroup) => ContextMenuEntry[]
  /** A short note under the office name ("runs elsewhere", "Spawning…"), if any. */
  officeNote: (g: OfficeGroup) => string
  onSelectOffice: (g: OfficeGroup) => void
  onSelectCharacter: (a: OfficeAgent) => void
  /** Local agents that are no office character. */
  loose: AgentState[]
  onOpenLoose: (path: string) => void
  connected: boolean
  /** Not signed in to a Pixel Office → opens the sign-in screen. */
  onConnect: () => void
  /** Errors / loading / "no offices yet" from the office list (OfficeView's own). */
  notices?: React.ReactNode
}

const OPEN_KEY = 'autodev.modern.navOpen'

function readOpen(): Record<string, boolean> {
  try {
    const v = JSON.parse(window.localStorage.getItem(OPEN_KEY) || '{}') as unknown
    return v && typeof v === 'object' ? (v as Record<string, boolean>) : {}
  } catch {
    return {}
  }
}

interface RowProps {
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
  title?: string
  selected: boolean
  leader?: boolean
  onClick: () => void
}

const NavRow = React.memo(function NavRow(p: RowProps): React.JSX.Element {
  return (
    <button
      type="button"
      className={'md-row' + (p.selected ? ' is-selected' : '')}
      aria-current={p.selected ? 'true' : undefined}
      title={p.title}
      onClick={p.onClick}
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
            {p.leader && <span className="md-row__lead" title="Team leader" aria-label="Team leader">★</span>}
          </span>
          <span className={'md-row__status is-' + p.tone}>
            {p.tone === 'working' && <span className="md-row__dot" aria-hidden />}
            {p.status}
          </span>
        </span>
        {(p.where || p.preview) && (
          <span className={'md-row__preview' + (p.tone === 'attention' ? ' is-attention' : '')}>
            {p.where ? (p.preview ? `${p.where} · ${p.preview}` : p.where) : p.preview}
          </span>
        )}
      </span>
    </button>
  )
})

function looseTone(a: AgentState): RowTone {
  if (needsUserAttention(a)) return 'attention'
  if (a.activity === 'working') return 'working'
  return a.running ? 'idle' : 'offline'
}

export function OfficeNavigator({
  offices,
  selectedSlug,
  focusedId,
  rowView,
  officeMenu,
  officeNote,
  onSelectOffice,
  onSelectCharacter,
  loose,
  onOpenLoose,
  connected,
  onConnect,
  notices
}: OfficeNavigatorProps): React.JSX.Element {
  const { query, activeNav } = useSidebar()
  const selectedPath = useSelectedAgentPath()
  const [saved, setSaved] = React.useState<Record<string, boolean>>(readOpen)
  const toggle = (slug: string, open: boolean): void => {
    setSaved((prev) => {
      const next = { ...prev, [slug]: open }
      try { window.localStorage.setItem(OPEN_KEY, JSON.stringify(next)) } catch { /* not persisted */ }
      return next
    })
  }

  const inOffice = activeNav === 'office'
  const sections = buildSections(offices, { selectedSlug: inOffice ? selectedSlug : '', saved, query })
  const looseRows = filterRows(loose, query)
  const looseOpen = query.trim() ? true : saved['\u0000loose'] ?? true
  const groupBySlug = new Map(offices.map((g) => [g.slug, g]))

  // Pinned on top: everyone who is waiting for the user, with their office named.
  const needs: Array<{ key: string; row: RowProps }> = []
  if (!query.trim()) {
    for (const g of offices) {
      for (const a of g.agents) {
        const v = rowView(a)
        if (v.tone !== 'attention') continue
        needs.push({
          key: `c:${g.slug}:${a.id}`,
          row: {
            name: a.name, idKey: a.id, provider: a.provider, avatarUrl: a.avatarUrl, avatarColor: a.color, dim: false,
            status: '', tone: 'attention', preview: v.preview, where: g.name, selected: false,
            onClick: () => onSelectCharacter(a)
          }
        })
      }
    }
    for (const a of loose) {
      if (!needsUserAttention(a)) continue
      needs.push({
        key: `l:${a.path}`,
        row: {
          name: agentHeadline(a), idKey: a.path, provider: a.provider, dim: false, status: '', tone: 'attention',
          preview: rowPreview(a).text, where: 'Not in an office', selected: false, onClick: () => onOpenLoose(a.path)
        }
      })
    }
  }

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
              <div key={n.key} role="listitem" className="md-list__item">
                <NavRow {...n.row} />
              </div>
            ))}
          </div>
        </section>
      )}

      {notices}

      {!connected && (
        <div className="md-hint">
          <div className="md-hint__title">Offices</div>
          An office is a shared room where your agents work as a team. Sign in to a Pixel Office to see yours here.
          <button type="button" className="md-hint__btn" onClick={onConnect}>
            Connect a Pixel Office
          </button>
        </div>
      )}

      {sections.map((s) => {
        const g = groupBySlug.get(s.slug) as OfficeGroup
        const current = inOffice && s.slug === selectedSlug
        const note = officeNote(g)
        return (
          <section key={s.slug} className={'md-sec' + (current ? ' is-current' : '')} aria-label={`Office ${s.name}`}>
            <div className="md-sec__head">
              <button
                type="button"
                className="md-sec__fold"
                aria-expanded={s.open}
                aria-label={s.open ? `Hide the characters of ${s.name}` : `Show the characters of ${s.name}`}
                title={s.open ? 'Hide characters' : 'Show characters'}
                onClick={() => toggle(s.slug, !s.open)}
              >
                <Icon name="chevron" size={10} style={{ transform: s.open ? 'none' : 'rotate(-90deg)' }} />
              </button>
              <button
                type="button"
                className="md-sec__name"
                aria-current={current ? 'page' : undefined}
                title={`Open ${s.name}`}
                onClick={() => onSelectOffice(g)}
              >
                <span className="md-sec__title">{s.name}</span>
                <span className={'md-sec__live' + (s.live > 0 ? ' is-live' : '')}>
                  {s.live > 0 && <span className="md-row__dot" aria-hidden />}
                  {note || liveLabel(s.live, s.total)}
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
                  const v = rowView(a)
                  return (
                    <div key={a.id} role="listitem" className="md-list__item">
                      <NavRow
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
                        title={`${a.name} — ${v.status} · ${s.name}`}
                        selected={current && a.id === focusedId}
                        onClick={() => onSelectCharacter(a)}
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
              onClick={() => toggle('\u0000loose', !looseOpen)}
            >
              <Icon name="chevron" size={10} style={{ transform: looseOpen ? 'none' : 'rotate(-90deg)' }} />
            </button>
            <div className="md-sec__name is-static" title="Agents that run in a folder on this computer and are not a character of any office">
              <span className="md-sec__title">{connected ? 'Not in an office' : 'On this computer'}</span>
              <span className="md-sec__live">{looseRows.length} {looseRows.length === 1 ? 'agent' : 'agents'}</span>
            </div>
          </div>
          {looseOpen && (
            <div role="list" className="md-sec__rows">
              {looseRows.map((a) => {
                const pv = rowPreview(a)
                return (
                  <div key={a.path} role="listitem" className="md-list__item">
                    <NavRow
                      name={agentHeadline(a)}
                      idKey={a.path}
                      provider={a.provider}
                      avatarUrl={a.officeAvatarUrl}
                      avatarColor={a.officeColor}
                      dim={!a.running}
                      status={rowStatus(a)}
                      tone={looseTone(a)}
                      preview={pv.text}
                      title={rowTitle(a)}
                      selected={activeNav === 'agents' && a.path === selectedPath}
                      onClick={() => onOpenLoose(a.path)}
                    />
                  </div>
                )
              })}
            </div>
          )}
        </section>
      )}

      {nothing && connected && !notices && (
        <div className="md-list__empty">{query.trim() ? `Nothing matches “${query.trim()}”.` : 'No offices or agents yet.'}</div>
      )}
      {nothing && query.trim() !== '' && (!connected || !!notices) && (
        <div className="md-list__empty">Nothing matches “{query.trim()}”.</div>
      )}
    </div>
  )
}

export default OfficeNavigator
