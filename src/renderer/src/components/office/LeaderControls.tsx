import React, { useCallback, useState } from 'react'
import { Button } from '@renderer/ui'
import { NativeSelect } from '@renderer/components/NativeSelect'
import * as officeService from '@renderer/services/officeService'
import { useAppActions } from '@renderer/services/appActions'
import { LEADER_HELP, LEADER_OWNER_ONLY, LEADER_UNSUPPORTED, leaderChangeLine, leaderControlsState } from '@renderer/lib/leader'
import type { OfficeAgent, OfficeGroup } from './officeTypes'

/**
 * Team-leader controls: any character can be made the leader, and the leader can
 * be changed or cleared at any time (pixel-office's office-settings select and the
 * agent card's "Make team leader"). Owner-only — a shared office shows the reason
 * instead. The change applies at once (officeService.setLeader is optimistic and
 * rolls back on an error); running loops are not restarted.
 */

/** What a change came to, for a line next to the control. */
export interface LeaderNote { text: string; tone: 'ok' | 'warn' | 'error' }

/** Change an office's leader and say what happened (toast). Returns the inline
 *  note for controls that show feedback next to the button. */
export function useLeaderChange(): {
  busy: boolean
  change: (officeSlug: string, agentId: string | null) => Promise<LeaderNote>
} {
  const actions = useAppActions()
  const [busy, setBusy] = useState(false)
  const change = useCallback(async (officeSlug: string, agentId: string | null) => {
    const roster = officeService.getOfficeAgents(officeSlug)
    const prevName = roster.find((a) => a.isLeader)?.name
    const nameOf = (id: string): string | undefined =>
      officeService.getOfficeAgents(officeSlug).find((a) => a.id === id)?.name ?? roster.find((a) => a.id === id)?.name
    setBusy(true)
    try {
      const r = await officeService.setLeader(officeSlug, agentId)
      const note: LeaderNote = 'error' in r
        ? { text: r.error, tone: 'error' }
        : { text: leaderChangeLine({ requested: agentId, result: r, nameOf, prevName }), tone: r.lostRace ? 'warn' : 'ok' }
      actions.toast(note.text, note.tone === 'error')
      return note
    } finally {
      setBusy(false)
    }
  }, [actions])
  return { busy, change }
}

/**
 * The office-level picker (office header): every character, leader first, plus
 * "No leader". Picking applies immediately. Disabled with the reason for a
 * shared (member) office; hidden when the office server has no team leaders.
 */
export function OfficeLeaderPicker({ group }: { group: OfficeGroup }): React.JSX.Element | null {
  const { busy, change } = useLeaderChange()
  const controls = leaderControlsState(group)
  if (!group.agents.length || controls === 'unsupported') return null
  const lead = group.agents.find((a) => a.isLeader)
  const allowed = controls === 'ok'
  return (
    <label
      title={allowed ? LEADER_HELP : LEADER_OWNER_ONLY}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flex: 'none', fontSize: 'var(--fs-meta)', color: 'var(--tx-4)' }}
    >
      <span>Leader</span>
      <span style={{ width: 150 }}>
        <NativeSelect
          compact
          aria-label="Team leader"
          value={lead?.id ?? ''}
          disabled={!allowed || busy}
          onChange={(e) => void change(group.slug, e.target.value || null)}
        >
          <option value="">No leader</option>
          {/* group.agents is already leader-first */}
          {group.agents.map((a) => (
            <option key={a.id} value={a.id}>{a.isLeader ? `★ ${a.name}` : a.name}</option>
          ))}
        </NativeSelect>
      </span>
    </label>
  )
}

const sectionLabel: React.CSSProperties = {
  display: 'block', fontSize: 'var(--fs-section)', fontWeight: 600, letterSpacing: 'var(--ls-section)',
  textTransform: 'uppercase', color: 'var(--tx-dim)', marginBottom: 6
}

/**
 * The "Team leader" section of a character's settings: "Make team leader", or —
 * for the current leader — "Team leader ★" and "Remove as leader". Reads the live
 * store so it follows a change made anywhere (card menu, office picker, a poll).
 */
export function CharacterLeaderSection({ agent }: { agent: OfficeAgent | null }): React.JSX.Element | null {
  const office = officeService.useOffice()
  const { busy, change } = useLeaderChange()
  const [note, setNote] = useState<LeaderNote | null>(null)
  if (!agent) return null
  const group = office.offices.find((g) => g.slug === agent.officeSlug)
  const live = group?.agents.find((a) => a.id === agent.id) ?? agent
  const current = group?.agents.find((a) => a.isLeader)
  const controls = leaderControlsState(group)
  const allowed = controls === 'ok'
  const run = async (id: string | null): Promise<void> => {
    setNote(null)
    setNote(await change(live.officeSlug, id))
  }
  if (controls === 'unsupported') {
    return (
      <div style={{ borderTop: '1px solid var(--bd-2)', paddingTop: 14, marginBottom: 18 }}>
        <span style={sectionLabel}>Team leader</span>
        <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-5)' }}>{LEADER_UNSUPPORTED}</div>
      </div>
    )
  }
  return (
    <div style={{ borderTop: '1px solid var(--bd-2)', paddingTop: 14, marginBottom: 18 }}>
      <span style={sectionLabel}>Team leader</span>
      <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-2)', marginBottom: 8, lineHeight: 1.45 }}>
        {live.isLeader
          ? <><span aria-hidden style={{ color: 'var(--leader)' }}>★</span> <strong>{live.name}</strong> is the team leader.</>
          : current
            ? <>Now: <span aria-hidden style={{ color: 'var(--leader)' }}>★</span> <strong>{current.name}</strong> leads the team.</>
            : 'This office has no team leader.'}
        <span style={{ color: 'var(--tx-5)' }}> {LEADER_HELP}{allowed ? ' Changes apply right away.' : ''}</span>
      </div>
      {allowed ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
          {live.isLeader ? (
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void run(null)}>
              {busy ? 'Saving…' : 'Remove as leader'}
            </Button>
          ) : (
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void run(live.id)}>
              <span aria-hidden style={{ color: 'var(--leader)' }}>★</span> {busy ? 'Saving…' : 'Make team leader'}
            </Button>
          )}
          {note && (
            <span role="status" style={{ fontSize: 'var(--fs-meta)', color: note.tone === 'ok' ? 'var(--st-running)' : note.tone === 'warn' ? 'var(--st-needsyou)' : 'var(--st-error)' }}>{note.text}</span>
          )}
        </div>
      ) : (
        <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-5)' }}>{LEADER_OWNER_ONLY}</div>
      )}
    </div>
  )
}
