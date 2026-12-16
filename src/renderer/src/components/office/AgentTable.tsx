import React, { useEffect, useMemo, useState } from 'react'
import { AgentAvatar, Chip, Icon, LeaderBadge, StatusPill } from '@renderer/ui'
import { stateColor } from '@renderer/services/model'
import { isLeaderRow } from '@renderer/lib/leader'
import { OfficeAgent, tickFor } from './officeTypes'
import { providerLabel } from './CharacterCard'
import { CharacterPrimaryAction, CharacterMoreMenu, type CharacterHandlers } from './CharacterActions'
import { characterStatus, sortAgentRows, nextSort, ariaSort, folderLabel, type AgentSort, type AgentSortKey } from './agentTableModel'
import './office.css'

/**
 * AgentTable — the office's characters as a sortable table (the "Table" layout
 * beside Cards and Chat). Same data, selection and actions as the cards: rows come
 * from OfficeView's leader-first `orderedAgents`, per-row live state from the same
 * `info()` the cards read, the checkbox shares the bulk selection, and the ⋯ menu
 * is the card's (characterMenu). Only the folder column asks main for anything —
 * the existing characterFolderGet, once per character while the table is shown.
 *
 * Clicking a row (not its checkbox / buttons / menu) focuses the character in the
 * panel below, exactly like clicking a card. Rows are focusable: Enter selects,
 * ↑/↓ move between rows.
 */

/** Live per-row state — the same values the card gets. */
export interface AgentRowInfo {
  working: boolean
  activityText?: string
  needsAuth: boolean
  /** This app runs a live Operate session for the character. */
  running: boolean
  busy: boolean
  /** Online but not managed from this app (watch-only). */
  elsewhere: boolean
  modelLabel: string
  pinned: boolean
}

export interface AgentTableProps {
  agents: OfficeAgent[]
  officeName: string
  /** Fetch folders only while the table is on screen. */
  visible: boolean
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
  /** Bump to re-read the folder column (e.g. after a folder change in Settings). */
  folderKey?: string | number
  style?: React.CSSProperties
  wrapRef?: React.Ref<HTMLDivElement>
}

type FolderInfo = { path: string; attached: boolean }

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

export function AgentTable({
  agents,
  officeName,
  visible,
  focusedId,
  onSelect,
  info,
  handlers,
  advanced,
  selectable,
  selected,
  onToggleSelect,
  onSelectAll,
  folderKey,
  style,
  wrapRef
}: AgentTableProps): React.JSX.Element {
  const [sort, setSort] = useState<AgentSort | null>(null)

  // Folder column: where each character works (attached folder or its default).
  // Read-only, cheap, and only while the table is visible.
  const idsKey = agents.map((a) => `${a.officeSlug}/${a.id}/${a.slug}`).join('|')
  const [folders, setFolders] = useState<Map<string, FolderInfo>>(new Map())
  useEffect(() => {
    if (!visible || !agents.length) return
    let live = true
    void Promise.all(
      agents.map(async (a): Promise<[string, FolderInfo] | null> => {
        try {
          const f = await window.api.characterFolderGet(a.officeSlug, a.slug, a.id)
          return f && f.path ? [a.id, { path: f.path, attached: !!f.attached }] : null
        } catch {
          return null
        }
      })
    ).then((rows) => {
      if (!live) return
      setFolders(new Map(rows.filter((r): r is [string, FolderInfo] => !!r)))
    })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, idsKey, folderKey])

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

  const moveFocus = (e: React.KeyboardEvent<HTMLTableRowElement>, delta: number): void => {
    const all = [...(e.currentTarget.parentElement?.querySelectorAll<HTMLTableRowElement>('tr[data-row]') ?? [])]
    const next = all[all.indexOf(e.currentTarget) + delta]
    if (next) {
      e.preventDefault()
      next.focus()
    }
  }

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
          <col style={{ width: 146 }} />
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
            const h = handlers(a)
            const leader = isLeaderRow(a)
            const isSel = a.id === focusedId
            const needsYou = tickFor(a) === 'needs-you' || i.needsAuth
            const status = characterStatus({ online: a.online, needsYou, needsAuth: i.needsAuth, working: i.working })
            // Second line under the pill: why it needs you, else who runs it, else idle.
            const statusNote = !a.online
              ? ''
              : i.needsAuth
                ? 'sign in to resume'
                : needsYou
                  ? (a.status || 'asked you a question')
                  : i.elsewhere && !i.running
                    ? 'not managed here'
                    : i.working
                      ? ''
                      : (a.status || 'idle')
            const task = i.working ? ((i.activityText && i.activityText.trim()) || 'Working…') : ''
            const folder = folders.get(a.id)
            const role = a.role?.trim() || (leader ? 'Leader' : 'Teammate')
            const cls = ['ad-at-row', leader && 'is-leader', isSel && 'is-selected', !a.online && 'is-offline'].filter(Boolean).join(' ')
            return (
              <tr
                key={a.id}
                data-row=""
                className={cls}
                tabIndex={0}
                aria-current={isSel ? 'true' : undefined}
                onClick={(e) => {
                  // Clicks on the row's own controls (checkbox, buttons, links) don't select it.
                  const t = e.target as HTMLElement
                  if (t.closest('button, input, a, label, [role="menu"]')) return
                  onSelect(a)
                }}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onSelect(a)
                  } else if (e.key === 'ArrowDown') moveFocus(e, 1)
                  else if (e.key === 'ArrowUp') moveFocus(e, -1)
                }}
              >
                {selectable && (
                  <td>
                    <input
                      type="checkbox"
                      checked={selected.has(a.id)}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => onToggleSelect(a.id)}
                      aria-label={`Select ${a.name} for bulk actions`}
                      style={{ cursor: 'pointer', margin: 0, verticalAlign: 'middle' }}
                    />
                  </td>
                )}
                {/* NAME — avatar · name · ★ Leader (· pinned star) */}
                <td>
                  <div className="ad-at-dim" style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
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
                    <span className="ad-at-trunc" title={a.name} style={{ flex: '0 1 auto', fontWeight: 600, color: 'var(--tx-hi)' }}>
                      {a.name}
                    </span>
                    {leader && <LeaderBadge />}
                    {i.pinned && (
                      <span role="img" aria-label="Pinned" title="Pinned to the top" style={{ display: 'inline-flex', flex: 'none' }}>
                        <Icon name="star-fill" size={11} color="var(--accent)" />
                      </span>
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
                    {i.modelLabel && (
                      <span className="ad-at-trunc" title={`Model: ${i.modelLabel}`} style={{ maxWidth: '100%', fontSize: 'var(--fs-tiny)', color: 'var(--tx-5)' }}>
                        {i.modelLabel}
                      </span>
                    )}
                  </div>
                </td>
                {/* STATUS */}
                <td>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 3, minWidth: 0 }}>
                    <StatusPill variant={status.variant} label={status.label} size="sm" live={i.working} />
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
                  {folder ? (
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2, minWidth: 0 }}>
                      {h.onOpenFolder ? (
                        <button
                          type="button"
                          className="ad-at-link ad-at-mono"
                          title={`Open folder — ${folder.path}`}
                          aria-label={`Open ${a.name}’s folder (${folder.path})`}
                          onClick={(e) => { e.stopPropagation(); h.onOpenFolder?.() }}
                        >
                          <Icon name="folder" size={11} color="var(--tx-4)" />
                          <span className="ad-at-trunc">{folderLabel(folder.path)}</span>
                        </button>
                      ) : (
                        <span className="ad-at-trunc ad-at-mono" title={folder.path}>{folderLabel(folder.path)}</span>
                      )}
                      <span style={{ fontSize: 'var(--fs-micro)', color: folder.attached ? 'var(--accent-ink)' : 'var(--tx-ghost)', fontWeight: folder.attached ? 600 : 400 }}>
                        {folder.attached ? 'Your folder' : 'Default folder'}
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
                {/* ACTIONS — main action · ⋯ (the card's menu); pinned
                    to the right edge so they stay reachable when the table scrolls. */}
                <td className="ad-at-sticky-r">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 2 }}>
                    <span style={{ display: 'inline-flex', marginRight: 6 }}>
                      <CharacterPrimaryAction
                        compact
                        name={a.name}
                        connected={a.online}
                        running={i.running}
                        elsewhere={i.elsewhere}
                        busy={i.busy}
                        advanced={advanced}
                        onOperate={h.onOperate}
                        onStop={h.onStop}
                        onRestart={h.onRestart}
                        onWatch={() => onSelect(a)}
                      />
                    </span>
                    <CharacterMoreMenu
                      agent={a}
                      onSettings={h.onSettings}
                      onOpenEvents={h.onOpenEvents}
                      onOpenFolder={h.onOpenFolder}
                      onDiskUsage={h.onDiskUsage}
                      onResolveDir={h.onResolveDir}
                      onMakeLeader={h.onMakeLeader}
                      onRemoveLeader={h.onRemoveLeader}
                      onRename={h.onRename}
                      onDelete={h.onDelete}
                    />
                  </div>
                </td>
              </tr>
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
