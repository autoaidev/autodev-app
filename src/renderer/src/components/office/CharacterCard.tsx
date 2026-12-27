import React, { useEffect, useState } from 'react'
import { memoRow } from '@renderer/lib/stableMemo'
import { StatusPill, Chip, AgentAvatar, IconButton, LeaderBadge } from '@renderer/ui'
import { stateColor } from '@renderer/services/model'
import { isWindowActive } from '@renderer/services/windowFocus'
import { providerAccent } from '@renderer/services/identity'
import { runModeLabel, providerAuthFor } from '@renderer/lib/providers'
import { useAdvancedMode } from '@renderer/services/advancedMode'
import type { DiskUsageResult } from '@renderer/lib/workspace'
import { OfficeAgent, tickFor } from './officeTypes'
import { characterStatus, showsSignIn } from './agentTableModel'
import { sinceLabel } from './ownSession'
import { CharacterPrimaryAction, CharacterMoreMenu, SignInButton, ACTION_ICON_SIZE, ACTION_GLYPH_SIZE } from './CharacterActions'
import { menuCloseToken } from './agentControls'
import { SessionEndBar } from './SessionEndBar'
import { paneEndKind, type SessionEnd } from '../../../../shared/sessionEnd'

/**
 * CharacterCard — one tile in the 4-col character grid (2c).
 *
 * Connected: avatar tile + name + provider mono + status dot + activity subtitle.
 * Disconnected: dashed avatar border, dimmed, with a "Connect" button.
 * Selected + connected: inset accent ring.
 *
 * Actions live in ONE footer row: the main action on the left (Connect /
 * Stop + Restart / Watch), two quiet icons on the right (pin · ⋯). Settings,
 * events, Open folder, Folder size, the leader switch, Rename and Delete sit in
 * the ⋯ menu (characterMenu — the same list the agents table shows).
 */

/**
 * Canonical provider display — one label form app-wide (matches Settings'
 * "Grok / Claude / OpenCode / Copilot"), so the rail never shows the raw runner
 * id (`grok-cli` / `grok-tui`). The runner suffix is dropped; the family name is
 * what the user recognises.
 */
export function providerLabel(id: string): string {
  const s = (id || '').toLowerCase()
  if (s.startsWith('grok')) return 'Grok'
  if (s.startsWith('claude')) return 'Claude'
  if (s.startsWith('opencode')) return 'OpenCode'
  if (s.startsWith('copilot')) return 'Copilot'
  return id
}
export interface CharacterCardProps {
  agent: OfficeAgent
  selected: boolean
  busy: boolean
  onSelect: () => void
  onOperate: () => void | Promise<unknown>
  /**
   * True when THIS app owns a live Operate session (interactive PTY) for the
   * character — i.e. the loop this app launched and can stop. Drives which
   * lifecycle control the card shows: Start when not running, Stop + Restart when
   * running. Distinct from `agent.online` (office presence, which may be a remote
   * loop this app cannot stop per-character).
   */
  running?: boolean
  /** Local activity word (working, crashed, stalled, …) when the office has it. */
  activity?: string
  /** Pane ended in an error, or the loop crashed. Stop stays on the card. */
  failed?: boolean
  /** The loop is stalled / hung. Stop stays on the card. */
  stuck?: boolean
  /** A stop is in flight. The button reads "Stopping…" until it finishes. */
  stopping?: boolean
  /**
   * The character is online but THIS app has no local session for it AND same-host
   * loop discovery didn't match it as a local loop — so it is NOT managed from here
   * (it may be a loop on another machine, or simply one this app doesn't own).
   * Operating here could steal a live session (the office WS is last-wins per slug),
   * so the card goes WATCH-ONLY: no Operate button, a neutral "online · not managed
   * here" badge, and a Watch affordance (focus → read-only stream). Ignored while
   * this app runs a local session (`running`). */
  liveElsewhere?: boolean
  /** Stop this app's Operate session or local loop for the character. */
  onStop?: () => void | Promise<unknown>
  /** Restart it — stop the live Operate session, then connect & operate again. */
  onRestart?: () => void
  /** Open the SETTINGS editor for this character (provider / model / name). */
  onSettings?: () => void
  /** Open the RENAME dialog for this character. Absent → the action is hidden from
   *  the ⋯ "More actions" menu. */
  onRename?: () => void
  /** Open the DELETE confirm dialog for this character. Absent → the action is
   *  hidden from the ⋯ "More actions" menu. */
  onDelete?: () => void
  /** Make this character the team leader (⋯ menu). Absent → hidden (not the
   *  office owner, or it already leads). */
  onMakeLeader?: () => void
  /** Clear the leader — shown for the current leader (⋯ menu, under a
   *  "Team leader ★" header). Absent → hidden. */
  onRemoveLeader?: () => void
  /** Reveal the character's working folder (its office loop/operate cwd) in the OS
   *  file manager. Absent → the folder button is hidden. */
  onOpenFolder?: () => void
  /** Measure the character's working folder on demand (same folder Open folder
   *  reveals). Absent → the disk-usage button is hidden. */
  onDiskUsage?: (opts?: { refresh?: boolean }) => Promise<DiskUsageResult | { error: string }>
  /** Resolve that folder's path (never creates it) so a running measurement can be stopped. */
  onResolveDir?: () => Promise<string | null>
  /** Open the per-character EVENTS modal (the enriched EventsPanel scoped to this
   *  agent, with search + paging). Absent → the events button is hidden. */
  onOpenEvents?: () => void
  /**
   * This character's LATEST office event as a short muted one-liner (item 6) —
   * reuses the same hook-event feed the Events panel reads. Truncated hard so it
   * never grows the card. Empty/undefined → nothing is shown. */
  latestEvent?: string
  /**
   * The character's loop is PAUSED for re-authentication (local AgentState
   * `activity === 'needs-auth'`). Drives a provider-aware "sign in" affordance —
   * for grok, a 🔑 hint that opens the interactive sign-in action. */
  needsAuth?: boolean
  /** The provider that raised the needs-auth (grok-cli / grok-tui / claude…) — the
   *  sign-in hint is grok-specific; other providers keep the generic attention line. */
  authProvider?: string
  /** Invoke the provider-aware sign-in action (grok → open the sign-in modal). */
  onSignIn?: () => void
  /** The provider label ("Grok") while this character's loop waits out a provider
   *  outage — the card then reads "Waiting for Grok", never Failed/Working/Idle. */
  waitingFor?: string
  /** Tooltip line for that wait ("Grok is unavailable since 16:37 — continues…"). */
  waitingDetail?: string
  /** The character's effective model as a friendly label (e.g. "Grok 4"), shown as a
   *  muted line so a set (or bulk-set) model is confirmable at a glance. Empty = hidden. */
  modelLabel?: string
  /**
   * This character is PINNED (a client-side per-user favourite) — drives the filled
   * accent star and lifts the card to the top of the office's grid. Purely a viewer
   * preference (localStorage), independent of the focus `selected` / bulk `checked`. */
  pinned?: boolean
  /** Toggle this character's pinned state. Absent → the star is hidden. */
  onTogglePin?: () => void
  /** When true, show a bulk-selection checkbox (independent of the focus `selected`). */
  selectable?: boolean
  /** Whether this card is in the bulk selection. */
  checked?: boolean
  /** Toggle the bulk selection for this character. */
  onToggleSelect?: () => void
  /**
   * The character is actively WORKING right now — the merged verdict from
   * `characterWorking()` (immediate local hooks signal winning over the laggy
   * office-presence poll). Drives the prominent animated "Working…" indicator so a
   * task picked up from pixel-office is unmistakable and immediate, instead of the
   * subtle grey subtitle + breathing dot. Undefined/false → the calm idle line. */
  working?: boolean
  /**
   * A short "what it's doing" line (last office narration / current task) shown as
   * the activity subtitle WHILE working. Falls back to "Working…" + elapsed when
   * absent — never fabricated. */
  activityText?: string
  /** When this character started working (epoch ms), for the "Working… · 12s"
   *  elapsed readout when no narration text is available. */
  workingSince?: number
  /**
   * Epoch ms of the character's last witnessed activity transition (from the app's
   * live activity stream — NOT a new data path). When the card is idle this drives a
   * dim "idle · 4m ago" suffix. Absent → just "idle" (never a fabricated time). */
  lastActivity?: number
  /** The tab on the user's existing session is open (agent.ownSession). */
  sessionOpen?: boolean
  onOpenSession?: () => void
  /** Start an agent of its own next to that session (⋯ menu). */
  onStartSeparate?: () => void
  /**
   * This app's terminal just ended. Drives the status (Needs you / Error, not
   * a plain Offline) and the action buttons. Cleared once a live pane is up.
   */
  sessionEnd?: SessionEnd | null
}

/** A single "N s / N m / N h" elapsed readout from an epoch-ms start. */
function elapsedSince(since?: number): string {
  if (!since) return ''
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

function CharacterCardView({
  agent,
  selected,
  busy,
  onSelect,
  onOperate,
  running,
  activity: loopActivity,
  failed = false,
  stuck = false,
  stopping = false,
  liveElsewhere = false,
  onStop,
  onRestart,
  onSettings,
  onRename,
  onDelete,
  onMakeLeader,
  onRemoveLeader,
  onOpenFolder,
  onDiskUsage,
  onResolveDir,
  onOpenEvents,
  latestEvent,
  needsAuth = false,
  authProvider,
  onSignIn,
  waitingFor,
  waitingDetail,
  modelLabel,
  pinned = false,
  onTogglePin,
  selectable,
  checked,
  onToggleSelect,
  working = false,
  activityText,
  workingSince,
  lastActivity,
  sessionOpen = false,
  onOpenSession,
  onStartSeparate,
  sessionEnd = null
}: CharacterCardProps): React.JSX.Element {
  const connected = agent.online
  // Online but not managed from this app (no local session, and no same-host loop
  // matched) → watch-only. A local Operate session (`running`) always wins.
  const elsewhere = liveElsewhere && !running
  // A grok character whose loop paused for re-auth gets a provider-aware "sign in"
  // affordance; other providers keep the generic needs-you attention line.
  const showSignIn = showsSignIn(needsAuth, authProvider, agent.provider, !!onSignIn) && sessionEnd?.reason !== 'needs-auth'
  const paneKind = paneEndKind(sessionEnd?.reason)
  // Basic softens the CTA to a plain "Connect" and hides the online "Open console"
  // (operating a live terminal is an Advanced action). Advanced keeps both.
  const { advanced } = useAdvancedMode()
  const accent = providerAccent(agent.provider)
  const tick = tickFor(agent)
  // Live status as a tint-pair StatusPill: offline → neutral OFFLINE, waiting on you
  // → warn NEEDS YOU, live → good LIVE. One consistent status language app-wide.
  // Pill reinforces the state in the app's existing status language: a WORKING
  // character reads WORKING (not the ambiguous LIVE), waiting → NEEDS YOU, online
  // but quiet → LIVE, offline → OFFLINE. Same 'good' tint for LIVE/WORKING so the
  // animated subtitle below — not a new colour — carries the "actively doing" cue.
  // A re-auth pause is a "needs you" state even when the office presence heuristic
  // (tickFor) hasn't caught it — surface it as the same amber NEEDS YOU.
  const needsYou = tick === 'needs-you' || needsAuth || paneKind === 'needs-auth'
  const status = characterStatus({ online: connected, needsYou, needsAuth, working, waitingFor, paneEnd: paneKind })
  const waiting = status.key === 'waiting'
  // The working activity line: a real narration if we have one, else "Working…"
  // plus elapsed-since-started — never a fabricated task. Truncated to one line by
  // the container's ellipsis.
  const elapsed = elapsedSince(workingSince)
  const workLine = (activityText && activityText.trim()) || (elapsed ? `Working… · ${elapsed}` : 'Working…')
  // subtitle when NOT working: amber attention line, else the raw status, else a
  // calm idle hint (no more speculative "working…" for a quiet online character).
  const endLines = paneKind && sessionEnd?.message
    ? sessionEnd.message.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 4)
    : []
  const endLine = endLines[0] || ''
  const subtitle = endLine
    ? endLine
    : waiting
    ? `${waitingFor} is down · continues automatically`
    : !connected
    ? 'not connected'
    : needsAuth
      ? `Sign in to ${providerAuthFor(authProvider || agent.provider || 'claude').label} to resume`
      : tick === 'needs-you'
        ? (agent.status || 'asked you a question')
        : (agent.status || 'idle')

  // Dim "idle · 4m ago" suffix: only when genuinely idle (online, not waiting-on-you,
  // not working) with the default idle label AND a known last-activity time. A light
  // 30s tick keeps the relative time fresh as it ages; it's armed ONLY while shown, so
  // resting cards don't each hold a live timer.
  const showAgo = connected && !needsYou && !working && subtitle === 'idle' && !!lastActivity
  const [, setAgoTick] = useState(0)
  useEffect(() => {
    if (!showAgo) return
    // Skip the re-render while idle/blurred (isWindowActive folds in powerMonitor
    // idle) — a resting grid of cards shouldn't each wake every 30s on a VNC box.
    const id = setInterval(() => { if (isWindowActive()) setAgoTick((t) => t + 1) }, 30000)
    return () => clearInterval(id)
  }, [showAgo])
  const idleAgo = showAgo ? sinceLabel(lastActivity) : ''

  // ACTIVITY LINE. When WORKING, an unmistakable animated indicator: three
  // typing-style dots (the shared .ad-thinking motion, auto-stilled under
  // prefers-reduced-motion) + a clear "Working…" / narration line in running green.
  // When not working, the calm status line (idle / needs-you / raw office status).
  // Offline shows only "not connected" (Basic drops it). On its own row normally; in
  // the compact density it rides in the meta row instead (one row less per card).
  const activity: React.ReactNode = working && !paneKind ? (
    <div
      title={workLine}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 7,
        fontSize: 'var(--fs-desc)',
        color: stateColor('working'),
        fontWeight: 600,
        minWidth: 0
      }}
    >
      {/* three staggered dots — the "typing"/thinking indicator (reduced-motion
          falls back to static dimmed dots, still clearly present). */}
      <span className="ad-thinking" aria-hidden="true" style={{ flex: 'none', color: stateColor('working') }}>
        <i /><i /><i />
      </span>
      <span style={{ minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
        {workLine}
      </span>
      {/* screen-reader-only truth (the dots are aria-hidden). */}
      <span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
        working
      </span>
    </div>
  ) : (
    // "idle" beside an "Idle" pill only repeats it: an idle card shows when it was
    // last active, or nothing at all.
    (connected || advanced || waiting || !!paneKind) && !(subtitle === 'idle' && !idleAgo) && (
      <div
        title={paneKind && sessionEnd?.message ? sessionEnd.message : waiting ? waitingDetail : subtitle === 'idle' && idleAgo ? `Last active ${idleAgo}` : undefined}
        style={{
          fontSize: 'var(--fs-desc)',
          // Waiting-on-you → amber; online-but-quiet → calm grey (idle); offline
          // → dim. A quiet online character no longer borrows the working green.
          // A pane that just ended names the reason, even when the character is offline.
          color: paneKind === 'needs-auth'
            ? stateColor('needs-auth')
            : paneKind === 'error'
            ? stateColor('crashed')
            : waiting
            ? stateColor('provider-wait')
            : !connected
            ? 'var(--tx-4)'
            : needsYou
              ? stateColor('needs-auth')
              : 'var(--tx-4)',
          whiteSpace: paneKind && endLines.length > 1 ? 'pre-line' : 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis'
        }}
      >
        {/* "last active" is dropped where the line shares the meta row (office.css):
            the slot there is about 48px and cut it to "last ac…". "4m ago" beside an
            Idle pill says the same. A crash shows the code and the last lines. */}
        {paneKind && endLines.length > 1
          ? endLines.join('\n')
          : subtitle === 'idle' && idleAgo
            ? <><span className="ad-cc-ago-long">last active </span>{idleAgo}</>
            : subtitle}
      </div>
    )
  )

  // A line that tells the user something the pill does not (what it is doing, what
  // it needs, what it waits for) keeps its own full-width row in the compact density
  // too. Squeezed between the provider and the pill it read "sign in t…" / "Dr…",
  // which hid the one instruction on the card. "idle" / "not connected" only repeat
  // the pill, so those stay inline (office.css).
  const keyLine = working || needsYou || waiting || !!paneKind

  return (
    <div
      onClick={onSelect}
      role="button"
      aria-pressed={selected}
      tabIndex={0}
      // Offline dims the content (office.css), never the footer's Connect button.
      className={paneKind ? 'ad-cc has-pane-end' : connected ? 'ad-cc' : 'ad-cc is-offline'}
      onKeyDown={(e) => {
        // Only keys aimed at the card itself — Enter on a footer button must
        // activate that button, not also select the card.
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect()
        }
      }}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--gap-cc)',
        padding: 'var(--pad-card)',
        borderRadius: 'var(--r-card-lg)',
        // Lifted card (top-lit gradient + composite depth) that carries the PROVIDER
        // hue on its left edge even at rest / offline, so a stopped character is a
        // recognizable colored object rather than a dim grey tile.
        // The team leader gets a faint warm wash + warm hairline (theme tokens) so the
        // main agent stands out at a glance; selection still wins the border.
        background: agent.isLeader ? 'linear-gradient(var(--leader-wash), var(--leader-wash)), var(--grad-card)' : 'var(--grad-card)',
        border: `1px solid ${selected && connected ? 'var(--bd-panel-sel)' : agent.isLeader ? 'var(--leader-bd)' : 'var(--bd-card)'}`,
        // The provider bar is drawn by .ad-cc::before (office.css) from this hue: a
        // straight bar. As an inset shadow it bent round the card's rounded corners
        // and read as a coloured bracket.
        ['--cc-accent' as string]: accent.fg,
        position: 'relative',
        boxShadow: [
          selected && connected ? 'inset 0 0 0 1px var(--accent)' : '',
          'var(--depth-card)'
        ]
          .filter(Boolean)
          .join(', '),
        cursor: 'pointer',
        minWidth: 0
      }}
    >
      {/* IDENTITY — checkbox · avatar · name · ★ Leader. Nothing else shares this
          row, so the name only truncates when it is genuinely too long. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        {selectable && (
          <input
            type="checkbox"
            checked={!!checked}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              e.stopPropagation()
              onToggleSelect?.()
            }}
            aria-label={`Select ${agent.name} for bulk actions`}
            style={{ cursor: 'pointer', margin: 0, flex: 'none' }}
          />
        )}
        {/* shared identity tile — per-character hue + provider ring (same system the
            Agents rail / Fleet table use), so every office character is a distinct
            colored object instead of the same fixed blue square. */}
        <AgentAvatar
          name={agent.name}
          idKey={agent.id}
          provider={agent.provider}
          size={22}
          disconnected={!connected}
          dim={!connected}
          // Online character → its real pixel-art face; offline → dashed monogram.
          avatarUrl={agent.avatarUrl}
          avatarColor={agent.color}
          online={connected}
          title={agent.name}
        />
        <div
          title={agent.name}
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
        </div>
        {/* After the name (flex:none) so a long name truncates but the badge never does. */}
        {agent.isLeader && <LeaderBadge />}
      </div>

      {/* META ROW — provider Chip (left, brand hue, flex:none so it never clips) ·
          model label (takes the slack, ellipsis) · StatusPill (right, flex:none).
          The two pills are pinned to opposite ends with the model between them, so
          they can never overlap regardless of card width. */}
      <div className="ad-cc-meta" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, rowGap: 5, minWidth: 0 }}>
        {agent.provider && (() => {
          // WHICH DRIVER: show the EXACT provider id + its run mode (e.g.
          // "grok-acp · ACP loop" vs "grok-tui · TUI") so the real engine behind a
          // character is visible at a glance — the family badge alone said "Grok"
          // for both, hiding whether the persistent ACP loop or the interactive TUI
          // is actually running. A bare family id (no variant suffix) keeps the plain
          // brand label. Stays one compact, provider-tinted pill.
          const mode = runModeLabel(agent.provider)
          const exact = agent.provider.toLowerCase()
          return (
            <Chip
              variant="provider"
              provider={agent.provider}
              title={mode ? `Driver: ${exact} · ${mode}` : `Provider: ${providerLabel(agent.provider)}`}
              style={{ flex: '0 0 auto', maxWidth: '100%' }}
            >
              {mode ? exact : providerLabel(agent.provider)}
              {mode && <span style={{ opacity: 0.7, fontWeight: 500 }}> · {mode}</span>}
            </Chip>
          )
        })()}
        {modelLabel && (
          <span
            title={`Model: ${modelLabel}`}
            style={{
              flex: '1 1 auto',
              minWidth: 0,
              fontSize: 'var(--fs-tiny)',
              color: 'var(--tx-5)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis'
            }}
          >
            {modelLabel}
          </span>
        )}
        {activity && <div className={`ad-cc-act-inline${keyLine ? ' is-key' : ''}${subtitle === 'idle' && idleAgo ? ' is-ago' : ''}`}>{activity}</div>}
        <StatusPill
          variant={status.variant}
          label={status.label}
          size="sm"
          // Breathe ONLY while actively WORKING — an idle/online character shows a
          // solid, STATIC dot (no perpetual "loading" animation on a resting card).
          live={working}
          style={{ marginLeft: 'auto', flex: '0 0 auto' }}
        />
      </div>

      {/* ACTIVITY LINE. When WORKING, an unmistakable animated indicator: three
          typing-style dots (the shared .ad-thinking motion, auto-stilled under
          prefers-reduced-motion) + a clear "Working…" / narration line in running
          green — visually distinct from the calm grey idle line, and never just a
          recolor. When not working, the calm status line (idle / needs-you / raw
          office status). Offline shows only "not connected" (Basic drops it). */}
      {activity && <div className={`ad-cc-act-row${keyLine ? ' is-key' : ''}`} style={{ minWidth: 0 }}>{activity}</div>}

      {/* GROK SIGN-IN hint (item 2) — a provider-aware 🔑 affordance for a grok
          character whose loop paused for re-auth. Opens the interactive sign-in
          action (device-code login / XAI_API_KEY). Non-grok providers keep the
          generic NEEDS YOU line above. */}
      {showSignIn && onSignIn && <SignInButton name={agent.name} onSignIn={onSignIn} />}

      {/* LATEST EVENT (item 6) — this character's most-recent office event as a hard-
          truncated, dim one-liner. Reuses the Events-panel feed. Shown ONLY while the
          agent is actively WORKING (0.3.80): when idle it was stale noise competing
          with the calm "idle · Nm ago" line, so it's hidden unless work is live. */}
      {working && latestEvent && latestEvent.trim() && (
        <div
          className="ad-compact-hide"
          title={latestEvent}
          style={{
            fontSize: 'var(--fs-tiny)', color: 'var(--tx-ghost)', fontFamily: 'var(--font-mono)',
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0
          }}
        >
          {latestEvent}
        </div>
      )}

      {/* FOOTER — the actions, in one row under a hairline: the main action on the
          left (Connect / Operate, Stop + Restart + Console when this app
          runs it, Watch when it runs elsewhere), pin + ⋯ on the right.
          marginTop:auto pins it to the bottom so footers line up across a row. */}
      <div
        className="ad-cc-foot"
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 6,
          marginTop: 'auto',
          paddingTop: 'var(--pad-cc-foot)',
          borderTop: '1px solid var(--bd-2)',
          minWidth: 0
        }}
      >
        {sessionEnd && paneKind && (
          <SessionEndBar
            end={sessionEnd}
            provider={agent.provider}
            onSignIn={onSignIn}
            onRestart={onRestart}
            compact
          />
        )}
        <CharacterPrimaryAction
          name={agent.name}
          connected={connected}
          running={!!running}
          elsewhere={elsewhere}
          busy={busy}
          advanced={advanced}
          onOperate={onOperate}
          onStop={onStop}
          onRestart={onRestart}
          onWatch={onSelect}
          ownSession={agent.ownSession}
          cloud={!!agent.cloud}
          sessionOpen={sessionOpen}
          onOpenSession={onOpenSession}
          activity={loopActivity}
          failed={failed}
          stuck={stuck}
          statusText={agent.status}
          stopping={stopping}
        />
        <div style={{ display: 'flex', alignItems: 'center', marginLeft: 'auto', flex: 'none' }}>
          {/* PIN — a per-viewer favourite: filled accent when pinned (lifts the card
              to the top of the grid), outline when not. */}
          {onTogglePin && (
            // A toggle: a fixed name + aria-pressed carries the state (the tooltip
            // says what a click does now).
            <IconButton
              label={`Pin ${agent.name} to the top`}
              title={pinned ? `Unpin ${agent.name}` : `Pin ${agent.name} to the top`}
              icon={pinned ? 'star-fill' : 'star'}
              size={ACTION_ICON_SIZE}
              iconSize={ACTION_GLYPH_SIZE}
              className="ad-iconbtn"
              iconColor={pinned ? 'var(--accent)' : 'var(--tx-3)'}
              aria-pressed={pinned}
              style={{ background: 'transparent', borderColor: 'transparent' }}
              onClick={(e) => {
                e.stopPropagation()
                onTogglePin()
              }}
            />
          )}
          <CharacterMoreMenu
            agent={agent}
            pinned={pinned}
            onTogglePin={onTogglePin}
            onSettings={onSettings}
            onOpenEvents={onOpenEvents}
            onOpenFolder={onOpenFolder}
            onDiskUsage={onDiskUsage}
            onResolveDir={onResolveDir}
            onMakeLeader={onMakeLeader}
            onRemoveLeader={onRemoveLeader}
            onStartSeparate={onStartSeparate}
            onRename={onRename}
            onDelete={onDelete}
            closeToken={menuCloseToken({ running, busy, stopping, failed, stuck })}
          />
        </div>
      </div>
    </div>
  )
}

/** Memoised: a poll that changes one character re-renders only that card. Callback
 *  props are proxied to the latest closure (lib/stableMemo), so OfficeView's inline
 *  handlers stay current. Relies on officeService keeping unchanged OfficeAgent
 *  objects identical across polls. */
export const CharacterCard = memoRow(CharacterCardView, { displayName: 'CharacterCard' })

export default CharacterCard
