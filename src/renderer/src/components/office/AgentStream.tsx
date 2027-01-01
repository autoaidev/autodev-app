import React, { useEffect, useRef, useState } from 'react'
import { Pill, Button, Icon, AgentAvatar } from '@renderer/ui'
import { OfficeAgent, ChatMessage, hhmm } from './officeTypes'
import { renderMarkdown, renderMarkdownInline } from '../agent/useMarkdown'
import '../agent/markdown.css'
import { useSkin } from '@renderer/services/skin'
import { sendNoteFor, deliveredNote, sendToneColor, sendNoteTtlMs, type SendNote, type SteerResult } from '../agent/sendOutcome'

/**
 * AgentStream — the focused character's read-only activity stream (2c, left of
 * the lower split). "One stream at a time": only the focused agent's timeline
 * scrolls here. Rows are `[time mono][body]`, colored by role.
 *
 * Source: `officeMessages()` for the focused character (assistant/system turns).
 * The composer sends a LIVE instant-message via `officeSteer` (not a TODO task).
 * Read-only otherwise — `Open agent` jumps to the Agents tab (2a).
 */
export interface AgentStreamProps {
  agent: OfficeAgent
  messages: ChatMessage[]
  disabled: boolean
  /** Leave out the stream's own header (the caller already shows who this is). */
  hideHeader?: boolean
  /** May resolve to the steer's answer (`{ ok, queued? }` or `{ error }`); the
   *  composer then says what happened right under itself. */
  onSend: (text: string) => void | Promise<unknown>
  onOpenAgent: () => void
  /** Ids of this character's messages the receiver has confirmed (office `deliveredAt`). */
  confirmedIds?: ReadonlySet<string>
  /** Your newest message to this character (the stream itself lists only what the
   *  agent said), so it keeps a lasting Sent / Delivered / Saved-as-a-task mark here. */
  lastSent?: { text: string; at?: string | number; state: 'sent' | 'delivered' | 'saved' }
  /**
   * Advanced shows the full scrolling timeline + live steer composer. Basic (false)
   * collapses this bottom feed to a compact 2–3 line "latest status" summary (the
   * full stream + steer live on the Agents tab, one click away via "Open agent" —
   * and flipping Advanced restores it here).
   */
  advanced?: boolean
}

/** Unsent text and its "Not sent" line, per character id (see the draft note below). */
const drafts = new Map<string, string>()
const failures = new Map<string, SendNote>()

function bodyColor(role: ChatMessage['role']): string {
  if (role === 'a2a') return 'var(--role-violet)'
  if (role === 'system') return 'var(--tx-dim)'
  if (role === 'user') return 'var(--accent-ink)'
  return 'var(--tx-2)'
}

export function AgentStream({
  agent,
  messages,
  disabled,
  onSend,
  onOpenAgent,
  confirmedIds,
  lastSent,
  advanced = false,
  hideHeader = false
}: AgentStreamProps): React.JSX.Element {
  const modern = useSkin().skin === 'modern'
  const [text, setText] = useState(() => drafts.get(agent.id) ?? '')
  const bodyRef = useRef<HTMLDivElement>(null)
  const atBottomRef = useRef(true)

  const onScroll = (): void => {
    const el = bodyRef.current
    if (el) atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
  }
  const scrollToBottom = (): void => {
    const el = bodyRef.current
    if (el) el.scrollTop = el.scrollHeight
  }

  // Switching focused character = a fresh view: re-pin to the tail.
  useEffect(() => {
    atBottomRef.current = true
    scrollToBottom()
  }, [agent.id])

  // Auto-scroll to newest only when the reader was already pinned to the bottom,
  // so the 5s poll can't yank scrollback away mid-read.
  useEffect(() => {
    if (atBottomRef.current) scrollToBottom()
  }, [messages.length])

  // What became of the last message, shown under the composer (not in a far corner),
  // in the words both composers share (sendOutcome).
  const [note, setNote] = useState<SendNote | null>(null)
  const [sending, setSending] = useState(false)
  useEffect(() => {
    const ttl = note ? sendNoteTtlMs(note.tone) : null
    if (ttl == null) return
    const id = window.setTimeout(() => setNote(null), ttl)
    return () => window.clearTimeout(id)
  }, [note])
  // "Sent" becomes "Delivered" when the office reports the receiver's confirmation.
  useEffect(() => {
    if (note?.tone === 'sent' && note.messageId && confirmedIds?.has(note.messageId)) setNote(deliveredNote(agent.name))
  }, [note, confirmedIds, agent.name])
  // One draft PER CHARACTER. A message that failed for one character is handed back
  // into ITS box; it used to stay in the shared box when another card was clicked,
  // and Enter then sent it to that other character.
  const agentIdRef = useRef(agent.id)
  agentIdRef.current = agent.id
  const setDraft = (v: string): void => {
    if (v) drafts.set(agent.id, v)
    else drafts.delete(agent.id)
    setText(v)
  }
  useEffect(() => {
    setText(drafts.get(agent.id) ?? '')
    setNote(failures.get(agent.id) ?? null)
    setSending(false)
  }, [agent.id])

  const submit = (): void => {
    const t = text.trim()
    if (!t || disabled || sending) return
    const to = agent.id
    const name = agent.name
    setSending(true)
    setNote(null)
    failures.delete(to)
    setDraft('')
    const settle = (result: SteerResult | undefined): void => {
      const n = result ? sendNoteFor(result, name) : null
      if (n?.tone === 'err') {
        // Not sent: hand the words back to the character they were for.
        if (!drafts.get(to)) drafts.set(to, t)
        failures.set(to, n)
      }
      // Still looking at that character? Then show it; otherwise it waits in its box.
      if (agentIdRef.current !== to) return
      if (n?.tone === 'err') setText(drafts.get(to) ?? t)
      setNote(n)
      setSending(false)
    }
    void Promise.resolve(onSend(t)).then(
      (r) => {
        const res = r as { ok?: boolean; error?: string } | undefined
        settle(res && typeof res === 'object' && (res.ok || res.error) ? (r as SteerResult) : undefined)
      },
      (e) => settle({ error: String((e as Error)?.message ?? e) })
    )
  }

  // BASIC — no bottom firehose. Collapse to a compact latest-status summary (the
  // newest 2–3 lines) with an "Open agent" jump to the full stream + steer composer
  // on the Agents tab. Flipping Advanced restores the full feed below.
  if (!advanced) {
    const latest = messages.slice(-3)
    const status = agent.online ? (agent.status || 'working…') : 'not connected'
    return (
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '10px 14px', borderBottom: '1px solid var(--bd-2)' }}>
          <AgentAvatar
            name={agent.name}
            idKey={agent.id}
            provider={agent.provider}
            size={22}
            avatarUrl={agent.avatarUrl}
            avatarColor={agent.color}
            online={agent.online}
            title={agent.name}
          />
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 'var(--fs-body)', fontWeight: 700, color: 'var(--tx-hi)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{agent.name}</div>
            <div style={{ fontSize: 'var(--fs-tiny)', color: agent.online ? 'var(--st-running)' : 'var(--tx-4)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{status}</div>
          </div>
          <Button variant="secondary" size="sm" onClick={onOpenAgent} title="Open this character in the Agents tab (full activity + steer)">
            <Icon name="external" size={11} /> Open agent
          </Button>
        </div>
        <div style={{ padding: '10px 14px', minHeight: 0 }}>
          {latest.length === 0 ? (
            <div style={{ fontSize: 'var(--fs-desc)', color: 'var(--tx-faint)' }}>
              {agent.online ? 'Waiting for activity…' : 'This character is offline. Connect it to start.'}
            </div>
          ) : (
            latest.map((m) => (
              <div key={m.id} style={{ display: 'flex', gap: 10, padding: '3px 0', alignItems: 'baseline' }}>
                <span style={{ flex: 'none', width: 34, fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-section)', color: 'var(--tx-gutter)' }}>{hhmm(m.at)}</span>
                {/* Compact single-line preview — INLINE-only markdown (bold/italic/
                    code/links) so it stays rich but never breaks the one-line layout.
                    User's own text stays literal. */}
                {m.role === 'user' ? (
                  <span style={{ flex: 1, minWidth: 0, fontSize: 'var(--fs-meta)', color: bodyColor(m.role), lineHeight: 1.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={m.text}>
                    {m.text}
                  </span>
                ) : (
                  <span
                    className="dv-md-inline"
                    style={{ flex: 1, minWidth: 0, fontSize: 'var(--fs-meta)', color: bodyColor(m.role), lineHeight: 1.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                    title={m.text}
                    dangerouslySetInnerHTML={{ __html: renderMarkdownInline(m.text) }}
                  />
                )}
              </div>
            ))
          )}
        </div>
      </div>
    )
  }

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 }}>
      {/* stream header */}
      {!hideHeader && (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 9,
          padding: '10px 14px',
          borderBottom: '1px solid var(--bd-2)'
        }}
      >
        <AgentAvatar
          name={agent.name}
          idKey={agent.id}
          provider={agent.provider}
          size={22}
          avatarUrl={agent.avatarUrl}
          avatarColor={agent.color}
          online={agent.online}
          title={agent.name}
        />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 'var(--fs-body)', fontWeight: 700, color: 'var(--tx-hi)' }}>{agent.name}</div>
          <div
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 'var(--fs-tiny)',
              color: 'var(--tx-ghost)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis'
            }}
          >
            {agent.officeSlug}/{agent.slug}
          </div>
        </div>
        {/* Neutral, not amber: this is a normal watch view, not a warning. The
            tooltip says what "watching" means and how to take the controls. */}
        <Pill variant="neutral" mono title="You're watching this character's office activity. To type into its session, use Operate on its card.">
          WATCHING
        </Pill>
        <Button variant="secondary" size="sm" onClick={onOpenAgent} title="Open this character in the Agents tab">
          <Icon name="external" size={11} /> Open agent
        </Button>
      </div>
      )}

      {/* timeline */}
      <div ref={bodyRef} onScroll={onScroll} className="as-feed" style={{ flex: 1, overflow: 'auto', padding: '10px 14px', minHeight: 0 }}>
        {messages.length === 0 && (
          <div style={{ fontSize: 'var(--fs-desc)', color: 'var(--tx-faint)', padding: '8px 0' }}>
            {agent.online ? 'Waiting for activity…' : 'This character is offline. Connect it to start.'}
          </div>
        )}
        {messages.map((m) => (
          <div key={m.id} className={'as-row' + (m.role === 'user' ? ' is-own' : '')} style={{ display: 'flex', gap: 12, padding: '5px 0', alignItems: 'baseline' }}>
            <span
              className="as-time"
              style={{
                flex: 'none',
                // A 12-hour clock ("08:08 AM") is wider than "08:08": let the gutter
                // grow instead of wrapping the time over two lines.
                minWidth: 38,
                whiteSpace: 'nowrap',
                fontFamily: 'var(--font-mono)',
                fontSize: 'var(--fs-section)',
                color: 'var(--tx-gutter)'
              }}
            >
              {hhmm(m.at)}
            </span>
            <div className="as-body" style={{ flex: 1, minWidth: 0, fontSize: 'var(--fs-body)', color: bodyColor(m.role), lineHeight: 1.5, wordBreak: 'break-word' }}>
              {m.author && m.role === 'a2a' && (
                <span style={{ color: 'var(--role-violet)', fontWeight: 600, marginRight: 6 }}>{m.author}</span>
              )}
              {/* Agent text is markdown: render it with the SAME block renderer as the
                  Chat tab (shared `.dv-md` rules), so a list stays a list instead of
                  one run-on "- a - b" line. User's own text stays literal. */}
              {m.role === 'user' ? (
                m.text
              ) : (
                <div className="dv-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(m.text) }} />
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Your newest message and what became of it — it stays after the note under
          the composer has gone, like the mark on the Chat tab's bubble. */}
      {lastSent && (
        <div
          data-last-sent={lastSent.state}
          className="as-last"
          style={{ display: 'flex', alignItems: 'baseline', gap: 8, margin: '0 16px 8px', fontSize: 'var(--fs-desc)', color: 'var(--tx-3)', minWidth: 0 }}
        >
          <span style={{ flex: 'none', color: 'var(--tx-4)' }}>You{lastSent.at ? ` · ${hhmm(lastSent.at)}` : ''}</span>
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--tx-2)' }} title={lastSent.text}>{lastSent.text}</span>
          <span style={{ flex: 'none', color: lastSent.state === 'delivered' ? 'var(--st-good-ink)' : 'var(--tx-3)' }}>
            {lastSent.state === 'delivered' ? '✓ Delivered' : lastSent.state === 'saved' ? 'Saved as a task' : '↗ Sent'}
          </span>
        </div>
      )}

      {/* composer — live steer to the focused character */}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
        className="as-composer"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          margin: note ? '0 14px 4px' : '0 14px 12px',
          padding: '9px 12px',
          background: 'var(--bg-input)',
          border: '1px solid var(--bd-1)',
          borderRadius: 'var(--r-card)'
        }}
      >
        <span title="Live instant-message (steer)" style={{ display: 'inline-flex', color: 'var(--role-violet)' }}><Icon name="bolt" size={13} /></span>
        <input
          value={text}
          onChange={(e) => { setDraft(e.target.value); if (note?.tone === 'err') { setNote(null); failures.delete(agent.id) } }}
          disabled={disabled}
          // Disabled = this character can't receive a message right now (offline);
          // a character IS selected, so "Select a character…" was misleading.
          placeholder={disabled ? `${agent.name} is offline — connect it to send a message` : `Message ${agent.name} in the office…`}
          aria-label={`Instant-message ${agent.name}`}
          style={{
            flex: 1,
            minWidth: 0,
            background: 'transparent',
            border: 'none',
            outline: 'none',
            color: 'var(--tx-1)',
            fontFamily: 'var(--font-sans)',
            fontSize: 'var(--fs-body)'
          }}
        />
        {modern ? (
          // Modern: the same round send button as the agent chat, so every composer
          // in the skin is sent the same way (Enter still works).
          <button type="submit" className="md-send" aria-label={sending ? 'Sending' : 'Send message'} title="Send (Enter)" disabled={disabled || sending || !text.trim()}>
            <Icon name={sending ? 'spinner' : 'arrow-up'} size={15} className={sending ? 'ad-spin' : undefined} />
          </button>
        ) : (
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-tiny)', color: 'var(--tx-ghost)' }}>{sending ? '…' : '⏎'}</span>
        )}
      </form>
      {note && (
        <div role={note.tone === 'err' ? 'alert' : 'status'} className="as-note" style={{ margin: '0 16px 8px', fontSize: 'var(--fs-desc)', lineHeight: 1.45, color: sendToneColor(note.tone) }}>
          {note.text}
        </div>
      )}
    </div>
  )
}

export default AgentStream
