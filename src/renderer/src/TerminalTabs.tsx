import { useEffect, useRef, useState } from 'react'
import type React from 'react'
import TerminalPane from './LazyTerminalPane'
import { Icon } from '@renderer/ui'
import { TailPath } from '@renderer/components/TailPath'
import { stripAnsi } from '@renderer/lib/ansi'
import { runModeLabel } from '@renderer/lib/providers'
import { leaderFirst } from '@renderer/lib/leader'
import { LeaderBadge } from '@renderer/ui/LeaderBadge'
import type { DirectPtyLaunch } from '../../shared/ptyLaunch'
import { paneEndKind, type SessionEnd } from '../../shared/sessionEnd'
import { SessionEndBar } from './components/office/SessionEndBar'
import { stopButtonState, tabShowsStop, tabStopWhenMissing } from './components/office/agentControls'

/**
 * One open pane in the office view. Three kinds:
 *  - `pty`: an interactive terminal running a provider CLI (Connect & operate).
 *           `cwd`/`command` drive TerminalPane; unmounting it SIGKILLs the PTY.
 *  - `log`: a READ-ONLY live log view of a tracked AgentManager loop (Spawn office).
 *           `path` is the workspace path = key into the `agent:log` stream buffer.
 *           Closing it is view-only — the loop keeps running in the background.
 *  - `session`: the user's OWN agent session (a character it runs), read-only, drawn
 *           by `renderSession`. No process of ours is behind it: never a TerminalPane.
 */
export interface OpenTerm {
  id: string
  kind: 'pty' | 'log' | 'session'
  /** Session tabs of a character set up to be run by the user's own session (the tab
   *  goes when that changes); a pty carrying such a session on. */
  ownSession?: boolean
  name: string
  agentId: string
  /** Provider label for the status badge (pty uses `command`, log uses `provider`). */
  provider?: string
  // pty + session (the folder):
  cwd?: string
  // pty-only:
  mcpUrl?: string
  command?: string
  /** Direct Node argv for an ACP loop. Absent for a provider TUI (shell command). */
  launch?: DirectPtyLaunch
  /** A loop that was stopped so this pane could take the folder. Set only when one was running. */
  previousLoop?: { path: string; provider?: string }
  // log-only:
  path?: string
}

interface TerminalTabsProps {
  terms: OpenTerm[]
  activeId: string
  endedIds: Set<string>
  /** Agent ids currently online in the office — drives the per-tab live badge. */
  onlineAgentIds: Set<string>
  /** Agent ids of team leaders — their tab sorts first and carries the ★ Leader badge. */
  leaderAgentIds?: Set<string>
  /** Read the current log buffer for a tracked loop (keyed by workspace path). */
  getLog: (path: string) => string
  /** Subscribe to log-stream ticks; returns an unsubscribe. Shared, no re-subscribe. */
  subscribeLog: (cb: () => void) => () => void
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onExit: (id: string, end?: SessionEnd) => void
  /** Why each ended pane stopped (exit code + last lines). */
  exitById?: Readonly<Record<string, SessionEnd>>
  /** Open grok sign-in for the character whose pane said it needs a login. */
  onGrokSignIn?: (agentId: string) => void
  /** Restart the character whose pane ended (lock, crash, or after installing Node). */
  onRestart?: (agentId: string) => void
  /** Draws the active `session` tab. Only called for it, so a background session tab
   *  reads nothing. */
  renderSession?: (t: OpenTerm) => React.ReactNode
  /** The character's existing session was detected (a session tab then says so). */
  sessionExists?: (t: OpenTerm) => boolean
  /** A line to show above a terminal (e.g. its conversation is open twice). */
  noteFor?: (t: OpenTerm) => string | null
  /** Shown in place of a pane when no tab is active (`activeId` = ''): the selected
   *  character has none. Every terminal stays mounted behind it. */
  overlay?: React.ReactNode
  /** Stop the agent behind this tab (the loop, or the Operate session). */
  onStopAgent?: (t: OpenTerm) => void | Promise<unknown>
  /** The character this tab belongs to, when the view can see one. Absent means
   *  every tab is treated as having its agent (older callers). A miss makes Stop
   *  close the tab; a log-only miss is labeled Close. */
  agentFor?: (t: OpenTerm) => unknown
  /** Agent ids whose stop is in flight. The tab button stays on "Stopping…". */
  stoppingIds?: ReadonlySet<string>
}

// These panes render inside the redesign OfficeView, OUTSIDE the .legacy-app
// container — so the legacy bare `button` base rule (now scoped in styles.css) no
// longer reaches them. Style the status-line close buttons inline with the same
// look the base rule gave them so they stay self-contained (danger adds red text).
const closeBtnStyle: React.CSSProperties = {
  background: 'var(--bg3)', color: 'var(--fg)', border: '1px solid var(--border)',
  borderRadius: 6, padding: '7px 13px', cursor: 'pointer', fontSize: 13
}

/**
 * Read-only live log pane for a tracked loop. Self-subscribes to the shared log
 * stream and re-renders only itself (so many panes can coexist cheaply), reading
 * the latest buffer via getText() on each render and sticky-scrolling to the tail.
 *
 * Auto-scroll is CONTROLLED by the header toggle (`autoScroll`, the user's master
 * choice) merged with a transient at-bottom position: the tail is only followed
 * while `autoScroll && atBottom`. Scrolling up pauses the follow (atBottom→false)
 * and scrolling back resumes it; the pane reports its at-bottom state up via
 * `onAtBottom` so the header checkbox mirrors the live follow state. `jumpTick`
 * increments to command the active pane to snap to the bottom (toggle-on / resume).
 */
function LogPane({
  getText, subscribe, active, autoScroll, jumpTick, onAtBottom
}: {
  getText: () => string
  subscribe: (cb: () => void) => () => void
  active: boolean
  autoScroll: boolean
  jumpTick: number
  onAtBottom: (atBottom: boolean) => void
}): JSX.Element {
  const [, force] = useState(0)
  const ref = useRef<HTMLPreElement>(null)
  // Transient "parked at/near the bottom" state. Seeded true so a fresh pane starts
  // pinned to the newest output. Only reported up (and re-render triggered) when it
  // actually flips, so a streaming loop doesn't spam the parent on every scroll tick.
  const atBottomRef = useRef(true)
  const report = (v: boolean): void => {
    if (atBottomRef.current !== v) {
      atBottomRef.current = v
      onAtBottom(v)
    }
  }
  const scrollToBottom = (): void => {
    const el = ref.current
    if (el) el.scrollTop = el.scrollHeight
  }
  useEffect(() => subscribe(() => force((t) => t + 1)), [subscribe])
  // Strip ANSI/terminal escapes: this is a plain <pre>, not an xterm terminal, so a
  // raw loop's colour codes (\x1b[90m…) would otherwise render as literal text and
  // their ESC byte as a □ box (the "squares in the loop rendering" bug).
  const text = stripAnsi(getText())
  // Follow the tail on new output only while the user has auto-scroll ON *and* is
  // parked at the bottom — so OFF (or scrolled-up) leaves the reader's position alone.
  useEffect(() => {
    if (autoScroll && atBottomRef.current) scrollToBottom()
  }, [text, autoScroll])
  // Explicit toggle-on / resume from the header: snap the ACTIVE pane to the bottom
  // and mark it parked (so the checkbox reads as following). Also fires on first mount
  // (jumpTick starts at its parent value) so a freshly-opened active pane pins to tail.
  useEffect(() => {
    if (active) {
      scrollToBottom()
      report(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpTick])
  const onScroll = (): void => {
    const el = ref.current
    if (el) report(el.scrollHeight - el.scrollTop - el.clientHeight < 40)
  }
  return (
    <pre
      ref={ref}
      onScroll={onScroll}
      style={{
        margin: 0, height: '100%', overflow: 'auto', padding: '10px 14px',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12,
        lineHeight: 1.5, color: 'var(--tx-1)', background: 'var(--surface-stage)', whiteSpace: 'pre-wrap', wordBreak: 'break-word'
      }}
    >{text || 'Waiting for the loop to produce output…'}</pre>
  )
}

/**
 * A tab set that hosts N office panes (one per operated/spawned character).
 *
 * CRITICAL keep-alive rule (pty panes only): a mounted TerminalPane === a live
 * PTY, and unmounting one SIGKILLs its PTY. So EVERY open pty pane stays mounted;
 * only the active one is visible (display:block). Log panes are read-only views of
 * a background loop and have no such lifecycle — keeping them mounted is harmless.
 */
// Persisted master choice for the loop log's auto-scroll toggle (default ON). Wrapped
// in try/catch so a locked-down / private-window localStorage can't break the view.
const AUTOSCROLL_KEY = 'autodev.office.loopAutoScroll'
function loadAutoScroll(): boolean {
  try { return localStorage.getItem(AUTOSCROLL_KEY) !== '0' } catch { return true }
}
function saveAutoScroll(on: boolean): void {
  try { localStorage.setItem(AUTOSCROLL_KEY, on ? '1' : '0') } catch { /* ignore */ }
}

/**
 * Labeled Stop on a bottom-panel tab. The pending label is set in the click
 * handler, and the real stop runs on the next turn, so "Stopping…" paints
 * before a fast handler clears it. It stays until that call settles.
 */
function TabStopButton({ name, pending, verb, onStop }: { name: string; pending: boolean; verb?: 'Stop' | 'Close'; onStop: () => void | Promise<unknown> }): React.JSX.Element {
  const [hold, setHold] = useState(false)
  const stopping = pending || hold
  const ui = stopButtonState({ pending: stopping, verb })
  const action = ui.label.replace(/…$/, '')
  return (
    <button
      type="button"
      disabled={ui.disabled}
      aria-busy={stopping || undefined}
      aria-label={`${action} ${name}`}
      title={`${action} ${name}`}
      onClick={(e) => {
        e.stopPropagation()
        e.preventDefault()
        if (stopping) return
        setHold(true)
        window.setTimeout(() => {
          try {
            const ret = onStop()
            if (ret && typeof (ret as Promise<unknown>).then === 'function') {
              void (ret as Promise<unknown>).catch((err) => console.error(err)).finally(() => setHold(false))
              return
            }
          } catch { /* the hold drops below */ }
          setHold(false)
        }, 0)
      }}
      style={{
        marginLeft: 2, padding: '1px 6px', lineHeight: 1.3, background: 'var(--bg3)',
        border: '1px solid var(--border)', borderRadius: 4, color: 'var(--fg)',
        cursor: stopping ? 'default' : 'pointer', fontSize: 11, fontWeight: 600
      }}
    >{ui.label}</button>
  )
}

export default function TerminalTabs({
  terms, activeId, endedIds, onlineAgentIds, leaderAgentIds, getLog, subscribeLog, onSelect, onClose, onExit, exitById, onGrokSignIn, onRestart, renderSession, sessionExists, noteFor, overlay, onStopAgent, agentFor, stoppingIds
}: TerminalTabsProps): JSX.Element {
  const active = terms.find((t) => t.id === activeId)
  const endedInfo = active ? exitById?.[active.id] : undefined
  const authEnd = endedInfo?.reason === 'needs-auth'
  const endedLabel = endedInfo?.summary
    || (endedInfo
      ? `exit ${endedInfo.exitCode ?? '?'} — ${(endedInfo.detail || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('session ended —')).pop() || 'no output'}`
      : 'session ended — reopen')
  // The pane and the badge tooltip keep the full reason. The badge itself stays one line.
  const endedBadge = endedLabel.length > 88 ? `${endedLabel.slice(0, 88)}…` : endedLabel
  // Keep the active tab visible in a strip with more tabs than fit.
  const stripRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    stripRef.current?.querySelector('[data-active-tab]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeId, terms.length])

  // Loop log auto-scroll: `autoScroll` is the user's persisted master switch; the
  // per-pane at-bottom position is transient. The header checkbox reflects the LIVE
  // follow state (master ON *and* parked at bottom), so scrolling up visibly pauses it.
  const [autoScroll, setAutoScroll] = useState<boolean>(loadAutoScroll)
  const [atBottomByPane, setAtBottomByPane] = useState<Record<string, boolean>>({})
  const [jumpTick, setJumpTick] = useState(0)
  const activeAtBottom = active ? (atBottomByPane[active.id] ?? true) : true
  const following = autoScroll && activeAtBottom
  const setAtBottom = (id: string, v: boolean): void =>
    setAtBottomByPane((m) => (m[id] === v ? m : { ...m, [id]: v }))
  const toggleAutoScroll = (): void => {
    if (following) {
      // Pause: keep the reader's scroll position exactly where it is.
      setAutoScroll(false); saveAutoScroll(false)
    } else {
      // Turn on / resume: re-enable the master switch and snap the active pane to tail.
      setAutoScroll(true); saveAutoScroll(true)
      setJumpTick((t) => t + 1)
    }
  }

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      {/* Tab strip */}
      <div ref={stripRef} style={{ display: 'flex', overflowX: 'auto', borderBottom: '1px solid var(--border)', background: 'var(--surface-stage)' }}>
        {/* Leader's tab first; the panes below keep their own (mount) order so a
            leader change never moves a live PTY's DOM node. */}
        {leaderFirst(terms, (t) => !!leaderAgentIds?.has(t.agentId)).map((t) => {
          const isActive = t.id === activeId
          const ended = t.kind === 'pty' && endedIds.has(t.id)
          const own = t.kind === 'session'
          const online = onlineAgentIds.has(t.agentId)
          const failed = paneEndKind(exitById?.[t.id]?.reason) === 'error'
          const showStop = tabShowsStop(t.kind, { ended, failed, online })
          const shortName = t.name.split(' · ')[0]
          // No agentFor (older callers) keeps the previous Stop. When the view
          // looks the character up and misses, Stop closes the tab. A log tab
          // only hides the view, so that button reads Close; a pty still ends
          // the session, so it stays Stop.
          const found = agentFor ? !!agentFor(t) : true
          const stopChoice = tabStopWhenMissing(t.kind, found)
          const stopTab = (): void | Promise<unknown> => {
            if (stopChoice.closeTab) return onClose(t.id)
            return onStopAgent ? onStopAgent(t) : onClose(t.id)
          }
          const dot = ended ? '■' : online ? '●' : own ? '○' : '◐'
          const dotColor = ended ? 'var(--st-error-bright)' : online ? 'var(--st-running)' : own ? 'var(--muted)' : 'var(--st-needsyou)'
          return (
            <div
              key={t.id}
              data-active-tab={isActive ? '' : undefined}
              onClick={() => onSelect(t.id)}
              title={t.name}
              style={{
                display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px', cursor: 'pointer',
                borderRight: '1px solid var(--border)', whiteSpace: 'nowrap',
                background: isActive ? 'var(--surface-chrome)' : 'transparent',
                borderBottom: isActive ? '2px solid var(--accent)' : '2px solid transparent'
              }}
            >
              <span style={{ color: dotColor, fontSize: 10 }} title={own ? (online ? 'online' : 'not connected') : ended ? 'ended' : online ? 'online (MCP)' : 'connecting…'}>{dot}</span>
              {t.kind === 'log' && <span title="Tracked loop — read-only log" style={{ fontSize: 10 }}>▸</span>}
              <span style={{ fontSize: 12, fontWeight: isActive ? 600 : 400 }}>{shortName}</span>
              {own && <span className="badge" style={{ padding: '0 7px', background: 'var(--accent-tint)', color: 'var(--accent-ink)' }} >{sessionExists?.(t) ? 'existing session' : 'read-only'}</span>}
              {leaderAgentIds?.has(t.agentId) && <LeaderBadge />}
              {showStop && (
                <TabStopButton name={shortName} pending={!!stoppingIds?.has(t.agentId)} verb={stopChoice.verb} onStop={stopTab} />
              )}
              <button
                title={own
                  ? 'Close this view (nothing is stopped)'
                  : t.kind === 'log'
                  ? 'Close this log view (the loop keeps running — stop it from the office header)'
                  : 'Close this terminal (ends the session — character goes offline)'}
                aria-label={`Close ${t.name}`}
                onClick={(e) => { e.stopPropagation(); onClose(t.id) }}
                style={{ marginLeft: 2, padding: '0 4px', lineHeight: 1, background: 'transparent', border: 'none', color: 'var(--muted)', cursor: 'pointer', fontSize: 13 }}
              >×</button>
            </div>
          )
        })}
      </div>

      {/* Active-tab status line (a session tab draws its own) */}
      {active && active.kind !== 'session' && (
        <div style={{ padding: '8px 14px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {active.kind === 'log'
            ? <span className="badge" style={{ background: 'var(--accent-tint)', color: 'var(--accent-ink)' }}>▸ loop · read-only</span>
            : endedIds.has(active.id)
              ? <span className="badge" title={endedInfo?.detail || endedInfo?.message || endedLabel} style={{ background: authEnd ? 'var(--st-needsyou-soft)' : 'var(--st-error-wash)', color: authEnd ? 'var(--st-needsyou-ink)' : 'var(--st-error-bright)' }}>■ {endedBadge}</span>
              : onlineAgentIds.has(active.agentId)
                ? <span className="badge" style={{ background: 'var(--st-running-soft)', color: 'var(--st-running)' }}>● operating (MCP)</span>
                : <span className="badge" style={{ background: 'var(--st-needsyou-soft)', color: 'var(--st-needsyou-ink)' }}>◐ connecting…</span>}
          {active.kind === 'pty' && endedIds.has(active.id) && endedInfo && (endedInfo.actions?.length ?? 0) > 0 && (
            <SessionEndBar
              end={endedInfo}
              provider={active.provider}
              onSignIn={onGrokSignIn ? () => onGrokSignIn(active.agentId) : undefined}
              onRestart={onRestart ? () => onRestart(active.agentId) : undefined}
            />
          )}
          {active.kind === 'pty' && endedIds.has(active.id) && endedInfo?.message && (
            <span title={endedInfo.message} style={{ fontSize: 12, color: authEnd ? 'var(--st-needsyou-ink)' : 'var(--st-error-bright)', maxWidth: 480, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {endedInfo.message.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 3).join(' · ')}
            </span>
          )}
          <div style={{ fontSize: 12, fontWeight: 600 }}>{active.name}</div>
          {/* WHICH DRIVER: the exact provider id + run mode (e.g. "grok-acp · ACP
              loop") so a glance at the pane tells you which engine is running — not
              the raw launch command (long/opaque), which moves to the tooltip. */}
          <span className="badge" title={active.command ? `Driver command: ${active.command}` : 'Provider'}>
            {(() => {
              const p = (active.provider || '').toLowerCase()
              const mode = runModeLabel(p)
              if (p) return mode ? `${p} · ${mode}` : p
              return active.kind === 'log' ? 'loop' : (active.command || 'session')
            })()}
          </span>
          <div style={{ flex: 1 }} />
          {active.kind === 'log' && (
            <label
              title={following
                ? 'Auto-scroll is on — new output sticks to the bottom. Uncheck (or scroll up) to read earlier lines.'
                : 'Auto-scroll is off — new output won’t move the view. Check it to follow the newest lines.'}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginRight: 4, fontSize: 12, color: 'var(--muted)', cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap' }}
            >
              <input
                type="checkbox"
                checked={following}
                onChange={toggleAutoScroll}
                aria-label="Auto-scroll the loop output to the newest lines"
                style={{ cursor: 'pointer', margin: 0 }}
              />
              Auto-scroll
            </label>
          )}
          {active.kind === 'log'
            ? <button style={{ ...closeBtnStyle, display: 'inline-flex', alignItems: 'center', gap: 5 }} title="Close this log view — the loop keeps running (use Stop office to stop it)" onClick={() => onClose(active.id)}><Icon name="close" size={10} /> Close view</button>
            : <button style={{ ...closeBtnStyle, display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--red)' }} title="End this session — the character goes offline" onClick={() => onClose(active.id)}><Icon name="stop" size={9} /> Close</button>}
          {/* One tail-truncated line (full value in the tooltip): a deep workspace
              path used to wrap over 3 lines and eat the log pane at ~1024px. */}
          <TailPath
            path={active.kind === 'log' ? active.path ?? '' : `${active.cwd ?? ''}${active.mcpUrl ? '  →  ' + active.mcpUrl : ''}`}
            style={{ flexBasis: '100%', fontSize: 10, color: 'var(--muted)' }}
          />
        </div>
      )}

      {(() => {
        const note = active && active.kind === 'pty' ? noteFor?.(active) : null
        return note ? (
          <div role="status" style={{ padding: '7px 14px', borderBottom: '1px solid var(--border)', background: 'var(--st-needsyou-soft)', color: 'var(--st-needsyou-ink)', fontSize: 12, lineHeight: 1.45 }}>{note}</div>
        ) : null
      })()}

      {/* Panes: pty panes ALL kept mounted (keep-alive rule); log panes are read-only. */}
      <div style={{ position: 'relative', flex: 1, minHeight: 0, background: 'var(--surface-stage)' }}>
        {!active && overlay && <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', background: 'var(--bg-0)' }}>{overlay}</div>}
        {active?.kind === 'session' && <div key={active.id} style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column' }}>{renderSession?.(active)}</div>}
        {terms.filter((t) => t.kind !== 'session').map((t) => (
          <div key={t.id} style={{ position: 'absolute', inset: 0, display: t.id === activeId ? 'block' : 'none' }}>
            {t.kind === 'log'
              ? <LogPane
                  getText={() => getLog(t.path || '')}
                  subscribe={subscribeLog}
                  active={t.id === activeId}
                  autoScroll={autoScroll}
                  jumpTick={jumpTick}
                  onAtBottom={(v) => setAtBottom(t.id, v)}
                />
              : <TerminalPane id={t.id} cwd={t.cwd || ''} command={t.command || ''} launch={t.launch} keepShell={false} onExit={(end) => onExit(t.id, end)} />}
          </div>
        ))}
      </div>
    </div>
  )
}
