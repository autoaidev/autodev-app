import React, { useRef, useState } from 'react'
import { Button, Chip, Icon, StatusPill } from '@renderer/ui'
import { TailPath } from '@renderer/components/TailPath'
import { useSessionTranscript } from '@renderer/services/sessionsService'
import { useFolderSession } from '@renderer/services/folderSessions'
import { TranscriptMessages } from '../sessions/TranscriptPane'
import '../sessions/sessions.css'
import './office.css'
import { existingSession, sinceLabel } from './ownSession'
import { ConnectionOffer } from './ConnectionControl'
import { McpDoctorNote } from '../mcp/McpDoctorNote'
import { WakeBar } from './WakeControl'
import { taskHelp } from './connectionCopy'
import { characterStatus } from './agentTableModel'
import { providerLabel } from './CharacterCard'
import { officeStatusWorking, type OfficeAgent } from './officeTypes'

/**
 * SessionPane — the conversation in a character's folder, live and read-only: the
 * user's own agent session while it runs somewhere else on this computer, or the last
 * one while none runs (with Connect, which carries it on in a terminal here).
 *
 * It follows the CONVERSATION, not a process: restarting the program it runs in and
 * reopening the same conversation changes nothing here. It starts, signals and writes
 * nothing; closing it only stops reading the transcript.
 *
 * The message box goes through the OFFICE: the message becomes an office task. When the
 * session reads it is said from what the office reports (`reach`, see connectionCopy).
 */
export interface SessionPaneProps {
  agent: OfficeAgent
  folder: string
  /** Poll while true (the pane is really on screen). */
  active: boolean
  onSend: (text: string) => Promise<{ ok: true; queued?: boolean } | { error: string }>
  /** Carry the conversation on in a terminal here (only offered while none runs). */
  onConnect: () => void
  connecting: boolean
  /** Why Connect showed this instead of a terminal. */
  notice?: { open: 'yes' | 'unknown'; reason: string }
  /** Start an agent of its own next to the user's session (characters not set up for it). */
  onStartSeparate?: () => void
  /** Close the tab (absent where there is none). */
  onClose?: () => void
}

/** Unsent text per character, so switching tabs doesn't lose it. */
const drafts = new Map<string, string>()
const POLL_MS = 4000
const NONE: never[] = []

export function SessionPane({ agent, folder, active, onSend, onConnect, connecting, notice, onStartSeparate, onClose }: SessionPaneProps): React.JSX.Element {
  const info = useFolderSession({ cwd: folder, provider: agent.provider }, POLL_MS, active)
  const session = info?.session ?? null
  const t = useSessionTranscript(session, `office:${agent.officeSlug}:${agent.id}`)
  const own = agent.ownSession
  const existing = existingSession(own)
  const provider = providerLabel(info?.provider || agent.provider || 'claude')
  const working = agent.online && officeStatusWorking(agent.status)
  const status = characterStatus({ online: agent.online || existing, needsYou: false, needsAuth: false, working })
  const title = session?.title || (session ? `Conversation ${session.id.slice(0, 8)}` : agent.name)
  const when = sinceLabel(info?.lastMessageAt)
  // A switch to another conversation shows nothing of the previous one.
  const ready = !!session && t.session?.id === session.id && !t.loading
  const last = t.messages[t.messages.length - 1]
  // "It is running in …" holds only while that is still so.
  const why = notice && (notice.open === 'unknown' ? !existing : existing) ? notice.reason : undefined
  const connectButton = (
    <Button variant="primary" size="sm" disabled={connecting} onClick={onConnect} aria-label={`Connect ${agent.name}`}>
      <Icon name="play" size={10} /> {connecting ? 'Connecting…' : 'Connect'}
    </Button>
  )
  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0, background: 'var(--bg-0)' }}>
      <div style={{ padding: '8px 14px', borderBottom: '1px solid var(--bd-2)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span className="badge" style={{ background: 'var(--accent-tint)', color: 'var(--accent-ink)' }}>
          {existing ? `Existing session${own?.place ? ` in ${own.place}` : ''} · read-only` : 'Last conversation · read-only'}
        </span>
        <div title={title} style={{ fontSize: 'var(--fs-body)', fontWeight: 600, color: 'var(--tx-hi)', minWidth: 0, maxWidth: '46ch', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</div>
        <Chip variant="provider" provider={info?.provider || agent.provider || 'claude'}>{provider}</Chip>
        <StatusPill variant={status.variant} label={status.label} size="sm" live={working} />
        {session && when && <span style={{ fontSize: 'var(--fs-desc)', color: 'var(--tx-4)' }}>last message {when}</span>}
        <div style={{ flex: 1 }} />
        {onClose && (
          <Button variant="secondary" size="sm" onClick={onClose} title={existing ? 'Close this view. The session keeps running.' : 'Close this view'}>
            <Icon name="close" size={10} /> Close view
          </Button>
        )}
        <TailPath path={session?.cwd || folder} style={{ flexBasis: '100%', fontSize: 10, color: 'var(--tx-4)' }} />
      </div>

      {(why || (!existing && session) || (existing && onStartSeparate)) && (
        <div role="status" style={{ padding: '8px 14px', borderBottom: '1px solid var(--bd-2)', background: 'var(--bg-input)', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', color: 'var(--tx-2)', fontSize: 'var(--fs-desc)', lineHeight: 1.5 }}>
          <span style={{ flex: '1 1 260px', minWidth: 0 }}>
            {why ?? (existing
              ? `A session is already running in ${agent.name}’s folder. A separate agent would work on the same files.`
              : 'Connect carries on this conversation here, so you can type to it.')}
          </span>
          {existing
            ? onStartSeparate && <Button variant="ghost" size="sm" onClick={onStartSeparate}>Start a separate agent…</Button>
            : connectButton}
        </div>
      )}

      <ConnectionOffer agent={agent} />
      {/* Its office entry runs `npx -y autodev-cli@latest`: say so here when that won't start. */}
      {agent.ownSession?.setUp && <McpDoctorNote dir={agent.ownSession.folder} style={{ margin: 0, padding: '8px 14px', borderBottom: '1px solid var(--bd-2)' }} />}
      <WakeBar agent={agent} />

      {session ? (
        <TranscriptMessages
          msgs={ready ? t.messages : NONE}
          agent={agent.name}
          file={session.file}
          typing={ready && working && existing && !!last && last.role !== 'assistant'}
          resetKey={session.id + (ready ? '' : ':loading')}
          empty={ready ? 'Nothing to show in this conversation yet.' : 'Reading the latest messages…'}
          lead={t.messages.length >= 300 || session.sizeKb > 2048 ? (
            <div style={{ textAlign: 'center', fontSize: 'var(--fs-desc)', color: 'var(--tx-4)' }}>Only the latest messages are shown.</div>
          ) : undefined}
        />
      ) : (
        <div className="sv-transcript">
          <div className="sv-empty" style={{ maxWidth: 460 }}>
            {!info ? 'Looking for its conversation…'
              : info.status === 'unsupported' ? `AutoDev can’t read ${provider} conversations. Its office activity is under Events.`
                : existing ? 'No messages in this session yet. They show up here by themselves.' : (
                  <>
                    <div style={{ fontSize: 'var(--fs-agent-name)', fontWeight: 700, color: 'var(--tx-hi)', marginBottom: 4 }}>No conversation in this folder yet</div>
                    Connect starts one here.
                    <div style={{ marginTop: 12 }}>{connectButton}</div>
                  </>
                )}
          </div>
        </div>
      )}

      <OfficeTaskBox agent={agent} place={existing ? own?.place : undefined} onSend={onSend} />
    </div>
  )
}

/** What the office shows for a character whose own session is running but whose tab
 *  isn't open: one clear step to it, and nothing that starts a second agent by accident. */
export function ExistingSessionPanel({ agent, onOpen, onStartSeparate }: { agent: OfficeAgent; onOpen: () => void; onStartSeparate?: () => void }): React.JSX.Element {
  const place = agent.ownSession?.place
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24, textAlign: 'center' }}>
      <div style={{ fontSize: 'var(--fs-agent-name)', fontWeight: 700, color: 'var(--tx-hi)' }}>{agent.name} is already running{place ? ` in ${place}` : ''}</div>
      <div style={{ maxWidth: 400, fontSize: 'var(--fs-meta)', color: 'var(--tx-dim)', lineHeight: 1.55 }}>
        Connect to see its conversation here, live. Nothing is started or stopped.
      </div>
      <Button variant="primary" className="ad-cta-wrap" style={{ maxWidth: '100%', flex: 'none' }} onClick={onOpen} title="Connect to existing session"><Icon name="eye" size={12} /> Connect to existing session</Button>
      {onStartSeparate && <Button variant="ghost" size="sm" onClick={onStartSeparate}>Start a separate agent…</Button>}
    </div>
  )
}

/** Leave the session a task in the office, and say when it will really see it. */
function OfficeTaskBox({ agent, place, onSend }: { agent: OfficeAgent; place?: string; onSend: SessionPaneProps['onSend'] }): React.JSX.Element {
  const [text, setText] = useState(() => drafts.get(agent.id) ?? '')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const inFlight = useRef(false)
  const change = (v: string): void => {
    setText(v)
    if (v) drafts.set(agent.id, v); else drafts.delete(agent.id)
    if (note) setNote(null)
  }
  const send = async (): Promise<void> => {
    const v = text.trim()
    if (!v || inFlight.current) return
    inFlight.current = true
    setBusy(true)
    const r = await onSend(v)
    inFlight.current = false
    setBusy(false)
    if ('error' in r) { setNote({ ok: false, text: `Not added: ${r.error}` }); return }
    change('')
    setNote({ ok: true, text: r.queued ? `Added to ${agent.name}’s office tasks. It hasn’t seen it yet.` : 'Sent through the office.' })
  }
  const help = `own-session-help-${agent.id}`
  return (
    <div style={{ borderTop: '1px solid var(--bd-2)', padding: '9px 14px 10px' }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input
          className="sv-task-input"
          value={text}
          onChange={(e) => change(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void send() } }}
          placeholder={`Leave an office task for ${agent.name}…`}
          aria-label={`Leave an office task for ${agent.name}`}
          aria-describedby={help}
          maxLength={2000}
        />
        <Button variant="primary" size="sm" disabled={busy || !text.trim()} onClick={() => void send()}>{busy ? 'Adding…' : 'Add task'}</Button>
      </div>
      <div id={help} role={note ? 'status' : undefined} style={{ marginTop: 6, fontSize: 'var(--fs-desc)', lineHeight: 1.5, color: note ? (note.ok ? 'var(--st-running)' : 'var(--st-error)') : 'var(--tx-4)' }}>
        {note?.text ?? taskHelp(agent, place)}
      </div>
    </div>
  )
}

export default SessionPane
