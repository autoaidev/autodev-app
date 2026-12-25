import { transcriptEmptyCopy } from './transcriptEmptyCopy'
import { memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Pill, Button, Icon } from '@renderer/ui'
import { type SessionMeta, type SessionMsg, baseName, clock } from './types'
import { renderMarkdown } from '../agent/useMarkdown'
import '../agent/markdown.css'

/** Initials for an avatar tile — user vs the agent (workspace basename). */
function initials(label: string): string {
  const parts = label.replace(/[-_]/g, ' ').split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '··'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[1][0]).toUpperCase()
}

/** One message. Memoised: a tail append re-renders (and re-parses) only new rows. */
const Message = memo(function Message({ m, agent, file }: { m: SessionMsg; agent: string; file: string }): JSX.Element {
  if (m.more) return <LongMessage m={m} agent={agent} file={file} />
  if (m.role === 'tool') return <div className="sv-toolblock">{m.text}</div>
  const who = m.role === 'user' ? 'user' : m.role === 'system' ? 'sys' : 'asst'
  const author = m.role === 'user' ? 'you' : m.role === 'system' ? 'system' : agent
  return (
    <div className={'sv-msg ' + who}>
      <div className={'sv-av ' + who}>{m.role === 'user' ? 'YOU' : m.role === 'system' ? '··' : initials(agent)}</div>
      <div className="sv-bubble">
        <div className="sv-msg-author">{author}{m.ts ? ` · ${clock(m.ts)}` : ''}</div>
        {/* Assistant / system narration is LLM-authored markdown → render it
            rich via the SHARED `.dv-md` ruleset (sanitized in useMarkdown).
            The user's own messages stay literal (pre-wrap from `.sv-bubble`). */}
        {m.role === 'user' ? (
          m.text
        ) : (
          <div className="dv-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(m.text) }} />
        )}
      </div>
    </div>
  )
})

/** A very long message: its start, and the rest on request. Plain text either way —
 *  megabytes of markdown would stall the window. */
export function LongMessage({ m, agent, file }: { m: SessionMsg; agent: string; file: string }): JSX.Element {
  const [whole, setWhole] = useState<string | null>(null)
  const [state, setState] = useState<'' | 'loading' | 'failed'>('')
  const load = async (): Promise<void> => {
    setState('loading')
    const t = m.id ? await window.api.sessionMessage(file, m.id).catch(() => null) : null
    if (t === null) { setState('failed'); return }
    setWhole(t); setState('')
  }
  const who = m.role === 'user' ? 'user' : m.role === 'tool' ? 'sys' : 'asst'
  return (
    <div className={'sv-msg ' + who}>
      <div className={'sv-av ' + who}>{m.role === 'user' ? 'YOU' : m.role === 'tool' ? '··' : initials(agent)}</div>
      <div className="sv-bubble">
        <div className="sv-msg-author">{m.role === 'user' ? 'you' : m.role === 'tool' ? 'tool' : agent}{m.ts ? ` · ${clock(m.ts)}` : ''}</div>
        {whole ?? m.text}
        {whole === null && (
          <div style={{ marginTop: 8 }}>
            … {(m.more ?? 0).toLocaleString('en-US')} more characters{' '}
            {m.id && state !== 'failed' && <Button variant="secondary" size="sm" disabled={state === 'loading'} onClick={() => void load()}>{state === 'loading' ? 'Loading…' : 'Show all'}</Button>}
            {state === 'failed' && <span role="status">(not in the transcript any more)</span>}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * The scrolling conversation, shared by the Sessions tab and an office character's
 * "your session" tab. Follows new messages only while the reader is at the bottom;
 * `resetKey` (the session) jumps back there.
 */
export function TranscriptMessages({ msgs, agent, file, typing, resetKey, empty, lead }: {
  msgs: SessionMsg[]
  /** The transcript they come from ('' for stores without one). */
  file: string
  /** Who the assistant is, for the author line + avatar. */
  agent: string
  typing?: boolean
  resetKey: string
  empty: ReactNode
  /** Shown above the first message. */
  lead?: ReactNode
}): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const pinned = useRef(true)
  const keys = useRef({ map: new WeakMap<SessionMsg, number>(), next: 0 })
  const keyFor = (m: SessionMsg): number => {
    let k = keys.current.map.get(m)
    if (k === undefined) keys.current.map.set(m, (k = keys.current.next++))
    return k
  }
  const toBottom = (): void => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight }
  useLayoutEffect(() => { pinned.current = true; toBottom() }, [resetKey])
  useLayoutEffect(() => { if (pinned.current) toBottom() }, [msgs, typing])
  return (
    <div
      className="sv-transcript"
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
      }}
    >
      {msgs.length === 0 ? <div className="sv-empty">{empty}</div> : lead}
      {msgs.map((m) => <Message key={keyFor(m)} m={m} agent={agent} file={file} />)}
      {typing && (
        <div className="sv-msg asst">
          <div className="sv-av asst">{initials(agent)}</div>
          <div className="sv-bubble">
            <span className="sv-typing"><i /><i /><i /></span>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * The transcript reader (2d, right pane). Header carries the task title, a
 * STREAMING pill for a live session, the mono session ids, and Resume-here /
 * Export actions. The body renders chat bubbles; `tool`-role messages fold into
 * a mono tool-line block. A live session shows a typing indicator at the tail.
 * The footer is the "Interject in this session" composer.
 */
export function TranscriptPane({
  session,
  msgs,
  loading,
  failed,
  onResume,
  resumeDisabled,
  resumeTitle,
  onExport,
  exportDisabled,
  exportTitle,
  onInterject,
  interjectDisabled,
  interjectHint,
  interjectAction,
  notice,
  connectSlot
}: {
  session: SessionMeta
  msgs: SessionMsg[]
  /** The messages are still being read / the read failed: said instead of "empty". */
  loading?: boolean
  failed?: boolean
  onResume: () => void
  resumeDisabled?: boolean
  resumeTitle?: string
  onExport: () => void
  exportDisabled?: boolean
  exportTitle?: string
  // Returns an {error} when the write is rejected (e.g. non-AutoDev cwd); the
  // composer keeps the draft and shows the error instead of silently clearing.
  onInterject: (text: string) => void | Promise<{ error?: string } | void>
  interjectDisabled?: boolean
  interjectHint?: string
  // When the composer is disabled for a jargon-y reason (e.g. non-workspace folder),
  // offer a concrete next step next to the hint instead of dead-ending on it.
  interjectAction?: { label: string; onClick: () => void }
  notice?: { kind: 'ok' | 'error'; text: string } | null
  connectSlot?: ReactNode
}): JSX.Element {
  const [draft, setDraft] = useState('')
  const [sendErr, setSendErr] = useState('')
  const agent = baseName(session.cwd)

  const submit = async (): Promise<void> => {
    const t = draft.trim()
    if (!t || interjectDisabled) return
    const r = await onInterject(t)
    if (r && 'error' in r && r.error) { setSendErr(r.error); return }
    setSendErr('')
    setDraft('')
  }

  return (
    <>
      <div className="sv-pane-head">
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="sv-pane-title">
            <h2 style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {session.title || '(untitled)'}
            </h2>
            {session.live && <Pill variant="green" mono selected>STREAMING</Pill>}
          </div>
          <div className="sv-pane-sub">
            {/* `mtime` is the session's last write, not its start: "started 08:15" on a
                three-day-old session was simply wrong. */}
            {session.provider} · {agent} · {session.id.slice(0, 12)} · last active {clock(session.mtime)}
            {/* Why there is no Resume button — said here, not in a tooltip on a dead button. */}
            {resumeDisabled && resumeTitle && <> · {resumeTitle}</>}
          </div>
        </div>
        {!resumeDisabled && (
          <Button size="sm" onClick={onResume} title={resumeTitle}>
            <Icon name="clock" size={12} /> Resume here
          </Button>
        )}
        <Button
          size="sm"
          onClick={onExport}
          disabled={exportDisabled}
          title={exportTitle ?? "Export this session's trace"}
          style={exportDisabled ? { opacity: 0.5, cursor: 'not-allowed' } : undefined}
        >
          <Icon name="external" size={12} /> Export
        </Button>
      </div>

      {notice && (
        <div
          role={notice.kind === 'error' ? 'alert' : 'status'}
          style={{
            padding: '7px 18px',
            borderBottom: '1px solid var(--bd-2)',
            fontSize: 'var(--fs-meta)',
            color: notice.kind === 'error' ? 'var(--st-error)' : 'var(--st-running)'
          }}
        >
          {notice.text}
        </div>
      )}

      {connectSlot}

      <TranscriptMessages msgs={msgs} agent={agent} file={session.file} typing={session.live} resetKey={session.id} empty={transcriptEmptyCopy({ loading: !!loading, failed: !!failed, expected: session.msgs || 0 })} />

      <div className="sv-composer">
        <input
          value={draft}
          onChange={(e) => { setDraft(e.target.value); if (sendErr) setSendErr('') }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit() } }}
          placeholder={interjectDisabled ? 'You can read this session, but not message it' : 'Message this session…'}
          aria-label="Interject in this session"
          disabled={interjectDisabled}
          title={interjectDisabled ? interjectHint : undefined}
          style={interjectDisabled ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
        />
        <Button variant="primary" size="sm" onClick={submit} disabled={interjectDisabled || !draft.trim()}>Send</Button>
      </div>
      {(sendErr || (interjectDisabled && interjectHint)) && (
        <div
          role={sendErr ? 'alert' : undefined}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
            padding: '0 18px 8px',
            fontSize: 'var(--fs-meta)',
            color: sendErr ? 'var(--st-error)' : 'var(--tx-3)'
          }}
        >
          <span>{sendErr || interjectHint}</span>
          {!sendErr && interjectDisabled && interjectAction && (
            <button
              type="button"
              onClick={interjectAction.onClick}
              style={{ all: 'unset', cursor: 'pointer', color: 'var(--accent)', fontSize: 'var(--fs-meta)' }}
            >
              {interjectAction.label}
            </button>
          )}
        </div>
      )}
    </>
  )
}

export default TranscriptPane
