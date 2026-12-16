import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, IconButton, Icon, ProviderChip } from '@renderer/ui'
import { providerFamilyOf, type ProviderFamily } from '@renderer/services/identity'

/** An agent already running on this machine (shape from the preload API). */
export type DetectedAgent = Extract<Awaited<ReturnType<typeof window.api.detectRunningAgents>>, { ok: true }>['agents'][number]
type CharacterFolderCheck = Awaited<ReturnType<typeof window.api.characterFolderCheck>>

/**
 * CharacterFolderPicker — "where does this character work?"
 *
 * Shared by AddCharacterModal (new character) and CharacterSettingsModal (change
 * it later). Three choices:
 *   • New folder (default) — AutoDev's own folder for the character.
 *   • An agent already running on this machine (VS Code's Claude Code, a terminal
 *     grok, …) — work in the SAME folder it works in. Picking one also suggests its
 *     provider (onAgentPicked), the user can still change it.
 *   • Choose folder… — any existing folder (native picker).
 *
 * Detection runs once when the picker opens and on Refresh — never polled. The
 * chosen folder is checked read-only in main (exists, not home/root/settings/
 * AutoDev's own, not used by another character) and the notes explain what sharing
 * a folder means. Nothing is written until the parent saves.
 */

export type FolderChoice = { kind: 'default' } | { kind: 'folder'; path: string }

const label: React.CSSProperties = {
  display: 'block', fontSize: 'var(--fs-section)', fontWeight: 600, letterSpacing: 'var(--ls-section)',
  textTransform: 'uppercase', color: 'var(--tx-dim)', marginBottom: 6
}
const note: React.CSSProperties = { fontSize: 'var(--fs-meta)', color: 'var(--tx-5)', lineHeight: 1.45 }
const mono: React.CSSProperties = {
  fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-meta)', color: 'var(--tx-2)',
  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
}

/** Keep the END of a long path (the project name is what people recognise). */
export function shortPath(p: string, max = 52): string {
  return p.length <= max ? p : '…' + p.slice(p.length - max + 1)
}

const NAMES: Record<DetectedAgent['provider'], string> = {
  claude: 'Claude Code', grok: 'Grok', opencode: 'OpenCode', codex: 'Codex', copilot: 'Copilot CLI', gemini: 'Gemini CLI'
}

/** "just now" / "5 min ago" / "2 h ago". */
function ago(ms: number, now = Date.now()): string {
  const m = Math.max(0, Math.round((now - ms) / 60_000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  return `${Math.round(m / 60)} h ago`
}

/** Compare folders the way the OS does (case-insensitive on Windows). */
function sameDir(a: string, b: string): boolean {
  const n = (p: string): string => {
    const t = p.replace(/[\\/]+$/, '')
    return navigator.userAgent.includes('Windows') ? t.toLowerCase().replace(/\//g, '\\') : t
  }
  return n(a) === n(b)
}

function rowStyle(on: boolean, disabled: boolean): React.CSSProperties {
  return {
    display: 'flex', alignItems: 'center', gap: 10, width: '100%', textAlign: 'left',
    padding: '8px 10px', borderRadius: 'var(--r-card)', cursor: disabled ? 'default' : 'pointer',
    background: on ? 'var(--bg-panel)' : 'var(--bg-input)',
    border: `1px solid ${on ? 'var(--accent)' : 'var(--bd-1)'}`,
    color: disabled ? 'var(--tx-5)' : 'var(--tx-2)', opacity: disabled ? 0.7 : 1,
    fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-body)', outline: 'none'
  }
}

function Radio({ on }: { on: boolean }): React.JSX.Element {
  return (
    <span aria-hidden style={{
      width: 12, height: 12, flex: 'none', borderRadius: '50%',
      border: `1px solid ${on ? 'var(--accent)' : 'var(--bd-1)'}`,
      boxShadow: on ? 'inset 0 0 0 3px var(--bg-panel), inset 0 0 0 6px var(--accent)' : undefined
    }} />
  )
}

export interface CharacterFolderPickerProps {
  /** Detection runs when this turns true (the modal opening). */
  open: boolean
  value: FolderChoice
  onChange: (v: FolderChoice) => void
  gitExclude: boolean
  onGitExclude: (on: boolean) => void
  /** For the check: the character itself may keep its own folder. */
  officeSlug: string
  agentId?: string
  /** What "New folder" means here (e.g. the default path in settings). */
  defaultDetail?: string
  /** Called when the user picks a running agent — the parent may pre-select its provider. */
  onAgentPicked?: (provider: ProviderFamily | null, agent: DetectedAgent) => void
  /** Reports whether the current choice can be saved (folder checked OK). */
  onValidity?: (ok: boolean) => void
  disabled?: boolean
}

export function CharacterFolderPicker({
  open, value, onChange, gitExclude, onGitExclude, officeSlug, agentId, defaultDetail, onAgentPicked, onValidity, disabled
}: CharacterFolderPickerProps): React.JSX.Element {
  const [agents, setAgents] = useState<DetectedAgent[] | null>(null)
  const [scanning, setScanning] = useState(false)
  const [scanErr, setScanErr] = useState('')
  const [check, setCheck] = useState<CharacterFolderCheck | null>(null)
  const [picking, setPicking] = useState(false)
  const scanSeq = useRef(0)

  const scan = useCallback(async (): Promise<void> => {
    const seq = ++scanSeq.current
    setScanning(true); setScanErr('')
    try {
      const r = await window.api.detectRunningAgents()
      if (seq !== scanSeq.current) return
      if ('error' in r) { setScanErr(r.error); setAgents([]) } else setAgents(r.agents)
    } catch (e) {
      if (seq === scanSeq.current) { setScanErr(e instanceof Error ? e.message : String(e)); setAgents([]) }
    } finally {
      if (seq === scanSeq.current) setScanning(false)
    }
  }, [])

  // Once per open — never on a timer.
  useEffect(() => {
    if (!open) { scanSeq.current++; setAgents(null); setCheck(null); return }
    void scan()
  }, [open, scan])

  // Read-only check of the chosen folder whenever it changes.
  const path = value.kind === 'folder' ? value.path : ''
  useEffect(() => {
    if (!open || !path) { setCheck(null); return }
    let live = true
    setCheck(null)
    void window.api.characterFolderCheck(path, officeSlug, agentId).then((c) => { if (live) setCheck(c) }, (e) => {
      if (live) setCheck({ ok: false, error: e instanceof Error ? e.message : String(e) })
    })
    return () => { live = false }
  }, [open, path, officeSlug, agentId])

  useEffect(() => {
    onValidity?.(value.kind === 'default' || (check?.ok === true))
  }, [value.kind, check, onValidity])

  const choose = async (): Promise<void> => {
    if (picking || disabled) return
    setPicking(true)
    try {
      const p = await window.api.characterFolderPick(path || undefined)
      if (p) onChange({ kind: 'folder', path: p })
    } finally { setPicking(false) }
  }

  // Agents (running or recently active) working in the chosen folder — the
  // "both agents will edit the same files" note.
  const sharing = useMemo(() => (path && agents ? agents.filter((a) => sameDir(a.cwd, path)) : []), [agents, path])
  const pickedFromList = !!path && !!agents?.some((a) => sameDir(a.cwd, path))

  return (
    <div>
      <span style={label}>Folder</span>
      <div role="radiogroup" aria-label="Folder" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <button
          type="button" role="radio" aria-checked={value.kind === 'default'} disabled={disabled}
          onClick={() => onChange({ kind: 'default' })}
          style={rowStyle(value.kind === 'default', !!disabled)}
        >
          <Radio on={value.kind === 'default'} />
          <span style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span style={{ fontWeight: 600, color: 'var(--tx-1)' }}>New folder</span>
            <span style={{ ...note, ...(defaultDetail ? mono : {}), color: 'var(--tx-5)' }} title={defaultDetail}>
              {defaultDetail ? shortPath(defaultDetail) : 'AutoDev makes a fresh folder just for this character'}
            </span>
          </span>
        </button>

        {/* RUNNING ON THIS MACHINE */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
          <span style={{ ...note, fontWeight: 600, color: 'var(--tx-4)' }}>Work in an existing folder</span>
          <span style={{ flex: 1 }} />
          <IconButton label="Look for running agents again" icon={scanning ? 'spinner' : 'refresh'} onClick={() => void scan()} disabled={scanning || disabled} />
        </div>
        {agents === null && scanning && <span style={note}>Looking for agents running on this computer…</span>}
        {scanErr && <span style={{ ...note, color: 'var(--st-error)' }}>Couldn’t look for running agents — {scanErr}</span>}
        {agents && agents.length === 0 && !scanErr && (
          <span style={note}>No other agents are running on this computer right now. You can still choose a folder.</span>
        )}
        {agents && agents.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 232, overflowY: 'auto' }}>
        {agents.map((a) => {
          const on = value.kind === 'folder' && sameDir(value.path, a.cwd)
          const why = a.usedBy ? `${a.usedBy} already works here` : a.blocked
          const fam = providerFamilyOf(a.provider)
          return (
            <button
              key={`${a.provider}:${a.cwd}`}
              type="button" role="radio" aria-checked={on} disabled={disabled || !!why}
              title={why ?? a.cwd}
              onClick={() => {
                onChange({ kind: 'folder', path: a.cwd })
                onAgentPicked?.(fam === 'unknown' ? null : fam, a)
              }}
              style={rowStyle(on, !!why)}
            >
              <Radio on={on} />
              <span style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  {fam !== 'unknown'
                    ? <ProviderChip provider={fam} compact />
                    : <span style={{ fontSize: 'var(--fs-micro)', fontWeight: 600, color: 'var(--tx-3)' }}>{NAMES[a.provider]}</span>}
                  <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-4)', whiteSpace: 'nowrap' }}>{a.host}</span>
                  <span style={{ flex: 1 }} />
                  {a.source === 'process'
                    ? <span style={{ fontSize: 'var(--fs-micro)', fontWeight: 600, color: 'var(--st-running)', whiteSpace: 'nowrap' }}>● running</span>
                    : <span style={{ fontSize: 'var(--fs-micro)', color: 'var(--tx-5)', whiteSpace: 'nowrap' }}>active {a.lastActiveAt ? ago(a.lastActiveAt) : 'recently'}</span>}
                </span>
                <span style={mono}>{shortPath(a.cwd)}</span>
                {why && <span style={{ ...note, color: 'var(--tx-5)' }}>{why}</span>}
              </span>
            </button>
          )
        })}
        </div>
        )}

        {/* CHOOSE ANY FOLDER */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Button variant="secondary" size="sm" onClick={() => void choose()} disabled={picking || disabled}>
            <Icon name="folder" size={12} /> {picking ? 'Choosing…' : 'Choose folder…'}
          </Button>
          {value.kind === 'folder' && !pickedFromList && (
            <span style={{ ...mono, flex: 1, minWidth: 0 }} title={value.path}>{shortPath(value.path, 44)}</span>
          )}
        </div>
      </div>

      {/* WHAT THIS MEANS — only once a folder is chosen. */}
      {value.kind === 'folder' && (
        <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
          {!check && <span style={note}>Checking that folder…</span>}
          {check && !check.ok && (
            <span role="alert" style={{ ...note, color: 'var(--st-error)' }}>
              {check.error}{check.hint ? ` ${check.hint}` : ''}
            </span>
          )}
          {check?.ok && (<>
            {sharing.length > 0 && (
              <span style={{ ...note, color: 'var(--st-warn-ink)', display: 'flex', gap: 6 }}>
                <Icon name="warn" size={12} />
                <span>
                  {sharing.map((a) => a.label).join(', ')} {sharing.some((a) => a.source === 'process') ? 'is working' : 'was working'} in this folder.
                  Both agents will edit the same files — commit or stash anything you want to keep safe.
                </span>
              </span>
            )}
            {check.hasTodo && (
              <span style={note}>This folder already has a TODO.md — the character will work through its open items.</span>
            )}
            <span style={note}>
              AutoDev keeps its state in <code>.autodev/</code> inside this folder. It also adds TODO.md and SOUL.md if they’re
              missing and a short marked section at the top of AGENTS.md and CLAUDE.md. Your files are never replaced, and
              removing the character never deletes this folder.
            </span>
            {check.isGitRepo && (
              <label style={{ ...note, display: 'flex', alignItems: 'flex-start', gap: 8, color: 'var(--tx-3)', cursor: disabled ? 'default' : 'pointer' }}>
                <input type="checkbox" checked={gitExclude} disabled={disabled} onChange={(e) => onGitExclude(e.target.checked)} style={{ marginTop: 2 }} />
                <span>Keep AutoDev’s files out of git — adds them to <code>.git/info/exclude</code> (your .gitignore isn’t changed).</span>
              </label>
            )}
          </>)}
        </div>
      )}
    </div>
  )
}

export default CharacterFolderPicker
