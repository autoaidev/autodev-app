import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, IconButton, Icon, ProviderChip } from '@renderer/ui'
import { DELIVERY_COPY, WAKE_COPY } from './wakeCopy'
import { McpDoctorNote } from '../mcp/McpDoctorNote'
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

/** ".autodev/SOUL.md" / ".autodev/SOUL.md and .autodev/JOURNAL.md" / "…, … and 3 more". */
export function fileList(paths: string[], max = 2): string {
  if (paths.length <= 1) return paths[0] ?? ''
  if (paths.length === 2 && max >= 2) return `${paths[0]} and ${paths[1]}`
  return paths.length <= max ? paths.join(', ') : `${paths.slice(0, max).join(', ')} and ${paths.length - max} more`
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
  /** The character's name, for the plain-words labels. */
  characterName?: string
  /** Claude sessions in the folder connect to the office as the character. */
  connectSessions: boolean
  onConnectSessions: (on: boolean) => void
  /** Run an AutoDev loop in the folder (off = the user's own session runs it). */
  runLoop: boolean
  onRunLoop: (on: boolean) => void
  /** Office messages may start work in the user's own session there. Without `onWake` it isn't asked. */
  wake?: boolean
  onWake?: (on: boolean) => void
}

export function CharacterFolderPicker({
  open, value, onChange, officeSlug, agentId, defaultDetail, onAgentPicked, onValidity, disabled,
  characterName, connectSessions, onConnectSessions, runLoop, onRunLoop, wake = true, onWake
}: CharacterFolderPickerProps): React.JSX.Element {
  const [agents, setAgents] = useState<DetectedAgent[] | null>(null)
  const [scanning, setScanning] = useState(false)
  const [scanErr, setScanErr] = useState('')
  const [check, setCheck] = useState<CharacterFolderCheck | null>(null)
  const [picking, setPicking] = useState(false)
  // "Untrack AutoDev’s settings for me" — busy flag, result note, and a re-check tick.
  const [untracking, setUntracking] = useState(false)
  const [untrackMsg, setUntrackMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [recheck, setRecheck] = useState(0)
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
  }, [open, path, officeSlug, agentId, recheck])
  useEffect(() => { setUntrackMsg(null) }, [path])

  // A tracked .mcp.json is never edited → sessions can't be connected here: keep
  // the saved state honest, not just the checkbox.
  const mcpTracked = check?.ok === true && check.mcpTracked
  useEffect(() => {
    if (mcpTracked && connectSessions) onConnectSessions(false)
  }, [mcpTracked, connectSessions, onConnectSessions])
  // Ticked unless the user said no for this folder before: that is remembered.
  const refused = check?.ok === true ? !!check.wakeRefused : null
  useEffect(() => { if (refused !== null) onWake?.(!refused) }, [refused, path, onWake])
  // Savable only when the folder checked out AND something will run the character.
  const nothingRuns = value.kind === 'folder' && !runLoop && (!connectSessions || mcpTracked)
  // git tracks — or would still show, even with AutoDev's exclude — a file the
  // office key would go into: the save refuses exactly this, so the picker does
  // too — unless no loop runs and the user's own session already holds the key
  // (nothing is written then).
  const keyBlocked = check?.ok === true && (check.privateTracked.length > 0 || check.privateVisible.length > 0) && (runLoop || !check.sessionReuse)
  useEffect(() => {
    onValidity?.(value.kind === 'default' || (check?.ok === true && !nothingRuns && !keyBlocked))
  }, [value.kind, check, nothingRuns, keyBlocked, onValidity])

  const untrack = async (): Promise<void> => {
    if (!check?.ok || !check.privateTracked.length || untracking || disabled) return
    const files = check.privateTracked
    const yes = await window.api.confirmDialog(
      files.length === 1 ? `Stop tracking ${files[0]} in git?` : `Stop tracking ${files.length} AutoDev files in git?`,
      `AutoDev will run “git rm --cached” on:\n${files.join('\n')}\n\n` +
      'The files stay on disk — git just stops tracking them, and AutoDev’s .git/info/exclude keeps them out from now on. ' +
      'Commit that change so they leave the repository. Nothing else in your repository is touched.\n\n' +
      'Teammates who pull that commit will lose these files from their working copies. ' +
      'And anything already committed in them — an office key included — stays in your git history, so rotate any key that was ever committed.'
    )
    if (!yes) return
    setUntracking(true); setUntrackMsg(null)
    try {
      const r = await window.api.characterFolderUntrackPrivate(check.path)
      if ('error' in r) setUntrackMsg({ ok: false, text: r.error })
      else {
        setUntrackMsg({ ok: true, text: `Done — git no longer tracks ${r.untracked.length === 1 ? r.untracked[0] : `those ${r.untracked.length} files`}. Commit that change when you’re ready.` })
        setRecheck((n) => n + 1)
      }
    } catch (e) {
      setUntrackMsg({ ok: false, text: e instanceof Error ? e.message : String(e) })
    } finally { setUntracking(false) }
  }

  const choose = async (): Promise<void> => {
    if (picking || disabled) return
    setPicking(true)
    try {
      const p = await window.api.characterFolderPick(path || undefined)
      // A folder of your choosing (no agent of yours running there): an AutoDev
      // loop runs the character, as for a new folder.
      if (p) { onChange({ kind: 'folder', path: p }); onRunLoop(true) }
    } finally { setPicking(false) }
  }

  // Agents (running or recently active) working in the chosen folder — the
  // "both agents will edit the same files" note.
  const sharing = useMemo(() => (path && agents ? agents.filter((a) => sameDir(a.cwd, path)) : []), [agents, path])
  const who = characterName?.trim() || 'this character'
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
                // Picked a running agent: by default THAT session is the character —
                // no AutoDev loop unless the user opts in below.
                onRunLoop(false)
                onConnectSessions(true)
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
          {check?.ok && keyBlocked && check.privateTracked.length === 0 && (
            <span role="alert" style={{ ...note, color: 'var(--st-error)', display: 'flex', gap: 6 }}>
              <Icon name="warn" size={12} />
              <span>
                Git wouldn’t ignore {fileList(check.privateVisible)} here, even with AutoDev’s own exclude — a rule in your
                .gitignore brings {check.privateVisible.length === 1 ? 'it' : 'them'} back. AutoDev keeps {who}’s office key there, so it
                won’t save this folder until that rule is gone.
              </span>
            </span>
          )}
          {check?.ok && keyBlocked && check.privateTracked.length > 0 && (
            <div role="alert" style={{ ...note, color: 'var(--st-error)', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ display: 'flex', gap: 6 }}>
                <Icon name="warn" size={12} />
                <span>
                  Git tracks {fileList(check.privateTracked)} in this repository. AutoDev keeps {who}’s office key there, so it
                  won’t save this folder until git stops tracking {check.privateTracked.length === 1 ? 'it' : 'them'}.
                  <span style={{ display: 'block', color: 'var(--tx-5)', marginTop: 2 }}>
                    To do it yourself: <code>git rm --cached -- {check.privateTracked.join(' ')}</code>, then commit.
                  </span>
                </span>
              </span>
              <span style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', paddingLeft: 18 }}>
                <Button variant="secondary" size="sm" onClick={() => void untrack()} disabled={untracking || disabled}>
                  {untracking ? 'Untracking…' : 'Untrack AutoDev’s settings for me'}
                </Button>
                {untrackMsg && !untrackMsg.ok && <span style={{ color: 'var(--st-error)' }}>{untrackMsg.text}</span>}
              </span>
            </div>
          )}
          {check?.ok && !keyBlocked && untrackMsg?.ok && (
            <span role="status" style={{ ...note, color: 'var(--st-running)' }}>{untrackMsg.text}</span>
          )}
          {check?.ok && (<>
            {runLoop && check.loopTracked.length > 0 && (
              <span style={{ ...note, color: 'var(--st-warn-ink)', display: 'flex', gap: 6 }}>
                <Icon name="warn" size={12} />
                <span>
                  This repository commits some of AutoDev’s files ({fileList(check.loopTracked)}); a loop here will update them, so
                  they’ll show up in your git changes.
                </span>
              </span>
            )}
            {!runLoop && check.sessionReuse && (
              <span style={note}>
                Your session here already connects to the office as {who}, so AutoDev uses that connection and doesn’t store the key in
                this folder. That .mcp.json entry stays yours — AutoDev never removes it, even if you remove {who} or sign out.
              </span>
            )}
            {runLoop && sharing.length > 0 && (
              <span style={{ ...note, color: 'var(--st-warn-ink)', display: 'flex', gap: 6 }}>
                <Icon name="warn" size={12} />
                <span>
                  {sharing.map((a) => a.label).join(', ')} {sharing.some((a) => a.source === 'process') ? 'is working' : 'was working'} in this folder.
                  Both agents will edit the same files — commit or stash anything you want to keep safe.
                </span>
              </span>
            )}
            {/* Will the MCP servers here start (a broken npx copy of AutoDev, an old global one)? Silent when fine. */}
            <McpDoctorNote dir={check.path} style={{ marginTop: 0 }} />
            <label style={{ ...note, display: 'flex', alignItems: 'flex-start', gap: 8, color: 'var(--tx-3)', cursor: disabled || check.mcpTracked ? 'default' : 'pointer' }}>
              <input type="checkbox" checked={connectSessions && !check.mcpTracked} disabled={disabled || check.mcpTracked} onChange={(e) => onConnectSessions(e.target.checked)} style={{ marginTop: 2 }} />
              <span>
                Connect Claude sessions in this folder to the office as {who}
                <span style={{ display: 'block', color: 'var(--tx-5)' }}>
                  {check.mcpTracked
                    ? 'Your .mcp.json is tracked by git, so AutoDev won’t change it — add the connection yourself if you want it.'
                    : 'Adds a “pixel-office” entry (no key in it) to this folder’s .mcp.json — or uses yours if it already connects as this character (AutoDev never removes an entry you made).'}
                </span>
              </span>
            </label>
            <label style={{ ...note, display: 'flex', alignItems: 'flex-start', gap: 8, color: 'var(--tx-3)', cursor: disabled ? 'default' : 'pointer' }}>
              <input type="checkbox" checked={runLoop} disabled={disabled} onChange={(e) => onRunLoop(e.target.checked)} style={{ marginTop: 2 }} />
              <span>
                {sharing.some((a) => a.source === 'process') ? 'Also run an AutoDev loop here' : 'Run an AutoDev loop here'}
                <span style={{ display: 'block', color: 'var(--tx-5)' }}>
                  {runLoop && connectSessions && !check.mcpTracked
                    ? `Your session and the loop will take turns on ${who}’s office connection. In this folder, claude --continue may pick up the loop’s last conversation.`
                    : runLoop ? 'AutoDev works on the character’s tasks here on its own.' : `Your own session here is ${who} — AutoDev won’t start a loop for it.`}
                </span>
              </span>
            </label>
            {onWake && !runLoop && connectSessions && !check.mcpTracked && (
              <label style={{ ...note, display: 'flex', alignItems: 'flex-start', gap: 8, color: 'var(--tx-3)', cursor: disabled ? 'default' : 'pointer' }}>
                <input type="checkbox" checked={wake} disabled={disabled} onChange={(e) => onWake(e.target.checked)} style={{ marginTop: 2 }} />
                <span>
                  {WAKE_COPY.toggle}
                  <span style={{ display: 'block', color: 'var(--tx-5)' }}>{WAKE_COPY.what(who)}</span>
                  {wake && <span style={{ display: 'block', color: 'var(--tx-5)' }}>{DELIVERY_COPY.reconnectGeneric}</span>}
                  {wake && check.bypasses !== false && <span style={{ display: 'block', color: check.bypasses === true ? 'var(--st-error)' : 'var(--st-needsyou)' }}>{check.bypasses === true ? WAKE_COPY.bypass : WAKE_COPY.mayBypass}</span>}
                </span>
              </label>
            )}
            {!runLoop && (!connectSessions || check.mcpTracked) && (
              <span role="alert" style={{ ...note, color: 'var(--st-warn-ink)' }}>Nothing would run {who} — turn on one of the options above to save.</span>
            )}
            <span style={note}>
              AutoDev keeps this character’s task list, notes, settings and office key in a <code>.autodev</code> folder here and hides
              it from git (<code>.git/info/exclude</code>). {runLoop && check.loopTracked.length > 0
                ? 'Apart from the files above, it doesn’t change your tracked files or your own tools’ settings'
                : 'It doesn’t change your tracked files or your own tools’ settings'} — only the
              work you give the character changes your files. Removing the character never deletes this folder.
            </span>
          </>)}
        </div>
      )}
    </div>
  )
}

export default CharacterFolderPicker
