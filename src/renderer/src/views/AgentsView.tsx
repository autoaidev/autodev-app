import React from 'react'
import { AppShell, ContextMenu, ContextMenuEntry, Modal, Button } from '@renderer/ui'
import { AgentRail, AgentAction, BulkAction } from '@renderer/components/agent/AgentRail'
import { AgentDetail, DetailTab } from '@renderer/components/agent/AgentDetail'
import { Inspector } from '@renderer/components/agent/Inspector'
import { useAgentTasks } from '@renderer/components/agent/useAgentTasks'
import { AgentState, needsUserAttention, agentHeadline, runsElsewhere } from '@renderer/services/model'
import { useAgents, getAgents, actions, refreshAgents } from '@renderer/services/agentStore'
import { collectRestartRefusals, refusalSummary, restartRefusalSummary } from '@renderer/services/restartNotices'
import { appendAgentLog, deleteAgentLog, pruneAgentLogs } from '@renderer/services/logBuffer'
import { AgentConfigModal } from '@renderer/modals/AgentConfigModal'
import { McpEditorModal } from '@renderer/modals/McpEditorModal'
import { BulkModelModal } from '@renderer/modals/BulkModelModal'
import { BulkMcpModal } from '@renderer/modals/BulkMcpModal'
import { MAIN_NAV, SETTINGS_NAV, type NavId } from '@renderer/nav'
import { useAppActions } from '@renderer/services/appActions'
import { useAdvancedMode } from '@renderer/services/advancedMode'
import { onPathRemap } from '@renderer/services/pathRemap'
import { remapPath } from '@renderer/lib/workspace'
import { useSkin } from '@renderer/services/skin'
import { setSelectedAgentPath, onNewAgentRequest } from '@renderer/services/agentSelection'
import { resolveOpen } from '@renderer/components/office/localMatch'
import { useCloudAgentsAccount } from '@renderer/services/cloudAgentsAccount'
import { remoteRunGate } from '../../../shared/cloudAgentsAccount'
import { getRemoteRun } from '@renderer/services/remoteRuns'

/**
 * AgentsView — screen 2a. Three columns: the AgentRail (262), the AgentDetail
 * center, and the fixed Inspector (308). The live fleet comes from the shared
 * agentStore (useAgents) and the per-agent log buffer from the shared logBuffer
 * service (path-scoped, so a streamed line re-renders ONLY the visible
 * ActivityStream, never this whole view — composer/search keystrokes are never
 * dropped). This view owns only the current selection + bulk-check set and the
 * Setup / MCP modal open-state.
 *
 * All agent lifecycle goes through the real window.api (start/stop/restart/
 * removeFolder/openFolder/sendAgentMessage). Where the api lacks a field the
 * design wants, the nearest real value is used and marked // TODO(redesign).
 */
export function AgentsView({ visible = true }: { visible?: boolean } = {}): React.JSX.Element {
  // Typed app-actions bus (replaces the window CustomEvent bus): nav routing,
  // the new-agent funnel, the global toast, and the openAgent / focusAttention
  // broadcasts this view subscribes to. Named `appActions` so it doesn't collide
  // with the agentStore `actions` (lifecycle start/stop/restart/remove) below.
  const appActions = useAppActions()
  // Advanced gates the context-menu's expert scaffolding (⌘⏎ hints, the mono
  // agent-id header, the file power-actions, and the raw Watch-live probe).
  const { advanced } = useAdvancedMode()
  // The live fleet comes from the shared agentStore (one seed/subscribe/poll for
  // the whole app); this view only owns selection, bulk-check and modal state.
  const agents = useAgents()
  const [selected, setSelected] = React.useState<string | undefined>(undefined)
  const [checked, setChecked] = React.useState<Set<string>>(new Set())
  // A workspace-folder move renames agent folders — keep the same agent selected
  // (and bulk-checked) under its new path instead of dropping the selection.
  React.useEffect(() => onPathRemap((map) => {
    setSelected((cur) => remapPath(cur, map) ?? cur)
    setChecked((cur) => {
      let changed = false
      const next = new Set<string>()
      for (const p of cur) { const q = remapPath(p, map); if (q) changed = true; next.add(q ?? p) }
      return changed ? next : cur
    })
  }), [])
  const [detailTab, setDetailTab] = React.useState<DetailTab>('activity')
  // The office character a folder was opened as (Office → "Open agent"), if any.
  const [openedAs, setOpenedAs] = React.useState<{ path: string; officeSlug?: string; agentId: string; name?: string } | null>(null)

  // ── Modern skin ────────────────────────────────────────────────────────────
  // The agent list moves to the app-level sidebar (components/modern), so this
  // view shows the conversation full-width with the Inspector as an optional right
  // panel. The selection stays owned here; it is mirrored to agentSelection so the
  // sidebar can highlight the open row.
  const modern = useSkin().skin === 'modern'
  const modernRef = React.useRef(modern)
  modernRef.current = modern
  const [panelOpen, setPanelOpen] = React.useState<boolean>(() => {
    try { return window.localStorage.getItem('autodev.modern.panel') === '1' } catch { return false }
  })
  const togglePanel = React.useCallback(() => {
    setPanelOpen((v) => {
      try { window.localStorage.setItem('autodev.modern.panel', v ? '0' : '1') } catch { /* not persisted */ }
      return !v
    })
  }, [])
  React.useEffect(() => { setSelectedAgentPath(selected) }, [selected])
  const selectedRef = React.useRef(selected)
  selectedRef.current = selected
  // The Modern ··· menu's "Run remotely…" opens the dialog AgentDetail owns.
  const [remoteRunRequest, setRemoteRunRequest] = React.useState(0)
  const remoteGate = remoteRunGate(useCloudAgentsAccount().view)
  // Chat-first: the first agent Modern shows opens on its conversation when it has
  // one (an office character). Once — after that the tab is the user's choice.
  const modernTabbed = React.useRef(false)
  React.useEffect(() => {
    if (!modern || modernTabbed.current || !selected) return
    const a = getAgents().find((x) => x.path === selected)
    if (!a) return
    modernTabbed.current = true
    if (a.officeAgentId || a.officeAgentSlug) setDetailTab('chat')
  }, [modern, selected])

  const [configPath, setConfigPath] = React.useState<string | null>(null)
  // Bumped whenever the Setup modal closes so the Inspector's inline Setup rows
  // re-read the persisted config after a modal Save (see Inspector `configRev`).
  // The `key={current.path}` on Inspector already remounts all per-agent transient
  // state when SWITCHING agents; this covers a modal Save on the SAME agent.
  const [configRev, setConfigRev] = React.useState(0)
  // "+ New agent" opens the single-agent create modal (AgentConfigModal in 'new'
  // mode) — a direct "add ONE local agent" path, distinct from the describe→team
  // wizard (reached via "Generate team…" → appActions.newAgent()).
  const [newAgentOpen, setNewAgentOpen] = React.useState(false)
  // When "Spawn new agent" is invoked from a folder group header, the new-agent
  // modal opens pre-scoped to that folder (a workspace path seeded inside it).
  const [newAgentFolder, setNewAgentFolder] = React.useState<string | undefined>(undefined)
  // The Modern sidebar's "+" asks for the same single-agent dialog as the rail's
  // "New agent" footer button.
  React.useEffect(() => onNewAgentRequest(() => {
    setNewAgentFolder(undefined)
    setNewAgentOpen(true)
  }), [])
  const [mcpPath, setMcpPath] = React.useState<string | null>(null)
  const [menu, setMenu] = React.useState<{ x: number; y: number; agent: AgentState } | null>(null)
  // Bulk "Add task" prompt: the checked agents captured at open + the one task
  // text typed once. Non-null = the modal is open. Enqueued to every path through
  // the SAME task path as the single-agent composer (addTask → sendAgentMessage).
  const [taskPrompt, setTaskPrompt] = React.useState<{ paths: string[]; text: string } | null>(null)
  // Bulk "Set model": the checked agents captured when the popover opened. Non-null
  // = the model modal is open (BulkModelModal handles the mixed-provider apply).
  const [modelPrompt, setModelPrompt] = React.useState<{ paths: string[] } | null>(null)
  // Bulk "Set MCP": the checked agents captured when the toolbar action fired.
  // Non-null = the BulkMcpModal is open (fans an MCP op across the checked paths).
  const [mcpPrompt, setMcpPrompt] = React.useState<{ paths: string[] } | null>(null)

  // Prune log buffers for agents no longer in the fleet so the Map can't grow
  // unbounded (diff against the live set — a size gate would strand stale buffers
  // when one agent is removed as another is added), and default the selection to
  // the first agent once the fleet loads.
  React.useEffect(() => {
    pruneAgentLogs(new Set(agents.map((a) => a.path)))
    setSelected((cur) => cur ?? agents[0]?.path)
  }, [agents])

  // Broadcast intent: another screen (the Office view's "open this agent") asks us
  // to reveal a specific agent. App switches the top-nav to Agents; we own the
  // selection, so we resolve the office identity to a local workspace path and
  // select it here. Stays subscribed even while hidden (this view is kept mounted).
  React.useEffect(() => {
    return appActions.subscribeOpenAgent((d) => {
      if (!d) return
      // Read the latest fleet imperatively from the store so the match is a pure
      // lookup and the selection/tab/toast side-effects fire exactly once.
      const list = getAgents()
      // A path is exact. An office character resolves through the office-aware match
      // (localMatch.resolveOpen): asking for one office's "frontend-dev" can never
      // open another office's folder; a folder is identified by presence or by where
      // it lives, never by its slug alone.
      const match = resolveOpen(list, d)
      // Opened AS an office character: remember who, so this folder's composers
      // refuse to act if the folder turns out to be another character's.
      setOpenedAs(match && d.agentId ? { path: match.path, officeSlug: d.officeSlug, agentId: d.agentId, name: d.agentName } : null)
      if (match) {
        // Modern: clicking the row that is already open is not a request to go
        // anywhere — keep the tab the user is on (Terminal, say).
        if (modernRef.current && match.path === selectedRef.current) return
        setSelected(match.path)
        // Modern opens an agent from its sidebar: land on the conversation when the
        // agent has one (an office character), else on its activity — never on the
        // "not connected to an office" empty state.
        const hasChat = !!(match.officeAgentId || match.officeAgentSlug)
        setDetailTab(modernRef.current && !hasChat ? 'activity' : 'chat')
      } else if (d.path && !d.agentId) {
        // A concrete workspace path that isn't in the fleet yet — e.g. it was just
        // registered (Sessions' "Open as agent") and the store's reload is still in
        // flight. Select it optimistically; displayAgent resolves once the poll
        // lands. NEVER the "runs remotely" toast (that's only for office-only refs).
        setSelected(d.path)
        setDetailTab('activity')
      } else {
        // No local workspace path resolved — the character runs remotely (office-
        // only, no local loop). App already switched to the Agents tab, so without
        // this the user lands on a blank/unchanged detail with no explanation.
        appActions.toast('That character runs remotely — no local agent to open.', false)
      }
    })
  }, [appActions])

  const current = agents.find((a) => a.path === selected)
  // KEEP-ALIVE: AgentDetail hosts the live terminal PTYs (termPaths/TerminalTab).
  // It must NEVER unmount on a selection change or a transient empty poll — an
  // unmount runs ptyKill on every taken-over shell. So we keep it mounted against
  // the last agent we showed (displayAgent) even when `current` is briefly
  // undefined (deselect / a poll that omits the selected path), and cover it with
  // the empty-state overlay instead. Only a truly empty fleet leaves it unmounted,
  // and then there are no PTYs to preserve.
  const lastAgentRef = React.useRef<AgentState | undefined>(undefined)
  if (current) lastAgentRef.current = current
  const displayAgent = current ?? lastAgentRef.current
  const running = agents.filter((a) => a.running).length
  const needsYou = agents.filter(needsUserAttention).length

  // ONE reconciled task truth for the shown agent, fed to BOTH the AgentDetail
  // header ("N/M done") and the Inspector TODO.md panel ("N / M") so the two
  // counters can never disagree (R8).
  // Paused while the Agents tab is hidden (keep-alive layer), caught up on return.
  const todo = useAgentTasks(displayAgent, visible)
  // Stable while the set of paths is unchanged, so the memoised AgentDetail is not
  // re-rendered (and its PTY-prune effect not re-run) by every agent update.
  const livePathsKey = agents.map((a) => a.path).join('\0')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const livePaths = React.useMemo(() => agents.map((a) => a.path), [livePathsKey])

  // The shell's "N need you" pill (top bar) is clickable — bring the first agent
  // that needs attention into focus so the tally isn't a dead-end (R5). App brings
  // the Agents tab forward (onFocusAttention = go('agents')); we own the selection.
  React.useEffect(() => {
    return appActions.subscribeFocusAttention(() => {
      const hit = getAgents().find(needsUserAttention)
      if (hit) {
        setSelected(hit.path)
        setDetailTab('activity')
      }
    })
  }, [appActions])

  /* ------------------------------------------------------------- lifecycle */

  const addTask = React.useCallback((path: string, text: string) => {
    appendAgentLog(path, `\n${new Date().toTimeString().slice(0, 5)} ✉ queued task: ${text}\n`)
    return window.api.sendAgentMessage(path, text)
  }, [])

  const onAction = React.useCallback(
    async (action: AgentAction, agent: AgentState) => {
      const p = agent.path
      switch (action) {
        case 'openFolder':
          window.api.openPath(p)
          break
        case 'openEditor': {
          // Open the workspace in an external editor via VS Code's URL handler
          // (a genuinely different action from openFolder, which reveals it in the
          // OS file manager). If no handler is registered — VS Code not installed —
          // fall back to revealing the folder so the item is never a dead-end.
          const uri = 'vscode://file' + p
          try {
            const r = (await window.api.openExternal(uri)) as { error?: string } | void
            if (r && typeof r === 'object' && r.error) window.api.openPath(p)
          } catch {
            window.api.openPath(p)
          }
          break
        }
        case 'openTerminal':
        case 'watch':
          setSelected(p)
          setDetailTab('terminal')
          break
        case 'copyPath':
          try {
            await navigator.clipboard?.writeText(p)
          } catch {
            /* clipboard unavailable */
          }
          break
        case 'stop':
          await actions.stop(p)
          break
        case 'restart': {
          // The menu item is disabled when it runs elsewhere. If a refusal still
          // comes back, say so — restart used to swallow `{ error }` and the click
          // looked like it did nothing.
          const err = await actions.restart(p)
          if (err) appActions.toast(err, true)
          break
        }
        case 'setup':
          setConfigPath(p)
          break
        case 'remove': {
          // Guard: never fold-delete an office character's scratch dir (Change 1).
          // The menus hide Remove for these; this is defense-in-depth for any other
          // caller. Close its Operate session instead.
          if (agent.officeOperate) {
            appActions.toast('That character is being operated — close its Operate session instead of removing it.', false)
            break
          }
          // Only a folder AutoDev made (inside its workspace folder) is deleted;
          // anything else — e.g. your own project — is removed from AutoDev and kept.
          const pre = await window.api.removalPreview(p).catch(() => ({ deletes: false }))
          const ok = await window.api.confirmDialog(
            `Remove ${agent.name}?`,
            pre.deletes ? `Deletes the workspace folder:\n${p}` : `Removes it from AutoDev. The folder stays exactly as it is:\n${p}`
          )
          if (ok) {
            // actions.remove does removeAgentFolder + ptyKill(agent-term:<path>) +
            // reload; we own the confirm + drop this agent's log buffer + selection.
            await actions.remove(p)
            deleteAgentLog(p)
            if (selected === p) setSelected(undefined)
          }
          break
        }
      }
    },
    [selected]
  )

  const onBulk = React.useCallback(
    async (action: BulkAction) => {
      const paths = Array.from(checked)
      if (action === 'add') {
        // Open the shared task-prompt over the current selection; the enqueue and
        // the selection-clear happen once the user submits (submitBulkTask).
        if (paths.length > 0) setTaskPrompt({ paths, text: '' })
        return
      }
      if (action === 'model') {
        // Open the bulk model picker over the current selection; the writes + the
        // selection-clear happen inside BulkModelModal (onApplied).
        if (paths.length > 0) setModelPrompt({ paths })
        return
      }
      if (action === 'mcp') {
        // Open the bulk MCP modal over the current selection; the writes + the
        // selection-clear happen inside BulkMcpModal (onApplied).
        if (paths.length > 0) setMcpPrompt({ paths })
        return
      }
      if (action === 'restart') {
        const refused = await collectRestartRefusals(paths, (p) => actions.restart(p))
        const summary = restartRefusalSummary(refused)
        if (summary) appActions.toast(summary, true)
      } else if (action === 'start') {
        // A start can be refused too (runs on another computer, a folder move, its
        // own session): say how many did not start and why, like the bulk restart.
        const refused = await collectRestartRefusals(paths, (p) => actions.start(p))
        const summary = refusalSummary('started', refused)
        if (summary) appActions.toast(summary, true)
      } else {
        for (const p of paths) await actions.stop(p)
      }
      setChecked(new Set())
    },
    [checked, appActions]
  )

  // Enqueue the one typed task to every agent captured when the prompt opened,
  // reusing addTask (→ window.api.sendAgentMessage) so a bulk task is delivered by
  // the exact same path as the single-agent composer. Clears the selection after.
  const submitBulkTask = React.useCallback(async () => {
    const prompt = taskPrompt
    const text = prompt?.text.trim()
    if (!prompt || !text) return
    await Promise.all(prompt.paths.map((p) => addTask(p, text)))
    setTaskPrompt(null)
    setChecked(new Set())
    const n = prompt.paths.length
    appActions.toast(`Queued task to ${n} agent${n === 1 ? '' : 's'}.`)
  }, [taskPrompt, addTask, appActions])

  // "Run all" on a folder group: start every agent in that folder that isn't
  // already running, via the SAME canonical start path as the row Start / bulk
  // Start (actions.start → startAgent with no -p, so each agent's own bound
  // provider/model is honored). Already-running agents are skipped so it can
  // never double-start. Fired in parallel and not awaited-in-sequence, so a big
  // folder doesn't freeze the rail; one fleet reload follows each start.
  const onRunFolder = React.useCallback((groupAgents: AgentState[]) => {
    const idle = groupAgents.filter((a) => !a.running)
    if (idle.length === 0) {
      appActions.toast('Every agent in that folder is already running.', false)
      return
    }
    appActions.toast(`Starting ${idle.length} agent${idle.length === 1 ? '' : 's'}…`)
    // Still fired together (a big folder must not freeze the rail), but the answers
    // are read: a refused start used to hide behind "Starting 4 agents…".
    void Promise.all(
      idle.map((a) =>
        Promise.resolve(actions.start(a.path)).then(
          (err) => (typeof err === 'string' ? err : ''),
          (e) => String((e as Error)?.message ?? e) || 'it could not be started'
        )
      )
    ).then((answers) => {
      const summary = refusalSummary('started', answers)
      if (summary) appActions.toast(summary, true)
    })
  }, [appActions])

  // "Spawn new agent" on a folder group: open the new-agent modal pre-scoped to
  // this folder so the created workspace lands inside it. `folderDir` is the
  // directory that contains the group's agents; we seed a distinct subfolder so
  // the user can Create straight away without re-initializing the container.
  const onSpawnInFolder = React.useCallback((folderDir: string) => {
    const dir = folderDir.replace(/\/+$/, '')
    setNewAgentFolder(dir ? `${dir}/new-agent` : undefined)
    setNewAgentOpen(true)
  }, [])

  // Escape closes the agent menu, like every other menu and dialog of the app. The
  // menu is opened by a pointer and never takes focus, so the key is heard here.
  const menuOpen = menu !== null
  React.useEffect(() => {
    if (!menuOpen || !visible) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      // A dialog or the command palette on top closes first, with its own Escape.
      if (document.querySelector('[role="dialog"]')) return
      e.preventDefault()
      e.stopPropagation()
      setMenu(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [menuOpen, visible])
  const openMenu = React.useCallback((e: React.MouseEvent, agent: AgentState) => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY, agent })
  }, [])

  const detailMenuItems = (a: AgentState): ContextMenuEntry[] => [
    // The ⌘⏎ hint is expert scaffolding — Advanced only (Basic stays clean).
    { label: 'Open agent folder', icon: 'folder', ...(advanced ? { kbd: '⌘⏎' } : {}), active: true, onClick: () => void onAction('openFolder', a) },
    // Open-in-editor / Open-terminal-here / Copy-path are power-user file actions —
    // Advanced only (mirrors the rail menu). Open folder, Stop, Restart, Setup,
    // Remove stay in Basic.
    ...(advanced
      ? ([
          { label: 'Open in editor', icon: 'editor', onClick: () => void onAction('openEditor', a) },
          { label: 'Open terminal here', icon: 'terminal', onClick: () => void onAction('openTerminal', a) },
          { label: 'Copy path', icon: 'copy', onClick: () => void onAction('copyPath', a) }
        ] as ContextMenuEntry[])
      : []),
    { separator: true },
    { label: 'Stop loop', icon: 'stop', disabled: !a.running, onClick: () => void onAction('stop', a) },
    {
      label: 'Restart',
      icon: 'restart',
      disabled: runsElsewhere(a),
      title: runsElsewhere(a) ? `${a.name} runs on another computer, so it is not started here. Stop it there first.` : undefined,
      onClick: () => void onAction('restart', a)
    },
    // Modern keeps one action in the header (Start/Stop); this one moves here.
    ...(modern
      ? ([{
          label: 'Run remotely…',
          icon: 'office' as const,
          disabled: remoteGate.blocked && !['running', 'succeeded'].includes(getRemoteRun(a.path)?.phase ?? ''),
          title: remoteGate.blocked && !['running', 'succeeded'].includes(getRemoteRun(a.path)?.phase ?? '') ? (remoteGate.reason ?? undefined) : undefined,
          onClick: () => setRemoteRunRequest((n) => n + 1)
        }] as ContextMenuEntry[])
      : []),
    // Watching the raw live session is an expert probe — Advanced only.
    ...(advanced
      ? ([{ label: 'Watch live session', icon: 'clock', onClick: () => void onAction('watch', a) }] as ContextMenuEntry[])
      : []),
    { label: 'Setup…', icon: 'gear', onClick: () => void onAction('setup', a) },
    // An office character being operated locally has no removable workspace — its
    // Remove would fold-delete the app-owned office scratch dir out from under a
    // live Operate session — so hide the destructive Remove for these (safe option:
    // hide; Stop already maps to closing the Operate session). Normal agents keep it.
    ...(a.officeOperate
      ? []
      : ([{ separator: true }, { label: 'Remove…', icon: 'trash', danger: true, onClick: () => void onAction('remove', a) }] as ContextMenuEntry[]))
  ]

  return (
    <AppShell
      activeNav="agents"
      nav={MAIN_NAV}
      rightNav={SETTINGS_NAV}
      // Top-nav routing is owned by App.tsx: call the typed action, App switches the tab.
      onNavChange={(id) => appActions.navigate(id as NavId)}
      running={running}
      needsYou={needsYou}
      bare
      style={{ height: '100vh' }}
    >
      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        {/* Classic: the agent rail. Modern lists the agents in the app sidebar. */}
        {!modern && <AgentRail
          agents={agents}
          selectedPath={selected}
          onSelect={setSelected}
          checked={checked}
          onCheckedChange={setChecked}
          onNewAgent={() => {
            // The footer "New agent" is unscoped — clear any folder pre-seed.
            setNewAgentFolder(undefined)
            setNewAgentOpen(true)
          }}
          onGenerateTeam={() => appActions.newAgent()}
          onAction={(action, agent) => void onAction(action, agent)}
          onBulk={(action) => void onBulk(action)}
          onRunFolder={onRunFolder}
          onSpawnInFolder={onSpawnInFolder}
        />}

        {/* Center column. AgentDetail stays mounted against displayAgent so its
            live terminal PTYs survive a deselect or a transient empty poll; the
            empty state is an overlay (not a conditional unmount) when !current. */}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', position: 'relative' }}>
          {displayAgent && (
            <AgentDetail
              agent={displayAgent}
              livePaths={livePaths}
              taskCount={{ done: todo.done, total: todo.total }}
              tab={detailTab}
              onTabChange={setDetailTab}
              onStart={() => actions.start(displayAgent.path)}
              onStop={() => actions.stop(displayAgent.path)}
              onRestart={() => actions.restart(displayAgent.path)}
              onOpenFolder={() => window.api.openPath(displayAgent.path)}
              onAddTask={(text) => void addTask(displayAgent.path, text)}
              onMenu={openMenu}
              panelOpen={panelOpen}
              remoteRunRequest={remoteRunRequest}
              openedAs={openedAs && openedAs.path === displayAgent.path ? openedAs : undefined}
              onTogglePanel={togglePanel}
            />
          )}
          {!current && (
            <div
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 12,
                padding: 24,
                textAlign: 'center',
                background: 'var(--bg-detail)'
              }}
            >
              {agents.length === 0 ? (
                // First run: no fleet at all. Point at the two real next actions
                // (spawn an agent, or open the getting-started guide) instead of the
                // "select an agent" copy that assumes agents already exist.
                <>
                  <div style={{ fontSize: 'var(--fs-agent-name)', fontWeight: 700, color: 'var(--tx-hi)' }}>
                    Welcome to AutoDev
                  </div>
                  <div style={{ maxWidth: 380, fontSize: 'var(--fs-meta)', color: 'var(--tx-dim)', lineHeight: 1.55 }}>
                    You have no agents yet. Add a single agent in a folder to start — or describe a task and let
                    AutoDev generate a whole team.
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
                    <Button variant="primary" onClick={() => setNewAgentOpen(true)}>
                      New agent
                    </Button>
                    <Button variant="secondary" onClick={() => appActions.newAgent()}>
                      Generate team…
                    </Button>
                  </div>
                  <button
                    type="button"
                    onClick={() => appActions.openHelp()}
                    style={{
                      marginTop: 2,
                      background: 'none',
                      border: 'none',
                      color: 'var(--accent)',
                      fontFamily: 'var(--font-sans)',
                      fontSize: 'var(--fs-meta)',
                      cursor: 'pointer'
                    }}
                  >
                    Getting started
                  </button>
                </>
              ) : (
                <span style={{ color: 'var(--tx-5)', fontSize: 'var(--fs-meta)' }}>
                  Select an agent to see its live work.
                </span>
              )}
            </div>
          )}
        </div>

        {current && (!modern || panelOpen) && (
          <Inspector
            key={current.path}
            title={modern ? `${agentHeadline(current)}’s workspace` : undefined}
            onClose={modern ? togglePanel : undefined}
            agent={current}
            todo={todo}
            configRev={configRev}
            onEditSetup={() => setConfigPath(current.path)}
            onEditMcp={() => setMcpPath(current.path)}
            onWatch={() => setDetailTab('terminal')}
          />
        )}
      </div>

      {menu && (
        <ContextMenu
          // The mono agent-id header is machine noise for Basic — Advanced only.
          header={advanced ? menu.agent.path.split('/').filter(Boolean).pop() : undefined}
          items={detailMenuItems(menu.agent)}
          onClose={() => setMenu(null)}
          style={{ position: 'fixed', left: Math.min(menu.x, window.innerWidth - 240), top: Math.min(menu.y, window.innerHeight - 360) }}
        />
      )}

      <AgentConfigModal
        agentPath={configPath ?? ''}
        open={configPath != null}
        onClose={() => {
          setConfigPath(null)
          // A Save in this modal doesn't fire a fleet event for model/file-browser,
          // so nudge the Inspector's inline rows to re-read on close.
          setConfigRev((r) => r + 1)
        }}
      />
      {/* Single-agent create — "+ New agent". On success, refresh the fleet so the
          new agent shows at once (agents:add pushes no `changed` event) and select it. */}
      <AgentConfigModal
        mode="new"
        agentPath=""
        initialFolder={newAgentFolder}
        open={newAgentOpen}
        onClose={() => {
          setNewAgentOpen(false)
          setNewAgentFolder(undefined)
        }}
        onCreated={(p) => {
          refreshAgents()
          setSelected(p)
          setDetailTab('activity')
          setNewAgentFolder(undefined)
          appActions.toast('Agent added.')
        }}
      />
      <McpEditorModal agentPath={mcpPath ?? ''} open={mcpPath != null} onClose={() => setMcpPath(null)} />

      {/* Bulk "Set model": one model, applied across the checked agents (each via
          its own vendor key). Clears the selection after a successful apply. */}
      <BulkModelModal
        open={modelPrompt != null}
        agents={agents}
        paths={modelPrompt?.paths ?? []}
        onClose={() => setModelPrompt(null)}
        onApplied={() => {
          setModelPrompt(null)
          setChecked(new Set())
        }}
      />

      {/* Bulk "Set MCP": one MCP op (add/remove/enable/disable/apply-defaults),
          fanned across the checked agents via the CLI. Clears the selection after. */}
      <BulkMcpModal
        open={mcpPrompt != null}
        agents={agents}
        paths={mcpPrompt?.paths ?? []}
        onClose={() => setMcpPrompt(null)}
        onApplied={() => {
          setMcpPrompt(null)
          setChecked(new Set())
        }}
      />

      {/* Bulk "Add task": one task, typed once, queued to every checked agent. */}
      <Modal
        open={taskPrompt != null}
        onClose={() => setTaskPrompt(null)}
        title="Add task"
        subtitle={
          taskPrompt
            ? `Queues to ${taskPrompt.paths.length} selected agent${taskPrompt.paths.length === 1 ? '' : 's'}`
            : undefined
        }
        width={460}
        footer={
          <>
            <span style={{ marginRight: 'auto', fontSize: 'var(--fs-desc)', color: 'var(--tx-dim)' }}>
              ⌘⏎ to queue
            </span>
            <Button variant="secondary" size="sm" onClick={() => setTaskPrompt(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={!taskPrompt?.text.trim()}
              onClick={() => void submitBulkTask()}
            >
              Queue task
            </Button>
          </>
        }
      >
        <textarea
          autoFocus
          value={taskPrompt?.text ?? ''}
          onChange={(e) => setTaskPrompt((cur) => (cur ? { ...cur, text: e.target.value } : cur))}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault()
              void submitBulkTask()
            }
          }}
          placeholder="Describe the task to queue for each selected agent…"
          rows={5}
          style={{
            width: '100%',
            boxSizing: 'border-box',
            minHeight: 96,
            resize: 'vertical',
            padding: '8px 10px',
            borderRadius: 'var(--r-button)',
            background: 'var(--bg-input)',
            border: '1px solid var(--bd-1)',
            color: 'var(--tx-hi)',
            fontFamily: 'var(--font-sans)',
            fontSize: 'var(--fs-meta)',
            lineHeight: 1.5,
            outline: 'none'
          }}
        />
      </Modal>
    </AppShell>
  )
}

export default AgentsView
