import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button, Icon } from '@renderer/ui'
import { useAppActions } from '@renderer/services/appActions'
import { useOfficeMessages, useOfficeConnection, useOfficeAgentsPassive, deriveOfficeLinkStatus, steer } from '@renderer/services/officeService'
import { chatRoute } from '@renderer/components/office/localMatch'
import type { ChatMessage } from '../office/officeTypes'
import { renderMarkdown } from './useMarkdown'
import { AttachButton, AttachChips } from './AttachControl'
import { useAttachments } from './useAttachments'
import { sendNoteFor, deliveredNote, isConfirmed, sendToneColor, sendNoteTtlMs, type SendNote } from './sendOutcome'
import './ChatTab.css'
import './markdown.css'
import { formatHourMinute } from '@renderer/lib/dateFormat'
import { LAYER_CHANGE_EVENT, isShown } from '@renderer/lib/visibility'
import { useSkin } from '@renderer/services/skin'
import { groupStarts, groupLabel, mayNeedFold } from '@renderer/components/modern/chatModel'

/**
 * ChatTab (redesign screen 2f — the agent detail "Chat" sub-tab).
 *
 * The office-conversation surface for ONE agent: a live message stream + a
 * composer that steers the agent instantly. Backed by services/officeService —
 * `useOfficeMessages(officeSlug, ref, { active })` reads the character's
 * conversation (ONE poll SHARED with OfficeView for the same character) and
 * `steer(agentId, text)` sends a live instant-message (NOT a queued TODO task).
 *
 * The service now owns the poll cadence, the empty-poll / auth-expiry keep-alive
 * guards, the "keep the last transcript on a transient error" behaviour, and the
 * optimistic echo (steer() reconciles into every open conversation for that agent).
 * ChatTab only resolves the office link off AgentState, gates the shared poll by
 * on-screen visibility, and owns its own at-bottom-safe scroll + composer.
 *
 * Chat only exists for an office-bound agent; a plain local workspace shows a
 * clean empty state pointing at "Connect to office".
 */

// Only the office-link fields we need off AgentState (fetched via agentState()).
interface AgentLite {
  path?: string
  name?: string
  online?: boolean
  officeAgentId?: string
  officeAgentSlug?: string
  officeSlug?: string
  /** The bound character's current name in its office (after a rename). */
  officeAgentName?: string
  /** What the folder itself says about whose it is (see localMatch.LocalRef). */
  folderOffice?: string
  folderAgentId?: string
}

// There are no slash-command chips here any more. The four that used to sit above
// the composer (/task, /pause, /context, /switch grok→claude) had no handler in the
// app, the office server or the CLI.
//
// What the CLI does understand: /restart /clear /retry /resume /cancel /new, and only
// when a queued TASK is exactly that word. This composer sends a steer; a steer to an
// agent that is working is handed to the model as plain text. But a steer to an idle
// or offline agent is turned into a queued task by the office — so one of those six
// words typed here ALONE can still reach the CLI as a command. That is the office's
// own behaviour, not a feature this composer advertises, hence no chips.

function fmtTime(ms: string | number | undefined): string {
  if (!ms) return ''
  const d = new Date(ms)
  return isNaN(d.getTime()) ? '' : formatHourMinute(d)
}

function initials(name: string): string {
  const parts = name.trim().split(/[\s._-]+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

export interface ChatTabProps {
  /** The local workspace whose office conversation this is. */
  agentPath: string
  /**
   * The name to show for the agent (composer placeholder). The Office view passes
   * the character's CURRENT office name; without it the workspace's own name is
   * used, which for a renamed character is its old folder name.
   */
  displayName?: string
  /**
   * The office character the caller believes it is showing. When given, the
   * conversation is shown and a message is sent ONLY if the workspace really is
   * bound to that character — otherwise nothing is sent and the pane says so. A
   * message must never reach another agent because two lookups disagreed.
   */
  expectAgentId?: string
  /** That character's office (with expectAgentId): the conversation is loaded by
   *  the SHOWN character's office + id, never by what the folder says it is. */
  expectOfficeSlug?: string
}

/**
 * A long message (a pasted task prompt, a report) starts folded to a few lines.
 * Whether it IS long is MEASURED: the content is laid out under the fold height and
 * "Show more" appears only if something is actually cut off at this pane width (a
 * 900-character paragraph fits a wide pane and overflows a narrow one). `candidate`
 * is only a cheap pre-filter so ordinary short bubbles get no observer at all.
 */
function Foldable({ candidate, children }: { candidate: boolean; children: React.ReactNode }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [cut, setCut] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = boxRef.current
    if (!candidate || open || !el) return
    const measure = (): void => setCut(el.scrollHeight > el.clientHeight + 2)
    measure()
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [candidate, open])
  if (!candidate) return <>{children}</>
  return (
    <>
      <div ref={boxRef} className={open ? undefined : 'dv-chat__clamp' + (cut ? ' is-cut' : '')}>{children}</div>
      {(cut || open) && (
        <button type="button" className="dv-chat__more" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? 'Show less' : 'Show more'}
        </button>
      )}
    </>
  )
}

export function ChatTab({ agentPath, displayName, expectAgentId, expectOfficeSlug }: ChatTabProps): JSX.Element {
  const { navigate } = useAppActions()
  // Modern skin: the composer reads "Message <agent>" and sends with a round
  // button; the bubbles are restyled in ui/skins/modern.css. Same behaviour.
  const modern = useSkin().skin === 'modern'
  const [agent, setAgent] = useState<AgentLite | null>(null)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  // What became of the last message, said AT the composer, in the words both
  // composers share (sendOutcome): Sent, Delivered once the agent's CLI confirms it,
  // Saved as a task, or Not sent and why. An error stays until the next edit.
  const [note, setNote] = useState<SendNote | null>(null)
  useEffect(() => {
    const ttl = note ? sendNoteTtlMs(note.tone) : null
    if (ttl == null) return
    const id = window.setTimeout(() => setNote(null), ttl)
    return () => window.clearTimeout(id)
  }, [note])
  // Steer-composer attachments: saved into this agent's workspace and referenced
  // in the message ("see attached: attachments/…") so the agent can read them.
  const attach = useAttachments(agentPath)

  const rootRef = useRef<HTMLDivElement>(null)
  const feedRef = useRef<HTMLDivElement>(null)
  const atBottomRef = useRef(true)
  const taRef = useRef<HTMLTextAreaElement>(null)

  // Is this chat actually on-screen? The parent (AgentDetail) keeps the Chat sub-tab
  // MOUNTED but display:none when another sub-tab is selected, so we self-detect
  // visibility (offsetParent goes null under a display:none ancestor; IO fires on the
  // toggle) and pass it to the shared poll as `active` — the service keeps the last
  // transcript and stops polling on OUR behalf when nobody visible is watching.
  const [onScreen, setOnScreen] = useState(true)
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    // checkVisibility also sees a content-visibility:hidden / visibility:hidden
    // ancestor (the kept-alive Office layer), which offsetParent does not.
    const compute = (): void => setOnScreen(!document.hidden && isShown(el))
    compute()
    const io = new IntersectionObserver(() => compute())
    io.observe(el)
    const onLayer = (): void => { requestAnimationFrame(compute) }
    document.addEventListener('visibilitychange', compute)
    window.addEventListener(LAYER_CHANGE_EVENT, onLayer)
    return () => {
      io.disconnect()
      document.removeEventListener('visibilitychange', compute)
      window.removeEventListener(LAYER_CHANGE_EVENT, onLayer)
    }
  }, [])

  // Clear the half-typed message (and any stale send error) when the agent changes.
  // AgentDetail keys ChatTab by agent.path so it remounts fresh, but this stays as
  // defense in depth so a draft can never carry to the wrong agent.
  useEffect(() => {
    setDraft('')
    setNote(null)
  }, [agentPath])

  // Resolve the office link off AgentState, then keep it fresh on updates.
  useEffect(() => {
    let alive = true
    void (window.api.agentState(agentPath) as Promise<AgentLite>).then((a) => {
      if (alive) setAgent(a ?? null)
    })
    const off = window.api.onAgentUpdated((s: AgentLite) => {
      if (s?.path === agentPath) setAgent(s)
    })
    return () => {
      alive = false
      off?.()
    }
  }, [agentPath])

  // Is the folder tied to an office character at all (drives the link status)?
  const ref = agent?.officeAgentId || agent?.officeAgentSlug || ''
  const shownName = displayName || agent?.officeAgentName || agent?.name || 'the agent'

  // The ONE live office-session truth (shared with the detail header + SETUP panel),
  // so Chat can state a SINGLE true reason it's unavailable instead of contradicting
  // itself ("not connected" in the body while the composer says "agent offline").
  const officeConn = useOfficeConnection()

  // WHOSE conversation this is and WHO a message goes to — one decision (chatRoute,
  // unit-tested with the cross-office cases). The roster is the store's last list,
  // read passively (no poll started here); until it is loaded a folder known only by
  // its slug is not assumed to be anybody.
  const roster = useOfficeAgentsPassive()
  const rosterKnown = officeConn.connected && officeConn.loaded
  const route = useMemo(
    () => (agent ? chatRoute(agent, expectAgentId ? { officeSlug: expectOfficeSlug, agentId: expectAgentId } : undefined, rosterKnown ? roster : undefined) : null),
    [agent, expectAgentId, expectOfficeSlug, rosterKnown, roster]
  )

  // The shared conversation stream — ONE poll per (office, character), SHARED with
  // OfficeView. `active: onScreen` pauses OUR contribution while hidden (the service
  // keeps the last transcript). No route → an inert empty snapshot.
  const { messages, loading, error, resolvedAgentId } = useOfficeMessages(route?.ok ? route.officeSlug : '', route?.ok ? route.ref : '', {
    active: onScreen
  })

  // Modern: one centred time per group of messages instead of one per bubble.
  const starts = useMemo(() => (modern ? groupStarts(messages) : null), [modern, messages])
  const timeBreak = (m: ChatMessage): JSX.Element | null =>
    starts?.has(m.id) ? <div className="md-chat-time">{groupLabel(m.at, Date.now(), formatHourMinute)}</div> : null

  const onScroll = (): void => {
    const el = feedRef.current
    if (el) atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
  }
  const scrollToBottom = (): void => {
    const el = feedRef.current
    if (el) el.scrollTop = el.scrollHeight
  }

  // Auto-scroll to newest only when the reader is pinned to the bottom.
  useEffect(() => {
    if (atBottomRef.current) scrollToBottom()
  }, [messages.length])

  const send = useCallback(async (): Promise<void> => {
    const t = draft.trim()
    const hasAttach = attach.items.length > 0
    if ((!t && !hasAttach) || sending) return
    // The recipient is the route's character and nobody else. If the stream that is
    // on screen resolved to a different character, nothing is sent.
    if (!route?.ok) return
    const targetId = route.target
    if (resolvedAgentId && String(resolvedAgentId) !== String(targetId)) {
      setNote(sendNoteFor({ error: 'reopen the character' }, shownName))
      return
    }
    // Reference any attachments (saved into the workspace) in the steer text.
    const refs = attach.items.map((a) => a.relPath).join(', ')
    const text = hasAttach ? (t ? `${t}\n\nsee attached: ${refs}` : `see attached: ${refs}`) : t
    setSending(true)
    setNote(null)
    const r = await steer(targetId, text)
    setSending(false)
    setNote(sendNoteFor(r, shownName))
    if ('error' in r) return
    // Optimistic echo + reconcile is owned by the service: steer() pushes a `you`
    // message into every open conversation for this agent, and the next shared poll
    // reconciles it against the server record — no local message list to maintain.
    setDraft('')
    attach.clear()
    atBottomRef.current = true
    taRef.current?.focus()
  }, [draft, sending, resolvedAgentId, route, attach, shownName])

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void send()
    }
  }

  // Chat availability derives from the ONE shared office-link status (same source as
  // the detail header pill / composer / Setup row), so Chat can never say "not
  // connected" while the header says "office connected". Two unavailable states:
  // 'unlinked' (no office character) and 'reconnecting' (session needs the user — a
  // single NEUTRAL Reconnect, never the reddish error tone; a silent refresh is
  // attempted upstream). 'connected' and 'offline' both render the live chat (the
  // composer states the offline/queued caveat itself). NEITHER composer nor slash
  // chips are shown in an unavailable state — an affordance that can't work isn't shown.
  const officeStatus = deriveOfficeLinkStatus(!!ref, !!agent?.online, officeConn)
  let unavailable:
    | { title: string; body: React.ReactNode; cta?: string; onCta?: () => void }
    | null = null
  if (agent !== null) {
    if (route && !route.ok && route.reason === 'wrong-character') {
      // Never show (or steer) another character's conversation under this name.
      // No button: this state only appears inside the office, where there is nothing
      // to navigate to.
      unavailable = {
        title: `This folder belongs to another character`,
        body: (
          <>
            The local folder found for {shownName} is connected to a different office
            character, so its conversation is not shown here and nothing can be sent
            from this pane.
          </>
        )
      }
    } else if (route && !route.ok && route.reason === 'ambiguous') {
      unavailable = {
        title: 'More than one office has this character',
        body: (
          <>
            Several of your offices have a character with this folder&rsquo;s name, and the
            folder does not say which one it is. To be sure a message reaches the right
            one, open the character from its office.
          </>
        ),
        cta: 'Open Office',
        onCta: () => navigate('office')
      }
    } else if (route && !route.ok && route.reason === 'orphaned') {
      unavailable = {
        title: 'This folder’s office no longer exists',
        body: (
          <>
            The office this folder was created for is not in your offices any more (it
            was deleted or renamed), so there is no conversation to show and nothing is
            sent from here. The folder and its files are untouched.
          </>
        )
      }
    } else if (route && !route.ok && route.reason === 'unknown' && rosterKnown) {
      unavailable = {
        title: 'This folder’s character was not found',
        body: (
          <>
            None of your offices has the character this folder was set up for (it may
            have been removed, or belong to another account), so there is no
            conversation to show.
          </>
        ),
        cta: 'Open Office',
        onCta: () => navigate('office')
      }
    } else if (officeStatus === 'unlinked') {
      // Local agent with no office character — chat needs an office link.
      unavailable = {
        title: 'Not connected to a Pixel Office',
        body: (
          <>
            Chat is this agent&rsquo;s shared office conversation. A Pixel Office is an
            optional team server — connect the agent to a character to read and steer it
            here.
          </>
        ),
        cta: 'Connect to office…',
        onCta: () => navigate('office')
      }
    } else if (officeStatus === 'reconnecting') {
      // Linked to a character, but the office session needs the user (expired /
      // dropped). One neutral reconnect affordance — the local loop is unaffected.
      unavailable = {
        title: 'Reconnect to your Pixel Office',
        body: (
          <>
            Your Pixel Office session needs to reconnect, so this conversation is paused.
            Reconnect to read and steer this agent again — the agent keeps running.
          </>
        ),
        cta: 'Reconnect…',
        onCta: () => navigate('office')
      }
    }
  }

  // Every hook stays ABOVE the early return below: the "unavailable" card comes and
  // goes (the agent list loads, the office session connects), and a hook after that
  // return changes the hook count between renders — React then throws and the whole
  // Agents screen is replaced by "Agents hit an error".
  // The newest message this user steered — the one bubble that carries Sent / Delivered.
  const lastSteerId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user' && messages[i].kind === 'steer') return messages[i].id
    return ''
  }, [messages])
  // The composer's "Sent" becomes "Delivered" when the office reports the confirmation.
  useEffect(() => {
    if (isConfirmed(note, messages)) setNote(deliveredNote(shownName))
  }, [note, messages, shownName])
  if (agent !== null && unavailable) {
    return (
      <div className="dv-chat" ref={rootRef}>
        <div className="dv-chat__empty">
          <div className="dv-chat__empty-glyph" style={{ color: 'var(--tx-dim)' }}>
            <Icon name="office" size={26} />
          </div>
          <div className="dv-chat__empty-title">{unavailable.title}</div>
          <div className="dv-chat__empty-body">{unavailable.body}</div>
          {unavailable.cta && (
            <div style={{ marginTop: 14 }}>
              <Button variant="primary" onClick={unavailable.onCta}>
                <Icon name="office" size={12} /> {unavailable.cta}
              </Button>
            </div>
          )}
        </div>
      </div>
    )
  }

  // The feed error is the service's load error. A send failure is shown at the
  // composer instead (see note) — up here it was a screen away from the button.
  const shownError = error
  // The route is not settled yet (the office list is still loading): show that, and
  // send nothing until it is.
  const routing = !!route && !route.ok

  return (
    <div className="dv-chat" ref={rootRef}>
      <div
        className="dv-chat__feed"
        ref={feedRef}
        onScroll={onScroll}
        role="log"
        aria-label="Office conversation"
        aria-live="polite"
      >
        {(loading || agent === null || routing) && <div className="dv-chat__status">Loading conversation…</div>}
        {!loading && agent !== null && shownError && (
          <div className="dv-chat__status is-err">{shownError}</div>
        )}
        {!loading && agent !== null && !routing && !shownError && messages.length === 0 && (
          <div className="dv-chat__status">
            No messages yet. Say hello below — it steers the agent live.
          </div>
        )}
        {messages.map((m: ChatMessage) => {
          if (m.role === 'system') {
            return (
              <Fragment key={m.id}>
                {timeBreak(m)}
                <div className="dv-chat__marker">
                  <span>{m.text}</span>
                  <time>{fmtTime(m.at)}</time>
                </div>
              </Fragment>
            )
          }
          const own = m.role === 'user'
          const avClass = own ? 'av-you' : m.role === 'a2a' ? 'av-a2a' : 'av-agent'
          const auClass = own ? 'au-you' : m.role === 'a2a' ? 'au-a2a' : ''
          return (
            <Fragment key={m.id}>
              {timeBreak(m)}
              <div className={'dv-chat__row' + (own ? ' is-own' : '')}>
                <div className={'dv-chat__avatar ' + avClass} aria-hidden="true">
                  {initials(m.author || (own ? 'You' : 'Agent'))}
                </div>
                <div className="dv-chat__bubble">
                  <div className="dv-chat__bmeta">
                    <span className={'dv-chat__author ' + auClass}>{m.author}</span>
                    <time>{fmtTime(m.at)}</time>
                  </div>
                  {own ? (
                    // User-typed input stays LITERAL — never rendered as markdown
                    // (matches pixel-office; also avoids treating a user's `#`/`*`
                    // as formatting and keeps their exact text/whitespace).
                    <>
                      <Foldable candidate={mayNeedFold(m.text)}>
                        <div className="dv-chat__text">{m.text}</div>
                      </Foldable>
                      {/* What became of YOUR message, kept in the thread: the newest
                          steer says Sent, then Delivered once the agent's CLI confirmed
                          it; one that became a task says so. */}
                      {m.kind === 'steer-queued' ? (
                        <div className="dv-chat__delivery">Saved as a task</div>
                      ) : m.id === lastSteerId ? (
                        <div className={'dv-chat__delivery' + (m.deliveredAt ? ' is-delivered' : '')}>{m.deliveredAt ? '✓ Delivered' : '↗ Sent'}</div>
                      ) : null}
                    </>
                  ) : (
                    // Agent / A2A narration is LLM-authored markdown → render it via
                    // the SHARED `.dv-md` ruleset (markdown.css) as sanitized (DOMPurify)
                    // rich HTML. Base font/colour are set inline (not via `.dv-chat__text`)
                    // so `.dv-md`'s `white-space:normal` can't be beaten by CSS load order.
                    // Streaming/partial text is just a shorter source string, so it
                    // renders the same way each poll.
                    <Foldable candidate={mayNeedFold(m.text)}>
                      <div
                        className="dv-md"
                        style={{ fontSize: 'var(--fs-meta)', lineHeight: 1.55, color: 'var(--tx-2)' }}
                        dangerouslySetInnerHTML={{ __html: renderMarkdown(m.text) }}
                      />
                    </Foldable>
                  )}
                </div>
              </div>
            </Fragment>
          )
        })}
      </div>

      <div style={{ margin: '0 12px' }}>
        <AttachChips attach={attach} />
      </div>
      {note && (
        <div role={note.tone === 'err' ? 'alert' : 'status'} className="dv-chat__sendnote" style={{ color: sendToneColor(note.tone) }}>
          {note.text}
        </div>
      )}
      <div className="dv-chat__composer">
        <AttachButton attach={attach} />
        <textarea
          ref={taRef}
          rows={1}
          value={draft}
          aria-label="Message this office agent (steers it live)"
          placeholder={
            modern
              ? agent?.online
                ? `Message ${shownName}`
                : `Message ${shownName} — not running; saved as a task for when it starts`
              : agent?.online
              ? `Reply to ${shownName}…  (Enter to send · Shift+Enter for newline)`
              : 'Not running — your message is saved as a task for when it starts'
          }
          onChange={(e) => { setDraft(e.target.value); if (note?.tone === 'err') setNote(null) }}
          onKeyDown={onKey}
        />
        {modern ? (
          <button
            type="button"
            className="md-send"
            aria-label={sending ? 'Sending' : 'Send message'}
            title="Send (Enter)"
            disabled={sending || routing || (!draft.trim() && attach.items.length === 0)}
            onClick={() => void send()}
          >
            <Icon name={sending ? 'spinner' : 'arrow-up'} size={15} className={sending ? 'ad-spin' : undefined} />
          </button>
        ) : (
          <Button variant="primary" disabled={sending || routing || (!draft.trim() && attach.items.length === 0)} onClick={() => void send()}>
            {sending ? 'Sending…' : 'Send'}
          </Button>
        )}
      </div>
    </div>
  )
}
