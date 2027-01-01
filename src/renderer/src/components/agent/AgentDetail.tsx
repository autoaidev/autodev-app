import React from 'react'
import { memoRow } from '@renderer/lib/stableMemo'
import { SegmentedTabs, Button, IconButton, StatusPill, StatusDot, Icon, AgentAvatar, ProviderChip } from '@renderer/ui'
import {
  AgentState,
  agentIdHash,
  agentStatus,
  stateLabelForAgent,
  attentionTitle,
  attentionSummary,
  agentHeadline,
  dotStatus
} from '@renderer/services/model'
import { useOfficeConnection, deriveOfficeLinkStatus } from '@renderer/services/officeService'
import { officeLinkWording } from '@renderer/services/officeLinkWording'
import { useAppActions } from '@renderer/services/appActions'
import { useAgentLastOutput, actions as agentActions } from '@renderer/services/agentStore'
import { runsElsewhere, RUNS_ELSEWHERE_NOTE, UNSEEN_LOOP_LOCK_NOTE } from '@renderer/services/model'
import { useAdvancedMode } from '@renderer/services/advancedMode'
import { AgentLifecycleControls } from './AgentLifecycleControls'
import { ReauthHint } from './ReauthHint'
import { ActivityStream } from './ActivityStream'
import { ChatTab } from './ChatTab'
import { TerminalTab } from './TerminalTab'
import { AttachButton, AttachChips } from './AttachControl'
import { useAttachments, withAttachmentRefs } from './useAttachments'
import { DiskUsageInline } from '@renderer/components/DiskUsageButton'
import { RemoteRunModal } from '@renderer/modals/RemoteRunModal'
import { useRemoteRun } from '@renderer/services/remoteRuns'
import { useCloudAgentsAccount } from '@renderer/services/cloudAgentsAccount'
import { remoteRunGate } from '../../../../shared/cloudAgentsAccount'
import { useSkin } from '@renderer/services/skin'
import { chatRoute } from '@renderer/components/office/localMatch'

/**
 * AgentDetail — the center column of the Agent-detail screen (2a). One surface
 * for live work: a header (name + state pill + path chip + Stop/Restart/Open), a
 * sub-tab bar (Activity | Chat | Terminal) with a Follow toggle + Raw-log link,
 * and — on the Activity tab — the parsed ActivityStream plus a Composer that
 * appends a task to the agent's TODO.md.
 *
 * Chat and Terminal are rendered by sibling components (2f) via the shared
 * interface contract; they stay mounted (display toggle) so a live PTY inside
 * TerminalTab is never SIGKILLed by an unmount when switching tabs.
 */

export type DetailTab = 'activity' | 'chat' | 'terminal'

function FollowToggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }): React.JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      style={{ display: 'flex', alignItems: 'center', gap: 7, background: 'transparent', border: 'none', cursor: 'pointer', padding: 0 }}
    >
      <span style={{ fontSize: 'var(--fs-desc)', color: on ? 'var(--tx-2)' : 'var(--tx-4)' }}>Follow</span>
      <span
        style={{
          position: 'relative',
          width: 26,
          height: 15,
          borderRadius: 'var(--r-pill)',
          background: on ? 'var(--accent)' : 'var(--bg-input)',
          border: `1px solid ${on ? 'var(--accent)' : 'var(--bd-1)'}`,
          transition: 'background var(--dur) var(--ease)'
        }}
      >
        <span
          style={{
            position: 'absolute',
            top: 1,
            left: on ? 12 : 1,
            width: 11,
            height: 11,
            borderRadius: '50%',
            background: 'var(--bg-detail)',
            transition: 'left var(--dur) var(--ease)'
          }}
        />
      </span>
    </button>
  )
}

function PathChip({ agent, onOpen }: { agent: AgentState; onOpen: () => void }): React.JSX.Element {
  const parts = agent.path.replace(/\/+$/, '').split('/').filter(Boolean)
  const base = parts[parts.length - 1] || agent.path
  const dir = parts.slice(0, -1).join('/')
  return (
    <button
      type="button"
      onClick={onOpen}
      title={agent.path}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        maxWidth: 392,
        padding: '3px 8px',
        borderRadius: 'var(--r-chip)',
        background: 'var(--bg-input)',
        border: '1px solid var(--bd-1)',
        cursor: 'pointer'
      }}
    >
      <Icon name="folder" size={12} color="var(--tx-dim)" />
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-tiny)', color: 'var(--tx-dim)', direction: 'rtl', textAlign: 'left' }}>
        {dir}/
      </span>
      <span style={{ flex: 'none', fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-tiny)', color: 'var(--tx-1)' }}>{base}</span>
      <Icon name="external" size={11} color="var(--accent)" />
    </button>
  )
}

function HeaderStatusPill({ agent }: { agent: AgentState }): React.JSX.Element {
  // The beautifui.dev tint-pair StatusPill (shared kit). An attention state gets its
  // demanding label ("INTERRUPTED" / "NEEDS AUTH"), never the calm "STOPPED" a
  // retrying/interrupted run used to show — so the header can't read complete while
  // the agent needs you (R4). Variant comes from the shared agentStatus map.
  const attn = attentionTitle(agent)
  const { variant, label } = agentStatus(agent)
  return <StatusPill variant={variant} label={attn ?? label} live={agent.activity === 'working'} />
}

export interface AgentDetailProps {
  agent: AgentState
  /**
   * workspace paths of every agent currently in the live fleet. Used only to prune
   * the keep-alive terminal hosts: an entry whose agent has left the fleet is dropped
   * so a NEW agent that later reuses the same workspace path gets a fresh terminal
   * host instead of colliding with the departed agent's stale `agent-term:<path>` PTY.
   * When omitted (or empty) NOTHING is pruned — a transient empty poll must never tear
   * down a live PTY.
   */
  livePaths?: string[]
  /**
   * The reconciled "done / total" from useAgentTasks — the SAME value the Inspector
   * TODO.md panel shows, so the two counters can never disagree (R8). Falls back to
   * `agent.tasks` when not provided (standalone use).
   */
  taskCount?: { done: number; total: number }
  tab: DetailTab
  onTabChange: (t: DetailTab) => void
  onStart: () => void | string | Promise<void | string>
  onStop: () => void
  onRestart: () => void | string | Promise<void | string>
  onOpenFolder: () => void
  onAddTask: (text: string) => void
  onMenu: (e: React.MouseEvent, agent: AgentState) => void
  /** Modern skin: whether the right-hand workspace panel (the Inspector) is open,
   *  and the header button that toggles it. Unused by Classic. */
  panelOpen?: boolean
  onTogglePanel?: () => void
  /** Bump to open the "Run remotely" dialog from outside (the Modern ··· menu). */
  remoteRunRequest?: number
  /**
   * The office character this folder was opened as (Office → "Open agent"). Both
   * composers then act only if the folder really is that character: the chat sends
   * to it or to nobody, and the task box is disabled when the folder is known to be
   * another character's.
   */
  openedAs?: { officeSlug?: string; agentId: string; name?: string }
}

function AgentDetailView({
  agent,
  livePaths,
  taskCount,
  tab,
  onTabChange,
  onStart,
  onStop,
  onRestart,
  onOpenFolder,
  onAddTask,
  onMenu,
  panelOpen,
  onTogglePanel,
  remoteRunRequest = 0,
  openedAs
}: AgentDetailProps): React.JSX.Element {
  const modern = useSkin().skin === 'modern'
  // Served outside the fleet list (an output-only change doesn't re-render the fleet).
  const lastOutput = useAgentLastOutput(agent.path)
  const { navigate } = useAppActions()
  // Advanced gates the Raw-log toggle, the Terminal sub-tab and the id-hash chip.
  // Activity / Chat / Follow / Start / Stop / Restart stay in Basic.
  const { advanced } = useAdvancedMode()
  const [follow, setFollow] = React.useState(true)
  // "Run remotely on a cloud VM" (AUT-54): the run outlives the modal (services/remoteRuns).
  const [remoteOpen, setRemoteOpen] = React.useState(false)
  const remoteRun = useRemoteRun(agent.path)
  const remoteGate = remoteRunGate(useCloudAgentsAccount().view)
  const remoteLive = remoteRun?.phase === 'running' || remoteRun?.phase === 'succeeded'
  const remoteBlocked = remoteGate.blocked && !remoteLive
  React.useEffect(() => { setRemoteOpen(false) }, [agent.path])
  const remoteSeen = React.useRef(remoteRunRequest)
  React.useEffect(() => {
    if (remoteRunRequest === remoteSeen.current) return
    remoteSeen.current = remoteRunRequest
    // A disabled "Run remotely" stays in the menu; don't open the form for it.
    if (remoteBlocked) return
    setRemoteOpen(true)
  }, [remoteRunRequest, remoteBlocked])
  const [raw, setRaw] = React.useState(false)
  // In Basic there is no Terminal tab; fall back to Activity so a parent-owned
  // `tab==='terminal'` (e.g. set while Advanced) can never strand the body with no
  // way to switch. The Terminal host stays mounted (display:none) for keep-alive.
  const effectiveTab: DetailTab = advanced ? tab : tab === 'terminal' ? 'activity' : tab
  const [draft, setDraft] = React.useState('')
  const composerRef = React.useRef<HTMLInputElement>(null)
  // Task-composer attachments — files/photos saved into the workspace and
  // referenced in the appended TODO.md task line so the agent can read them.
  const attach = useAttachments(agent.path)
  // A per-agent dismiss for the (non-blocking) office-disconnected notice (R7).
  const [officeNoticeDismissed, setOfficeNoticeDismissed] = React.useState<string | null>(null)

  const count = taskCount ?? { done: agent.tasks.done, total: agent.tasks.total }
  const attnSummary = attentionSummary(agent) // null unless attention (or a root-lock-busy stop)
  // The attention banner already offers Retry (or the sign-in retry) for a stopped
  // agent: a second, primary Start in the header was the same action twice.
  const bannerActs = !!attnSummary && !agent.running && agent.activity !== 'provider-wait'
  // The office has it online and no loop runs here: it runs on another computer.
  const away = runsElsewhere(agent)
  // "I've signed in — retry" looks again before it starts anything (the shared path).
  const [retrying, setRetrying] = React.useState(false)
  const [retryNote, setRetryNote] = React.useState('')
  React.useEffect(() => { setRetryNote('') }, [agent.path, agent.activity])
  const retrySignIn = async (): Promise<void> => {
    if (retrying) return
    setRetrying(true)
    try {
      const r = await agentActions.retryAfterSignIn(agent.path)
      setRetryNote(
        r === 'resumed' ? 'It is already running again. Nothing to restart.'
          : r === 'locked' ? UNSEEN_LOOP_LOCK_NOTE
            : ''
      )
    } catch (e) { setRetryNote(String((e as Error)?.message ?? e)) }
    finally { setRetrying(false) }
  }

  // Reconcile the office indicator with the ONE live session truth (R4 + R6): the
  // header, Chat, composer and Setup row all derive from deriveOfficeLinkStatus, so
  // they can never contradict (no "office connected" here while Chat says "not
  // connected"). `officeLinked` mirrors ChatTab's ref (officeAgentId||officeAgentSlug).
  const officeConn = useOfficeConnection()
  const officeLinked = !!(agent.officeAgentId || agent.officeAgentSlug)
  const officeStatus = deriveOfficeLinkStatus(officeLinked, !!agent.online, officeConn)
  // Signed out and "the sign-in ended" are different things to tell the user.
  const officeWords = officeLinkWording(officeConn)

  // "Open in Pixel Office" — deep-link the linked character straight into its office
  // chat in the web app (the pixel-office route reads ?view=chat&chat=<slug|id>). Uses
  // the same openExternal mechanism as the office "Open in browser" affordance. Shown
  // only when the agent is office-linked AND we know the office base + slug.
  const officeWebUrl = React.useMemo(() => {
    const base = officeConn.base.trim().replace(/\/+$/, '')
    const slug = agent.officeSlug
    if (!base || !slug) return ''
    const chat = agent.officeAgentSlug || agent.officeAgentId
    const q = chat ? `?view=chat&chat=${encodeURIComponent(chat)}` : ''
    return `${base}/office/${encodeURIComponent(slug)}${q}`
  }, [officeConn.base, agent.officeSlug, agent.officeAgentSlug, agent.officeAgentId])

  // AgentDetail is intentionally NOT keyed on agent.path (keying would unmount the
  // terminal host and ptyKill live shells). But that means local composer state
  // persists across a selection change — a half-typed task would otherwise carry
  // over and Enter would send it to the newly-selected agent. Clear it on switch.
  // Also reset the per-agent view toggles: without this, turning Raw log on (or
  // Follow off) for agent A leaks into agent B's Activity when you switch, because
  // AgentDetail is deliberately not re-keyed/remounted on selection change.
  React.useEffect(() => {
    setDraft('')
    setRaw(false)
    setFollow(true)
    // AgentDetail isn't re-keyed on selection change, so the attachment hook's
    // state persists — clear it too, or agent A's chips (pointing at A's
    // workspace) would carry into agent B's composer.
    attach.clear()
    attach.clearError()
  }, [agent.path])

  // Keep-alive terminal host. A mounted <TerminalPane> === a live PTY, and its
  // [id] cleanup runs ptyKill on unmount. Switching agents must NOT kill a shell
  // the user took over, so every path whose terminal was taken over keeps a
  // mounted, stable-id TerminalTab; we only toggle display. Keying each host by
  // path also isolates TerminalTab's `takenOver` per agent, so selecting a fresh
  // agent never auto-spawns a shell it never asked for.
  const [termPaths, setTermPaths] = React.useState<Set<string>>(new Set())
  const markTakenOver = React.useCallback((p: string) => {
    setTermPaths((prev) => (prev.has(p) ? prev : new Set(prev).add(p)))
  }, [])
  // Prune keep-alive hosts for agents that have left the live fleet. Without this the
  // set only grows, and if a NEW agent later reuses a departed agent's workspace path
  // the stable `agent-term:<path>` id would resolve to the stale host (and its dead
  // PTY). We ONLY drop paths that are absent from `livePaths` and are not the current
  // agent — a live agent's PTY (selected or not) is always kept. Guarded so a missing
  // or transiently-empty `livePaths` prunes nothing, never tearing down a live PTY.
  React.useEffect(() => {
    if (!livePaths || livePaths.length === 0) return
    const live = new Set(livePaths)
    live.add(agent.path)
    setTermPaths((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const p of prev) {
        if (live.has(p)) next.add(p)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [livePaths, agent.path])
  // Render a host for the current agent (so its Take-over chrome shows) plus every
  // live agent whose PTY must stay alive. Panes are never unmounted on agent-switch or
  // sub-tab-switch — only when their agent leaves the fleet (see the prune effect).
  const termHostPaths = React.useMemo(() => {
    const s = new Set(termPaths)
    s.add(agent.path)
    return Array.from(s)
  }, [termPaths, agent.path])

  // Opened as an office character, but the folder says it is another one: its
  // TODO.md is not that character's, so no task may be added from here.
  const notThatCharacter = !!openedAs && !chatRoute(agent, { officeSlug: openedAs.officeSlug, agentId: openedAs.agentId }, undefined).ok
  const submit = (): void => {
    if (notThatCharacter) return
    const t = draft.trim()
    // Allow an attachments-only submit ("review the attached file") — but never an
    // empty one with nothing typed AND nothing attached.
    if (!t && attach.items.length === 0) return
    onAddTask(withAttachmentRefs(t, attach.items))
    setDraft('')
    attach.clear()
  }

  // The Pixel Office link note under the header (shared by both skins' headers).
  const officeNote: React.ReactNode =
    officeLinked &&
      (officeStatus === 'reconnecting' ? (
        // Non-blocking (R7): the local loop keeps running while the Pixel Office
        // link is down, so this is a dim, dismissible note — not an orange error.
        // Reconnect only matters for watching/steering with teammates.
        officeNoticeDismissed === agent.path ? null : (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <StatusDot status="idle" size={5} />
            <span style={{ fontSize: 'var(--fs-tiny)', color: 'var(--tx-dim)' }}>
              {officeWords.note}
            </span>
            <button
              type="button"
              className="ad-textlink"
              onClick={() => navigate('office')}
              title={officeWords.actionHint}
              style={{ fontSize: 'var(--fs-tiny)' }}
            >
              {officeWords.action}
            </button>
            <button
              type="button"
              onClick={() => setOfficeNoticeDismissed(agent.path)}
              aria-label="Dismiss office notice"
              title="Dismiss"
              style={{ all: 'unset', cursor: 'pointer', color: 'var(--tx-ghost)', fontSize: 'var(--fs-tiny)', lineHeight: 1 }}
            >
              ✕
            </button>
          </span>
        )
      ) : !advanced ? (
        // Basic: the calm connected / linked-offline states are already shown in
        // the Inspector's Office row — don't print them twice here. (The
        // actionable reconnecting notice above always stays.) Advanced restores.
        null
      ) : officeStatus === 'connected' ? (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <StatusDot status="running" size={5} />
          <span style={{ fontSize: 'var(--fs-tiny)', color: 'var(--st-running)' }}>office connected</span>
        </span>
      ) : (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <StatusDot status="idle" size={5} />
          <span style={{ fontSize: 'var(--fs-tiny)', color: 'var(--tx-dim)' }}>office linked · offline</span>
        </span>
      ))

  return (
    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0, background: 'var(--grad-stage)' }}>
      {modern ? (
        // Modern skin: a chat-style header — who you are talking to, its state, the
        // few actions that matter, and the toggle for the workspace panel. The path
        // chip / disk usage / id live in that panel and the ··· menu instead.
        <div className="md-head">
          <AgentAvatar name={agent.name} idKey={agent.path} provider={agent.provider} size={36} ring={false} avatarUrl={agent.officeAvatarUrl} avatarColor={agent.officeColor} online={agent.online} showOffline dim={agent.online === false} title={agent.name} />
          <div className="md-head__id">
            <span className="md-head__name" title={agent.name}>{agentHeadline(agent)}</span>
            <span className="md-head__sub">
              <StatusDot status={dotStatus(agent)} live={agent.activity === 'working'} size={6} />
              {attentionTitle(agent) ?? stateLabelForAgent(agent)}
              <span aria-hidden>·</span>
              <ProviderChip provider={agent.provider} compact />
            </span>
          </div>
          <div className="md-head__actions">
            {/* One visible action — Start or Stop. Restart and Run remotely are in
                the ··· menu; a remote run in flight (or its finished PR) shows here
                so its state is never hidden. */}
            <AgentLifecycleControls
              variant="button"
              hideRestart
              hideStart={away || bannerActs}
              running={agent.running}
              name={agent.name}
              onStart={onStart}
              onStop={onStop}
              onRestart={onRestart}
            />
            {(remoteRun?.phase === 'running' || remoteRun?.phase === 'succeeded') && (
              <Button size="sm" variant="ghost" onClick={() => setRemoteOpen(true)} title="Open the remote run">
                {remoteRun.phase === 'running' ? (
                  <><StatusDot status="running" live size={7} /> Remote run…</>
                ) : (
                  <><Icon name="check" size={12} color="var(--st-done)" /> PR ready</>
                )}
              </Button>
            )}
            {officeWebUrl && (
              <IconButton
                label="Open in Pixel Office"
                icon="external"
                size={30}
                iconSize={13}
                onClick={() => void window.api.openExternal(officeWebUrl)}
                style={{ background: 'transparent', borderColor: 'transparent' }}
              />
            )}
            <IconButton
              label="More actions"
              icon="more"
              size={30}
              iconSize={14}
              onClick={(e) => onMenu(e as unknown as React.MouseEvent, agent)}
              style={{ background: 'transparent', borderColor: 'transparent' }}
            />
            {onTogglePanel && (
              <IconButton
                label={panelOpen ? 'Hide the workspace panel' : 'Show the workspace panel (tasks, session, setup)'}
                icon="monitor"
                size={30}
                iconSize={15}
                active={!!panelOpen}
                onClick={onTogglePanel}
                style={panelOpen ? undefined : { background: 'transparent', borderColor: 'transparent' }}
              />
            )}
          </div>
          {/* Only the actionable note (the office link dropped); the calm
              connected / offline states are in the workspace panel's Office row. */}
          {officeStatus === 'reconnecting' && officeNote && <div className="md-head__note">{officeNote}</div>}
        </div>
      ) : (
        <>
        {/* header — the center pane's titled cap (agent name), on a lifted band with a
            strong seam so the stage announces itself as the primary work surface */}
        <div className="ad-agent-head" style={{ padding: 'calc(var(--pad-head-y) + 1px) var(--pad-x) calc(var(--pad-head-y) - 1px)', background: 'var(--bg-detail-cap)', borderBottom: '1px solid var(--bd-seam)', overflow: 'hidden' }}>
          {/* min-width:0 lets the name column shrink+ellipsis; flexWrap lets the button
              cluster drop to a second line on a narrow window rather than overflowing and
              propagating a window-wide horizontal scrollbar. */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0, flexWrap: 'wrap' }}>
            {/* identity avatar — same hue + provider ring this agent carries in the
                rail and the Fleet table, so the header is recognizably the same object */}
            <AgentAvatar name={agent.name} idKey={agent.path} provider={agent.provider} size={28} avatarUrl={agent.officeAvatarUrl} avatarColor={agent.officeColor} online={agent.online} title={agent.name} />
            {/* Same human headline the rail + Fleet show ("Demo Agent"), so the selected
                row and this header never disagree; the raw folder id stays in the tooltip. */}
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'var(--fs-agent-name)', fontWeight: 700, color: 'var(--tx-hi)', letterSpacing: 'var(--ls-tight)' }} title={agent.name}>
              {agentHeadline(agent)}
            </span>
            <HeaderStatusPill agent={agent} />
            {/* hero metric — the ONE big number for this view: NNNN/NNNN done, mono +
                tabular so the digits don't jitter as counters tick. Basic drops it (the
                same count already lives in the Inspector's TODO.md section, so printing it
                twice is redundant); Advanced restores the header hero. */}
            {advanced && (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'baseline',
                  gap: 6,
                  marginLeft: 4
                }}
                title="Tasks done / total"
              >
                <span
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 'var(--fs-metric)',
                    fontWeight: 'var(--fw-display)',
                    lineHeight: 1,
                    letterSpacing: 'var(--ls-display)',
                    // Colored hero — the done-count is the ONE focal number for this
                    // agent, in the semantic done-green so it wins the blur test.
                    color: 'var(--st-done)',
                    fontFeatureSettings: 'var(--fvn-tabular)'
                  }}
                >
                  {count.done}<span style={{ color: 'var(--tx-dim)' }}>/{count.total}</span>
                </span>
                <span style={{ fontSize: 'var(--fs-desc)', color: 'var(--tx-dim)' }}>done</span>
              </span>
            )}
            {/* One row of actions. When the pane is narrow the three secondary actions
                keep their icon and drop their label (ui/skins/classic.css), so the
                cluster stays on one line instead of wrapping ··· onto a row of its own. */}
            <div className="ad-agent-head__actions" style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6, rowGap: 4, flexWrap: 'wrap', justifyContent: 'flex-end', minWidth: 0 }}>
              {/* ONE primary CTA per view — Start is the accent-gradient hero; every
                  other header action is demoted to ghost so the eye lands on Start.
                  Shared Start/Stop/Restart cluster (button variant) — same decision
                  + a11y as every other agent card. Stop works for an external loop
                  too: agentManager.stop() SIGINTs every loop pid for the workspace
                  (the Fleet row's Stop already did) — it used to be disabled here,
                  stranding the user on the detail screen with no way to stop it. */}
              <AgentLifecycleControls
                variant="button"
                running={agent.running}
                name={agent.name}
                hideStart={away || bannerActs}
                hideRestart={away}
                onStart={onStart}
                onStop={onStop}
                onRestart={onRestart}
              />
              <Button size="sm" variant="ghost" onClick={onOpenFolder} title="Open this agent’s folder" aria-label="Open folder">
                <Icon name="folder" size={12} /> <span className="ad-act-label">Open folder</span>
              </Button>
              <span
                title={remoteBlocked ? (remoteGate.reason ?? undefined) : undefined}
                style={{ display: 'inline-flex' }}
              >
              <Button
                size="sm"
                variant="ghost"
                disabled={remoteBlocked}
                onClick={() => { if (!remoteBlocked) setRemoteOpen(true) }}
                aria-label={remoteBlocked && remoteGate.reason ? `Run remotely. ${remoteGate.reason}` : remoteRun?.phase === 'running' ? 'Remote run in progress' : remoteRun?.phase === 'succeeded' ? 'Remote run: pull request ready' : 'Run remotely'}
                title={remoteBlocked ? undefined : 'Run a task on this folder on a cloud VM — the pull request is opened with your GitHub login'}
                style={remoteBlocked ? { pointerEvents: 'none' } : undefined}
              >
                {remoteRun?.phase === 'running' ? (
                  <><StatusDot status="running" live size={7} /> Remote run…</>
                ) : remoteRun?.phase === 'succeeded' ? (
                  <><Icon name="check" size={12} color="var(--st-done)" /> PR ready</>
                ) : (
                  <><Icon name="office" size={12} /> <span className="ad-act-label">Run remotely</span></>
                )}
              </Button>
              </span>
              {officeWebUrl && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void window.api.openExternal(officeWebUrl)}
                  title="Open this office (and agent) in the Pixel Office web app"
                  aria-label="Open in Pixel Office"
                >
                  <Icon name="external" size={12} /> <span className="ad-act-label">Open in Pixel Office</span>
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={(e) => onMenu(e as unknown as React.MouseEvent, agent)} aria-label="More actions">
                <Icon name="more" size={12} />
              </Button>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, rowGap: 6, marginTop: 9, flexWrap: 'wrap', minWidth: 0 }}>
            <PathChip agent={agent} onOpen={onOpenFolder} />
            {/* On-demand folder size (keyed by path so switching agents resets it). */}
            <DiskUsageInline
              key={agent.path}
              fetcher={(opts) => window.api.diskUsage(agent.path, opts)}
              knownPath={agent.path}
              hint="Measure how much disk space this agent’s folder uses"
            />
            <ProviderChip provider={agent.provider} />
            {/* id-hash chip — an expert identifier for support/bug reports; Advanced only. */}
            {advanced && (
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-tiny)', color: 'var(--tx-dim)' }}>
                {agentIdHash(agent.path)}
              </span>
            )}
            {officeNote}
          </div>
        </div>

        </>
      )}

      {/* Attention banner (R5): when the run failed / needs the operator, say WHAT
          went wrong right in the main pane — with the actions to resolve it — instead
          of leaving the idle "waiting for output" empty state as a dead-end. */}
      {attnSummary && (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: '8px 12px',
            flexWrap: 'wrap',
            padding: '12px var(--pad-x)',
            background: 'var(--st-needsyou-wash)',
            borderBottom: '1px solid var(--st-needsyou-bd)'
          }}
        >
          <StatusDot status="needs-you" size={6} style={{ marginTop: 6 }} />
          {/* A basis, not flex:1: in a narrow centre column the buttons drop under the
              text. With no basis the text was squeezed to one word a line (900px window). */}
          <span style={{ flex: '1 1 260px', minWidth: 0, fontSize: 'var(--fs-meta)', color: 'var(--st-needsyou-ink)', fontWeight: 600 }}>
            {away && agent.activity === 'needs-auth' ? `${RUNS_ELSEWHERE_NOTE}: ${agentHeadline(agent)} is not started from this one.` : attnSummary}
            {/* needs-auth: say HOW to fix it, right here. Retry alone restarts into
                the same expired login; the user needs the provider + its login
                command (this hint existed pre-redesign and was lost). */}
            {agent.activity === 'needs-auth' && !away && <ReauthHint provider={agent.authProvider || agent.provider} />}
            {agent.activity === 'needs-auth' && away && (
              <span style={{ display: 'block', marginTop: 4, fontWeight: 400, color: 'var(--tx-2)', lineHeight: 1.6 }}>
                Sign in on the computer that runs it. There is nothing to restart here.
              </span>
            )}
            {retryNote && <span role="status" style={{ display: 'block', marginTop: 4, fontWeight: 400, color: 'var(--tx-2)' }}>{retryNote}</span>}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {/* A provider outage resolves itself — retrying would only hit it again.
                A character that runs on another computer is never (re)started here. */}
            {agent.activity !== 'provider-wait' && !away && (
              <Button size="sm" variant="primary" disabled={retrying} onClick={agent.activity === 'needs-auth' ? () => void retrySignIn() : onRestart}>
                <Icon name="restart" size={11} color="var(--tx-onaccent)" /> {agent.activity === 'needs-auth' ? (retrying ? 'Checking…' : "I've signed in — retry") : 'Retry'}
              </Button>
            )}
            {/* No second "Start" beside Retry: for a stopped agent both did the same
                thing, and three equal buttons made the user pick. A provider outage has
                no Retry, so Start stays there for a loop that is not running. */}
            {!agent.running && !away && agent.activity === 'provider-wait' && (
              <Button size="sm" onClick={onStart}>
                <Icon name="play" size={10} /> Start
              </Button>
            )}
            <Button
              size="sm"
              onClick={() => {
                onTabChange('activity')
                // Raw log is an Advanced view; in Basic just surface the Activity
                // stream (which already shows the run's errors) — no orphaned raw
                // view without a toggle back.
                if (advanced) setRaw(true)
              }}
            >
              View log
            </Button>
          </div>
        </div>
      )}

      {/* sub-tab bar */}
      <div className="ad-detail-tabs" style={{ padding: '0 18px', borderBottom: '1px solid var(--bd-card)' }}>
        <SegmentedTabs
          // Terminal is an expert surface — offered only in Advanced.
          tabs={[
            { id: 'activity', label: 'Activity' },
            { id: 'chat', label: 'Chat' },
            ...(advanced ? [{ id: 'terminal', label: 'Terminal' }] : [])
          ]}
          value={effectiveTab}
          onChange={(id) => onTabChange(id as DetailTab)}
          right={
            effectiveTab === 'activity' ? (
              <>
                <FollowToggle on={follow} onChange={setFollow} />
                {/* Raw-log toggle — Advanced only (Basic reads the parsed stream). */}
                {advanced && (
                  <button
                    type="button"
                    onClick={() => setRaw((r) => !r)}
                    aria-pressed={raw}
                    style={{ all: 'unset', cursor: 'pointer', color: raw ? 'var(--accent)' : 'var(--tx-4)', fontSize: 'var(--fs-desc)' }}
                  >
                    {raw ? 'Parsed' : 'Raw log'}
                  </button>
                )}
              </>
            ) : undefined
          }
        />
      </div>

      {/* body — keep Chat/Terminal mounted (display toggle) so their PTYs survive tab switches */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: effectiveTab === 'activity' ? 'flex' : 'none', flex: 1, minHeight: 0, flexDirection: 'column' }}>
          <ActivityStream
            path={agent.path}
            lastOutput={lastOutput}
            follow={follow}
            raw={raw}
            active={effectiveTab === 'activity'}
            running={agent.running}
            tasksDone={agent.tasks.done}
            tasksTotal={agent.tasks.total}
            tasksRemaining={agent.tasks.remaining}
            onStart={onStart}
            onAddTask={() => composerRef.current?.focus()}
          />
          {/* Composer — appends "- [ ] text" to TODO.md (a queued task, not a live chat).
              An attach control saves files/photos into the workspace and references
              them in the task line so the agent can read them. */}
          <div className="ad-composer-dock" style={{ padding: '10px 18px', borderTop: '1px solid var(--bd-card)' }}>
            <AttachChips attach={attach} />
            {notThatCharacter && (
              <div role="alert" style={{ marginBottom: 8, fontSize: 'var(--fs-desc)', color: 'var(--st-needsyou)', lineHeight: 1.45 }}>
                This folder is not {openedAs?.name ?? 'that character'}’s — it belongs to another office character. Tasks can’t be added from here; open the character from its office.
              </div>
            )}
            <div
              className="ad-composer"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '9px 12px',
                borderRadius: 'var(--r-card)',
                background: 'var(--bg-input)',
                border: '1px solid var(--bd-1)'
              }}
            >
              <AttachButton attach={attach} />
              <input
                ref={composerRef}
                disabled={notThatCharacter}
                aria-label={`Add a task for ${agentHeadline(agent)}`}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    submit()
                  }
                }}
                placeholder={modern ? `Add a task for ${agentHeadline(agent)}` : 'Add a task for this agent'}
                title="Each task is appended to this agent's TODO.md; the loop works through them in order"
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
                <button
                  type="button"
                  className="md-send"
                  aria-label="Add the task"
                  title="Add the task (Enter)"
                  disabled={!draft.trim() && attach.items.length === 0}
                  onClick={submit}
                >
                  <Icon name="arrow-up" size={15} />
                </button>
              ) : (
                <span style={{ flex: 'none', fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-tiny)', color: 'var(--tx-ghost)' }}>
                  ⏎ add
                </span>
              )}
            </div>
          </div>
        </div>

        <div style={{ display: effectiveTab === 'chat' ? 'flex' : 'none', flex: 1, minHeight: 0, flexDirection: 'column' }}>
          {/* Key per agent so ChatTab remounts fresh on selection change — it holds NO
              PTY, so re-keying is safe (unlike TerminalTab). This guarantees stale
              resolvedId/msgs/error can never leak a steer to the previously-selected agent. */}
          <ChatTab key={agent.path} agentPath={agent.path} displayName={openedAs?.name} expectAgentId={openedAs?.agentId} expectOfficeSlug={openedAs?.officeSlug} />
        </div>
        {/* Terminal host stays mounted for keep-alive even in Basic (display:none),
            so a live PTY is never SIGKILLed by toggling Advanced off. */}
        <div style={{ display: effectiveTab === 'terminal' ? 'flex' : 'none', flex: 1, minHeight: 0, flexDirection: 'column' }}>
          {termHostPaths.map((p) => (
            <div
              key={p}
              style={{ display: p === agent.path ? 'flex' : 'none', flex: 1, minHeight: 0, flexDirection: 'column' }}
            >
              <TerminalTab agentPath={p} onTakenOver={() => markTakenOver(p)} onStart={onStart} />
            </div>
          ))}
        </div>
      </div>
      <RemoteRunModal
        key={agent.path}
        open={remoteOpen}
        onClose={() => setRemoteOpen(false)}
        agent={{ path: agent.path, name: agent.name, provider: agent.provider, officeSlug: agent.officeSlug }}
      />
    </div>
  )
}

/** Memoised: another agent's update no longer re-renders the selected agent's
 *  detail pane (tabs, modals, composer). Callback props are proxied to the latest
 *  closure (lib/stableMemo); `taskCount` is compared by value. */
export const AgentDetail = memoRow(AgentDetailView, { displayName: 'AgentDetail', byValue: ['taskCount'] })

export default AgentDetail
