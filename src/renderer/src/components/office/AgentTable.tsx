import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { memoRow } from '@renderer/lib/stableMemo'
import { AgentAvatar, Chip, Icon, LeaderBadge, StatusPill } from '@renderer/ui'
import { stateColor } from '@renderer/services/model'
import { isLeaderRow } from '@renderer/lib/leader'
import { OfficeAgent, tickFor } from './officeTypes'
import { providerLabel } from './CharacterCard'
import { CharacterPrimaryAction, CharacterMoreMenu, SignInButton, type CharacterHandlers } from './CharacterActions'
import { characterStatus, sortAgentRows, nextSort, ariaSort, folderLabel, showsSignIn, type AgentSort, type AgentSortKey } from './agentTableModel'
import { characterFolders } from './characterFolderCache'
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
 */

/** Live per-row state — the same values the card gets. */
export interface AgentRowInfo {
  working: boolean
  activityText?: string
  needsAuth: boolean
  /** Which provider asked for the sign-in (grok-cli / grok-tui / claude…). */
  authProvider?: string
  /** This app runs a live Operate session for the character. */
  running: boolean
  busy: boolean
  /** Online but not managed from this app (watch-only). */
  elsewhere: boolean
  modelLabel: string
  pinned: boolean
  /** The tab on the user's existing session is open (agent.ownSession). */
  sessionOpen: boolean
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
  const needsYou = tickFor(a) === 'needs-you' || p.needsAuth
  const status = characterStatus({ online: a.online, needsYou, needsAuth: p.needsAuth, working: p.working })
  // Second line under the pill: why it needs you, else who runs it, else idle.
  const statusNote = !a.online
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
  const task = p.working ? ((p.activityText && p.activityText.trim()) || 'Working…') : ''
  const role = a.role?.trim() || (leader ? 'Leader' : 'Teammate')
  const signIn = showsSignIn(p.needsAuth, p.authProvider, a.provider, !!p.onSignIn)
  const cls = ['ad-at-row', leader && 'is-leader', p.selected && 'is-selected', !a.online && 'is-offline'].filter(Boolean).join(' ')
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
      {/* NAME — avatar · name · ★ Leader · pin star (a toggle: always shown when
          pinned, on row hover / keyboard focus when not) */}
      <td>
        <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
          <span className="ad-at-dim" style={{ display: 'inline-flex', flex: 'none' }}>
            <AgentAvatar
              name={a.name}
              idKey={a.id}
              provider={a.provider}
              size={24}
              disconnected={!a.online}
              dim={!a.online}
              avatarUrl={a.avatarUrl}
              avatarColor={a.color}
              online={a.online}
            />
          </span>
          <span className="ad-at-trunc ad-at-dim" title={a.name} style={{ flex: '0 1 auto', fontWeight: 600, color: 'var(--tx-hi)' }}>
            {a.name}
          </span>
          {leader && <LeaderBadge />}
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
        <span className="ad-at-trunc" title={role} style={{ color: leader ? 'var(--leader-ink)' : 'var(--tx-3)', fontWeight: leader ? 600 : 400 }}>
          {role}
        </span>
      </td>
      {/* PROVIDER + MODEL */}
      <td>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 3, minWidth: 0 }}>
          {a.provider ? (
            <Chip variant="provider" provider={a.provider} title={`Driver: ${a.provider.toLowerCase()}`} style={{ maxWidth: '100%' }}>
              {providerLabel(a.provider)}
            </Chip>
          ) : (
            <span className="ad-at-muted">—</span>
          )}
          {p.modelLabel && (
            <span className="ad-at-trunc" title={`Model: ${p.modelLabel}`} style={{ maxWidth: '100%', fontSize: 'var(--fs-tiny)', color: 'var(--tx-5)' }}>
              {p.modelLabel}
            </span>
          )}
        </div>
      </td>
      {/* STATUS */}
      <td>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 3, minWidth: 0 }}>
          <StatusPill variant={status.variant} label={status.label} size="sm" live={p.working} />
          {statusNote && (
            <span
              className="ad-at-trunc"
              title={statusNote}
              style={{ maxWidth: '100%', fontSize: 'var(--fs-tiny)', color: needsYou ? stateColor('needs-auth') : 'var(--tx-4)' }}
            >
              {statusNote}
            </span>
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
                title={`Open folder — ${p.folderPath}`}
                aria-label={`Open ${a.name}’s folder (${p.folderPath})`}
                onClick={(e) => { e.stopPropagation(); p.onOpenFolder?.() }}
              >
                <Icon name="folder" size={11} color="var(--tx-4)" />
                <span className="ad-at-trunc">{folderLabel(p.folderPath)}</span>
              </button>
            ) : (
              <span className="ad-at-trunc ad-at-mono" title={p.folderPath}>{folderLabel(p.folderPath)}</span>
            )}
            <span style={{ fontSize: 'var(--fs-micro)', color: p.folderAttached ? 'var(--accent-ink)' : 'var(--tx-ghost)', fontWeight: p.folderAttached ? 600 : 400 }}>
              {p.folderAttached ? 'Your folder' : 'Default folder'}
            </span>
          </div>
        ) : (
          <span className="ad-at-muted">—</span>
        )}
      </td>
      {/* CURRENT TASK */}
      <td>
        {task ? (
          <span className="ad-at-trunc" title={task} style={{ display: 'flex', alignItems: 'center', gap: 7, color: stateColor('working'), fontWeight: 600 }}>
            <span className="ad-thinking" aria-hidden="true" style={{ flex: 'none' }}><i /><i /><i /></span>
            <span className="ad-at-trunc">{task}</span>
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
              sessionOpen={p.sessionOpen}
              onOpenSession={p.onOpenSession}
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

  const rows = useMemo(() => {
    const infoById = new Map(agents.map((a) => [a.id, info(a)]))
    const rank = (a: OfficeAgent): number => {
      const i = infoById.get(a.id)!
      return characterStatus({ online: a.online, needsYou: tickFor(a) === 'needs-you' || i.needsAuth, needsAuth: i.needsAuth, working: i.working }).rank
    }
    const sorted = sortAgentRows(agents, sort, {
      name: (a) => a.name,
      provider: (a) => (a.provider ? `${providerLabel(a.provider)} ${a.provider}` : ''),
      statusRank: rank
    })
    return sorted.map((a) => ({ a, i: infoById.get(a.id)! }))
  }, [agents, info, sort])

  const allSelected = agents.length > 0 && agents.every((a) => selected.has(a.id))
  const someSelected = !allSelected && agents.some((a) => selected.has(a.id))

  return (
    <div ref={wrapRef} style={{ overflow: 'auto', minWidth: 0, ...style }}>
      <table className="ad-at" aria-label={`Characters in ${officeName}`}>
        <colgroup>
          {selectable && <col style={{ width: 36 }} />}
          <col style={{ width: 156 }} />
          <col style={{ width: 84 }} />
          <col style={{ width: 104 }} />
          <col style={{ width: 116 }} />
          <col style={{ width: 120 }} />
          <col />
          {/* Wide enough for “Connect to existing session” on two lines. */}
          <col style={{ width: 184 }} />
        </colgroup>
        <thead>
          <tr>
            {selectable && (
              <th scope="col">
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
            <th scope="col" aria-sort={ariaSort(sort, 'name')}>
              <SortHeader k="name" label={SORTABLE[0].label} sort={sort} onSort={(k) => setSort((s) => nextSort(s, k))} />
            </th>
            <th scope="col">Role</th>
            <th scope="col" aria-sort={ariaSort(sort, 'provider')}>
              <SortHeader k="provider" label={SORTABLE[1].label} sort={sort} onSort={(k) => setSort((s) => nextSort(s, k))} />
            </th>
            <th scope="col" aria-sort={ariaSort(sort, 'status')}>
              <SortHeader k="status" label={SORTABLE[2].label} sort={sort} onSort={(k) => setSort((s) => nextSort(s, k))} />
            </th>
            <th scope="col">Folder</th>
            <th scope="col">Current task</th>
            <th scope="col" className="ad-at-sticky-r"><span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>Actions</span></th>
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
    </div>
  )
}

export default AgentTable
