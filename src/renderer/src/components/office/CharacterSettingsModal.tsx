import React, { useCallback, useEffect, useState } from 'react'
import { Modal, Button, ProviderChip, Icon } from '@renderer/ui'
import { OfficeAgent } from './officeTypes'
import { PROVIDER_FAMILIES, providerAccent, providerFamilyOf, type ProviderFamily } from '@renderer/services/identity'
import { ModelSelect } from '@renderer/components/ModelSelect'
import { McpEditorModal } from '@renderer/modals/McpEditorModal'
import * as officeService from '@renderer/services/officeService'
import { ConnectionSection } from './ConnectionControl'
import { McpDoctorNote } from '../mcp/McpDoctorNote'
import { WakeSection } from './WakeControl'
import { wakeOffered } from './wakeCopy'
import { CharacterFolderPicker, shortPath, type FolderChoice } from './CharacterFolderPicker'
import { CharacterLeaderSection } from './LeaderControls'

type FolderInfo = Awaited<ReturnType<typeof window.api.characterFolderGet>>

/**
 * CharacterSettingsModal — the SETTINGS editor for ONE office character (2c).
 *
 * Reached from a character card's ⚙ affordance. Unlike AgentConfigModal (which
 * edits a LOCAL workspace via `autodev config set`), an office character has no
 * local path: its provider/model/name live in the pixel-office DB, so this saves
 * through the office API (officeService.updateCharacter → PATCH /api/agents/{id}).
 * That single server-side write is the source of truth the card badge reads on the
 * next poll AND the value spawn/operate launch the loop with — so changing the
 * engine keeps the character's identity (id/slug/key) intact (provider-portable).
 *
 * We deliberately reuse the shared vocabulary: identity's PROVIDER_FAMILIES /
 * providerAccent (the same brand hues the avatar ring + ProviderChip use, so the
 * editor's selection recolors exactly like the card badge will) and providers.ts'
 * MODEL_KEY + the live model catalog (via ModelSelect). Editable: provider
 * FAMILY (the office character's provider is a family, not a `-tui/-cli` variant —
 * the variant is chosen at operate time), model, and display name.
 */

const label: React.CSSProperties = {
  display: 'block', fontSize: 'var(--fs-section)', fontWeight: 600, letterSpacing: 'var(--ls-section)',
  textTransform: 'uppercase', color: 'var(--tx-dim)', marginBottom: 6
}
const inputStyle: React.CSSProperties = {
  width: '100%', background: 'var(--bg-input)', border: '1px solid var(--bd-1)', borderRadius: 'var(--r-input)',
  color: 'var(--tx-1)', fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-body)', padding: '7px 9px', outline: 'none'
}

export interface CharacterSettingsModalProps {
  agent: OfficeAgent | null
  open: boolean
  onClose: () => void
  /** A folder change was saved (so lists showing the character's folder re-read it). */
  onFolderSaved?: (agentId: string) => void
}

export function CharacterSettingsModal({ agent, open, onClose, onFolderSaved }: CharacterSettingsModalProps): React.JSX.Element {
  const [family, setFamily] = useState<ProviderFamily>('claude')
  // grok runs two ways: the per-turn TUI (grok --continue) or the persistent ACP
  // session (grok-acp). The office stores the family for the other engines, but the
  // grok RUNNER is a real behavioural choice, so it's a stored variant here. ACP is
  // the default runner (persistent session) — only an explicit grok-tui opts out.
  const [grokAcp, setGrokAcp] = useState(true)
  const [model, setModel] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  // Per-character MCP editor (item 4): resolves the character's OWN Operate/loop
  // scratch workspace, then reuses the shared McpEditorModal scoped to that dir so
  // add/enable/disable/remove land in the SAME .mcp.json the loop/operate launch uses.
  const [mcpPath, setMcpPath] = useState<string | null>(null)
  const [mcpBusy, setMcpBusy] = useState(false)
  const [mcpErr, setMcpErr] = useState('')
  // FOLDER — where the character works. `folderEdit` opens the picker; the change
  // is saved with Save and applies on the character's next start.
  const [folderInfo, setFolderInfo] = useState<FolderInfo | null>(null)
  const [folderEdit, setFolderEdit] = useState(false)
  const [folderChoice, setFolderChoice] = useState<FolderChoice>({ kind: 'default' })
  const [folderOk, setFolderOk] = useState(true)
  const [connectSessions, setConnectSessions] = useState(true)
  const [runLoop, setRunLoop] = useState(true)
  const [wake, setWake] = useState(true)
  const [folderMsg, setFolderMsg] = useState('')
  // folderMsg is a success note (office connection kept/added) vs an error.
  const [folderMsgOk, setFolderMsgOk] = useState(false)

  // Seed from the live character on open. providerFamilyOf coerces a `-tui/-cli`
  // id OR a bare family down to the family the selector edits.
  useEffect(() => {
    if (!open || !agent) return
    setStatus('')
    const fam = providerFamilyOf(agent.provider)
    setFamily(fam === 'unknown' ? 'claude' : fam)
    // Seed the runner from the stored provider: an explicit grok-tui stays TUI; a
    // stored grok-acp stays ACP; a bare `grok` family (runner not pinned) or any
    // unset value defaults to ACP — the persistent session is now the default runner.
    setGrokAcp(String(agent.provider ?? '').toLowerCase() !== 'grok-tui')
    setModel(agent.model ?? '')
    setName(agent.name ?? '')
  }, [open, agent])

  // The character's folder (attached or default), read on open.
  const agentKey = agent ? `${agent.officeSlug}\0${agent.id}` : ''
  useEffect(() => {
    if (!open || !agent) return
    let live = true
    setFolderInfo(null); setFolderEdit(false); setFolderMsg(''); setFolderOk(true)
    void window.api.characterFolderGet(agent.officeSlug, agent.slug, agent.id).then((f) => {
      if (!live) return
      setFolderInfo(f)
      setConnectSessions(f.connectSessions)
      setRunLoop(f.mode !== 'session')
      setFolderChoice(f.attached ? { kind: 'folder', path: f.path } : { kind: 'default' })
    }, () => { /* the section just shows no path */ })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, agentKey])

  const folderChanged = !!folderInfo && folderEdit && (
    folderChoice.kind === 'default' ? folderInfo.attached : (!folderInfo.attached || folderChoice.path !== folderInfo.path || connectSessions !== folderInfo.connectSessions || runLoop !== (folderInfo.mode !== 'session'))
  )

  // Only Claude sessions can be started by a message, and only where the owner allows it.
  const askWake = family === 'claude' && wakeOffered(agent) && agent?.wake?.state !== 'blocked'

  const openFolder = useCallback(async (): Promise<void> => {
    if (!agent) return
    setFolderMsg('')
    const r = await window.api.officeOpenFolder(agent.officeSlug, agent.slug, agent.id)
    if ('error' in r) { setFolderMsgOk(false); setFolderMsg(r.error) }
  }, [agent])

  const save = useCallback(async (): Promise<void> => {
    if (!agent) return
    let folderConnErr = false
    if (folderChanged && folderChoice.kind === 'folder' && !folderOk) return
    setBusy(true); setStatus('')
    if (folderChanged) {
      const f = await window.api.characterFolderSet(
        agent.officeSlug, { id: agent.id, slug: agent.slug, name: agent.name },
        folderChoice.kind === 'default' ? null : folderChoice.path,
        { mode: runLoop ? 'loop' : 'session', connectSessions, ...(!runLoop && connectSessions && askWake ? { wake } : {}) }
      )
      if ('error' in f) { setBusy(false); setStatus(f.hint ? `${f.error} ${f.hint}` : f.error); return }
      setFolderInfo((cur) => cur && { ...cur, path: f.path || cur.defaultPath, attached: f.attached, exists: true, connectSessions, mode: runLoop ? 'loop' : 'session' })
      onFolderSaved?.(agent.id)
      setFolderEdit(false)
      // Plain words for what happened to its office connection in that folder.
      setFolderMsg(f.connection ? (f.connection.status === 'error' ? `Its office connection isn’t set up yet — ${f.connection.message}` : f.connection.message) : '')
      folderConnErr = f.connection?.status === 'error'
      setFolderMsgOk(!!f.connection && !folderConnErr)
    }
    // grok family + ACP runner → the concrete `grok-acp` id (routes to the persistent
    // ACP loop); every other case stores the family (variant chosen at operate time).
    const providerId = family === 'grok' && grokAcp ? 'grok-acp' : family
    const patch: { provider?: string; model?: string; name?: string } = { provider: providerId, model }
    const trimmed = name.trim()
    if (trimmed && trimmed !== agent.name) patch.name = trimmed
    const r = await officeService.updateCharacter(agent.id, patch)
    setBusy(false)
    if ('error' in r) { setStatus(r.error); return }
    setStatus(folderChanged && !runLoop
      ? 'Saved — no AutoDev loop runs this character now; your own session in that folder does.'
      : agent.online
        ? (folderChanged ? 'Saved — the change applies the next time this character’s loop starts.' : 'Saved — reconnect this character to run on the new engine.')
        : 'Saved.')
  }, [agent, family, grokAcp, model, name, folderChanged, folderChoice, folderOk, connectSessions, runLoop, wake, askWake, onFolderSaved])

  const openMcp = useCallback(async (): Promise<void> => {
    if (!agent) return
    setMcpBusy(true); setMcpErr('')
    try {
      const r = await window.api.officeEnsureWorkspace(agent.officeSlug, agent.id, agent.slug, family)
      if ('cwd' in r && r.cwd) setMcpPath(r.cwd)
      else setMcpErr(('error' in r && r.error) || 'Could not prepare this character’s workspace.')
    } catch (e) {
      setMcpErr(e instanceof Error ? e.message : 'Could not prepare this character’s workspace.')
    } finally {
      setMcpBusy(false)
    }
  }, [agent, family])

  const agentName = name || agent?.name || 'Character'
  const grokRunnerShown = family === 'grok'
  const grokAccent = providerAccent('grok')

  return (
    <Modal
      open={open}
      onClose={onClose}
      width={468}
      title={<>{agentName} <span style={{ color: 'var(--tx-5)', fontWeight: 400 }}>· settings</span></>}
      subtitle="provider changes apply on the next connect"
      subtitleMono
      footer={
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 10 }}>
          {status && <span style={{ fontSize: 'var(--fs-meta)', color: status.startsWith('Saved') ? 'var(--st-running)' : 'var(--st-error)' }}>{status}</span>}
          <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" onClick={() => void save()} disabled={busy || !agent || (folderChanged && folderChoice.kind === 'folder' && !folderOk)}>{busy ? 'Saving…' : 'Save'}</Button>
        </div>
      }
    >
      {/* DISPLAY NAME */}
      <div style={{ marginBottom: 16 }}>
        <span style={label}>Display name</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={agent?.name || 'Character name'}
          aria-label="Character display name"
          style={inputStyle}
        />
      </div>

      {/* PROVIDER — the four families, each recoloring to its brand accent when picked.
          The selected chip mirrors exactly how the card badge/avatar ring will look. */}
      <div style={{ marginBottom: 6 }}>
        <span style={label}>Provider</span>
        <div role="radiogroup" aria-label="Provider" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8 }}>
          {PROVIDER_FAMILIES.map((fam) => {
            const accent = providerAccent(fam)
            const on = family === fam
            return (
              <button
                key={fam}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => {
                  if (fam === family) return
                  setFamily(fam)
                  // Model ids are per-provider — a model chosen for the OLD family is
                  // invalid for the new one and, if sent, persists garbage the loop
                  // can't launch. Reset to the provider default on an engine switch
                  // (mirrors BulkModelModal). The user re-picks from the new family's list.
                  setModel('')
                }}
                style={{
                  display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6,
                  padding: '10px 6px', borderRadius: 'var(--r-card)', cursor: 'pointer',
                  background: on ? accent.tint : 'var(--bg-input)',
                  border: `1px solid ${on ? accent.fg : 'var(--bd-1)'}`,
                  boxShadow: on ? `inset 0 0 0 1px ${accent.ring}` : undefined,
                  color: on ? accent.ink : 'var(--tx-3)',
                  fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-meta)', fontWeight: 600,
                  outline: 'none'
                }}
              >
                <ProviderChip provider={fam} compact />
              </button>
            )
          })}
        </div>
      </div>
      <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-5)', marginBottom: grokRunnerShown ? 12 : 16 }}>
        The character keeps its name and identity — only the engine changes.
      </div>

      {/* GROK RUNNER — grok runs two ways; this is a real behavioural choice, not a
          cosmetic one, so it's exposed (and stored as the concrete grok-acp id). */}
      {grokRunnerShown && (
        <div style={{ marginBottom: 16 }}>
          <span style={label}>Grok runner</span>
          <div role="radiogroup" aria-label="Grok runner" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            {([['acp', 'ACP (persistent)', 'one long-lived ACP session across turns'], ['tui', 'TUI', 'grok --continue, a fresh turn each time']] as const).map(([val, title, hint]) => {
              const on = (val === 'acp') === grokAcp
              return (
                <button
                  key={val}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => setGrokAcp(val === 'acp')}
                  style={{
                    display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2,
                    padding: '8px 10px', borderRadius: 'var(--r-card)', cursor: 'pointer', textAlign: 'left',
                    background: on ? grokAccent.tint : 'var(--bg-input)',
                    border: `1px solid ${on ? grokAccent.fg : 'var(--bd-1)'}`,
                    boxShadow: on ? `inset 0 0 0 1px ${grokAccent.ring}` : undefined,
                    color: on ? grokAccent.ink : 'var(--tx-3)', outline: 'none'
                  }}
                >
                  <span style={{ fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-meta)', fontWeight: 600 }}>{title}</span>
                  <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-5)' }}>{hint}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* MODEL */}
      <div style={{ marginBottom: 4 }}>
        <span style={label}>Model</span>
        <ModelSelect vendor={family} value={model} onChange={setModel} />
      </div>
      <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-5)', marginBottom: 18 }}>
        Leave empty for the provider's default model.
      </div>

      {/* TEAM LEADER — make this character the leader / remove it (applies at once). */}
      <CharacterLeaderSection agent={agent} />

      {/* FOLDER — where this character works: its own folder, or an existing one
          (e.g. where a Claude Code in VS Code is already working). */}
      <div style={{ borderTop: '1px solid var(--bd-2)', paddingTop: 14, marginBottom: 18 }}>
        {!folderEdit ? (<>
          <span style={label}>Folder</span>
          <div
            title={folderInfo?.path}
            style={{
              fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-meta)', color: folderInfo?.exists === false && folderInfo.attached ? 'var(--st-error)' : 'var(--tx-2)',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginBottom: 8
            }}
          >
            {folderInfo ? (folderInfo.path ? shortPath(folderInfo.path, 60) : '—') : 'Loading…'}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <Button variant="secondary" size="sm" onClick={() => void openFolder()} disabled={!agent || !folderInfo || (folderInfo.attached && !folderInfo.exists)}>
              <Icon name="folder" size={12} /> Open folder
            </Button>
            <Button variant="secondary" size="sm" onClick={() => setFolderEdit(true)} disabled={!agent || !folderInfo || busy}>Change folder…</Button>
            {folderInfo?.attached && (
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => { setFolderChoice({ kind: 'default' }); setFolderEdit(true) }}>
                Reset to default folder
              </Button>
            )}
          </div>
          <div style={{ fontSize: 'var(--fs-meta)', color: (folderMsg && !folderMsgOk) || (folderInfo?.attached && !folderInfo.exists) ? 'var(--st-error)' : folderMsg ? 'var(--st-running)' : 'var(--tx-5)', marginTop: 6 }}>
            {folderMsg || (folderInfo?.attached
              ? (folderInfo.exists
                ? `Your own folder — ${folderInfo.mode === 'session' ? 'run by your own session there (no AutoDev loop)' : 'an AutoDev loop runs here'}. Removing this character never deletes it.`
                : 'This folder doesn’t exist any more — choose another one or reset to the default.')
              : 'Its own folder, made by AutoDev.')}
          </div>
          {/* Problems AutoDev recorded for this folder (e.g. a config it wouldn't rewrite). */}
          {folderInfo?.warnings?.map((w) => (
            <div key={w} role="alert" style={{ fontSize: 'var(--fs-meta)', color: 'var(--st-warn-ink)', marginTop: 4 }}>{w}</div>
          ))}
          {/* Its own folder: will the MCP servers there start? Silent when fine. */}
          {folderInfo?.attached && folderInfo.exists && <McpDoctorNote dir={folderInfo.path} />}
        </>) : (<>
          <CharacterFolderPicker
            open={open && folderEdit}
            value={folderChoice}
            onChange={setFolderChoice}
            officeSlug={agent?.officeSlug ?? ''}
            agentId={agent?.id}
            defaultDetail={folderInfo?.defaultPath}
            onValidity={setFolderOk}
            disabled={busy}
            characterName={agent?.name}
            connectSessions={connectSessions}
            onConnectSessions={setConnectSessions}
            runLoop={runLoop}
            onRunLoop={setRunLoop}
            wake={wake}
            onWake={folderChanged && askWake ? setWake : undefined}
          />
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
            <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-5)', flex: 1 }}>
              {folderChanged ? 'Save to use this folder from the character’s next start.' : 'No change yet.'}
            </span>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => {
              setFolderEdit(false)
              if (folderInfo) { setConnectSessions(folderInfo.connectSessions); setRunLoop(folderInfo.mode !== 'session'); setFolderChoice(folderInfo.attached ? { kind: 'folder', path: folderInfo.path } : { kind: 'default' }) }
            }}>Keep current folder</Button>
          </div>
        </>)}
      </div>

      {/* OFFICE CONNECTION — how its own .mcp.json entry there reaches the office
          (plain http ↔ autodev mcp-operate); shown when it has one. */}
      <ConnectionSection agent={agent} enabled={open && !!folderInfo?.attached && !folderEdit} labelStyle={label} />

      {/* May office messages start work in the user's own session? Ticked by default when
          the session is connected; changed here at any time. */}
      <WakeSection agent={agent} enabled={open && folderInfo?.mode === 'session' && !folderEdit} labelStyle={label} />

      {/* MCP SERVERS (item 4) — view + add/remove/enable-disable the MCP servers for
          THIS character's workspace. Opens the shared McpEditorModal (built-in
          Memory/Playwright/Sequential-Thinking/Computer-Use stay always-on) scoped
          to the character's Operate/loop scratch dir. */}
      <div style={{ borderTop: '1px solid var(--bd-2)', paddingTop: 14 }}>
        <span style={label}>MCP servers</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Button variant="secondary" onClick={() => void openMcp()} disabled={mcpBusy || !agent}>
            <Icon name="gear" size={12} /> {mcpBusy ? 'Preparing…' : 'Manage MCP servers…'}
          </Button>
          {mcpErr && <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--st-error)' }}>{mcpErr}</span>}
        </div>
        <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-5)', marginTop: 6 }}>
          Tools this character can call — scoped to its own workspace; applies on its next task.
        </div>
        {/* On demand: the CLI's MCP doctor for the folder it works in. */}
        <McpDoctorNote dir={folderInfo ? (folderInfo.path || folderInfo.defaultPath) : null} onDemand style={{ marginTop: 10 }} />
      </div>

      {/* Reused per-agent MCP editor, scoped to the resolved workspace path. */}
      {mcpPath && (
        <McpEditorModal
          agentPath={mcpPath}
          open={!!mcpPath}
          onClose={() => setMcpPath(null)}
          officeSlug={agent?.officeSlug}
          agentId={agent?.id}
        />
      )}
    </Modal>
  )
}

export default CharacterSettingsModal
