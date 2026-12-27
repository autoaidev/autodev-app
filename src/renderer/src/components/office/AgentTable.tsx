import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { memoRow } from '@renderer/lib/stableMemo'
import { AgentAvatar, Chip, Icon, LeaderBadge, StatusPill } from '@renderer/ui'
import { stateColor } from '@renderer/services/model'
import { isLeaderRow } from '@renderer/lib/leader'
import { OfficeAgent, tickFor } from './officeTypes'
import { providerLabel } from './CharacterCard'
import { CharacterPrimaryAction, CharacterMoreMenu, SignInButton, type CharacterHandlers } from './CharacterActions'
import { menuCloseToken } from './agentControls'
import { characterStatus, sortAgentRows, nextSort, ariaSort, folderFull, folderLabel, showsSignIn, type AgentSort, type AgentSortKey } from './agentTableModel'
import { characterFolders } from './characterFolderCache'
import { AutomaticDelivery } from './AutomaticDelivery'
import { COLUMNS, COLUMN_LABEL, MAX_WIDTH, MIN_WIDTH, type ColumnKey } from './agentTableColumns'
import { useColumnWidths } from './useColumnWidths'
import { existingSessionLabel } from './ownSession'
import { CutTextTip } from './CutTextTip'
import { SessionEndBar } from './SessionEndBar'
import { paneEndKind, type SessionEnd } from '../../../../shared/sessionEnd'
import './office.css'

/**
 * AgentTable — the office's characters as a sortable table (the "Table" layout
 * beside Cards and Chat). Same data, selection and actions as the cards: rows come
 * from OfficeView's leader-first `orderedAgents`, per-row live state from the same
 * `info()` the cards read, the checkbox shares the bulk selection, and the ⋯ menu
 * is the card's (characterMenu). Only the folder column asks main for anything —
 * the existing characterFolderGet, once per character (characterFolderCache).
 *
 * Rows are memoised (memoRow, like the cards): a poll that changes one character
 * re-renders only its row. Clicking a row (not its checkbox / buttons / menu)
 * focuses the character in the panel below, exactly like clicking a card. Rows are
 * focusable: Enter selects, ↑/↓ move between rows.
 *
 * Columns size to their content (agentTableColumns / useColumnWidths) and can be dragged.
 * Text that has to give way wraps to two lines; whatever is cut even then is shown in
 * full on hover, and for the whole row on keyboard focus (CutTextTip).
 */

/** Live per-row state — the same values the card gets. */
export interface AgentRowInfo {
  working: boolean
  activityText?: string
  needsAuth: boolean
  /** Which provider asked for the sign-in (grok-cli / grok-tui / claude…). */
  authProvider?: string
  /** Provider label ("Grok") while the character waits out a provider outage. */
  waitingFor?: string
  /** Tooltip for that wait. */
  waitingDetail?: string
  /** This app runs a live Operate session for the character. */
  running: boolean
  busy: boolean
  /** Online but not managed from this app (watch-only). */
  elsewhere: boolean
  modelLabel: string
  pinned: boolean
  /** The tab on the user's existing session is open (agent.ownSession). */
  sessionOpen: boolean
  /** This app's terminal just ended. Null when a live pane is up or it exited clean. */
  sessionEnd?: SessionEnd | null
  /** Local activity word (working, crashed, stalled, …). */
  activity?: string
  /** Pane or loop failed. Stop stays on the row. */
  failed?: boolean
  /** Loop is stalled / hung. Stop stays on the row. */
  stuck?: boolean
  /** A stop is in flight. The button reads "Stopping…" until it finishes. */
  stopping?: boolean
}

export interface AgentTableProps {
  agents: OfficeAgent[]
  officeName: string
  focusedId: string
  onSelect: (a: OfficeAgent) => void
  info: (a: OfficeAgent) => AgentRowInfo
  handlers: (a: OfficeAgent) => CharacterHandlers
  advanced: boolean
  /** Bulk selection (shared with the cards). Hidden in Basic. */
  selectable: boolean
  selected: ReadonlySet<string>
  onToggleSelect: (id: string) => void
  onSelectAll: (all: boolean) => void
  style?: React.CSSProperties
  wrapRef?: React.Ref<HTMLDivElement>
}

const SORTABLE: Array<{ key: AgentSortKey; label: string }> = [
  { key: 'name', label: 'Name' },
  { key: 'provider', label: 'Provider' },
  { key: 'status', label: 'Status' }
]

function SortHeader({ k, label, sort, onSort }: { k: AgentSortKey; label: string; sort: AgentSort | null; onSort: (k: AgentSortKey) => void }): React.JSX.Element {
  const dir = sort?.key === k ? sort.dir : undefined
  const next = !dir ? 'ascending' : dir === 'asc' ? 'descending' : 'the default order (leader first)'
  return (
    <button
      type="button"
      className="ad-at-sort"
      data-active={dir ? '' : undefined}
      data-dir={dir}
      onClick={() => onSort(k)}
      title={`Sort by ${label.toLowerCase()} — click for ${next}`}
    >
      {label}
      <Icon name="chevron" size={9} className="ad-at-sort-ico" />
    </button>
  )
}

/** The right edge of a column heading: drag, double-click to fit, or the arrow keys. */
function ColumnHandle({ k, ...on }: { k: ColumnKey } & React.HTMLAttributes<HTMLSpanElement>): React.JSX.Element {
  return (
    <span
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize ${COLUMN_LABEL[k]} column`}
      aria-valuemin={MIN_WIDTH[k]}
      aria-valuemax={MAX_WIDTH}
      tabIndex={0}
      data-resize={k}
      className="ad-at-resize"
      title="Drag to resize. Double-click to fit the content. Keys: ← → to resize, Enter to fit."
      {...on}
    />
  )
}

/** One row's props: the character, flat live state (compared by value) and
 *  callbacks (proxied to the latest closure by memoRow, so inline handlers are fine). */
interface AgentTableRowProps extends Omit<AgentRowInfo, never>, CharacterHandlers {
  agent: OfficeAgent
  selected: boolean
  checked: boolean
  selectable: boolean
  advanced: boolean
  folderPath?: string
  folderAttached?: boolean
  onSelect: () => void
  onToggleSelect: () => void
  onTogglePin?: () => void
}

/** Text that wraps to two lines and then is cut; `label` names it in the tip. */
function Cell({ label, full, className = '', style, children }: { label: string; full?: string; className?: string; style?: React.CSSProperties; children: React.ReactNode }): React.JSX.Element {
  return <span className={`ad-at-clamp ${className}`} data-cell={label} data-full={full} style={style}>{children}</span>
}

/** A path that may break after each folder. */
function Path({ path }: { path: string }): React.JSX.Element {
  return <>{path.split(/(?<=[\\/])/).map((p, i) => <React.Fragment key={i}>{p}<wbr /></React.Fragment>)}</>
}

function moveFocus(e: React.KeyboardEvent<HTMLTableRowElement>, delta: number): void {
  const all = [...(e.currentTarget.parentElement?.querySelectorAll<HTMLTableRowElement>('tr[data-row]') ?? [])]
  const next = all[all.indexOf(e.currentTarget) + delta]
  if (next) {
    e.preventDefault()
    next.focus()
  }
}

function AgentTableRowView(p: AgentTableRowProps): React.JSX.Element {
  const a = p.agent
  const leader = isLeaderRow(a)
  const paneKind = paneEndKind(p.sessionEnd?.reason)
  const needsYou = tickFor(a) === 'needs-you' || p.needsAuth || paneKind === 'needs-auth'
  const status = characterStatus({ online: a.online, needsYou, needsAuth: p.needsAuth, working: p.working, waitingFor: p.waitingFor, paneEnd: paneKind })
  const waiting = status.key === 'waiting'
  const endLine = paneKind && p.sessionEnd?.message
    ? p.sessionEnd.message.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 3).join(' · ')
    : ''
  // Second line under the pill: why it needs you, else who runs it, else idle.
  const statusNote = endLine
    ? endLine
    : waiting
    ? 'continues automatically'
    : !a.online
    ? ''
    : p.needsAuth
      ? 'sign in to resume'
      : needsYou
        ? (a.status || 'asked you a question')
        : p.elsewhere && !p.running
          ? 'not managed here'
          : p.working
            ? ''
            : (a.status || 'idle')
  const task = p.working && !paneKind ? ((p.activityText && p.activityText.trim()) || 'Working…') : ''
  const role = a.role?.trim() || (leader ? 'Leader' : 'Teammate')
  const folder = p.folderPath && (
    <Cell label="Folder" full={p.folderPath}>
      <span className="ad-at-path-full"><Path path={folderFull(p.folderPath)} /></span>
      <span className="ad-at-path-short"><Path path={folderLabel(p.folderPath)} /></span>
    </Cell>
  )
  const signIn = showsSignIn(p.needsAuth, p.authProvider, a.provider, !!p.onSignIn) && p.sessionEnd?.reason !== 'needs-auth'
  const cls = ['ad-at-row', leader && 'is-leader', p.selected && 'is-selected', !a.online && !paneKind && 'is-offline'].filter(Boolean).join(' ')
  return (
    <tr
      data-row=""
      className={cls}
      tabIndex={0}
      aria-current={p.selected ? 'true' : undefined}
      onClick={(e) => {
        // Clicks on the row's own controls (checkbox, buttons, links) don't select it.
        const t = e.target as HTMLElement
        if (t.closest('button, input, a, label, [role="menu"]')) return
        p.onSelect()
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          p.onSelect()
        } else if (e.key === 'ArrowDown') moveFocus(e, 1)
        else if (e.key === 'ArrowUp') moveFocus(e, -1)
      }}
    >
      {p.selectable && (
        <td>
          <input
            type="checkbox"
            checked={p.checked}
            onClick={(e) => e.stopPropagation()}
            onChange={() => p.onToggleSelect()}
            aria-label={`Select ${a.name} for bulk actions`}
            style={{ cursor: 'pointer', margin: 0, verticalAlign: 'middle' }}
          />
        </td>
      )}
      {/* NAME — avatar · name over ★ Leader · pin star (a toggle: always shown when
          pinned, on row hover / keyboard focus when not) */}
      <td className="ad-at-sticky-l">
        <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
          <span className="ad-at-dim" style={{ display: 'inline-flex', flex: 'none' }}>
            <AgentAvatar
              name={a.name}
              idKey={a.id}
              provider={a.provider}
              size={24}
              disconnected={!a.online && !paneKind}
              dim={!a.online && !paneKind}
              avatarUrl={a.avatarUrl}
              avatarColor={a.color}
              online={a.online}
            />
          </span>
          <span style={{ flex: '0 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 3 }}>
            <Cell label="Name" className="ad-at-dim" style={{ fontWeight: 600, color: 'var(--tx-hi)' }}>{a.name}</Cell>
            {leader && <LeaderBadge />}
          </span>
          {p.onTogglePin && (
            <button
              type="button"
              className="ad-at-pin"
              aria-label={`Pin ${a.name} to the top`}
              aria-pressed={p.pinned}
              title={p.pinned ? `Unpin ${a.name}` : `Pin ${a.name} to the top`}
              onClick={(e) => { e.stopPropagation(); p.onTogglePin?.() }}
            >
              <Icon name={p.pinned ? 'star-fill' : 'star'} size={12} color={p.pinned ? 'var(--accent)' : 'var(--tx-4)'} />
            </button>
          )}
        </div>
      </td>
      {/* ROLE */}
      <td>
        <Cell label="Role" style={{ color: leader ? 'var(--leader-ink)' : 'var(--tx-3)', fontWeight: leader ? 600 : 400 }}>{role}</Cell>
      </td>
      {/* PROVIDER + MODEL */}
      <td>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 3, minWidth: 0 }}>
          {a.provider ? (
            <Chip variant="provider" provider={a.provider} title={`Driver: ${a.provider.toLowerCase()}`} style={{ maxWidth: '100%', overflow: 'hidden' }}>
              {providerLabel(a.provider)}
            </Chip>
          ) : (
            <span className="ad-at-muted">—</span>
          )}
          {p.modelLabel && (
            <Cell label="Model" style={{ fontSize: 'var(--fs-tiny)', color: 'var(--tx-5)' }}>{p.modelLabel}</Cell>
          )}
        </div>
      </td>
      {/* STATUS */}
      <td>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 3, minWidth: 0 }}>
          <StatusPill variant={status.variant} label={status.label} size="sm" live={p.working} />
          {statusNote && (
            <Cell label="Status" full={paneKind ? p.sessionEnd?.message : waiting ? p.waitingDetail : undefined} style={{ fontSize: 'var(--fs-tiny)', color: paneKind === 'error' ? stateColor('crashed') : needsYou || waiting ? stateColor('needs-auth') : 'var(--tx-4)' }}>{statusNote}</Cell>
          )}
          {p.sessionEnd && paneKind && (
            <SessionEndBar end={p.sessionEnd} provider={a.provider} onSignIn={p.onSignIn} onRestart={p.onRestart} compact />
          )}
        </div>
      </td>
      {/* FOLDER — attached or default; click opens it */}
      <td>
        {p.folderPath ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2, minWidth: 0 }}>
            {p.onOpenFolder ? (
              <button
                type="button"
                className="ad-at-link ad-at-mono"
                aria-label={`Open ${a.name}’s folder (${p.folderPath})`}
                onClick={(e) => { e.stopPropagation(); p.onOpenFolder?.() }}
              >
                <Icon name="folder" size={11} color="var(--tx-4)" />
                {folder}
              </button>
            ) : (
              <span className="ad-at-mono">{folder}</span>
            )}
            <span style={{ fontSize: 'var(--fs-micro)', color: p.folderAttached ? 'var(--accent-ink)' : 'var(--tx-ghost)', fontWeight: p.folderAttached ? 600 : 400 }}>
              {p.folderAttached ? 'Your folder' : 'Default folder'}
            </span>
            <AutomaticDelivery officeSlug={a.officeSlug} agentId={String(a.id)} attached={!!p.folderAttached} />
          </div>
        ) : (
          <span className="ad-at-muted">—</span>
        )}
      </td>
      {/* CURRENT TASK */}
      <td>
        {task ? (
          <span style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, color: stateColor('working'), fontWeight: 600 }}>
            <span className="ad-thinking" aria-hidden="true" style={{ flex: 'none' }}><i /><i /><i /></span>
            <Cell label="Current task">{task}</Cell>
          </span>
        ) : (
          <span className="ad-at-muted">—</span>
        )}
      </td>
      {/* ACTIONS — Sign in (when the card offers it) · main action · ⋯ (the card's
          menu); pinned to the right edge so they stay reachable when it scrolls. */}
      <td className="ad-at-sticky-r">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 2 }}>
          {signIn && p.onSignIn && (
            <span style={{ display: 'inline-flex', marginRight: 6 }}>
              <SignInButton compact name={a.name} onSignIn={p.onSignIn} />
            </span>
          )}
          <span style={{ display: 'inline-flex', marginRight: 6 }}>
            <CharacterPrimaryAction
              compact
              name={a.name}
              connected={a.online}
              running={p.running}
              elsewhere={p.elsewhere}
              busy={p.busy}
              advanced={p.advanced}
              onOperate={p.onOperate}
              onStop={p.onStop}
              onRestart={p.onRestart}
              onWatch={p.onSelect}
              ownSession={a.ownSession}
              cloud={!!a.cloud}
              sessionOpen={p.sessionOpen}
              onOpenSession={p.onOpenSession}
              activity={p.activity}
              failed={p.failed}
              stuck={p.stuck}
              statusText={a.status}
              stopping={p.stopping}
            />
          </span>
          <CharacterMoreMenu
            agent={a}
            pinned={p.pinned}
            onTogglePin={p.onTogglePin}
            onSettings={p.onSettings}
            onOpenEvents={p.onOpenEvents}
            onOpenFolder={p.onOpenFolder}
            onDiskUsage={p.onDiskUsage}
            onResolveDir={p.onResolveDir}
            onMakeLeader={p.onMakeLeader}
            onRemoveLeader={p.onRemoveLeader}
            onStartSeparate={p.onStartSeparate}
            onRename={p.onRename}
            onDelete={p.onDelete}
            closeToken={menuCloseToken(p)}
          />
        </div>
      </td>
    </tr>
  )
}

/** Memoised like CharacterCard: relies on officeService keeping unchanged
 *  OfficeAgent objects identical across polls; live state arrives as primitives. */
const AgentTableRow = memoRow(AgentTableRowView, { displayName: 'AgentTableRow' })

export function AgentTable({
  agents,
  officeName,
  focusedId,
  onSelect,
  info,
  handlers,
  advanced,
  selectable,
  selected,
  onToggleSelect,
  onSelectAll,
  style,
  wrapRef
}: AgentTableProps): React.JSX.Element {
  const [sort, setSort] = useState<AgentSort | null>(null)

  // Folder column: where each character works (attached folder or its default).
  // Read once per character through the shared cache (kept across table mounts);
  // OfficeView invalidates a character when its Settings close or folders move.
  const folderVersion = useSyncExternalStore(characterFolders.subscribe, characterFolders.version, characterFolders.version)
  const idsKey = agents.map((a) => `${a.officeSlug}/${a.id}/${a.slug}`).join('|')
  useEffect(() => {
    characterFolders.ensure(agents.map((a) => ({ officeSlug: a.officeSlug, id: a.id, slug: a.slug })))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, folderVersion])

  const { rows, contentKey, taskEmpty } = useMemo(() => {
    const infoById = new Map(agents.map((a) => [a.id, info(a)]))
    const rank = (a: OfficeAgent): number => {
      const i = infoById.get(a.id)!
      return characterStatus({ online: a.online, needsYou: tickFor(a) === 'needs-you' || i.needsAuth, needsAuth: i.needsAuth, working: i.working, waitingFor: i.waitingFor, paneEnd: paneEndKind(i.sessionEnd?.reason) }).rank
    }
    const sorted = sortAgentRows(agents, sort, {
      name: (a) => a.name,
      provider: (a) => (a.provider ? `${providerLabel(a.provider)} ${a.provider}` : ''),
      statusRank: rank
    })
    // Everything that decides how wide a column wants to be (not the task text).
    const content = agents.map((a) => {
      const i = infoById.get(a.id)!
      return [a.name, a.role, a.isLeader, a.provider, i.modelLabel, a.online, a.status, i.needsAuth, i.waitingFor, i.working, i.running, i.elsewhere, i.sessionEnd?.reason, i.sessionEnd?.message, existingSessionLabel(a.ownSession, i.sessionOpen), characterFolders.get({ officeSlug: a.officeSlug, id: a.id, slug: a.slug })?.path]
    })
    return {
      rows: sorted.map((a) => ({ a, i: infoById.get(a.id)! })),
      contentKey: JSON.stringify([content, selectable, advanced]),
      taskEmpty: !agents.some((a) => infoById.get(a.id)!.working)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, info, sort, selectable, advanced, folderVersion])
  const widths = useColumnWidths(contentKey, taskEmpty)
  const boxRef = widths.boxRef
  const setBox = useCallback((el: HTMLDivElement | null) => {
    boxRef.current = el
    if (typeof wrapRef === 'function') wrapRef(el)
    else if (wrapRef) (wrapRef as React.MutableRefObject<HTMLDivElement | null>).current = el
  }, [boxRef, wrapRef])

  const allSelected = agents.length > 0 && agents.every((a) => selected.has(a.id))
  const someSelected = !allSelected && agents.some((a) => selected.has(a.id))

  return (
    <div ref={setBox} style={{ overflow: 'auto', minWidth: 0, ...style }}>
      <table ref={widths.tableRef} className="ad-at" aria-label={`Characters in ${officeName}`}>
        <colgroup>
          {/* Widths are written by useColumnWidths. */}
          {selectable && <col data-col="select" />}
          {COLUMNS.map((k) => <col key={k} data-col={k} />)}
          <col data-col="actions" />
        </colgroup>
        <thead>
          <tr>
            {selectable && (
              <th scope="col" data-col="select">
                <input
                  type="checkbox"
                  checked={allSelected}
                  disabled={!agents.length}
                  ref={(el) => { if (el) el.indeterminate = someSelected }}
                  onChange={(e) => onSelectAll(e.target.checked)}
                  aria-label="Select all characters"
                  title="Select all"
                  style={{ cursor: 'pointer', margin: 0, verticalAlign: 'middle' }}
                />
              </th>
            )}
            {COLUMNS.map((k) => {
              const sortable = SORTABLE.find((x) => x.key === k)
              return (
                <th key={k} scope="col" data-col={k} className={k === 'name' ? 'ad-at-sticky-l' : undefined} aria-sort={sortable && ariaSort(sort, sortable.key)}>
                  {sortable
                    ? <SortHeader k={sortable.key} label={sortable.label} sort={sort} onSort={(c) => setSort((s) => nextSort(s, c))} />
                    : COLUMN_LABEL[k]}
                  <ColumnHandle k={k} {...widths.handle(k)} />
                </th>
              )
            })}
            <th scope="col" data-col="actions" className="ad-at-sticky-r" style={{ textAlign: 'right' }}>
              <span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>Actions</span>
              {widths.custom && (
                <button type="button" className="ad-at-sort ad-at-reset" onClick={widths.reset} title="Fit every column to its content again">Reset widths</button>
              )}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ a, i }) => {
            const folder = characterFolders.get({ officeSlug: a.officeSlug, id: a.id, slug: a.slug })
            return (
              <AgentTableRow
                key={a.id}
                agent={a}
                {...i}
                {...handlers(a)}
                selected={a.id === focusedId}
                checked={selected.has(a.id)}
                selectable={selectable}
                advanced={advanced}
                folderPath={folder?.path}
                folderAttached={folder?.attached}
                onSelect={() => onSelect(a)}
                onToggleSelect={() => onToggleSelect(a.id)}
              />
            )
          })}
        </tbody>
      </table>
      {!agents.length && (
        <div style={{ padding: '18px', color: 'var(--tx-4)', fontSize: 'var(--fs-meta)' }}>No characters in this office yet.</div>
      )}
      <CutTextTip boxRef={boxRef} />
    </div>
  )
}

export default AgentTable
