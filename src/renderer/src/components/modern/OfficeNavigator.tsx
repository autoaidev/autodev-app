import React from 'react'
import { Icon, MenuButton, type ContextMenuEntry } from '@renderer/ui'
import { memoRow } from '@renderer/lib/stableMemo'
import { type AgentState, agentHeadline, needsUserAttention } from '@renderer/services/model'
import { useSelectedAgentPath } from '@renderer/services/agentSelection'
import { setSidebarFilled, setSidebarNeeds, setSidebarSubject, useSidebar } from '@renderer/services/sidebarSlot'
import { isPinnedIn, usePinsVersion } from '@renderer/services/pinnedAgents'
import type { OfficeAgent, OfficeGroup } from '@renderer/components/office/officeTypes'
import {
  type DotKind,
  SEC_LOOSE,
  SEC_NEEDS,
  SEC_OFFICES,
  SEC_PINNED,
  buildPinned,
  buildSections,
  dotLabel,
  liveLabel,
  officeDot,
  readOpenState,
  writeOpenState
} from './navModel'
import { agentDot, filterRows, rowPreview, rowStatus } from './sidebarModel'

/**
 * OfficeNavigator — the body of the Modern sidebar. Top to bottom:
 *   • NEEDS YOU — everyone waiting for the user (a sign-in, a question), with the
 *     office named;
 *   • PINNED — the characters the user starred (the same star as the office cards);
 *   • OFFICES — every office as a foldable row with its characters under it, each
 *     with a status dot;
 *   • the local agents that belong to no office.
 * Every block folds, and the choice is kept (navModel.readOpenState). In the
 * collapsed rail (sidebarLayout) the offices become a column of initials.
 *
 * Presentational. OfficeView owns the data and the actions and renders this into
 * the sidebar through a portal (services/sidebarSlot) — one owner, no copied state.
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
  /** One line about it ('' for none): read by screen readers and in Needs you. */
  preview: string
  /**
   * Pin it in "Needs you": only what the USER can unblock (a sign-in, a question).
   * A provider outage is not that — it recovers by itself — so it is never pinned.
   */
  pin: boolean
  /** The status dot. */
  dot: DotKind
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

const store = (): Storage | null => {
  try { return window.localStorage } catch { return null }
}

/** The dot beside a name. Status is also in the row's accessible name. */
export function Dot({ kind }: { kind: DotKind }): React.JSX.Element {
  return <span className={'md-dot is-' + kind} aria-hidden />
}

export interface NavRowProps {
  /** Handed back to onPick. */
  pickKey: string
  onPick: (key: string) => void
  name: string
  dot: DotKind
  /** The short status word on the right; '' = none (idle and offline say nothing). */
  status: string
  tone: RowTone
  /** Read by screen readers; shown as a second line when `twoLine`. */
  preview: string
  /** Second line: "Needs sign-in · Docs Portal" in the Needs you block. */
  where?: string
  twoLine?: boolean
  selected: boolean
  leader?: boolean
  dim?: boolean
}

/** One row: dot · name · ★ · status word. No `title`: a native tooltip would pop up
 *  over the list wherever the pointer rests. */
export const NavRow = React.memo(function NavRow(p: NavRowProps): React.JSX.Element {
  const second = p.twoLine ? (p.where ? (p.preview ? `${p.preview} · ${p.where}` : p.where) : p.preview) : ''
  const label = [p.name, p.leader ? 'team leader' : '', p.status || dotLabel(p.dot), p.twoLine ? '' : p.preview].filter(Boolean).join(', ')
  return (
    <button
      type="button"
      data-nav=""
      className={'md-row' + (p.selected ? ' is-selected' : '') + (p.dim ? ' is-dim' : '') + (p.twoLine ? ' is-two' : '')}
      aria-current={p.selected ? 'true' : undefined}
      aria-label={second ? `${label}. ${second}` : label}
      onClick={() => p.onPick(p.pickKey)}
    >
      <Dot kind={p.dot} />
      <span className="md-row__body">
        <span className="md-row__top">
          <span className="md-row__name">{p.name}</span>
          {p.leader && <span className="md-row__lead" aria-hidden>★</span>}
          {p.status && <span className={'md-row__status is-' + p.tone}>{p.status}</span>}
        </span>
        {second && <span className={'md-row__preview' + (p.tone === 'attention' ? ' is-attention' : '')}>{second}</span>}
      </span>
    </button>
  )
})

/** The status word a compact row shows: only what asks for a glance. Working says
 *  nothing: its green dot already does, and in the 248px sidebar the word cut the
 *  name ("Project Man…"). The word stays in the row's accessible name. */
const cornerWord = (tone: RowTone, dot: DotKind, status: string): string =>
  dot === 'error' ? 'Error' : tone === 'attention' ? status : tone === 'waiting' ? 'Waiting' : ''

function looseTone(a: AgentState): RowTone {
  if (needsUserAttention(a)) return 'attention'
  if (a.activity === 'working') return 'working'
  if (a.activity === 'provider-wait') return 'waiting'
  return a.running ? 'idle' : 'offline'
}

const IDLE_VIEW: NavRowView = { status: '', tone: 'idle', preview: '', pin: false, dot: 'idle' }

/** A block label (NEEDS YOU 2 / PINNED / OFFICES 3) that folds its block. */
function SecLabel({ id, title, count, open, onToggle, tone }: {
  id: string
  title: string
  count?: number
  open: boolean
  onToggle: (key: string, open: boolean) => void
  tone?: 'attention'
}): React.JSX.Element {
  return (
    <button
      type="button"
      data-nav=""
      className={'md-label' + (tone ? ' is-' + tone : '')}
      aria-expanded={open}
      onClick={() => onToggle(id, !open)}
    >
      <span className="md-label__text">{title}</span>
      {count != null && <span className="md-label__count">{count}</span>}
      <Icon name="chevron" size={9} className="md-label__chev" style={{ transform: open ? 'none' : 'rotate(-90deg)' }} />
    </button>
  )
}

const initialsOf = (name: string): string => {
  const w = name.trim().split(/\s+/).filter(Boolean)
  if (w.length === 0) return '?'
  return (w.length === 1 ? w[0].slice(0, 2) : w[0][0] + w[1][0]).toUpperCase()
}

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
  const { query, activeNav, rail } = useSidebar()
  const selectedPath = useSelectedAgentPath()
  const pinsVersion = usePinsVersion()
  const [saved, setSaved] = React.useState<Record<string, boolean>>(() => readOpenState(store()))
  const toggle = React.useCallback((key: string, open: boolean): void => {
    setSaved((prev) => writeOpenState(store(), prev, key, open))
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
  const looseTitle = state === 'ready' ? 'Not in an office' : 'On this computer'
  // A search shows every match: folded blocks open while it is on.
  const isOpen = (key: string, dflt = true): boolean => (q ? true : saved[key] ?? dflt)

  // The status bar names the character that is open in the Office view.
  const focusedOffice = inOffice ? bySlug.get(selectedSlug) : undefined
  const focused = focusedOffice?.agents.find((a) => a.id === focusedId)
  React.useEffect(() => {
    setSidebarSubject(focused && focusedOffice ? { name: focused.name, office: focusedOffice.name, provider: focused.provider, model: focused.model } : null)
  }, [focused, focusedOffice])
  React.useEffect(() => () => setSidebarSubject(null), [])

  // Pinned on top: everyone who is waiting for the USER, with their office named.
  const needs = React.useMemo(() => {
    const out: NavRowProps[] = []
    if (q) return out
    for (const g of offices) {
      for (const a of g.agents) {
        const v = rows.get(rowKey(g.slug, a.id))
        if (!v?.pin) continue
        out.push({
          pickKey: `c:${g.slug}\u0000${a.id}`, onPick: pick, name: a.name, dot: v.dot, status: '', tone: 'attention',
          preview: v.preview, where: g.name, twoLine: true, selected: false
        })
      }
    }
    if (showLoose) {
      for (const a of loose) {
        if (!needsUserAttention(a)) continue
        out.push({
          pickKey: `l:${a.path}`, onPick: pick, name: agentHeadline(a), dot: 'attention', status: '', tone: 'attention',
          preview: rowPreview(a).text, where: looseTitle, twoLine: true, selected: false
        })
      }
    }
    return out
  }, [q, offices, rows, loose, showLoose, pick, looseTitle])

  // The status bar's "N need you" is this block's count and opens its first row.
  // While a search hides the block the count stays what it was.
  React.useEffect(() => {
    if (q) return
    setSidebarNeeds(needs.length, needs.length > 0 ? () => pick(needs[0].pickKey) : null)
  }, [q, needs, pick])
  React.useEffect(() => () => setSidebarNeeds(-1, null), [])

  const pinned = React.useMemo(
    () => buildPinned(offices, isPinnedIn, query),
    // pinsVersion: a star toggled anywhere re-reads the pins.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [offices, query, pinsVersion]
  )

  const nothing = sections.length === 0 && looseRows.length === 0

  // Keep the open row in view in a long list: when it becomes the open one from
  // elsewhere (Fleet, the status bar's "need you", the rail), when a search that
  // found it is cleared, and once the office list has loaded. Not on every poll,
  // so a list the user scrolled stays where they put it.
  const rootRef = React.useRef<HTMLDivElement>(null)
  const selKey = inOffice ? `${selectedSlug}\u0000${focusedId}` : activeNav === 'agents' ? selectedPath ?? '' : ''
  React.useEffect(() => {
    if (!selKey || rail) return
    rootRef.current?.querySelector<HTMLElement>('.md-row.is-selected')?.scrollIntoView({ block: 'nearest' })
  }, [selKey, q, rail, state])

  if (rail) {
    return (
      <div className="md-nav2 is-rail" role="list" aria-label="Offices">
        {needs.length > 0 && (
          <div role="listitem" className="md-rail__item">
            <button type="button" data-nav="" className="md-rail__btn is-needs" title={`${needs.length} need you`} aria-label={`${needs.length} need you: open ${needs[0].name}`} onClick={() => pick(needs[0].pickKey)}>
              {needs.length}
            </button>
          </div>
        )}
        {offices.map((g) => {
          const dots = g.agents.map((a) => (rows.get(rowKey(g.slug, a.id)) ?? IDLE_VIEW).dot)
          const d = officeDot(dots)
          const current = inOffice && g.slug === selectedSlug
          return (
            <div key={g.slug} role="listitem" className="md-rail__item">
              <button
                type="button"
                data-nav=""
                className={'md-rail__btn' + (current ? ' is-current' : '')}
                title={`${g.name} · ${liveLabel(g.onlineCount, g.agents.length)}`}
                aria-label={`Open the office ${g.name}, ${liveLabel(g.onlineCount, g.agents.length)}`}
                aria-current={current ? 'page' : undefined}
                onClick={() => onSelectOffice(g)}
              >
                {initialsOf(g.name)}
                {d !== 'offline' && d !== 'idle' && <span className={'md-dot md-rail__dot is-' + d} aria-hidden />}
              </button>
            </div>
          )
        })}
      </div>
    )
  }

  const charRow = (g: OfficeGroup, a: OfficeAgent, selected: boolean, where?: string): React.JSX.Element => {
    const v = rows.get(rowKey(g.slug, a.id)) ?? IDLE_VIEW
    return (
      <NavRow
        pickKey={`c:${g.slug}\u0000${a.id}`}
        onPick={pick}
        name={a.name}
        dot={v.dot}
        status={cornerWord(v.tone, v.dot, v.status)}
        tone={v.tone}
        preview={where ? `${where} · ${v.preview}` : v.preview}
        leader={a.isLeader}
        dim={!a.online}
        selected={selected}
      />
    )
  }

  return (
    <div className="md-nav2" ref={rootRef}>
      {needs.length > 0 && (
        <section className="md-sec" aria-label="Agents that need you">
          <SecLabel id={SEC_NEEDS} title="Needs you" count={needs.length} open={isOpen(SEC_NEEDS)} onToggle={toggle} tone="attention" />
          {isOpen(SEC_NEEDS) && (
            <div role="list" className="md-sec__rows">
              {needs.map((n) => (
                <div key={n.pickKey} role="listitem" className="md-list__item">
                  <NavRow {...n} />
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {pinned.length > 0 && (
        <section className="md-sec" aria-label="Pinned characters">
          <SecLabel id={SEC_PINNED} title="Pinned" count={pinned.length} open={isOpen(SEC_PINNED)} onToggle={toggle} />
          {isOpen(SEC_PINNED) && (
            <div role="list" className="md-sec__rows">
              {pinned.map(({ office: o, agent: a }) => (
                <div key={`${o.slug}\u0000${a.id}`} role="listitem" className="md-list__item">
                  {charRow(o as OfficeGroup, a, inOffice && o.slug === selectedSlug && a.id === focusedId, o.name)}
                </div>
              ))}
            </div>
          )}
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

      {sections.length > 0 && (
        <section className="md-sec" aria-label="Offices">
          <SecLabel id={SEC_OFFICES} title="Offices" count={q ? sections.length : offices.length} open={isOpen(SEC_OFFICES)} onToggle={toggle} />
          {isOpen(SEC_OFFICES) && (
            <div className="md-offices">
              {sections.map((s) => {
                const g = bySlug.get(s.slug) as OfficeGroup
                const current = inOffice && s.slug === selectedSlug
                return (
                  <div key={s.slug} className={'md-office' + (current ? ' is-current' : '')}>
                    <div className="md-office__head">
                      <button
                        type="button"
                        className="md-office__fold"
                        tabIndex={-1}
                        aria-expanded={s.open}
                        aria-label={s.open ? `Hide the characters of ${s.name}` : `Show the characters of ${s.name}`}
                        onClick={() => toggle(s.slug, !s.open)}
                      >
                        <Icon name="chevron" size={9} style={{ transform: s.open ? 'none' : 'rotate(-90deg)' }} />
                      </button>
                      <button
                        type="button"
                        data-nav=""
                        className="md-office__name"
                        aria-current={current ? 'page' : undefined}
                        aria-expanded={s.open}
                        aria-label={`Open the office ${s.name}, ${liveLabel(s.live, s.total)}`}
                        onClick={() => onSelectOffice(g)}
                        onKeyDown={(e) => {
                          // ←/→ fold and unfold, like a tree.
                          if (e.key === 'ArrowRight' && !s.open) { e.preventDefault(); toggle(s.slug, true) }
                          if (e.key === 'ArrowLeft' && s.open) { e.preventDefault(); toggle(s.slug, false) }
                        }}
                      >
                        <Icon name="office" size={14} className="md-office__icon" />
                        <span className="md-office__title">{s.name}</span>
                        <span className={'md-office__live' + (notes[s.slug] ? ' is-note' : '') + (s.live > 0 ? ' is-live' : '')}>
                          {notes[s.slug] || liveLabel(s.live, s.total)}
                        </span>
                      </button>
                      <MenuButton
                        label={`Actions for the office ${s.name}`}
                        items={() => officeMenu(g)}
                        size={24}
                        iconSize={13}
                        iconColor="var(--tx-3)"
                        quiet
                        minWidth={210}
                        className="md-office__menu"
                      />
                    </div>
                    {s.open && (
                      <div role="list" className="md-office__rows" aria-label={`Characters of ${s.name}`}>
                        {s.rows.map((a) => (
                          <div key={a.id} role="listitem" className="md-list__item">
                            {charRow(g, a, current && a.id === focusedId)}
                          </div>
                        ))}
                        {s.rows.length === 0 && <div className="md-sec__empty">No characters yet. Use ⋯ to add one.</div>}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </section>
      )}

      {looseRows.length > 0 && (
        <section className="md-sec" aria-label="Agents that are not in an office">
          {/* Only a loaded office list can say an agent is in NO office. */}
          <SecLabel id={SEC_LOOSE} title={looseTitle} count={looseRows.length} open={isOpen(SEC_LOOSE)} onToggle={toggle} />
          {isOpen(SEC_LOOSE) && (
            <div role="list" className="md-sec__rows">
              {looseRows.map((a) => {
                const tone = looseTone(a)
                const dot = agentDot(a)
                return (
                  <div key={a.path} role="listitem" className="md-list__item">
                    <NavRow
                      pickKey={`l:${a.path}`}
                      onPick={pick}
                      name={agentHeadline(a)}
                      dot={dot}
                      status={dot === 'error' ? rowStatus(a) : cornerWord(tone, dot, rowStatus(a))}
                      tone={dot === 'error' ? 'attention' : tone}
                      dim={!a.running}
                      // A folder that lives in an office's folder, yet is no office's
                      // character: its office (or character) is gone.
                      preview={state === 'ready' && a.folderOffice ? `No longer in an office · ${rowPreview(a).text}` : rowPreview(a).text}
                      selected={activeNav === 'agents' && a.path === selectedPath}
                    />
                  </div>
                )
              })}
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
