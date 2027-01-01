import React from 'react'
import { AgentAvatar, Button, Icon, ProviderChip, LeaderBadge } from '@renderer/ui'
import { OfficeAgent, ChatMessage, officeStatusWorking } from './officeTypes'
import { ChatTab } from '@renderer/components/agent/ChatTab'
import { AgentStream } from './AgentStream'
import { ModernEmpty } from '../modern/ModernEmpty'
import { chatHeadDotClass, type DotKind } from '../modern/navModel'

/**
 * OfficeChat — the "Chat" view of the Office Team workspace (2c).
 *
 * A chat-centric alternative to the CharacterCard grid: a scrollable left sidebar
 * listing ALL of the office's characters (colored avatar · name · a one-line
 * latest-activity preview · a relative timestamp) beside a large chat pane that
 * takes the rest of the width. It REUSES the existing agent ChatTab (the office
 * conversation surface) rather than re-implementing chat — ChatTab resolves the
 * office link off a LOCAL workspace path, so OfficeChat renders it only once the
 * selected character has a local loop/operate session this app tracks. When it
 * doesn't, the pane mirrors the card's "Connect" affordance (the same
 * action onOperate drives) instead of showing a broken, perpetually-loading chat.
 *
 * All state (selection, previews, local-path resolution, operate) lives in
 * OfficeView and is passed in, so this component is a pure presentational shell
 * that stays in lockstep with the cards view (both drive the same focusedId).
 */

/** A compact relative "now / Nm / Nh / Nd" from an epoch-ms timestamp; '' when
 *  unknown so the row renders no timestamp rather than a fabricated one. */
function relAgo(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (s < 60) return 'now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  return `${Math.floor(h / 24)}d`
}

export interface OfficeChatProps {
  /** Every character in the selected office (the sidebar lists them all). */
  agents: OfficeAgent[]
  /** The focused character's id (shared with the cards view's focusedId). */
  selectedId: string
  onSelect: (id: string) => void
  /** agentId → latest office-event one-liner (OfficeView's latestByAgent). */
  previews: Map<string, string>
  /** agentId → epoch ms of the last witnessed activity, for the row timestamp. */
  lastActivity: Map<string, number>
  /** agentId → local workspace path, when THIS app tracks a loop/operate session
   *  for the character (so ChatTab can resolve its office link). Absent → not
   *  connected locally, so the chat pane offers Connect instead. */
  localPaths: Map<string, string>
  /** Connect the character — mints a local session so chat resolves. */
  onOperate: (a: OfficeAgent) => void
  /** The pane of a character with the user's own session (running, or the last
   *  conversation of one set up for it); null for every other character. */
  renderSession?: (a: OfficeAgent) => React.ReactNode
  /** `officeSlug + id` of the character currently being operated (busy spinner). */
  operatingId: string
  /** The character is online but not managed from this app (no local session, and no
   *  same-host loop matched) → watch-only here; Operate is withheld (it could steal a
   *  live session). */
  isLiveElsewhere: (a: OfficeAgent) => boolean
  /** The selected character's backend conversation (assistant/system turns) for the
   *  read-only watch view — the SAME stream the cards view shows, no local session. */
  watchMessages: ChatMessage[]
  /** Ids of the selected character's messages its CLI has confirmed. */
  confirmedIds?: ReadonlySet<string>
  /** Advanced shows the full watch timeline; Basic a compact summary (AgentStream). */
  advanced: boolean
  /** Jump the character into the Agents tab (AgentStream's "Open agent"). */
  onOpenAgent: (a: OfficeAgent) => void
  /** Live instant-message a character via the OFFICE BACKEND (officeService.steer),
   *  so a character not managed from this app is still messageable — only local
   *  Operate (takeover) is withheld for it. */
  onSteer: (agentId: string, text: string) => void | Promise<unknown>
  /**
   * Leave out the left character list. The Modern skin lists an office's characters
   * in the app sidebar, so the Chat view is the conversation alone.
   */
  hideList?: boolean
  /** Width of the character list (Classic). Default 280. */
  listWidth?: number
  /** Show the character list as avatars only, for a narrow window (Classic). */
  compactList?: boolean
  /**
   * The selected character's action controls (Operate / Stop / pin / ⋯ — the same
   * ones its card has). When given, ONE header with them sits above the pane in
   * every state (chat, watch, your own session, not connected yet).
   */
  renderActions?: (a: OfficeAgent) => React.ReactNode
  /** A strip under the selected character's header: what it is waiting for and the
   *  button that fixes it (a provider sign-in). Null when there is nothing to say. */
  renderNotice?: (a: OfficeAgent) => React.ReactNode
  /** The status word for that header (the cards' verdict); falls back to the office's. */
  statusOf?: (a: OfficeAgent) => { label: string; live: boolean; dot?: DotKind }
  /** Modern: opens "Add character". When given, the pane's empty states name the
   *  next step and offer it (Classic keeps its one-line notes). */
  onAddCharacter?: () => void
}

/** One sidebar row: avatar · name (bold) · preview (grey, truncated) · timestamp. */
function ChatListRow({
  agent,
  selected,
  preview,
  time,
  compact = false,
  onSelect
}: {
  agent: OfficeAgent
  selected: boolean
  preview: string
  time: string
  /** Avatar only: the name and the preview move into the tooltip. */
  compact?: boolean
  onSelect: () => void
}): React.JSX.Element {
  const [hover, setHover] = React.useState(false)
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onSelect}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      title={compact ? `${agent.name} — ${preview}` : agent.name}
      aria-label={compact ? `${agent.name}, ${preview}` : undefined}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: compact ? 'center' : undefined,
        gap: 10,
        width: '100%',
        textAlign: 'left',
        padding: compact ? '4px 0' : '9px 10px',
        borderRadius: 'var(--r-card)',
        border: `1px solid ${agent.isLeader && !selected ? 'var(--leader-bd)' : 'transparent'}`,
        background: selected ? 'var(--bg-accent-soft)' : hover ? 'var(--bg-hover)' : agent.isLeader ? 'var(--leader-wash)' : 'transparent',
        boxShadow: selected ? 'inset 0 0 0 1px var(--bd-accent)' : undefined,
        cursor: 'pointer',
        outline: 'none',
        fontFamily: 'var(--font-sans)'
      }}
    >
      <AgentAvatar
        name={agent.name}
        idKey={agent.id}
        provider={agent.provider}
        size={34}
        disconnected={!agent.online}
        dim={!agent.online}
        avatarUrl={agent.avatarUrl}
        avatarColor={agent.color}
        online={agent.online}
        title={agent.name}
      />
      {!compact && <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 'var(--fs-meta)',
              fontWeight: 600,
              color: 'var(--tx-hi)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis'
            }}
          >
            {agent.name}
          </span>
          {agent.isLeader && <LeaderBadge />}
          {time && (
            <span style={{ flex: 'none', fontSize: 'var(--fs-tiny)', color: 'var(--tx-ghost)' }}>{time}</span>
          )}
        </div>
        <span
          style={{
            minWidth: 0,
            fontSize: 'var(--fs-desc)',
            color: 'var(--tx-5)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis'
          }}
        >
          {preview}
        </span>
      </div>}
    </button>
  )
}

export function OfficeChat({
  agents,
  selectedId,
  onSelect,
  previews,
  lastActivity,
  localPaths,
  onOperate,
  renderSession,
  operatingId,
  isLiveElsewhere,
  watchMessages,
  confirmedIds,
  advanced,
  onOpenAgent,
  onSteer,
  hideList = false,
  listWidth = 280,
  compactList = false,
  renderActions,
  renderNotice,
  statusOf,
  onAddCharacter
}: OfficeChatProps): React.JSX.Element {
  // Resolve the focused character, defaulting to the first so the pane is never
  // empty while the office has characters (mirrors the cards view's focus default).
  const selected = agents.find((a) => a.id === selectedId) ?? agents[0]
  const localPath = selected ? localPaths.get(selected.id) : undefined
  // Watch-only when online but not managed from this app AND not tracked locally here.
  const elsewhere = !!selected && !localPath && isLiveElsewhere(selected)
  const busy = !!selected && operatingId === selected.officeSlug + selected.id

  const own = selected ? renderSession?.(selected) ?? null : null

  // One header for every pane state, carrying the character's action controls.
  const st = selected ? statusOf?.(selected) ?? { label: !selected.online ? 'Offline' : officeStatusWorking(selected.status) ? 'Working' : 'Idle', live: !!selected.online } : null
  const unifiedHeader = selected && renderActions ? (
    <div className="md-chead">
      <AgentAvatar
        name={selected.name}
        idKey={selected.id}
        provider={selected.provider}
        size={36}
        ring={false}
        dim={!selected.online}
        avatarUrl={selected.avatarUrl}
        avatarColor={selected.color}
        showOffline
        title={selected.name}
      />
      <div className="md-chead__id">
        <div className="md-chead__name" title={selected.name}>
          {selected.name}
          {selected.isLeader && <LeaderBadge />}
        </div>
        <div className="md-chead__sub">
          {/* The same dot as the character's sidebar row (navModel.rowViewOf). */}
          <span className={chatHeadDotClass(st?.dot, st?.live)} aria-hidden />
          {st?.label}
          {selected.role ? <><span aria-hidden>·</span><span className="md-chead__role">{selected.role}</span></> : null}
          {selected.provider && <><span aria-hidden>·</span><ProviderChip provider={selected.provider} compact /></>}
        </div>
      </div>
      {renderActions(selected)}
    </div>
  ) : null

  const previewFor = (a: OfficeAgent): string =>
    // An offline character's server-side status is stale ("idle"), which contradicted
    // the "offline" in the pane header — offline wins unless there's a real preview.
    previews.get(a.id) || (a.online ? (a.status && a.status.trim()) || 'Idle' : 'Offline')

  return (
    <div style={{ display: 'flex', flex: 1, minHeight: 0, minWidth: 0 }}>
      {/* LEFT — scrollable sidebar listing every character. */}
      {!hideList && <div
        style={{
          width: listWidth,
          flex: 'none',
          borderRight: '1px solid var(--bd-2)',
          background: 'var(--bg-sidebar)',
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0
        }}
      >
        <div
          title={compactList ? `${agents.length} character${agents.length === 1 ? '' : 's'}` : undefined}
          style={{
            padding: compactList ? '11px 0 9px' : '11px 14px 9px',
            textAlign: compactList ? 'center' : undefined,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            borderBottom: '1px solid var(--bd-2)',
            fontSize: 'var(--fs-desc)',
            fontWeight: 600,
            letterSpacing: 'var(--ls-section)',
            textTransform: 'uppercase',
            color: 'var(--tx-dim)'
          }}
        >
          {compactList ? agents.length : `Characters · ${agents.length}`}
        </div>
        <div
          role="listbox"
          aria-label="Office characters"
          style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: compactList ? '8px 4px' : 8, display: 'flex', flexDirection: 'column', gap: 3 }}
        >
          {agents.length === 0 ? (
            // The avatar-only column has no room for a sentence; the pane beside it says it.
            compactList ? null :
            <div style={{ padding: '18px 10px', fontSize: 'var(--fs-desc)', color: 'var(--tx-5)' }}>
              No characters in this office yet.
            </div>
          ) : (
            agents.map((a) => (
              <ChatListRow
                key={a.id}
                agent={a}
                selected={a.id === selected?.id}
                preview={previewFor(a)}
                time={relAgo(lastActivity.get(a.id))}
                compact={compactList}
                onSelect={() => onSelect(a.id)}
              />
            ))
          )}
        </div>
      </div>}

      {/* RIGHT — the dominant chat pane (takes the rest of the width). */}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0, background: 'var(--bg-detail)' }}>
        {selected && unifiedHeader}
        {selected && unifiedHeader && renderNotice?.(selected)}
        {!selected ? (
          onAddCharacter ? (
            // Modern: say what to do next and offer it, not a bare one-line note.
            agents.length === 0 ? (
              <ModernEmpty
                icon="office"
                title="This office has no characters yet"
                action={<Button variant="primary" onClick={onAddCharacter}><Icon name="plus" size={12} /> Add character</Button>}
              >
                A character is one agent with a name and a role in this office. Add the first one to start working here.
              </ModernEmpty>
            ) : (
              <ModernEmpty icon="office" title="Pick a character">
                Choose a character in the sidebar to open its conversation.
              </ModernEmpty>
            )
          ) : (
          <div style={{ margin: 'auto', color: 'var(--tx-5)', fontSize: 'var(--fs-meta)' }}>
            {agents.length === 0 ? 'This office has no characters yet.' : 'Select a character to chat.'}
          </div>
          )
        ) : own ? (
          own
        ) : elsewhere ? (
          // WATCH + MESSAGE — the character is online but not managed from this app.
          // Reuse AgentStream (the backend-sourced stream); its composer stays ENABLED
          // and routes through onSteer (office backend → delivered to whichever machine
          // runs it), so it's readable AND messageable from here. Only local Operate
          // (takeover) is withheld for it — operating here could steal its session.
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            <div
              role="status"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 7,
                padding: '8px 18px',
                borderBottom: '1px solid var(--bd-2)',
                background: 'var(--bg-input)',
                color: 'var(--tx-4)',
                fontSize: 'var(--fs-desc)'
              }}
            >
              <Icon name="external" size={12} />
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                <strong style={{ color: 'var(--tx-2)', fontWeight: 600 }}>{selected.name}</strong> is online, but not managed from this app — watch and message it here; it can&rsquo;t be operated from this machine.
              </span>
            </div>
            <AgentStream
              agent={selected}
              messages={watchMessages}
              disabled={!selected.online}
              onSend={(t) => onSteer(selected.id, t)}
              confirmedIds={confirmedIds}
              onOpenAgent={() => onOpenAgent(selected)}
              advanced={advanced}
              hideHeader={!!unifiedHeader}
            />
          </div>
        ) : (
          <>
            {/* chat header — avatar + name + provider/status */}
            {!unifiedHeader && <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 11,
                padding: '12px 18px',
                borderBottom: '1px solid var(--bd-2)',
                background: 'var(--bg-detail-cap)'
              }}
            >
              <AgentAvatar
                name={selected.name}
                idKey={selected.id}
                provider={selected.provider}
                size={30}
                disconnected={!selected.online}
                dim={!selected.online}
                avatarUrl={selected.avatarUrl}
                avatarColor={selected.color}
                online={selected.online}
                title={selected.name}
              />
              <div style={{ minWidth: 0, flex: 1 }}>
                <div
                  style={{
                    fontSize: 'var(--fs-panel-title)',
                    fontWeight: 700,
                    color: 'var(--tx-hi)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis'
                  }}
                >
                  {selected.name}
                </div>
                {/* The caller's verdict (the same word the cards use), so the header
                    cannot say "Idle" above a "paused, sign in again" strip. */}
                <div style={{ fontSize: 'var(--fs-tiny)', color: !selected.online ? 'var(--tx-5)' : st?.live ? 'var(--st-good-ink)' : 'var(--st-needsyou-ink)', marginTop: 2 }}>
                  {st?.label}
                </div>
              </div>
              {selected.provider && <ProviderChip provider={selected.provider} />}
            </div>}
            {!unifiedHeader && renderNotice?.(selected)}

            {/* body — the reused ChatTab when a local session resolves, else the
                Connect affordance (never a broken empty chat). Keyed by
                path so ChatTab remounts fresh on a character switch (it holds no
                PTY, so re-keying is safe). */}
            {localPath ? (
              <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                {/* Named and pinned to THIS character: the placeholder shows its
                    current office name, and a message goes to it or to nobody. */}
                <ChatTab key={localPath} agentPath={localPath} displayName={selected.name} expectAgentId={selected.id} expectOfficeSlug={selected.officeSlug} />
              </div>
            ) : (
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 12,
                  padding: 24,
                  textAlign: 'center'
                }}
              >
                <div style={{ color: 'var(--tx-dim)' }}>
                  <Icon name="office" size={26} />
                </div>
                <div style={{ fontSize: 'var(--fs-agent-name)', fontWeight: 700, color: 'var(--tx-hi)' }}>
                  {selected.online ? `Operate ${selected.name} to chat` : `Connect ${selected.name} to chat`}
                </div>
                <div style={{ maxWidth: 380, fontSize: 'var(--fs-meta)', color: 'var(--tx-dim)', lineHeight: 1.55 }}>
                  Chat is this character&rsquo;s shared office conversation — steered live from here.
                  {selected.online
                    ? ' This app isn’t running a local session for it yet; operate it to read and steer it here.'
                    : ' Connect it to start a session you can read and steer here.'}
                </div>
                <Button variant="primary" disabled={busy} onClick={() => onOperate(selected)}>
                  <Icon name="play" size={12} /> {busy ? 'Connecting…' : selected.online ? 'Operate' : 'Connect'}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

export default OfficeChat
