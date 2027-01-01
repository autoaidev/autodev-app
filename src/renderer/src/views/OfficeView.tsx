import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button, IconButton, Icon, Modal, Splitter, MenuButton, ErrorBoundary, usePersistedSize, type ContextMenuEntry } from '@renderer/ui'
import { useSkin, initialSkin } from '@renderer/services/skin'
import { isWindowActive, subscribeWindowActive } from '@renderer/services/windowFocus'
import { useSidebar, onNewOfficeRequest } from '@renderer/services/sidebarSlot'
import { OfficeNavigator, rowKey, type NavRowView, type NavState } from '../components/modern/OfficeNavigator'
import { looseAgents, liveLabel, rowViewOf } from '../components/modern/navModel'
import { ModernEmpty } from '../components/modern/ModernEmpty'
import { collapseOfficeHeader, tightOfficeHeader } from '../components/modern/officeHeader'
import { useWindowWidth } from '../components/modern/useWindowWidth'
import { officeActions } from '../components/office/officeActions'
import { GrokSignInModal } from '../modals/GrokSignInModal'
import TerminalTabs, { OpenTerm } from '../TerminalTabs'
import { paneEndKind, presentSessionEnd, type SessionEnd } from '../../../shared/sessionEnd'
import { dismissMenus } from '../lib/menuSession'
import { OfficeCard } from '../components/office/OfficeCard'
import { CharacterCard } from '../components/office/CharacterCard'
import { AgentTable, type AgentRowInfo } from '../components/office/AgentTable'
import { CharacterActionBar, type CharacterHandlers } from '../components/office/CharacterActions'
import { findLocal, indexLocal, type LocalIndex, type LocalRef } from '../components/office/localMatch'
import { parseViewMode, VIEW_MODES, type OfficeViewMode } from '../components/office/agentTableModel'
import { characterFolders } from '../components/office/characterFolderCache'
import { CharacterSettingsModal } from '../components/office/CharacterSettingsModal'
import { AddCharacterModal } from '../components/office/AddCharacterModal'
import { RenameCharacterModal, DeleteCharacterModal } from '../components/office/CharacterActionModals'
import { BulkModelModal, type BulkModelAdapter } from '../modals/BulkModelModal'
import { BulkOfficeMcpModal } from '../modals/BulkOfficeMcpModal'
import { AgentStream } from '../components/office/AgentStream'
import { SessionPane, ExistingSessionPanel } from '../components/office/SessionPane'
import { paneFor, tabAfterClose, existingSession, secondCopyNote } from '../components/office/ownSession'
import { EventsPanel } from '../components/office/EventsPanel'
import { OfficeRoom } from '../components/office/OfficeRoom'
import { OfficeChat } from '../components/office/OfficeChat'
import { teamLayout, CHAT_LIST_W, SPLITTER_W, type TeamLayout } from '../components/office/chatLayout'
import { SignInForm } from '../components/office/SignInForm'
import { OfficeTargetLine, NewOfficeFolderHint, ChangeFolderLink } from '../components/office/OfficeTargetLine'
import { isWorkspaceFolderError, localizeHint } from '../lib/workspace'
import { friendlyOfficeError } from '../lib/officeError'
import { eventPreview } from '../components/office/eventText'
import { defaultWithLeader, leaderResultLine, leaderFirst, isLeaderRow, leaderControlsState } from '../lib/leader'
import { LeaderToggle } from '../components/office/LeaderToggle'
import { OfficeLeaderPicker, useLeaderChange } from '../components/office/LeaderControls'
import {
  OfficeAgent,
  OfficeGroup,
  isAuthError,
  OfficeSort,
  OFFICE_SORTS,
  sortOffices,
  characterWorking,
  tickFor,
  workingText,
  classifyOfficeLocality,
  type LocalLoopOwner
} from '../components/office/officeTypes'
import { pickOffice } from '../components/office/officePick'
import * as officeService from '../services/officeService'
import * as localLoopsService from '../services/localLoopsService'
import * as termRegistry from '../services/termRegistry'
import { setNote as setOfficeNote, useHostedNotes, isAutoStarting } from '../services/hostedOffice'
import { spawnPending, startedHere, spawnOutcome, connectLabel, runHereAnywayBlock, runHereAnywayConfirm } from '../components/office/spawnCount'
import { onPathRemap } from '../services/pathRemap'
import { useAgents, useAgentsLoaded, actions as agentActions } from '@renderer/services/agentStore'
import { ReauthBanner, type RetryOutcome } from '@renderer/components/agent/ReauthHint'
import { runsElsewhere, UNSEEN_LOOP_LOCK_NOTE } from '@renderer/services/model'
import { useAppActions } from '../services/appActions'
import { useAdvancedMode } from '../services/advancedMode'
import { usePinnedAgents } from '../services/pinnedAgents'
import { useOfficeEventsFeed } from '../services/officeEventsFeed'
import { useModelCatalog, modelLabel } from '@renderer/lib/providers'
import { providerFamily, providerWaitOf, type AgentState, type ProviderWait } from '@renderer/services/model'
import { characterProviderWait, officeOutages } from '../services/providerOutageView'
import { waitDetail } from '../../../shared/providerOutage'
import { ProviderOutageBanner } from '../components/office/ProviderOutageBanner'
import { WakeUndecidedLine } from '../components/office/WakeControl'

/** The loop a failed Connect can bring back, when the main process sent one. */
function restartTarget(v: object): { path: string; provider?: string } | null {
  if (!('restartPrevious' in v)) return null
  const prev = (v as { restartPrevious?: unknown }).restartPrevious
  if (!prev || typeof prev !== 'object' || !('path' in prev) || typeof (prev as { path?: unknown }).path !== 'string') return null
  const provider = (prev as { provider?: unknown }).provider
  return { path: (prev as { path: string }).path, ...(typeof provider === 'string' && provider ? { provider } : {}) }
}

/** Default height of the card grid / table above the stream: two whole card rows. */
const OFFICE_GRID_H = 296

/**
 * OfficeView — SCREEN 2c. One stream at a time (not 3 scrolling columns).
 *
 * Office rail (282) + office detail (character grid + focused-agent stream +
 * shared office room). Stage-S3 of the services refactor: this view now CONSUMES
 * services/officeService (connection + office list + per-character conversation)
 * and services/termRegistry (Operate/log PTY lifecycle) instead of owning that
 * state locally. The connection probe, the 8s office-list poll, the normalize /
 * empty-poll / auth-expiry keep-alive guards, and the shared conversation poll all
 * live in officeService now; the open-terminal list (terms/activeId/endedIds), the
 * per-office bucketing, the reap-after-3-absent reconcile, and `stopAll` live in
 * termRegistry (which OWNS term ids so the PTYs survive this view's unmount).
 *
 * What stays here (view concerns): the login form + connect/reconnect UX, office &
 * character SELECTION, the spawn/stop office API calls (their term panes are opened/
 * closed via the registry), the local read-only log-text buffer (not in this stage's
 * scope), and rendering <TerminalTabs> — one per term-owning office, ALL kept mounted
 * and display-toggled by selection (a mounted pty pane === a live PTY; unmounting one
 * SIGKILLs it, so switching offices must never unmount another office's panes).
 */
const EMPTY_AGENTS: OfficeAgent[] = []


/** Shallow equality for the per-agent latest-event label map. */
/** One tracked local workspace, as the Office view needs it (see rebuildLocal). */
type LocalEntry = LocalRef & { /** The office places it on another computer, and no loop for it was found here. */ elsewhere?: boolean; /** A loop for it was found on this computer. */ hereLoop?: boolean; activity: string; text?: string; since?: number; lastActivity?: number; authMessage?: string; authProvider?: string; path?: string; providerWait?: ProviderWait }

const NO_OFFICES: OfficeGroup[] = []

function sameStringMap(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [k, v] of a) if (b.get(k) !== v) return false
  return true
}
export function OfficeView({ visible = true }: { visible?: boolean } = {}): React.JSX.Element {
  // ── typed app-actions bus (stop-all subscription + open-agent dispatch) ──
  const actions = useAppActions()
  // Advanced gates the Team bulk toolbar (select-all + Set model…). Add agent,
  // per-character ⚙, Connect all / Stop all stay in Basic.
  const { advanced } = useAdvancedMode()
  // ── connection + office list + conversations (owned by officeService) ──
  const office = officeService.useOffice()
  // ── open Operate/log terminals (owned by termRegistry) ──
  const { terms: allTerms, activeId, endedIds, exitById, notice } = termRegistry.useTerms()
  // One-line notes from a hosted office following its roster (leader added/removed someone).
  const hostedNotes = useHostedNotes()
  // Make any character the team leader / remove it (card ⋯ menu; owner-only).
  const { change: changeLeader } = useLeaderChange()
  // A leader change (from anywhere) also saved the office's "include a team leader"
  // preference: drop this view's local switch choice and stale ⚡ note for it, so
  // the next spawn follows the office (a cleared leader isn't re-added).
  useEffect(() => officeService.onLeaderChanged((slug) => {
    const drop = <T,>(prev: Record<string, T>): Record<string, T> => {
      if (!(slug in prev)) return prev
      const n = { ...prev }; delete n[slug]; return n
    }
    setLeaderChoices(drop)
    setLeaderNotes(drop)
  }), [])

  // ── login form (local editable fields; seeded from the resolved connection) ──
  const [base, setBase] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [ssoRequired, setSsoRequired] = useState(false)
  const [ssoIdp, setSsoIdp] = useState<string | null>(null)

  // ── selection ──
  const [selectedSlug, setSelectedSlug] = useState('')
  // The office the user last selected, kept over restarts (main's app-settings.json).
  // null = not read yet. Only selectOffice writes it, never the automatic pick below.
  const [remembered, setRemembered] = useState<string | null>(null)
  // An office opened from outside (a launch) stays selected until the list
  // includes it. A later click on a different office clears the hold.
  const pinnedOpenRef = useRef('')
  const selectOffice = useCallback((slug: string) => {
    if (pinnedOpenRef.current && pinnedOpenRef.current !== slug) pinnedOpenRef.current = ''
    goneRef.current = false
    setGoneOffice(null)
    setSelectedSlug(slug)
    setRemembered(slug)
    void window.api.setSettings({ lastOffice: slug }).catch(() => undefined)
  }, [])
  useEffect(() => {
    const got = (slug: string): void => setRemembered((prev) => prev ?? slug) // a click meanwhile wins
    window.api.getSettings().then((s) => got(s.lastOffice ?? ''), () => got(''))
  }, [])
  const [focusedId, setFocusedId] = useState('')

  // ── office sub-view: the per-character "Team" workspace vs the unified "Room" ──
  const [officeTab, setOfficeTab] = useState<'team' | 'room'>('team')
  // ── Team workspace layout: the CharacterCard grid ("cards"), the sortable agents
  //    table ("table"), or the chat-centric sidebar + large chat pane ("chat").
  //    Persisted per-viewer; anything else stored falls back to cards. localStorage
  //    is best-effort (private windows throw), mirroring the Events-panel toggle. ──
  const [officeViewMode, setOfficeViewMode] = useState<OfficeViewMode>(() => {
    try {
      const stored = localStorage.getItem('autodev.officeViewMode')
      // Modern is chat-first: with no choice saved yet an office opens on Chat.
      if (stored == null && initialSkin() === 'modern') return 'chat'
      return parseViewMode(stored)
    } catch { return 'cards' }
  })
  // Cards and Table share the toolbar, the resizable list area and the panel below.
  const listMode = officeViewMode !== 'chat'
  const setViewMode = useCallback((m: OfficeViewMode) => {
    setOfficeViewMode(m)
    try { localStorage.setItem('autodev.officeViewMode', m) } catch { /* ignore */ }
  }, [])
  // Switching office, Team/Room, or Cards/Table/Chat must not leave a card menu
  // floating over the new view. The menu session also listens for layer changes.
  useEffect(() => { dismissMenus() }, [selectedSlug, officeTab, officeViewMode])

  // ── per-character SETTINGS editor (provider / model / name) ──
  const [settingsCharId, setSettingsCharId] = useState('')
  const onCharacterFolderSaved = useCallback((id: string) => { characterFolders.invalidate((r) => r.id === id); void officeService.refresh() }, [])
  // Per-agent EVENTS modal (item 7): the id of the character whose events modal is
  // open (the enriched EventsPanel, agent-locked, with search + paging).
  const [eventsCharId, setEventsCharId] = useState('')
  // The character whose in-app Rename / Delete dialog is open (by id, resolved from
  // the live list so it survives polls). Both reached from the card's ⋯ menu.
  const [renameCharId, setRenameCharId] = useState('')
  const [deleteCharId, setDeleteCharId] = useState('')
  // The grok character whose provider-aware "Sign in to grok" modal is open (item 2).
  const [signInAgent, setSignInAgent] = useState<OfficeAgent | null>(null)
  const [signInRetrying, setSignInRetrying] = useState(false)

  // ── bulk selection of characters (ids) + the two office-window management modals:
  //    a bulk Set-model over the selection, and a single-character Add. ──
  const [bulkSelected, setBulkSelected] = useState<Set<string>>(new Set())
  const [showBulkModel, setShowBulkModel] = useState(false)
  const [showBulkMcp, setShowBulkMcp] = useState(false)
  const [showAddChar, setShowAddChar] = useState(false)
  // Whether the live Events side-panel is shown (Team tab). Toggleable + persisted
  // per-viewer; defaults ON. localStorage is best-effort (private windows throw).
  // User-resizable panels (drag the hairlines; double-click resets). Persisted per machine.
  // Folded rail sections a viewer opened (per viewer; folded unless opened).
  const [openSections, setOpenSections] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem('autodev.office.openSections') ?? '[]') as string[]) } catch { return new Set() }
  })
  const toggleSection = useCallback((key: string) => {
    setOpenSections((prev) => {
      const next = new Set(prev)
      if (!next.delete(key)) next.add(key)
      try { localStorage.setItem('autodev.office.openSections', JSON.stringify([...next])) } catch { /* ignore */ }
      return next
    })
  }, [])
  const [railW, setRailW] = usePersistedSize('autodev.office.railW', 282, 200, 520)
  // 296 = two whole rows of cards. The old 260 cut the second row through its
  // footer, so a six-character office opened with half its buttons out of view.
  const [gridH, setGridH] = usePersistedSize('autodev.office.gridH', OFFICE_GRID_H, 72, 1200)
  const [eventsW, setEventsW] = usePersistedSize('autodev.office.eventsW', 320, 220, 720)
  const gridRef = useRef<HTMLDivElement>(null)
  const tableRef = useRef<HTMLDivElement>(null)
  const [showEvents, setShowEvents] = useState<boolean>(() => {
    try { return localStorage.getItem('autodev.showEvents') !== '0' } catch { return true }
  })
  // ── Modern skin ──────────────────────────────────────────────────────────
  // The office rail (cards) and the Chat view's character list are replaced by
  // ONE navigator in the app sidebar (components/modern/OfficeNavigator), rendered
  // from here through a portal so this view stays the single owner of the office
  // data and actions. The header shrinks to the office name, one view switch and
  // the primary action; the rest sits behind its ··· menu ("Office details").
  const modern = useSkin().skin === 'modern'
  const modernRef = useRef(modern)
  modernRef.current = modern
  const navRowsRef = useRef<Map<string, NavRowView>>(new Map())
  const sidebar = useSidebar()
  const windowWidth = useWindowWidth()
  const [officeDetailsOpen, setOfficeDetailsOpen] = useState(false)
  // Modern keeps its own Events choice: the panel is optional there and starts closed.
  const [modernEvents, setModernEvents] = useState<boolean>(() => {
    try { return localStorage.getItem('autodev.modern.showEvents') === '1' } catch { return false }
  })
  const toggleEvents = useCallback(() => {
    if (modernRef.current) {
      setModernEvents((v) => {
        try { localStorage.setItem('autodev.modern.showEvents', v ? '0' : '1') } catch { /* ignore */ }
        return !v
      })
      return
    }
    setShowEvents((v) => {
      const next = !v
      try { localStorage.setItem('autodev.showEvents', next ? '1' : '0') } catch { /* ignore */ }
      return next
    })
  }, [])

  // ── spawn / operate (progress + action-level errors) ──
  const [operatingId, setOperatingId] = useState('')
  // One character's Stop is in flight. Cleared when the call ends so a failed
  // stop can be tried again — the button must not stay on "Stopping…" forever.
  const [stoppingId, setStoppingId] = useState('')
  const [spawningOffice, setSpawningOffice] = useState('')
  // Bumped after a spawn / remove so the "Agents will be created in …" strip re-reads
  // (folder now exists, free space changed).
  const [targetRev, setTargetRev] = useState(0)
  const [stoppingOffice, setStoppingOffice] = useState('')
  // Destructive "Remove office" busy flag — kept separate from stoppingOffice so a
  // remove-in-flight never wedges the Stop-all button (and vice-versa).
  const [removingOffice, setRemovingOffice] = useState('')
  const [spawnedOffices, setSpawnedOffices] = useState<Set<string>>(new Set())
  // "Include a team leader" for ⚡ Spawn office, per office. Absent = untouched →
  // the office's saved preference (office.withLeader), else roster size (ON for 2+). Notes = what happened on the last spawn.
  const [leaderChoices, setLeaderChoices] = useState<Record<string, boolean>>({})
  const [leaderNotes, setLeaderNotes] = useState<Record<string, { text: string; tone: 'ok' | 'warn'; outcome?: string }>>({})
  // The connected office server has no leader endpoint (older server) → stop asking
  // and hide the switch for the rest of the session.
  const [leaderUnsupported, setLeaderUnsupported] = useState(false)
  // Errors surfaced by an explicit action (operate/spawn/stop/create). The list/auth
  // keep-alive notices come from officeService (`listError`) and the reap notice from
  // termRegistry (`notice`); all three share the rail's error box.
  const [actionErr, setActionErrRaw] = useState('')
  // A Connect that stopped a running loop and then failed to start. The button
  // brings that loop back (`autodev start` in the same folder). Any other error
  // clears it — the offer belongs to this failure only.
  const [restartPrev, setRestartPrev] = useState<{ path: string; provider?: string } | null>(null)
  const setActionErr = (msg: string): void => { setActionErrRaw(msg); setRestartPrev(null) }
  const offerRestart = (msg: string, prev: { path: string; provider?: string }): void => {
    setActionErrRaw(msg)
    setRestartPrev(prev)
  }
  // Create-office failure, shown inline at the Create button (e.g. the workspace
  // folder's drive isn't connected) instead of in the rail's connection box.
  const [createErr, setCreateErr] = useState('')

  // ── new office (inline) ──
  const [showNewOffice, setShowNewOffice] = useState(false)
  const [newOfficeName, setNewOfficeName] = useState('')
  const [newOfficeDesc, setNewOfficeDesc] = useState('')
  const [genStarter, setGenStarter] = useState(false) // generate a starter team so the office isn't empty
  const [starterLeader, setStarterLeader] = useState(true) // starter team is 4 agents → leader ON by default
  const [creatingOffice, setCreatingOffice] = useState(false)

  const [steerToast, setSteerToast] = useState('')
  // The Modern sidebar's "+ → New office" opens the same form the rail button does.
  useEffect(() => onNewOfficeRequest(() => setShowNewOffice(true)), [])

  // ── read-only live log stream (local buffer — reuses the SAME agent:log IPC the
  //    sidebar uses). NOT part of this stage's service migration; kept view-local so
  //    the log panes keep their exact behavior. ──
  const logsRef = useRef<Map<string, string>>(new Map())
  const logListeners = useRef<Set<() => void>>(new Set())
  const subscribeLog = useCallback((cb: () => void) => {
    logListeners.current.add(cb)
    return () => { logListeners.current.delete(cb) }
  }, [])
  const getLog = useCallback((path: string) => logsRef.current.get(path) || '', [])
  useEffect(() => {
    const off = window.api.onAgentLog(({ path, line }) => {
      const prev = logsRef.current.get(path) || ''
      let next = prev + line
      if (next.length > 20000) next = next.slice(next.length - 20000)
      logsRef.current.set(path, next)
      logListeners.current.forEach((cb) => cb())
    })
    return () => { off?.() }
  }, [])

  // Prune log buffers whose tracked loop is gone (office stopped / log pane closed) so
  // the Map can't grow unbounded across spawn/stop cycles. Diff against the live set
  // (live log-term paths from the registry), never a size gate. Re-run on registry-term
  // change AND on every list change: onAgentLog can append to a path that no longer owns
  // a term, and that buffer would otherwise linger until `terms` next changed.
  useEffect(() => {
    const live = new Set(allTerms.filter((t) => t.kind === 'log' && t.path).map((t) => t.path as string))
    for (const p of logsRef.current.keys()) if (!live.has(p)) logsRef.current.delete(p)
  }, [allTerms, office.agents])

  // Explicit old→new map from a workspace-folder move (authoritative; the registry
  // re-points the panes itself) — carry each log's text over to its new key so the
  // pane keeps its history above the restarted loop's output.
  useEffect(() => onPathRemap((map) => {
    // Workspace folders moved: the agents table's Folder column re-reads them.
    characterFolders.invalidate()
    for (const { from, to } of map) {
      const old = logsRef.current.get(from)
      if (old == null) continue
      logsRef.current.set(to, old + (logsRef.current.get(to) || ''))
      logsRef.current.delete(from)
    }
    logListeners.current.forEach((cb) => cb())
  }), [])

  // Fallback when no explicit map arrived: after a workspace-folder move (Settings) the office loops restart in NEW folders.
  // Re-point any open log pane at its character's current tracked path (matched by
  // office slug + office agent id) so the restarted loop's output keeps streaming
  // instead of the pane freezing on the old folder's "loop exited" line.
  const trackedAgents = useAgents()
  useEffect(() => {
    const byKey = new Map<string, string>()
    for (const a of trackedAgents) {
      if (a.officeSlug && a.officeAgentId) byKey.set(`${a.officeSlug.toLowerCase()}\u0000${a.officeAgentId.toLowerCase()}`, a.path)
    }
    if (!byKey.size) return
    termRegistry.retargetLogs((slug, agentId) => byKey.get(`${slug.toLowerCase()}\u0000${String(agentId).toLowerCase()}`))
  }, [trackedAgents])

  // ── IMMEDIATE local working signal ───────────────────────────────────────
  // The office character grid is fed by the 8s office-presence poll (office.agents),
  // so a task an agent JUST picked up doesn't show until the next poll. Merge in the
  // app's LOCAL AgentState.activity — driven from each tracked workspace's
  // hooks-events.jsonl and pushed via `agent:updated` within ~1s — so the card flips
  // to a prominent "Working…" the instant the agent starts, not up to 8s later.
  // Keyed by the office endpoint slug AND the office agent id (either can match an
  // office character). Only locally-tracked agents (loop / operate) appear here; a
  // purely-remote character is absent → the card falls back to office status.
  const localAgentsRef = useRef<AgentState[]>([])
  const workingSinceRef = useRef<Map<string, number>>(new Map())
  // Last-activity clock, derived from the SAME live `agent:updated` activity stream
  // (no new data path): remember each agent's current activity + when it last CHANGED.
  // A change we actually witness stamps `ts=now` — so a working→idle transition gives a
  // truthful "idle · Nm ago". A never-seen-transition agent (idle since app start) keeps
  // ts undefined → the card shows a plain "idle" with no fabricated time.
  const lastActivityRef = useRef<Map<string, { activity: string; ts?: number }>>(new Map())
  const [localByKey, setLocalByKey] = useState<LocalIndex<LocalEntry>>(new Map())
  // The local entry for an office character. Office-aware (see localMatch): a slug
  // is only unique inside its office, so this never hands a character the folder —
  // and the chat recipient — of a same-named character in another office.
  const localOf = useCallback((a: OfficeAgent): LocalEntry | undefined => findLocal(localByKey, a), [localByKey])
  // Same-host loop keys (Part A): office-agent slugs/ids of autodev loops RUNNING ON
  // THIS MACHINE that the app never spawned/added (a terminal `autodev office`, an
  // app office-spawn, a loop under another user, or an operated row dropped on
  // restart). Discovered by scanning /proc in the main process — distinct from
  // `localByKey` (registry-tracked workspaces) and carrying NO activity, so it only
  // answers "is this character local?" without overriding its working/idle verdict.
  //
  // Each key now also carries the OWNER of the loop process ({ ownerUid, ownerUser,
  // foreign }) so an office whose only same-host loops belong to ANOTHER Linux
  // account can be split into its own sidebar section. A foreign loop still counts
  // as local/same-host (the Map's `.has` drives the same "is this character local?"
  // verdict as the old Set did) — the tag is purely for DISPLAY grouping.
  // Same-host loops this app didn't spawn + on-disk office footprint — now owned by
  // the shared, focus-gated localLoopsService (ONE poller that pauses when the app
  // is blurred/hidden or the Office tab is backgrounded), replacing OfficeView's old
  // always-on 4s discoverLocalLoops interval. Keyed by office-agent slug AND id.
  const localLoopOwners = localLoopsService.useLocalLoops()
  // The same-host loop that runs an office character, office-aware like localOf.
  const loopOf = useCallback((a: OfficeAgent) => findLocal(localLoopOwners, a), [localLoopOwners])
  // Office slugs (lower-cased) with an on-disk workspace under ~/.autodev-app/offices
  // on THIS machine — the "genuinely materialized here" signal. Offices are
  // account-wide, so without this an OFFLINE account office with no local footprint
  // would still be filed under "On this machine". Also from localLoopsService (it
  // refreshes on onAgentsChanged, so office spawn/remove updates it promptly).
  const localOfficeSlugs = localLoopsService.useLocalOfficeSlugs()
  const rebuildLocal = useCallback(() => {
    const now = Date.now()
    const next: LocalEntry[] = []
    for (const a of localAgentsRef.current) {
      // Track when each agent entered 'working' so the card can show elapsed when no
      // narration is available; clear it the moment it stops working.
      if (a.activity === 'working') { if (!workingSinceRef.current.has(a.path)) workingSinceRef.current.set(a.path, now) }
      else workingSinceRef.current.delete(a.path)
      // Stamp the last-activity clock on a witnessed activity transition (first sight
      // records the value only, with no time, so we never invent a "just now").
      const prevAct = lastActivityRef.current.get(a.path)
      if (!prevAct) lastActivityRef.current.set(a.path, { activity: a.activity, ts: undefined })
      else if (prevAct.activity !== a.activity) lastActivityRef.current.set(a.path, { activity: a.activity, ts: now })
      const entry: LocalEntry = {
        activity: a.activity,
        elsewhere: runsElsewhere(a),
        hereLoop: a.localLoop === true,
        text: (a.currentTask || '').trim() || undefined,
        since: workingSinceRef.current.get(a.path),
        lastActivity: lastActivityRef.current.get(a.path)?.ts,
        authMessage: a.authMessage,
        authProvider: a.authProvider || a.provider,
        providerWait: a.activity === 'provider-wait' ? a.providerWait ?? providerWaitOf(a) : undefined,
        // The local workspace path (loop/operate cwd) so the Chat view can resolve
        // this office character to a ChatTab without a second fleet lookup.
        path: a.path,
        // What ties this folder to ONE office character (localMatch).
        officeSlug: a.officeSlug,
        officeAgentSlug: a.officeAgentSlug,
        officeAgentId: a.officeAgentId,
        folderOffice: a.folderOffice,
        folderAgentId: a.folderAgentId
      }
      if (a.officeAgentSlug || a.officeAgentId || a.folderAgentId) next.push(entry)
    }
    setLocalByKey(indexLocal(next))
  }, [])
  // The local fleet now comes from the SHARED agentStore (ONE visibility-gated
  // listAgents poll + onAgentsChanged/onAgentUpdated subscription for the whole app)
  // instead of OfficeView running its own duplicate poll + listeners — that was a
  // second independent caller of the main process's list() (fix #3). Re-derive
  // localByKey whenever the fleet array changes; the activity clocks (workingSince /
  // lastActivity, in refs) are maintained inside rebuildLocal exactly as before. The
  // /proc loop discovery + on-disk office footprint are owned by localLoopsService
  // above (the old always-on 4s interval is gone). All three sources already pause
  // when the app is blurred/hidden, and refresh promptly on return.
  const agents = useAgents()
  const agentsLoaded = useAgentsLoaded()
  // Set together with localByKey, so "known" is never seen before the data is.
  const [fleetKnown, setFleetKnown] = useState(false)
  useEffect(() => {
    localAgentsRef.current = agents
    rebuildLocal()
    if (agentsLoaded) setFleetKnown(true)
  }, [agents, agentsLoaded, rebuildLocal])

  /**
   * Why this app's Connect pane for the character ended, or null when a live
   * (non-login) pane is up or none has ended. A live pane clears the overlay.
   */
  const endedSessionFor = useCallback((a: OfficeAgent): SessionEnd | null => {
    // Something else runs it now (Connect all, another computer): the old pane's
    // reason is history and must not hide a live, working character.
    if (a.online) return null
    const baseId = `op-${a.officeSlug}-${a.id}`
    // A login pane is `op-<slug>-<id>-login`. It is neither the base id nor
    // `base#…`, so it is already left out. Do not also drop ids that contain
    // the letters "-login" — an office slug can be "login".
    const operate = allTerms.filter((x) => x.id === baseId || x.id.startsWith(`${baseId}#`))
    if (operate.some((x) => !endedIds.has(x.id))) return null
    let latest: SessionEnd | null = null
    let latestAt = -1
    for (const x of operate) {
      if (!endedIds.has(x.id)) continue
      const end = exitById[x.id]
      if (!end || paneEndKind(end.reason) == null) continue
      const at = Number(x.id.split('#')[1] || 0)
      if (!latest || at >= latestAt) { latest = end; latestAt = at }
    }
    return latest
  }, [allTerms, endedIds, exitById])

  /** Merge the office character with its immediate local signal → the card's
   *  working verdict + activity line + working-since. */
  const workingFor = useCallback((a: OfficeAgent): { working: boolean; text?: string; since?: number; lastActivity?: number; needsAuth: boolean; authMessage?: string; authProvider?: string; wait?: ProviderWait } => {
    const ended = endedSessionFor(a)
    const paneAuth = ended?.reason === 'needs-auth'
    const paneOverlay = paneEndKind(ended?.reason) != null
    // Run by the user's own session: main already put that session's state in the row. A
    // local entry would be the character's OLD AutoDev folder, which says nothing here.
    if (a.ownSession?.setUp) {
      const busy = !paneOverlay && characterWorking(a)
      return { working: busy, text: busy ? workingText(a.status) : undefined, lastActivity: a.ownSession.lastMessageAt, needsAuth: paneAuth }
    }
    const local = localOf(a)
    // Provider outage: the local hooks (works with no office at all) or the office's
    // own report (officeAgentProviderWait adapter). A waiting loop is not working.
    const wait = characterProviderWait(a, local)
    // Sign-in needed: a folder here answers through main (which already folds in the
    // office's signal for a loop it cannot see); a character with no folder here has
    // only the office's own attention / signIn to go by.
    const needsAuth = paneAuth || (local?.path ? local.activity === 'needs-auth' : !!a.signIn && a.online)
    const authProvider = local?.authProvider || a.signIn?.provider
    if (wait) return { working: false, lastActivity: local?.lastActivity, needsAuth, authMessage: local?.authMessage, authProvider, wait }
    const working = paneOverlay ? false : characterWorking(a, local?.activity)
    // Prefer the office's own live narration (status) as the "what it's doing" line;
    // else the local current task. Never fabricated — undefined falls back to "Working…".
    const text = working ? workingText(a.status, local?.text) : undefined
    return { working, text, since: local?.since, lastActivity: local?.lastActivity, needsAuth, authMessage: local?.authMessage, authProvider }
  }, [localByKey, endedSessionFor])

  // Office-agent ids that are working right now, for the rail's breathing segment
  // ticks. Ids are globally unique so one set serves every OfficeCard.
  const workingAgentIds = useMemo(() => {
    const s = new Set<string>()
    for (const a of office.agents) {
      if (a.ownSession?.setUp) { if (characterWorking(a)) s.add(a.id); continue }
      const local = localOf(a)
      if (!characterProviderWait(a, local) && characterWorking(a, local?.activity)) s.add(a.id)
    }
    return s
  }, [office.agents, localByKey])

  // Mirror the office tab's foreground state into the services so they pause/resume:
  // officeService (the office-list poll, ticks while connected AND visible) and
  // localLoopsService (the /proc + fs footprint poll, ticks while active AND visible).
  useEffect(() => {
    officeService.setVisible(visible)
    localLoopsService.setVisible(visible)
  }, [visible])
  // Modern lists the offices in the app sidebar on every screen. That needs no
  // poller of its own: main already sweeps office presence on its focus-aware timer
  // and announces a change (`agents:changed`). While the Office tab is NOT showing we
  // re-read the list on that signal only — it comes from the sweep main just did —
  // and at most once per 8s. The /proc loop scan stays an Office-tab-only cost: the
  // sidebar rows do not use it.
  useEffect(() => {
    if (!modern || visible) return
    let last = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    const run = (): void => { timer = null; last = Date.now(); void officeService.syncList() }
    const ask = (): void => {
      if (timer) return
      timer = setTimeout(run, Math.max(0, 8000 - (Date.now() - last)))
    }
    const off = window.api.onAgentsChanged(ask)
    // An office created or renamed elsewhere changes no presence, so main sends no
    // signal for it: also re-read once whenever the window becomes active again.
    const offFocus = subscribeWindowActive(() => { if (isWindowActive()) ask() })
    return () => { off?.(); offFocus(); if (timer) clearTimeout(timer) }
  }, [modern, visible])

  // Seed the login form's Server URL / Email from the resolved connection ONCE (so a
  // known-but-not-connected session pre-fills the form). Never clobbers user typing.
  const seededRef = useRef(false)
  useEffect(() => {
    if (seededRef.current) return
    if (office.base || office.email) {
      if (office.base) setBase(office.base)
      if (office.email) setEmail(office.email)
      seededRef.current = true
    }
  }, [office.base, office.email])

  const grouped = office.offices
  // Office-rail order. Default "Recent" = most-recently-active first (the office's
  // max agent activity from /api/offices). The choice persists per-user.
  const [officeSort, setOfficeSort] = useState<OfficeSort>(() => {
    try {
      const v = localStorage.getItem('autodev.officeSort')
      if (v && OFFICE_SORTS.some((s) => s.id === v)) return v as OfficeSort
    } catch {
      /* private mode / blocked storage — fall back to the default */
    }
    return 'recent'
  })
  useEffect(() => {
    try {
      localStorage.setItem('autodev.officeSort', officeSort)
    } catch {
      /* ignore */
    }
  }, [officeSort])
  const sortedOffices = useMemo(() => sortOffices(grouped, officeSort), [grouped, officeSort])
  const onlineAgentIds = useMemo(
    () => new Set(office.agents.filter((a) => a.online).map((a) => a.id)),
    [office.agents]
  )
  // Team leaders (one per office at most) — spawned-office tabs list theirs first + badge it.
  const leaderAgentIds = useMemo(
    () => new Set(office.agents.filter(isLeaderRow).map((a) => a.id)),
    [office.agents]
  )

  // Effective model as a friendly label for a character card (e.g. "Grok 4"), so a
  // set — or a just-applied bulk-set — model is confirmable in-app without reading
  // the DB. Empty when no model is set (the card omits the line). Mirrors AgentRail's
  // modelNameFor; the catalog is one shared, process-cached fetch.
  const { catalog } = useModelCatalog()
  const modelNameFor = useCallback(
    (a: OfficeAgent): string => (a.model ? modelLabel(catalog, providerFamily(a.provider), a.model) : ''),
    [catalog]
  )

  // Remember every office slug we've ever seen so a term whose office transiently drops
  // out of a poll still resolves to its OWN bucket below (via termRegistry.listForOffice)
  // and keeps its stable `term-<slug>` React key — otherwise its <TerminalTabs> would
  // unmount and SIGKILL a live PTY. Mirrors the pre-refactor seenSlugsRef exactly; the
  // registry owns term ids but does not expose an owning-slug enumeration, so this small
  // accumulator remains a view concern (see notes).
  const seenSlugsRef = useRef<Set<string>>(new Set())
  useEffect(() => { for (const g of grouped) seenSlugsRef.current.add(g.slug) }, [grouped])

  // Offices that currently own at least one open term — each rendered as its own kept-
  // mounted <TerminalTabs> (display-toggled by selection). Includes offices momentarily
  // absent from the poll (via seenSlugsRef) so their live PTY panes are never unmounted.
  const termOffices = useMemo(() => {
    const known = new Set<string>(seenSlugsRef.current)
    for (const g of grouped) known.add(g.slug)
    return [...known].filter((s) => termRegistry.listForOffice(s).length > 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allTerms, grouped])

  // While terminals are open the last office stays up if it drops out of the list:
  // without a selected office the panes unmount, which kills what runs in them.
  const lastGroupRef = useRef<OfficeGroup | undefined>(undefined)
  const selectedGroup = useMemo(
    () => sortedOffices.find((g) => g.slug === selectedSlug) ?? (termOffices.length ? lastGroupRef.current : undefined),
    [sortedOffices, selectedSlug, termOffices]
  )
  useEffect(() => { lastGroupRef.current = selectedGroup }, [selectedGroup])
  const focusedChar = useMemo(
    () => selectedGroup?.agents.find((a) => a.id === focusedId) ?? selectedGroup?.agents[0],
    [selectedGroup, focusedId]
  )

  // ── characters with the user's OWN session (OfficeAgent.ownSession, read by main
  //    from this computer) ── An existing session is only ever SHOWN, in a read-only
  //    tab; nothing is started next to it.
  const openSessionTab = useCallback((a: OfficeAgent, notice?: { open: 'yes' | 'unknown'; reason: string }): void => {
    setFocusedId(a.id)
    setSessionNotice((prev) => (prev[a.id] === notice ? prev : { ...prev, [a.id]: notice }))
    if (a.ownSession) termRegistry.openSession(a.officeSlug, a, a.ownSession.folder, { setUp: a.ownSession.setUp })
  }, [])
  const [sessionNotice, setSessionNotice] = useState<Record<string, { open: 'yes' | 'unknown'; reason: string } | undefined>>({})
  // Keep the tabs in step: the character was given back to AutoDev or removed → its
  // view goes; its folder changed → the view follows.
  useEffect(() => {
    if (!selectedGroup) return
    for (const t of termRegistry.listForOffice(selectedGroup.slug)) {
      if (t.kind !== 'session') continue
      const a = selectedGroup.agents.find((x) => x.id === t.agentId)
      if (!a || (t.ownSession && !a.ownSession?.setUp)) termRegistry.close(t.id)
      else if (a.ownSession) termRegistry.openSession(a.officeSlug, a, a.ownSession.folder, { focus: false, setUp: a.ownSession.setUp })
    }
  }, [selectedGroup])

  // ── pinned / favourite characters (client-side, per-user, per-office) ───────
  // A viewer preference persisted to localStorage (no backend / IPC): pinned cards
  // float to the TOP of this office's grid AND the Chat sidebar (both consume
  // `orderedAgents`). Keyed on the selected office's slug so each office keeps its
  // own set; '' when nothing is selected reads a stable empty set.
  const { pinned: pinnedAgents, isPinned, toggle: togglePin } = usePinnedAgents(selectedGroup?.slug ?? '')
  // Pinned-first STABLE partition: pinned characters keep their existing relative
  // order, then the rest in their existing order — pinning only lifts a card to the
  // top, it never reshuffles the groups. Used for the card grid and the Chat list so
  // the star state and the ordering can never disagree.
  // The team leader stays above pinned cards: the list arrives leader-first from
  // officeService, and pinning only reorders the rest.
  const orderedAgents = useMemo(() => {
    const list = selectedGroup?.agents ?? EMPTY_AGENTS
    if (!pinnedAgents.size) return list
    const pinnedList = list.filter((a) => pinnedAgents.has(a.id))
    if (!pinnedList.length) return list
    return leaderFirst([...pinnedList, ...list.filter((a) => !pinnedAgents.has(a.id))], isLeaderRow)
  }, [selectedGroup, pinnedAgents])

  useEffect(() => {
    if (selectedGroup && !selectedGroup.agents.some((a) => a.id === focusedId)) {
      setFocusedId(selectedGroup.agents[0]?.id ?? '')
    }
  }, [selectedGroup, focusedId])

  // ── live conversation for the focused character (shared poll, owned by the service).
  //    Keyed on STABLE primitives (slug/ref) so it doesn't re-key every 8s poll; paused
  //    (active:false) while the tab is hidden, keeping the last transcript. ──
  const conv = officeService.useOfficeMessages(
    selectedGroup?.slug ?? '',
    focusedChar?.slug ?? '',
    { active: visible }
  )
  const messages = conv.messages

  // ── unified ROOM feed — EVERY character's conversation merged into one
  //    chronological, per-character-tagged stream (shares the same per-character
  //    poll as the focused stream above; polls only while the Room tab is shown). ──
  const roomAgents = selectedGroup?.agents ?? EMPTY_AGENTS
  const roomRefs = useMemo(() => roomAgents.map((a) => a.slug).filter(Boolean), [roomAgents])
  const room = officeService.useOfficeRoom(selectedGroup?.slug ?? '', roomRefs, {
    active: visible && officeTab === 'room'
  })

  // ── per-agent LATEST event (item 6) — folded from the SHARED office-wide events
  //    feed (services/officeEventsFeed — the same poll the Events rail reads, so the
  //    office is fetched once, not twice) into a map of agentId → newest event
  //    one-liner so each CharacterCard can show its latest activity inline. The feed
  //    polls only while the Team tab is visible and the window is active. ──
  const [latestByAgent, setLatestByAgent] = useState<Map<string, string>>(new Map())
  const selectedSlugForEvents = selectedGroup?.slug ?? ''
  const latestOn = visible && officeTab === 'team' && !!selectedSlugForEvents
  const officeFeed = useOfficeEventsFeed(latestOn ? selectedSlugForEvents : '', '', latestOn)
  useEffect(() => {
    if (!latestOn) { setLatestByAgent((prev) => (prev.size === 0 ? prev : new Map())); return }
    // Rows are newest-first; the FIRST occurrence per agentId is its latest.
    const m = new Map<string, string>()
    for (const e of officeFeed.rows) {
      if (e.agentId && !m.has(e.agentId)) {
        // Classic says what the tool did ("Bash: npm test"), not its machine label.
        const label = modern ? (e.tool ? `${e.tool}: ${e.text}` : e.text) : eventPreview(e)
        m.set(e.agentId, label.replace(/\s+/g, ' ').slice(0, 120))
      }
    }
    // Keep the SAME Map when nothing changed (a fresh Map re-renders the whole
    // OfficeView — 0.3.129 CPU fix).
    setLatestByAgent((prev) => (sameStringMap(prev, m) ? prev : m))
  }, [latestOn, officeFeed.rows, modern])

  // ── Chat-view lookups (item: Cards ↔ Chat) — per-character, scoped to the selected
  //    office. `localPathById` maps an office character → the LOCAL workspace path of a
  //    loop/operate session THIS app tracks (so the Chat pane can mount a ChatTab for it;
  //    absent → offer Connect & operate). `lastActivityById` is the witnessed-activity
  //    clock reused for the sidebar row timestamp. Both fold from the same localByKey the
  //    cards' working verdict uses — no new data path. ──
  const chatAgents = selectedGroup?.agents ?? EMPTY_AGENTS
  const localPathById = useMemo(() => {
    const m = new Map<string, string>()
    for (const a of chatAgents) {
      const e = localOf(a)
      if (e?.path) m.set(a.id, e.path)
    }
    return m
  }, [chatAgents, localByKey])
  const lastActivityById = useMemo(() => {
    const m = new Map<string, number>()
    for (const a of chatAgents) {
      const e = localOf(a)
      if (e?.lastActivity) m.set(a.id, e.lastActivity)
    }
    return m
  }, [chatAgents, localByKey])

  // ── live-elsewhere guard ────────────────────────────────────────────────
  // Offices/characters are account-wide (shared across the user's machines), but
  // Operate spawns a LOCAL session on THIS PC — and the office WS is last-wins per
  // slug, so operating a character that's already live on ANOTHER machine would
  // STEAL its session. `isLocalAgent` = this app tracks a local loop/operate session
  // for the character (it appears in the fleet with a workspace path, folded into
  // localByKey) OR same-host loop discovery (Part A) matched a loop running on THIS
  // machine that the app never spawned/added. `liveElsewhere` = the backend reports
  // it online BUT it is not local by either test → NOT managed from this app, so it
  // must be WATCH-ONLY here (no Operate). Conservative by construction: true ONLY when
  // confidently online AND confidently not-local; any uncertainty leaves it false →
  // Operate stays offered (fail open). The copy stays neutral ("not managed here"),
  // never asserting "another PC", for the truly-unknown case discovery can't place.
  // The office's host report places this online character on ANOTHER computer, and
  // nothing here runs it. A folder of it on this computer is then only a leftover:
  // it must not make the character operable / stoppable here (Operate would take its
  // session) or file its office under "On this machine". Absent host report = can't
  // tell = not "another computer".
  const onOtherMachine = useCallback((a: OfficeAgent): boolean =>
    !!a.online && a.hostPlace === 'elsewhere' && !a.ownSession && !loopOf(a) && !localOf(a)?.hereLoop,
  [localByKey, loopOf])
  const isLocalAgent = useCallback((a: OfficeAgent): boolean => {
    if (a.ownSession) return true // the user's own session, in a folder on this machine
    if (onOtherMachine(a)) return false
    const e = localOf(a)
    if (e?.path) return true
    // Also LOCAL when a same-host loop (Part A) is bound to this character — a loop
    // running on THIS machine that the app never spawned/added (terminal `autodev
    // office`, app office-spawn, or under another user). Keyed by the SAME office
    // slug/id the card is matched on, so an untracked-but-local character flips from
    // "on another PC" to a normal, operable local character.
    return !!loopOf(a)
  }, [localByKey, loopOf, onOtherMachine])
  const liveElsewhere = useCallback(
    (a: OfficeAgent): boolean => !!a.online && !isLocalAgent(a),
    [isLocalAgent]
  )
  // This app already runs (or is bringing up) the character — a tracked loop that's
  // up but not online yet, a same-host loop, or one the hosted reconcile just
  // auto-started. "Spawn/Connect N more" never counts these.
  const isStartedHere = useCallback((a: OfficeAgent): boolean => {
    const e = localOf(a)
    return startedHere({
      localActivity: e?.path ? e.activity : undefined,
      sameHostLoop: !!loopOf(a),
      autoStarting: isAutoStarting(a.id)
    })
  }, [localByKey, loopOf])

  // ── office-rail GROUPING ──────────────────────────────────────────────────
  // Local offices ALWAYS sit on top, regardless of the activity Sort — a remote
  // office with recent activity must never float above the user's own machine.
  // Partition the ALREADY-SORTED list (so intra-group order still honors the Sort
  // control) into fixed-order buckets, each office landing in exactly ONE
  // (first match wins, local highest precedence):
  //   • local      — ≥1 agent local to THIS app under the CURRENT Linux account
  //                  (tracked workspace in localByKey OR a NON-foreign same-host loop).
  //   • foreign:<u> — local ONLY via same-host loops owned by ANOTHER account <u>
  //                  (the app can't operate into its home dir — display grouping only).
  //                  One section per owning user, between "On this machine" and
  //                  "Running elsewhere".
  //   • elsewhere  — ONLINE but no same-host local loop at all (running on another
  //                  machine / "not managed here").
  // An OFFLINE office (no online characters) that isn't a foreign other-account one
  // is one of YOUR OWN offices — it belongs under "On this machine" (you're logged
  // in here and can spawn it here), NOT a separate bucket below everything. So it
  // folds into `local` rather than its own trailing "Offline" section. Only a
  // genuinely-remote office (online elsewhere) stays under "Running elsewhere".
  // The current-vs-foreign decision is the pure classifyOfficeLocality (unit-tested);
  // `isTrackedLocal`/`loopOwnerFor` are the two local signals it reads. Memoized like
  // sortedOffices; empty buckets are dropped at render (no header).
  const officeSections = useMemo(() => {
    const isTrackedLocal = (a: OfficeAgent): boolean =>
      !!(a.ownSession || (localOf(a)?.path && !onOtherMachine(a)))
    const loopOwnerFor = (a: OfficeAgent): LocalLoopOwner | undefined => loopOf(a)

    const local: OfficeGroup[] = []
    const foreignByUser = new Map<string, OfficeGroup[]>()
    const elsewhere: OfficeGroup[] = []
    const otherOffices: OfficeGroup[] = []
    for (const g of sortedOffices) {
      const loc = classifyOfficeLocality(g, isTrackedLocal, loopOwnerFor)
      if (loc.kind === 'current') local.push(g)
      else if (loc.kind === 'foreign') {
        const arr = foreignByUser.get(loc.user) ?? []
        arr.push(g)
        foreignByUser.set(loc.user, arr)
      } else if (g.onlineCount > 0) elsewhere.push(g)
      // Offline + not foreign: "On this machine" ONLY when it actually has a local
      // footprint here (an on-disk ~/.autodev-app/offices/<slug> this app spawned or
      // operated). Offices are account-wide, so an offline office with no local dir is
      // NOT here — it's merely spawnable here — and goes under "Your other offices"
      // instead of inflating "On this machine" with the whole account.
      else if (localOfficeSlugs.has(g.slug.toLowerCase())) local.push(g)
      else otherOffices.push(g)
    }

    const foreignUsers = [...foreignByUser.keys()].sort((a, b) => a.localeCompare(b))
    const foreignSections = foreignUsers.map((u) => ({
      key: `foreign:${u}`,
      // One foreign account → keep it visibly part of "on this machine"; several →
      // a per-user header so the rail stays unambiguous.
      label: foreignUsers.length === 1 ? `On this machine · other account (${u})` : `${u} · other account`,
      offices: foreignByUser.get(u) as OfficeGroup[],
      collapsible: true
    }))

    // Yours first. Offices other people run (another account here, or another computer)
    // come last and start folded; their headers toggle them.
    return [
      { key: 'local', label: 'On this machine', offices: local, collapsible: false },
      // Account offices with no footprint on this machine (offline, never spawned
      // here). Still spawnable — Spawn materializes the workspace — just not claimed
      // as already-present. Keeps "On this machine" honest.
      // "other" only means something next to another group — alone it read as if
      // the user's offices lived somewhere else.
      {
        key: 'other',
        label: local.length || elsewhere.length || foreignSections.length ? 'Your other offices' : 'Your offices',
        offices: otherOffices,
        collapsible: false
      },
      ...foreignSections,
      { key: 'elsewhere', label: 'Running elsewhere', offices: elsewhere, collapsible: true }
    ]
  }, [sortedOffices, localByKey, loopOf, localOfficeSlugs])

  // Keep the selection valid (rules: officePick.ts).
  const machineScanned = localLoopsService.useScanned()
  // The office being viewed vanished from the list (deleted, or access removed):
  // say so instead of silently opening another office's first character.
  const seenOfficeRef = useRef<{ slug: string; name: string } | null>(null)
  const [goneOffice, setGoneOffice] = useState<{ slug: string; name: string } | null>(null)
  // Set in the same effect pass, so the pick below sees it without waiting a render.
  const goneRef = useRef(false)
  useEffect(() => {
    if (!office.loaded) return
    const cur = sortedOffices.find((g) => g.slug === selectedSlug)
    if (cur) { seenOfficeRef.current = { slug: cur.slug, name: cur.name }; return }
    const seen = seenOfficeRef.current
    if (selectedSlug && seen?.slug === selectedSlug && sortedOffices.length > 0) {
      seenOfficeRef.current = null
      goneRef.current = true
      setGoneOffice(seen)
      setSelectedSlug('')
    }
  }, [sortedOffices, selectedSlug, office.loaded])
  useEffect(() => {
    // While the "was deleted" note shows, nothing is picked for the user.
    if (goneOffice || goneRef.current) return
    const requested = pinnedOpenRef.current
    // Once the opened office is actually in the list, ordinary rules take over
    // (a later deletion must not stay glued to a slug that is gone).
    if (requested && sortedOffices.some((g) => g.slug === requested)) pinnedOpenRef.current = ''
    const hold = pinnedOpenRef.current
    setSelectedSlug((current) => pickOffice({
      current,
      remembered: remembered ?? '',
      offices: sortedOffices,
      local: officeSections.find((s) => s.key === 'local')?.offices ?? [],
      ready: office.loaded && remembered !== null,
      localReady: machineScanned && fleetKnown,
      requested: hold
    }))
  }, [sortedOffices, officeSections, remembered, office.loaded, machineScanned, fleetKnown, goneOffice])

  // Office slug → the OTHER OS account on this computer it lives under (from the
  // foreign sections above). Such an office runs there: watch + Open map only here.
  const otherAccountOf = useMemo(() => {
    const m = new Map<string, string>()
    for (const sec of officeSections) {
      if (!sec.key.startsWith('foreign:')) continue
      for (const g of sec.offices) m.set(g.slug, sec.key.slice('foreign:'.length))
    }
    return m
  }, [officeSections])

  // Narrow Modern windows keep the office header on one line: the title ellipsizes and
  // Stop all, events, and the other-account note move into the ··· menu. The note is
  // long, so an office run under another account collapses at a wider window.
  const collapseHeader = modern && collapseOfficeHeader(windowWidth, sidebar.rail, !!selectedGroup && otherAccountOf.has(selectedGroup.slug))
  // Too narrow for the "2/3 live" count too (820 with the sidebar open): the title keeps the room.
  const tightHeader = modern && tightOfficeHeader(windowWidth, sidebar.rail)

  // An auth error hit by an explicit action (operate/spawn/stop). Route it through the
  // service's list refresh so the SAME keep-alive-aware guard applies: an immediate
  // officeAgents() will re-hit the auth error and officeService resolves it (soft
  // reconnect notice while live terms exist; otherwise drop to the login form).
  const handleAuthExpiry = useCallback((): void => { void officeService.refresh() }, [])

  // ── connect ──
  const connect = useCallback(async (server?: string) => {
    const r = await officeService.connect(server || base, email, password)
    if ('ssoRequired' in r && r.ssoRequired) {
      // The password is not used for this account. Don't keep it in memory or refill it.
      setPassword('')
      setSsoRequired(true)
      setSsoIdp(r.idpName ?? null)
      return
    }
    setSsoRequired(false)
    setSsoIdp(null)
    if (!('error' in r)) setPassword('')
  }, [base, email, password])
  const [browserBusy, setBrowserBusy] = useState(false)
  const connectBrowser = useCallback(async (server?: string, via?: 'google' | 'github') => {
    setBrowserBusy(true)
    try {
      await officeService.connectOAuth(server || base.trim() || 'https://app.pixeloffice.org', via)
    } finally {
      setBrowserBusy(false)
    }
  }, [base])
  const cancelBrowser = useCallback(() => { void window.api.oauthCancel() }, [])

  // Rail error-box actions. Retry re-fetches the list; Reconnect re-auths in place when
  // live terminals exist (keeping them running) and only drops to login otherwise — both
  // clear the transient notices first.
  const onRetry = useCallback((): void => {
    setActionErr(''); termRegistry.clearNotice(); void officeService.refresh()
  }, [])
  const onReconnect = useCallback((): void => {
    setActionErr(''); termRegistry.clearNotice(); void officeService.reconnect()
  }, [])

  // "Stop all" broadcast (FleetView → appActions.stopAll): kill every Operate PTY via
  // the registry (log terms/tracked loops untouched). The registry owns the kill now, so
  // this works whether or not any pane is mounted.
  useEffect(() => {
    return actions.subscribeStopAll(() => termRegistry.stopAll())
  }, [actions])

  // A launch (or any openOffice) names the office to show. Delivered on subscribe,
  // including a slug that was held until this view mounted.
  useEffect(() => {
    return actions.subscribeOpenOffice((slug) => {
      pinnedOpenRef.current = slug
      selectOffice(slug)
      void officeService.refresh()
    })
  }, [actions, selectOffice])

  // Operate a SINGLE character in an interactive terminal. The registry prepares the
  // workspace, focuses an existing live pane, or re-mints an ended one (owning the PTY
  // id + activeId); we just surface errors and refresh the list.
  const operate = useCallback(async (a: OfficeAgent, opts?: { separate?: boolean }) => {
    // An existing session: show it, never start a second agent there (main refuses that
    // too for a character set up this way).
    if (existingSession(a.ownSession) && !(opts?.separate && !a.ownSession?.setUp)) { openSessionTab(a); return }
    const rid = a.officeSlug + a.id
    if (operatingId === rid) return
    setFocusedId(a.id) // the pane below follows the focused character
    setActionErr(''); setOperatingId(rid)
    try {
      // Run by the user's own session, and none is running: carry on its conversation.
      let r = a.ownSession?.setUp ? await termRegistry.connectOwnSession(a.officeSlug, a) : await termRegistry.operate(a.officeSlug, a, { separate: opts?.separate === true })
      if ('ask' in r) {
        if (!(await window.api.confirmDialog(`Connect ${a.name} here?`, r.ask))) return
        r = await termRegistry.connectOwnSession(a.officeSlug, a, { evenIfRecent: true }) // checks again
        if ('ask' in r) return
      }
      if ('readOnly' in r) {
        openSessionTab(a, r)
        void officeService.refresh()
        return
      }
      if ('error' in r) {
        const prev = restartTarget(r)
        if (isAuthError(r.error)) handleAuthExpiry()
        else if (prev) offerRestart(r.error, prev)
        else setActionErr(r.error)
        return
      }
      if ('note' in r && r.note) setOfficeNote(a.officeSlug, `${a.name}: ${r.note}`, 'warn')
      void officeService.refresh()
      // Its terminal starts once the pane is up: catch the card up with it.
      if (a.ownSession?.setUp) setTimeout(() => void officeService.refresh(), 1500)
    } finally { setOperatingId('') }
  }, [operatingId, handleAuthExpiry, openSessionTab])

  const startSeparate = useCallback(async (a: OfficeAgent) => {
    const ok = await window.api.confirmDialog(
      `Start a separate agent for ${a.name}?`,
      'A session is already running in its folder. The new agent is a different conversation and works on the same files.'
    )
    if (ok) await operate(a, { separate: true })
  }, [operate])

  // The live Operate PTY id THIS app owns for a character (its base id or a
  // generation-suffixed re-operate), excluding ENDED panes. '' when this app owns no
  // live session — so the card's Stop/Restart only act on what this app can actually
  // kill (a remote/office-spawned loop has no per-character stop backend).
  const liveOpTermId = useCallback((officeSlug: string, agentId: string): string => {
    const baseId = `op-${officeSlug}-${agentId}`
    const t = allTerms.find(
      (x) => (x.id === baseId || x.id.startsWith(`${baseId}#`)) && !endedIds.has(x.id)
    )
    return t ? t.id : ''
  }, [allTerms, endedIds])

  // Ending a terminal that carries on the user's own conversation while it is working
  // asks first (the conversation itself is saved either way).
  const okToEnd = useCallback(async (a: OfficeAgent | undefined, id: string): Promise<boolean> => {
    const t = termRegistry.getTerms().find((x) => x.id === id)
    if (!a || t?.kind !== 'pty' || !t.ownSession || termRegistry.getEndedIds().has(id) || !characterWorking(a)) return true
    return window.api.confirmDialog(`${a.name} is working. End it now?`, 'Closing ends the session AutoDev started. The conversation is saved, and Connect carries it on.')
  }, [])

  // Stop one character: its Operate session, and a local loop that is still up
  // (a stalled or crashed loop often has no PTY to close). The menu closes
  // before the confirm dialog so it cannot stay on screen after Stop.
  const stopCharacter = useCallback(async (a: OfficeAgent, loopPath?: string) => {
    const key = a.officeSlug + a.id
    dismissMenus()
    setStoppingId(key)
    try {
      const id = liveOpTermId(a.officeSlug, a.id)
      let stopped = false
      let errored = false
      if (id) {
        if (!(await okToEnd(a, id))) return
        termRegistry.close(id)
        stopped = true
      }
      // A character run by the user's own session has no AutoDev loop here. Its
      // old folder, if one is still tracked, must not be stopped by this button.
      // `loopPath` is set when Stop came from a log tab: that tab is the loop,
      // including one that is up but idle.
      if (!a.ownSession?.setUp) {
        const local = localOf(a)
        const act = local?.activity
        const path = local?.path || loopPath
        const loopUp = !!act && act !== 'stopped' && act !== 'idle'
        if (path && act !== 'stopped' && (loopUp || !!loopPath)) {
          try {
            await window.api.stopAgent(path)
            stopped = true
          } catch (err) {
            errored = true
            setActionErrRaw(err instanceof Error ? err.message : `Couldn't stop ${a.name}`)
          }
        }
      }
      if (stopped) {
        actions.toast(`Stopped ${a.name}`)
        void officeService.refresh()
      } else if (!errored) {
        // Stop can show from a failed/stuck status with nothing local to end.
        // Say so instead of a click that does nothing.
        actions.toast(`${a.name} has nothing running on this computer to stop`)
      }
    } finally {
      setStoppingId((cur) => (cur === key ? '' : cur))
    }
  }, [liveOpTermId, okToEnd, actions, localOf])

  // Open a character's working folder (its office loop/operate cwd) in the OS file
  // manager. Main resolves the SAME scratch dir spawn/operate uses and creates it if
  // it doesn't exist yet, so the reveal never dead-ends; we surface a small inline
  // toast either way (opened / created-then-opened / error).
  const openCharFolder = useCallback(async (a: OfficeAgent) => {
    const r = await window.api.officeOpenFolder(a.officeSlug, a.slug, a.id)
    if ('error' in r) { setActionErr(r.error || `Couldn't open the folder for ${a.name}.`); return }
    actions.toast(r.created ? `Created & opened folder for ${a.name}` : `Opened folder for ${a.name}`)
  }, [actions])

  // Restart one character — stop its live Operate session, then connect & operate
  // again (operate mints a fresh PTY since close() removed the old term).
  const restartCharacter = useCallback(async (a: OfficeAgent) => {
    const id = liveOpTermId(a.officeSlug, a.id)
    if (id && !(await okToEnd(a, id))) return
    if (id) termRegistry.close(id)
    await operate(a)
    actions.toast(`Restarted ${a.name}`)
  }, [liveOpTermId, okToEnd, operate, actions])

  // Open a live `grok login --device-code` terminal for a needs-auth grok character —
  // the interactive sign-in the headless restart can't do (item 2). Reuses the
  // termRegistry PTY infra in the character's own workspace, then focuses the office's
  // Team tab so the terminal is visible.
  const openSignInTerminal = useCallback(async (a: OfficeAgent) => {
    setOfficeTab('team')
    setFocusedId(a.id)
    const r = await termRegistry.login(a.officeSlug, a)
    if ('error' in r) { setActionErr(r.error); return }
    setSignInAgent(null)
    actions.toast(`Opened grok sign-in for ${a.name}`)
  }, [actions])

  // "I've signed in — retry": restart the character's loop/operate now that grok is
  // logged in. restartCharacter re-operates; for a purely-loop character we also
  // nudge a refresh so the paused loop's next task is re-attempted.
  const retrySignIn = useCallback(async (a: OfficeAgent) => {
    setSignInRetrying(true)
    try {
      const r = await retryCharacterSignInRef.current(a)
      if (r === 'elsewhere') actions.toast(`${a.name} runs on another computer — sign in there.`)
      else if (r === 'resumed') actions.toast(`${a.name} is already running again.`)
      // 'locked' is already toasted by retryCharacterSignIn (it owns that outcome).
    } catch (e) { actions.toast(String((e as Error)?.message ?? e), true) }
    finally { setSignInRetrying(false); setSignInAgent(null) }
  }, [actions])
  // Defined further down (it needs helpers declared after this point).
  const retryCharacterSignInRef = useRef<(a: OfficeAgent) => Promise<RetryOutcome>>(async () => 'restarted')

  // Spawn the WHOLE office as tracked loops (block-if-any-online); the registry opens
  // read-only log panes for the returned loops.
  const spawnOffice = useCallback(async (g: OfficeGroup, opts?: { anyway?: boolean }) => {
    if (spawningOffice) return
    // Another account's office on this computer runs under that account — starting it
    // here would be a second copy as this user. "Run it here anyway" overrides that
    // (the machine match can be wrong: cloned VM, shared machine-id, sudo), after a
    // confirmation, and only while the whole office is offline (re-checked by main
    // against fresh presence).
    const owner = otherAccountOf.get(g.slug)
    const anyway = !!owner && opts?.anyway === true
    if (owner && !anyway) { setActionErr(`${g.name} belongs to the ${owner} account on this computer and runs under it. Start it from that account.`); return }
    if (anyway) {
      const block = runHereAnywayBlock(g.agents.filter((a) => !a.cloud), owner!)
      if (block) { setActionErr(block); return }
      const c = runHereAnywayConfirm(g.name, owner!)
      if (!(await window.api.confirmDialog(c.title, c.detail, true))) return
    }
    const spawnOpts = anyway ? { wholeOfficeOffline: true } : undefined
    // Connect ONLY the offline/unconnected characters — clicking this when some are
    // already live starts just the REST ("Connect N more"), and re-clicking after
    // adding a character dynamically starts the newly-added ones. No-op when the
    // whole office is already online.
    const pending = spawnPending(g.agents, isStartedHere)
    // Nothing left to start (everything came up meanwhile, or the user's own session
    // runs it): not an error — just catch up with what's running.
    if (pending.length === 0) { void officeService.refresh(); return }
    // The terminals live in the detail pane, so an office must be selected.
    if (!selectedGroup) selectOffice(g.slug)
    setActionErr(''); setSpawningOffice(g.slug)
    try {
      // Team leader BEFORE spawning, so a newly added Lead gets a terminal too. An
      // existing leader is kept as-is. Any failure (not owner / older server /
      // network) is a short note — the team still starts.
      const selection = pending.map((a) => ({ agentId: a.id, provider: a.provider || '' }))
      const hasLeader = g.agents.some((a) => a.isLeader)
      if (!hasLeader && !leaderUnsupported && g.leaderSupported !== false && defaultWithLeader({ explicit: leaderChoices[g.slug], officePref: g.withLeader, teamSize: g.agents.length })) {
        const lr = await window.api.officeEnsureLeader(g.slug)
        if ('error' in lr && lr.unsupported) setLeaderUnsupported(true)
        const note = 'error' in lr
          ? { text: `${lr.error} Starting the team without a leader.`, tone: 'warn' as const }
          : { text: leaderResultLine(lr.outcome, lr.agent?.name), tone: (lr.outcome === 'empty' ? 'warn' : 'ok') as 'ok' | 'warn', outcome: lr.outcome }
        setLeaderNotes((prev) => ({ ...prev, [g.slug]: note }))
        if (!('error' in lr) && lr.agent && !g.agents.some((a) => a.id === lr.agent!.id)) {
          selection.push({ agentId: lr.agent.id, provider: '' })
        }
      } else {
        setLeaderNotes((prev) => { if (!prev[g.slug]) return prev; const n = { ...prev }; delete n[g.slug]; return n })
      }
      let r = await window.api.officeSpawnOffice(g.slug, selection, spawnOpts)
      let outcome = spawnOutcome(r, selection.map((s) => s.agentId))
      // Some came online between the count and the click: start just the rest
      // (never for "Run it here anyway" — main refuses a partly-live office outright).
      if (outcome.kind === 'retry' && !anyway) {
        const ids = outcome.ids
        r = await window.api.officeSpawnOffice(g.slug, selection.filter((s) => ids.includes(s.agentId)), spawnOpts)
        outcome = spawnOutcome(r, ids)
      }
      if (outcome.kind === 'already-running') { actions.toast('Already running'); void officeService.refresh(); return }
      if ('error' in r) {
        if (isAuthError(r.error)) handleAuthExpiry()
        else setActionErr(outcome.kind === 'error' ? outcome.message : r.error)
        return
      }
      setSpawnedOffices((prev) => new Set(prev).add(g.slug))
      // Seed the local log buffer for each new loop path (registry.openLogs registers the
      // panes but does not touch the text buffer).
      for (const s of r.agents) if (!logsRef.current.has(s.path)) logsRef.current.set(s.path, '')
      termRegistry.openLogs(
        g.slug,
        g.name,
        r.agents.map((s) => ({ agentId: s.agentId, name: s.name, path: s.path, provider: s.provider }))
      )
      const refused = (r.skipped ?? []).filter((s) => s.refused)
      if (refused.length) setActionErr(`${refused.map((s) => s.name).join(', ')}: ${refused[0].reason}`)
      void officeService.refresh()
    } catch (e) {
      const msg = String((e as Error)?.message ?? e)
      if (isAuthError(msg)) handleAuthExpiry()
      else setActionErr(msg)
    } finally { setSpawningOffice(''); setTargetRev((n) => n + 1) }
  }, [spawningOffice, handleAuthExpiry, leaderChoices, leaderUnsupported, isStartedHere, actions, otherAccountOf, selectedGroup, selectOffice])

  const stopOffice = useCallback(async (g: OfficeGroup) => {
    if (stoppingOffice) return
    setActionErr(''); setStoppingOffice(g.slug)
    try {
      const r = await window.api.officeStopOffice(g.slug)
      if ('error' in r) {
        if (isAuthError(r.error)) handleAuthExpiry()
        else setActionErr(r.error)
        return
      }
      setSpawnedOffices((prev) => { const n = new Set(prev); n.delete(g.slug); return n })
      termRegistry.closeLogsForOffice(g.slug)
      void officeService.refresh()
    } catch (e) {
      const msg = String((e as Error)?.message ?? e)
      if (isAuthError(msg)) handleAuthExpiry()
      else setActionErr(msg)
    } finally { setStoppingOffice('') }
  }, [stoppingOffice, handleAuthExpiry])

  // Destructive counterpart to stopOffice: stop every character AND delete their
  // local scratch workspaces for this office (the office itself stays in
  // pixel-office — only the local working folders under ~/.autodev-app go). Guarded
  // by the app's native confirm (window.confirm is a no-op in the sandbox). Own busy
  // flag so it never wedges — or is wedged by — Stop-all.
  const removeOffice = useCallback(async (g: OfficeGroup) => {
    if (removingOffice) return
    const ok = await window.api.confirmDialog(
      `Remove office “${g.name}” locally?`,
      `Stops every character in this office and DELETES their local scratch workspaces on this machine.\n\n` +
        `The office itself stays in pixel-office — only the local working folders are removed. This cannot be undone.`
    )
    if (!ok) return
    setActionErr(''); setRemovingOffice(g.slug)
    try {
      const r = await window.api.officeRemoveOffice(g.slug)
      if ('error' in r) {
        if (isAuthError(r.error)) handleAuthExpiry()
        else setActionErr(r.error)
        return
      }
      setSpawnedOffices((prev) => { const n = new Set(prev); n.delete(g.slug); return n })
      termRegistry.closeLogsForOffice(g.slug)
      actions.toast(`Removed ${r.removed} workspace${r.removed === 1 ? '' : 's'}`)
      setTargetRev((n) => n + 1)
      void officeService.refresh()
    } catch (e) {
      const msg = String((e as Error)?.message ?? e)
      if (isAuthError(msg)) handleAuthExpiry()
      else setActionErr(msg)
    } finally { setRemovingOffice('') }
  }, [removingOffice, handleAuthExpiry, actions])

  // Reconnect a whole office in place — stop its loops, then connect-all again — so a
  // just-saved model (bulk Set-model) takes hold now. Office loops are office-scoped
  // (there is no per-character reconnect), so this is the honest "apply now" for the
  // bulk model follow-up: it relaunches the characters THIS app is running. Mirrors
  // spawnOffice's success wiring (log panes + spawned set) but bypasses its
  // online-guard since we've just stopped the office.
  const reconnectOffice = useCallback(async (g: OfficeGroup) => {
    setActionErr('')
    try {
      await window.api.officeStopOffice(g.slug)
      termRegistry.closeLogsForOffice(g.slug)
      const r = await window.api.officeSpawnOffice(g.slug, g.agents.map((a) => ({ agentId: a.id, provider: a.provider || '' })))
      if ('error' in r) {
        if (isAuthError(r.error)) handleAuthExpiry()
        else setActionErr(r.error)
        setSpawnedOffices((prev) => { const n = new Set(prev); n.delete(g.slug); return n })
        return
      }
      setSpawnedOffices((prev) => new Set(prev).add(g.slug))
      for (const s of r.agents) if (!logsRef.current.has(s.path)) logsRef.current.set(s.path, '')
      termRegistry.openLogs(
        g.slug,
        g.name,
        r.agents.map((s) => ({ agentId: s.agentId, name: s.name, path: s.path, provider: s.provider }))
      )
    } catch (e) {
      const msg = String((e as Error)?.message ?? e)
      if (isAuthError(msg)) handleAuthExpiry()
      else setActionErr(msg)
    } finally {
      void officeService.refresh()
    }
  }, [handleAuthExpiry])

  // Live instant-message (steer) — NOT a queued TODO task. The service delivers it and
  // optimistically echoes our message into the shared conversation.
  // `atComposer`: the caller's composer shows the answer itself, so the header note
  // (for the terminal and Room composers, which have no line of their own) stays quiet.
  const steer = useCallback(async (agentId: string, text: string, atComposer = false) => {
    if (!agentId || !text) return undefined
    setSteerToast('')
    const r = await officeService.steer(agentId, text)
    if (!atComposer) {
      if ('ok' in r) setSteerToast(r.queued ? 'queued as a task' : 'delivered')
      else setSteerToast(r.error || 'Could not deliver — is the character online?')
      setTimeout(() => setSteerToast(''), 4000)
    }
    // Returned so a composer can say what happened next to itself (AgentStream).
    return r
  }, [])

  const createOffice = useCallback(async () => {
    const name = newOfficeName.trim()
    if (!name || creatingOffice) return
    setCreatingOffice(true)
    setCreateErr('')
    try {
      const desc = newOfficeDesc.trim()
      const r = (await window.api.officeCreateOffice(name, desc, genStarter ? starterLeader : undefined)) as { ok?: boolean; office?: { slug: string; id: number }; error?: string }
      if (r?.ok && r.office) {
        // Optionally seed a starter team so a fresh office isn't empty (reuses the
        // same office-backed AI generation Make-app uses). Best-effort: a failure
        // to generate still leaves the created office selected.
        let seeded = false
        let leaderNote = ''
        // Seed from the description when given, else fall back to the office name
        // (the name alone is a fine prompt — e.g. "railroad research"), so the
        // starter-team option works even when the optional description is blank.
        const seed = desc || name
        if (genStarter && seed && typeof r.office.id === 'number') {
          try {
            const gt = (await window.api.officeGenerateTeam(r.office.id, seed, 4, { withLeader: starterLeader })) as { agents?: Array<{ id?: string; name: string; isLeader?: boolean }>; leader?: { agentId: string | null; outcome: 'kept' | 'picked' | 'created' | 'empty' } }
            seeded = true
            if (starterLeader && gt?.leader) {
              const lead = gt.agents?.find((a) => a.isLeader || (!!gt.leader?.agentId && a.id === gt.leader.agentId))
              if (gt.leader.outcome !== 'empty') leaderNote = ` — ★ ${lead?.name || 'a lead'} leads`
            }
          } catch { /* keep the empty office */ }
        }
        setNewOfficeName(''); setNewOfficeDesc(''); setGenStarter(false); setStarterLeader(true); setShowNewOffice(false)
        // Refresh BEFORE selecting so the new office (empty offices now fold into the
        // rail) is already in the list — otherwise the keep-selection-valid effect
        // would bounce the selection to another office. Then land on its Team tab so
        // the very next step ("Add agent") is right there, and confirm with a toast so
        // a silent success can't read as a failure and invite a duplicate create.
        await officeService.refresh()
        if (r.office.slug) { selectOffice(r.office.slug); setOfficeTab('team') }
        actions.toast(seeded ? `Office “${name}” created with a starter team${leaderNote}` : `Office “${name}” created — add its first agent`)
      } else setCreateErr(r?.error || 'Could not create the office')
    } catch (e) { setCreateErr(String((e as Error)?.message ?? e)) }
    finally { setCreatingOffice(false) }
  }, [newOfficeName, newOfficeDesc, genStarter, starterLeader, creatingOffice, actions, selectOffice])

  // Open a character in the Agents tab (2a): App brings the tab forward and
  // AgentsView resolves the office identity → local workspace and selects it.
  const openAgentTab = useCallback((a: OfficeAgent) => {
    // The folder this view already matched to the character (office-aware), so the
    // Agents view opens exactly it; the character's identity goes along so that
    // view locks its composers to this character.
    const path = localOf(a)?.path
    if (!path) {
      // Nothing to open: stay here. (Switching to the Agents view would leave the
      // user looking at whichever agent was selected there, with a live composer.)
      actions.toast(`${a.name} has no folder on this computer — there is no local agent to open.`, false)
      return
    }
    actions.openAgent({ path, officeSlug: a.officeSlug, agentSlug: a.slug, agentId: a.id, agentName: a.name })
  }, [actions, localOf])

  const openBrowser = useCallback((forSlug?: unknown) => {
    // Deep-link straight to the selected office's map (D2) instead of the server
    // root, so "Open in browser" / "Open map" lands on THIS office. Falls back to
    // the root only when there's no selected office to target.
    const root = office.base.trim()
    if (!root) return
    // A rail card passes its own office (its button doesn't select the card first).
    const slug = typeof forSlug === 'string' ? forSlug : selectedGroup?.slug
    const url = slug ? `${root.replace(/\/+$/, '')}/office/${slug}` : root
    void window.api.openExternal(url)
  }, [office.base, selectedGroup])

  // ── bulk selection (character ids) — scoped to the SELECTED office (the team grid
  //    shows one office at a time), so a stale id can't leak across offices. ──
  const toggleBulk = useCallback((id: string) => {
    setBulkSelected((prev) => {
      const n = new Set(prev)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  }, [])
  useEffect(() => { setBulkSelected(new Set()) }, [selectedSlug])
  // Drop ids that no longer exist in the selected office (deleted / office switched).
  const selectedIds = useMemo(() => {
    const live = new Set((selectedGroup?.agents ?? []).map((a) => a.id))
    return [...bulkSelected].filter((id) => live.has(id))
  }, [bulkSelected, selectedGroup])
  const allSelected = !!selectedGroup && selectedGroup.agents.length > 0 && selectedIds.length === selectedGroup.agents.length

  // ── one character's actions + live row state, shared by the card grid and the
  //    agents table so both offer exactly the same things. ──
  // Selecting a character shows IT in the pane below, whatever else is open: its own
  // tab when it has one, the user's session (opened on the spot) when that runs it,
  // else its office stream. Never another character's console.
  const selectCharacter = useCallback((a: OfficeAgent) => {
    setFocusedId(a.id)
    const t = paneFor(termRegistry.listForOffice(a.officeSlug), termRegistry.getActiveId(), a.id)
    if (t) termRegistry.setActiveTerm(t.id)
    else if (existingSession(a.ownSession)) openSessionTab(a)
  }, [openSessionTab])
  const characterHandlers = useCallback((a: OfficeAgent): CharacterHandlers => {
    const leaderOk = leaderControlsState(selectedGroup) === 'ok'
    return {
      onOperate: () => operate(a),
      onOpenSession: () => openSessionTab(a),
      onStartSeparate: existingSession(a.ownSession) && !a.ownSession?.setUp ? () => void startSeparate(a) : undefined,
      onStop: () => stopCharacter(a),
      onRestart: () => void restartCharacter(a),
      onSettings: () => { setFocusedId(a.id); setSettingsCharId(a.id) },
      onOpenEvents: () => { setFocusedId(a.id); setEventsCharId(a.id) },
      onOpenFolder: () => void openCharFolder(a),
      onDiskUsage: (opts) => window.api.characterDiskUsage(a.officeSlug, a.slug, a.id, opts),
      onResolveDir: () => window.api.characterWorkspaceDir(a.officeSlug, a.slug, a.id),
      onRename: () => { setFocusedId(a.id); setRenameCharId(a.id) },
      onDelete: () => setDeleteCharId(a.id),
      onMakeLeader: leaderOk && !a.isLeader ? () => void changeLeader(a.officeSlug, a.id) : undefined,
      onRemoveLeader: leaderOk && a.isLeader ? () => void changeLeader(a.officeSlug, null) : undefined,
      onTogglePin: () => togglePin(a.id),
      onSignIn: () => setSignInAgent(a)
    }
  }, [selectedGroup, operate, openSessionTab, startSeparate, stopCharacter, restartCharacter, openCharFolder, changeLeader, togglePin])
  const sessionTabs = useMemo(() => new Set(allTerms.filter((t) => t.kind === 'session').map((t) => t.agentId)), [allTerms])
  // Provider outages across the selected office (banner). Same per-character verdict
  // as the cards/table (workingFor → local hooks, else the office's report).
  const selectedOutages = useMemo(
    () => officeOutages(selectedGroup?.agents ?? [], (a) => workingFor(a).wait),
    [selectedGroup, workingFor]
  )
  const rowInfo = useCallback((a: OfficeAgent): AgentRowInfo => {
    const work = workingFor(a)
    const local = a.ownSession?.setUp ? undefined : localOf(a)
    const ended = endedSessionFor(a)
    const key = a.officeSlug + a.id
    return {
      sessionOpen: sessionTabs.has(a.id),
      working: work.working,
      activityText: work.text,
      needsAuth: work.needsAuth,
      authProvider: work.authProvider,
      waitingFor: work.wait?.label,
      waitingDetail: work.wait ? waitDetail(work.wait) : undefined,
      running: !!liveOpTermId(a.officeSlug, a.id),
      sessionEnd: ended,
      busy: operatingId === key,
      stopping: stoppingId === key,
      activity: local?.activity,
      failed: paneEndKind(ended?.reason) === 'error' || local?.activity === 'crashed',
      stuck: local?.activity === 'stalled',
      elsewhere: liveElsewhere(a),
      modelLabel: modelNameFor(a),
      pinned: isPinned(a.id)
    }
  }, [workingFor, liveOpTermId, operatingId, stoppingId, liveElsewhere, modelNameFor, isPinned, sessionTabs, endedSessionFor, localOf])
  // The live selected characters handed to the bulk MCP editor (filtered from the
  // selected office's roster, so a stale/cross-office id can never leak in). This
  // array's identity still churns on each office poll; the modal snapshots it at
  // open and keys its one-time workspace resolution on the stable selection id-set,
  // so the churn never re-runs resolution mid-edit.
  const bulkMcpAgents = useMemo(
    () => (selectedGroup?.agents ?? []).filter((a) => bulkSelected.has(a.id)),
    [selectedGroup, bulkSelected]
  )

  // The office backend for the shared BulkModelModal: persist each character's model
  // via the OFFICE path (updateCharacter → PATCH /api/agents/{id}), NOT `config set`.
  // Each character keeps its OWN provider (mixed-provider aware); the follow-up
  // reconnects the office so ONLINE characters pick up the new model now.
  const bulkAdapter = useMemo<BulkModelAdapter>(() => {
    const chosen = (selectedGroup?.agents ?? []).filter((a) => bulkSelected.has(a.id))
    return {
      unit: 'character',
      // Characters CAN switch engine — the office API stores the provider FAMILY, so
      // a conversion is a `updateCharacter({ provider: family, model })` (the same
      // write the per-character CharacterSettingsModal makes), identity preserved.
      canSetProvider: true,
      items: chosen.map((a) => ({ key: a.id, provider: a.provider || 'claude', active: !!a.online })),
      setModel: async (item, model, family) => {
        const r = await officeService.updateCharacter(item.key, family ? { provider: family, model } : { model })
        return 'ok' in r
      },
      applyNow: {
        subtitle: (n) => `${n} online character${n === 1 ? '' : 's'} · reconnect to apply now`,
        body: (n) =>
          `Model saved to the office. An online character keeps its current model until it reconnects — reconnect this office to relaunch the ${n} online character${n === 1 ? '' : 's'} on the new model now, or leave them to pick it up on their next connect.`,
        buttonLabel: (n) => `Reconnect ${n} online`,
        pendingLabel: 'Reconnecting…',
        toast: () => 'Reconnecting this office…',
        run: async () => { if (selectedGroup) await reconnectOffice(selectedGroup) }
      }
    }
  }, [selectedGroup, bulkSelected, reconnectOffice])

  // The rail's error box aggregates the action error, the service's soft keep-alive
  // notice, and the registry's reap notice.
  const boxErr = actionErr || office.listError || notice

  // ── Modern: the sidebar's office navigator (see the Modern note above) ──
  const eventsOn = modern ? modernEvents : showEvents
  // Classic: the conversation keeps a readable width, so on a small window the
  // Events rail and the character list give way first (chatLayout). Modern has no
  // list here and sizes its own panes, so it keeps the widths as they are.
  const teamCols: TeamLayout = modern
    ? { listW: CHAT_LIST_W, compactList: false, eventsW }
    : teamLayout(windowWidth - railW - SPLITTER_W, eventsW, eventsOn && officeTab === 'team', officeTab === 'team' && officeViewMode === 'chat')
  // While the rail is held narrower than the saved width (small window), a drag may
  // only make it narrower still: it cannot grow, and a no-op drag must not overwrite
  // the saved width with the temporary one.
  const eventsCapped = teamCols.eventsW < eventsW
  const resizeEvents = (n: number): void => { if (!eventsCapped || n < teamCols.eventsW) setEventsW(n) }
  // Everything below is memoised: the navigator is a memo (memoRow) and must not
  // re-render on every OfficeView render — only when what it shows changed.
  const navOffices = useMemo(() => officeSections.flatMap((sec) => sec.offices), [officeSections])
  const navRowView = useCallback((a: OfficeAgent): NavRowView => {
    const w = workingFor(a)
    const ended = endedSessionFor(a)
    return rowViewOf({
      online: a.online,
      needsYou: tickFor(a) === 'needs-you',
      needsAuth: w.needsAuth,
      working: w.working,
      waitingFor: w.wait?.label,
      text: w.text,
      role: a.role,
      paneEnd: paneEndKind(ended?.reason),
      endMessage: ended?.message
    })
  }, [workingFor, endedSessionFor])
  const navRows = useMemo(() => {
    const m = new Map<string, NavRowView>()
    if (!modern) return m
    for (const g of navOffices) for (const a of g.agents) m.set(rowKey(g.slug, a.id), navRowView(a))
    // Same content as last time → the same Map, so the navigator does not re-render.
    const prev = navRowsRef.current
    if (prev.size === m.size) {
      let same = true
      for (const [k, v] of m) {
        const p = prev.get(k)
        if (!p || p.status !== v.status || p.tone !== v.tone || p.preview !== v.preview || p.pin !== v.pin || p.dot !== v.dot) { same = false; break }
      }
      if (same) return prev
    }
    navRowsRef.current = m
    return m
  }, [modern, navOffices, navRowView])
  const officeMenuFor = (g: OfficeGroup): ContextMenuEntry[] => {
    const other = otherAccountOf.get(g.slug)
    const toStart = spawnPending(g.agents, isStartedHere).length
    const can = officeActions({
      running: g.onlineCount > 0 || spawnedOffices.has(g.slug),
      liveElsewhere: g.agents.some((a) => a.online && !a.cloud) && !g.agents.some(isLocalAgent),
      otherAccount: other,
      toStart,
      online: g.onlineCount,
      localTotal: g.agents.filter((a) => !a.cloud).length,
      // The sidebar always offers the map; the Classic card hides it in Basic.
      advanced: true,
      canRunAnyway: true
    })
    const items: ContextMenuEntry[] = [{ label: 'Open office', icon: 'office', onClick: () => openOfficeFromNav(g) }]
    // The header's words for the same actions: Connect all / Connect N more, Stop all.
    if (can.spawn) items.push({ label: spawningOffice === g.slug ? 'Connecting…' : connectLabel(toStart, g.agents.length, g.onlineCount), icon: 'play', disabled: spawningOffice === g.slug, onClick: () => void spawnOffice(g) })
    if (can.runAnyway) items.push({ label: 'Run it here anyway…', icon: 'play', disabled: spawningOffice === g.slug, onClick: () => void spawnOffice(g, { anyway: true }) })
    if (can.stop) items.push({ label: stoppingOffice === g.slug ? 'Stopping…' : 'Stop all', icon: 'stop', disabled: stoppingOffice === g.slug, onClick: () => void stopOffice(g) })
    if (can.openMap) items.push({ label: 'Open map in browser', icon: 'external', onClick: () => openBrowser(g.slug) })
    items.push({ separator: true })
    items.push({ label: 'Add character…', icon: 'plus', onClick: () => { openOfficeFromNav(g); setShowAddChar(true) } })
    if (advanced) items.push({ label: removingOffice === g.slug ? 'Removing…' : 'Remove office…', icon: 'trash', danger: true, disabled: removingOffice === g.slug, onClick: () => void removeOffice(g) })
    return items
  }
  const navNotes = useMemo(() => {
    const out: Record<string, string> = {}
    for (const g of navOffices) {
      const other = otherAccountOf.get(g.slug)
      const note = spawningOffice === g.slug ? 'Starting…' : stoppingOffice === g.slug ? 'Stopping…' : other ? `${other}’s office` : ''
      if (note) out[g.slug] = note
    }
    return out
  }, [navOffices, otherAccountOf, spawningOffice, stoppingOffice])
  const openOfficeFromNav = (g: OfficeGroup): void => {
    selectOffice(g.slug)
    actions.navigate('office')
  }
  const openCharacterFromNav = (a: OfficeAgent): void => {
    // A character opens as a conversation: its office, the Chat layout, it in focus.
    selectOffice(a.officeSlug)
    setOfficeTab('team')
    setViewMode('chat')
    selectCharacter(a)
    actions.navigate('office')
  }
  // Where the office list stands. Until it has loaded nobody can be called "in no
  // office", so the navigator shows a loading state instead of every local agent.
  const navState: NavState = !office.ready
    ? 'loading'
    : !office.connected
      ? 'signedOut'
      : office.loaded
        ? 'ready'
        : office.listError || actionErr
          ? 'error'
          : 'loading'
  const navLoose = useMemo(() => {
    if (!modern) return agents
    const claimed = new Set<string>()
    if (office.connected && office.loaded) for (const a of office.agents) { const pth = localOf(a)?.path; if (pth) claimed.add(pth) }
    return looseAgents(agents, claimed)
  }, [modern, agents, office.connected, office.loaded, office.agents, localOf])
  const navHasNotices = !!boxErr || (office.loaded && grouped.length === 0)
  const navigator = (notices?: React.ReactNode): React.ReactNode =>
    modern && sidebar.el
      ? createPortal(
          // Its own boundary: a throw in the navigator shows a card in the sidebar
          // instead of taking the whole Office view (and its terminals) down.
          <ErrorBoundary label="The office list">
            <OfficeNavigator
              offices={office.connected ? navOffices : NO_OFFICES}
              selectedSlug={selectedGroup?.slug ?? ''}
              focusedId={focusedChar?.id ?? ''}
              rows={navRows}
              officeMenu={officeMenuFor}
              notes={navNotes}
              onSelectOffice={openOfficeFromNav}
              onSelectCharacter={openCharacterFromNav}
              loose={navLoose}
              onOpenLoose={(path: string) => actions.openAgent({ path })}
              state={navState}
              onConnect={() => actions.navigate('office')}
              notices={notices}
            />
          </ErrorBoundary>,
          sidebar.el
        )
      : null

  // ── not connected: login (shared credential form — R11/R12) ──
  if (!office.connected) {
    return (
      <>
      {navigator()}
      <SignInForm
        title="Sign in to Pixel Office"
        description="See your offices and their agents here, watch them work and message them from any computer. It is optional: agents also run on this computer without an account."
        base={base}
        email={email}
        password={password}
        onBase={(v) => { setBase(v); setSsoRequired(false); setSsoIdp(null) }}
        onEmail={(v) => { setEmail(v); if (v.trim() !== email.trim()) { if (ssoRequired) officeService.clearAuthError(); setSsoRequired(false); setSsoIdp(null) } }}
        onPassword={setPassword}
        onSubmit={(server) => void connect(server)}
        ssoRequired={ssoRequired}
        ssoIdpName={ssoIdp}
        onBrowserConnect={(server, via) => void connectBrowser(server, via)}
        onBrowserCancel={cancelBrowser}
        browserBusy={browserBusy}
        loading={office.loading}
        error={office.authError}
        basePlaceholder={office.baseUrlPlaceholder && office.baseUrlPlaceholder !== 'https://…' ? office.baseUrlPlaceholder : undefined}
        footer={
          // The way out for someone who only wants agents on this computer: the
          // description says it is optional, so the next step has to be a button.
          <Button variant="ghost" block onClick={() => actions.navigate('agents')}>
            Not now — use agents on this computer only →
          </Button>
        }
      />
      </>
    )
  }

  // ── connected: rail + detail ──
  const running = selectedGroup ? selectedGroup.onlineCount > 0 || spawnedOffices.has(selectedGroup.slug) : false
  // Online, but nothing of it runs on this computer (e.g. every live character is on
  // another machine): there is nothing here for "Stop all" to stop.
  const watchOnlyHere = !!selectedGroup && !spawnedOffices.has(selectedGroup.slug)
    && selectedGroup.agents.some((a) => a.online && !a.cloud) && !selectedGroup.agents.some(isLocalAgent)
  const total = selectedGroup?.agents.length ?? 0
  const online = selectedGroup?.onlineCount ?? 0
  // Offline characters AutoDev would start (not the ones the user's own session runs).
  const startableIn = (g: OfficeGroup): number => spawnPending(g.agents, isStartedHere).length
  const startable = selectedGroup ? startableIn(selectedGroup) : 0
  // Modern folds the folder line, the leader picker and the leader switch behind
  // the header's ··· → "Office details"; Classic always shows them.
  const showOfficeDetails = !modern || officeDetailsOpen
  // Scope the operate pane to the SELECTED office (registry buckets by owning slug).
  const officeTerms = selectedGroup ? termRegistry.listForOffice(selectedGroup.slug) : []
  const operating = officeTerms.length > 0

  // Shared pane handlers — the registry owns term ids/lifecycle, so these are office-agnostic.
  const onTermExit = (id: string, end?: SessionEnd): void => {
    // Drop the pane's generic Restart on a failed launch. It would connect
    // again, clear Restart previous, and the second attempt has no loop to restore.
    const shown = end ? presentSessionEnd(end) : end
    termRegistry.markEnded(id, shown)
    // The PTY never started, and a loop was stopped to free the folder. Show
    // the reason and offer to bring that loop back.
    if (shown?.launchFailed) {
      const prev = termRegistry.previousLoopOf(id)
      const reason = shown.message || 'Could not start the session'
      if (prev) offerRestart(reason, prev)
      else setActionErr(reason)
    }
    // A bare "[session ended]" used to hide an expired grok login. The tab keeps
    // a Sign in button; open the existing sign-in dialog as well.
    if (end?.needsGrokSignIn) {
      const term = allTerms.find((t) => t.id === id)
      const agent = office.agents.find((a) => a.id === term?.agentId)
      const provider = term?.provider || agent?.provider || ''
      if (agent && /grok/i.test(provider)) setSignInAgent(agent)
    }
    void officeService.refresh()
  }

  // The focused character's office stream — its pane when it has no tab of its own
  // (offline, running on another PC, or its tab was closed).
  // A live-elsewhere character stays watch + MESSAGE: the composer routes through the
  // OFFICE BACKEND steer (officeService.steer → /api/agents/{id}/steer), delivered to
  // whichever PC runs it. Only local Operate (takeover) is withheld — see the card
  // gating. So the composer is disabled only when the character is genuinely offline.
  // A character paused for a provider sign-in: say so IN its conversation, with the
  // login command and the retry button. The card only had room for "Needs you".
  // Retry after a sign-in, for one office character. A tracked loop goes through the
  // shared, checked path (agentStore.retryAfterSignIn: it looks again, and never
  // starts a character that runs on another computer). One operated in a terminal
  // of this app is here by definition and is re-operated.
  const retryCharacterSignIn = async (a: OfficeAgent): Promise<RetryOutcome> => {
    if (liveOpTermId(a.officeSlug, a.id)) { await restartCharacter(a); return 'restarted' }
    // Its card-Connect terminal ended (signed out). The PTY exit dropped the tracked
    // row, so there is no folder entry to restart: connect it again instead of
    // reporting it as running.
    const opBase = `op-${a.officeSlug}-${a.id}`
    if (allTerms.some((t) => t.kind === 'pty' && (t.id === opBase || t.id.startsWith(`${opBase}#`)) && endedIds.has(t.id))) {
      await operate(a)
      actions.toast(`Restarted ${a.name}`)
      return 'restarted'
    }
    const local = localOf(a)
    if (local?.elsewhere || onOtherMachine(a)) return 'elsewhere'
    // No folder of it here: nothing of ours to restart (the banner offers no retry).
    if (!local?.path) return 'resumed'
    const r = await agentActions.retryAfterSignIn(local.path)
    if (r === 'restarted') actions.toast(`Restarted ${a.name}`)
    else if (r === 'locked') actions.toast(`${a.name}: ${UNSEEN_LOOP_LOCK_NOTE}`, true)
    return r
  }
  retryCharacterSignInRef.current = retryCharacterSignIn
  const reauthNotice = (a: OfficeAgent | undefined, column = false): React.ReactNode => {
    if (!a) return null
    const w = workingFor(a)
    if (!w.needsAuth) return null
    const provider = w.authProvider || a.provider
    const here = !!liveOpTermId(a.officeSlug, a.id)
    const elsewhere = !here && (!!localOf(a)?.elsewhere || onOtherMachine(a))
    // Something of ours to restart: a terminal of this app, or a folder here.
    const canRetry = here || !!localOf(a)?.path
    return (
      <ReauthBanner
        name={a.name}
        provider={provider}
        elsewhere={elsewhere}
        column={column}
        onRetry={canRetry ? () => retryCharacterSignIn(a) : undefined}
        onSignIn={!elsewhere && canRetry && /grok/i.test(provider || '') ? () => setSignInAgent(a) : undefined}
      />
    )
  }
  // (Not a hook: this runs after the signed-out early return.)
  const confirmedIds = new Set(messages.filter((m) => m.deliveredAt).map((m) => String(m.id).replace(/^m-/, '')))
  // Your newest steer to the focused character, for the Cards stream's lasting mark.
  const lastSteerRow = [...messages].reverse().find((m) => m.role === 'user' && (m.kind === 'steer' || m.kind === 'steer-queued'))
  const lastSent = lastSteerRow
    ? { text: lastSteerRow.text, at: lastSteerRow.at, state: lastSteerRow.kind === 'steer-queued' ? 'saved' as const : lastSteerRow.deliveredAt ? 'delivered' as const : 'sent' as const }
    : undefined
  const watchMessages = messages.filter((m) => m.role === 'assistant' || m.role === 'system')
  const stream = focusedChar ? (
    <>
      {reauthNotice(focusedChar)}
      <AgentStream
        agent={focusedChar}
        messages={watchMessages}
        disabled={!focusedChar.online}
        onSend={(t) => steer(focusedChar.id, t, true)}
        confirmedIds={confirmedIds}
        lastSent={lastSent}
        onOpenAgent={() => openAgentTab(focusedChar)}
        advanced={advanced}
      />
    </>
  ) : (
    <div style={{ margin: 'auto', color: 'var(--tx-4)', fontSize: 'var(--fs-meta)' }}>No character selected.</div>
  )
  const teamPanes = officeTab === 'team' && listMode
  // The conversation in a character's folder, read-only: an existing session, or the
  // last one while none runs (then with Connect).
  const sessionPane = (a: OfficeAgent, dir: string, onClose?: () => void): React.JSX.Element => (
    <SessionPane
      key={`${a.id}:${dir}`}
      agent={a}
      folder={dir}
      active={visible}
      onSend={(t) => officeService.steer(a.id, t)}
      onConnect={() => void operate(a)}
      connecting={operatingId === a.officeSlug + a.id}
      notice={onClose ? sessionNotice[a.id] : undefined}
      onStartSeparate={existingSession(a.ownSession) && !a.ownSession?.setUp ? () => void startSeparate(a) : undefined}
      onClose={onClose}
    />
  )
  // What shows for a character with the user's own session but no tab of it open.
  const ownSessionView = (a: OfficeAgent | undefined): React.JSX.Element | null => {
    if (!a?.ownSession || a.ownSession.here) return null
    return existingSession(a.ownSession) ? (
      <ExistingSessionPanel
        agent={a}
        onOpen={() => openSessionTab(a)}
        onStartSeparate={a.ownSession.setUp ? undefined : () => void startSeparate(a)}
      />
    ) : sessionPane(a, a.ownSession.folder)
  }
  const focusedView = (teamPanes ? ownSessionView(focusedChar) : null) ?? stream

  // One TerminalTabs per office that has terms. ALL stay mounted (a mounted pty pane
  // === a live PTY); non-selected offices' panes are hidden with display:none so
  // switching offices never SIGKILLs a running shell. Terms whose office is momentarily
  // absent from the list keep their own hidden `term-<slug>` bucket for the same reason.
  // The selected office shows the FOCUSED character's tab, or its stream when it has
  // none — the terminals then stay mounted behind it.
  const agentById = (id: string): OfficeAgent | undefined => selectedGroup?.agents.find((x) => x.id === id)
  const renderTermPane = (ots: OpenTerm[], isVisible: boolean, key: string): React.JSX.Element => {
    const oActive = isVisible
      ? paneFor(ots, activeId, focusedChar?.id ?? '') ?? undefined
      : ots.find((t) => t.id === activeId) ?? ots[0]
    const closeTab = async (id: string): Promise<void> => {
      const agentId = ots.find((t) => t.id === id)?.agentId
      if (!(await okToEnd(selectedGroup?.agents.find((x) => x.id === agentId), id))) return
      const next = id === oActive?.id ? tabAfterClose(ots, id) : null
      if (ots.some((t) => t.id === id && t.kind === 'pty')) setTimeout(() => void officeService.refresh(), 500)
      termRegistry.close(id)
      if (next) { termRegistry.setActiveTerm(next.id); setFocusedId(next.agentId) }
    }
    return (
      <div key={key} style={{ display: isVisible ? 'flex' : 'none', flex: 1, flexDirection: 'column', minHeight: 0, minWidth: 0 }}>
        <TerminalTabs
          terms={ots}
          activeId={oActive?.id ?? ''}
          endedIds={endedIds as Set<string>}
          onlineAgentIds={onlineAgentIds}
          leaderAgentIds={leaderAgentIds}
          getLog={getLog}
          subscribeLog={subscribeLog}
          onSelect={(id) => {
            // Console-tab ↔ card sync: activating a tab also highlights the
            // matching character card (by the term's agentId), so the selected
            // card and active console stay in lockstep in both directions.
            termRegistry.setActiveTerm(id)
            const t = ots.find((x) => x.id === id)
            if (t) setFocusedId(t.agentId)
          }}
          onClose={(id) => void closeTab(id)}
          onExit={onTermExit}
          exitById={exitById}
          onGrokSignIn={(agentId) => {
            const agent = office.agents.find((a) => a.id === agentId)
            if (agent) setSignInAgent(agent)
          }}
          onRestart={(agentId) => {
            const agent = office.agents.find((a) => a.id === agentId) ?? selectedGroup?.agents.find((a) => a.id === agentId)
            if (agent) void restartCharacter(agent)
          }}
          agentFor={(t) => office.agents.find((a) => a.id === t.agentId) ?? selectedGroup?.agents.find((a) => a.id === t.agentId)}
          onStopAgent={(t) => {
            const agent = office.agents.find((a) => a.id === t.agentId) ?? selectedGroup?.agents.find((a) => a.id === t.agentId)
            if (agent) return stopCharacter(agent, t.kind === 'log' ? t.path : undefined)
            return closeTab(t.id)
          }}
          stoppingIds={stoppingId ? new Set(office.agents.filter((a) => a.officeSlug + a.id === stoppingId).map((a) => a.id)) : undefined}
          sessionExists={(t) => existingSession(agentById(t.agentId)?.ownSession)}
          noteFor={(t) => (t.ownSession ? secondCopyNote(agentById(t.agentId)?.ownSession) : null)}
          // Only the one on screen is drawn (it reads nothing while hidden).
          renderSession={(t) => {
            const a = isVisible && teamPanes ? selectedGroup?.agents.find((x) => x.id === t.agentId) : undefined
            return a ? sessionPane(a, t.cwd ?? '', () => void closeTab(t.id)) : null
          }}
          overlay={isVisible && !oActive ? focusedView : undefined}
        />
        {/* The user's own conversation in a terminal here is typed into directly (an
            office message would only reach it as a task later). */}
        {oActive && oActive.kind !== 'session' && !oActive.ownSession && (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '9px 14px', borderTop: '1px solid var(--bd-2)' }}>
            <TermSteer disabled={false} onSend={(t) => void steer(oActive.agentId, t)} name={agentById(oActive.agentId)?.name ?? oActive.name.split(' · ')[0]} />
          </div>
        )}
      </div>
    )
  }

  // Shared by the Classic rail and the Modern sidebar / dialog (one copy of each).
  const newOfficeForm = (
            <form onSubmit={(e) => { e.preventDefault(); void createOffice() }} style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
              <input
                value={newOfficeName}
                onChange={(e) => setNewOfficeName(e.target.value)}
                placeholder="Office name…"
                aria-label="New office name"
                autoFocus
                disabled={creatingOffice}
                style={{
                  minWidth: 0, padding: '6px 9px', background: 'var(--bg-input)',
                  border: '1px solid var(--bd-1)', borderRadius: 'var(--r-input)', color: 'var(--tx-1)',
                  fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-meta)'
                }}
              />
              <textarea
                value={newOfficeDesc}
                onChange={(e) => setNewOfficeDesc(e.target.value)}
                placeholder="What is this office for? (optional — used to generate a starter team)"
                aria-label="New office description"
                rows={2}
                disabled={creatingOffice}
                style={{
                  minWidth: 0, padding: '6px 9px', background: 'var(--bg-input)', resize: 'vertical',
                  border: '1px solid var(--bd-1)', borderRadius: 'var(--r-input)', color: 'var(--tx-1)',
                  fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-meta)'
                }}
              />
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: 7, fontSize: 'var(--fs-desc)', color: 'var(--tx-2)', cursor: creatingOffice ? 'default' : 'pointer' }}>
                <input type="checkbox" checked={genStarter} disabled={creatingOffice || !(newOfficeDesc.trim() || newOfficeName.trim())} onChange={(e) => setGenStarter(e.target.checked)} style={{ marginTop: 2 }} />
                <span>
                  Generate a starter team
                  <span style={{ display: 'block', color: 'var(--tx-dim)' }}>Otherwise the office starts empty. Uses your description, or the office name.</span>
                </span>
              </label>
              {genStarter && (
                <div style={{ paddingLeft: 20 }}>
                  <LeaderToggle compact checked={starterLeader} onChange={setStarterLeader} disabled={creatingOffice} />
                </div>
              )}
              <NewOfficeFolderHint onOpenSettings={() => actions.navigate('settings')} />
              {createErr && (
                <div role="alert" style={{ fontSize: 'var(--fs-desc)', color: 'var(--st-error-bright)', lineHeight: 1.45 }}>
                  <Icon name="warn" size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} />
                  {localizeHint(createErr)}
                  {isWorkspaceFolderError(createErr) && (
                    <> <ChangeFolderLink onNavigate={() => actions.navigate('settings')} /></>
                  )}
                </div>
              )}
              <div style={{ display: 'flex', gap: 6 }}>
                <Button variant="primary" size="sm" type="submit" disabled={creatingOffice || !newOfficeName.trim()}>
                  {creatingOffice ? (genStarter ? 'Creating & generating…' : 'Creating…') : 'Create office'}
                </Button>
                <Button variant="secondary" size="sm" type="button" disabled={creatingOffice} onClick={() => { setShowNewOffice(false); setNewOfficeDesc(''); setGenStarter(false); setCreateErr('') }}>
                  Cancel
                </Button>
              </div>
            </form>
  )
  const railNotices = (
    <>
          {boxErr && (
            <div role="alert" style={{ padding: '9px 11px', background: 'var(--st-error-wash)', border: '1px solid var(--st-error-bd)', borderRadius: 'var(--r-card)', color: 'var(--st-error-bright)', fontSize: 'var(--fs-meta)', lineHeight: 1.45, overflowWrap: 'anywhere' }}>
              {/* Classic says what went wrong in plain words (lib/officeError). */}
              {modern ? localizeHint(boxErr) : friendlyOfficeError(localizeHint(boxErr))}
              {isWorkspaceFolderError(boxErr) ? (
                // A workspace-folder problem (drive unplugged, folder unusable) — the fix
                // is in Settings, not a reconnect.
                <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 10, fontSize: 'var(--fs-desc)' }}>
                  <ChangeFolderLink onNavigate={() => actions.navigate('settings')} strong />
                  <Button variant="ghost" size="sm" onClick={() => setActionErr('')}>Dismiss</Button>
                </div>
              ) : (
                <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {restartPrev && (
                    <Button variant="secondary" size="sm" onClick={() => {
                      const prev = restartPrev
                      void window.api.startAgent(prev.path, prev.provider).then((res: { error?: string } | undefined) => {
                        if (res?.error) offerRestart(res.error, prev)
                        else { setActionErr(''); actions.toast('Restarted the previous loop') }
                      }).catch((e: unknown) => {
                        offerRestart(String((e as Error)?.message ?? e), prev)
                      })
                    }}>Restart previous</Button>
                  )}
                  <Button variant="secondary" size="sm" onClick={onRetry}>Retry</Button>
                  <Button variant="secondary" size="sm" danger onClick={onReconnect}>Reconnect</Button>
                </div>
              )}
            </div>
          )}
          {office.loading && !office.loaded && <div style={{ padding: 16, fontSize: 'var(--fs-meta)', color: 'var(--tx-4)' }}>Loading…</div>}
          {office.loaded && grouped.length === 0 && !boxErr && (
            <div
              style={{
                padding: '16px 14px',
                background: 'var(--bg-input)',
                border: '1px solid var(--bd-card)',
                borderRadius: 'var(--r-card)',
                textAlign: 'center'
              }}
            >
              <div style={{ fontSize: 'var(--fs-meta)', fontWeight: 600, color: 'var(--tx-hi)' }}>No offices yet</div>
              <div style={{ margin: '5px 0 12px', fontSize: 'var(--fs-desc)', color: 'var(--tx-dim)', lineHeight: 1.5 }}>
                An office is a shared room your agents join as characters — they can see and message each other.
              </div>
              <Button variant="primary" size="sm" block onClick={() => setShowNewOffice(true)}>
                <Icon name="plus" size={11} /> Create your first office
              </Button>
            </div>
          )}
    </>
  )

  return (
    <div style={{ display: 'flex', height: '100%', minHeight: 0, background: 'var(--bg-0)', fontFamily: 'var(--font-sans)' }}>
      {navigator(navHasNotices ? railNotices : undefined)}
      {modern && (
        <Modal open={showNewOffice} onClose={() => { if (!creatingOffice) { setShowNewOffice(false); setCreateErr('') } }} title="New office" subtitle="A shared room your agents join as a team." width={460}>
          {newOfficeForm}
        </Modal>
      )}
      {/* ── office rail ── (Classic; Modern lists the offices in the app sidebar) */}
      {!modern && <div
        style={{
          width: railW,
          flex: 'none',
          borderRight: '1px solid var(--bd-2)',
          background: 'var(--bg-sidebar)',
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0
        }}
      >
        <div style={{ padding: 'var(--pad-rail-head)', borderBottom: '1px solid var(--bd-2)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{ flex: 1, fontSize: 'var(--fs-panel-title)', fontWeight: 700, color: 'var(--tx-hi)' }}>Offices</div>
            <Button variant="primary" size="sm" onClick={() => setShowNewOffice((s) => !s)} title="Create a new office">
              <Icon name="plus" size={11} /> New office
            </Button>
            <IconButton label="Refresh offices" onClick={() => void officeService.refresh()} disabled={office.loading}>
              <Icon name="refresh" size={13} />
            </IconButton>
          </div>
          {office.sessionNotice && (
            <div role="status" style={{ marginTop: 8, fontSize: 'var(--fs-desc)', color: 'var(--tx-2)', lineHeight: 1.45 }}>
              {office.sessionNotice}
            </div>
          )}
          <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 8 }}>
            <div
              style={{ flex: 1, minWidth: 0, fontSize: 'var(--fs-desc)', color: 'var(--tx-5)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
              title={`${grouped.length} office${grouped.length === 1 ? '' : 's'} · ${office.agents.length} character${office.agents.length === 1 ? '' : 's'}`}
            >
              {grouped.length} office{grouped.length === 1 ? '' : 's'} · {office.agents.length} character{office.agents.length === 1 ? '' : 's'}
            </div>
            {/* Office-rail order — persists per user. Default "Recent" surfaces the
                office you last worked in at the top. Only shown once it can reorder
                something (2+ offices). */}
            {grouped.length > 1 && (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flex: 'none' }}>
                {/* No visible "Sort" word: it squeezed the office/character summary into
                    an ellipsis; the select keeps its aria-label + tooltip. */}
                <select
                  value={officeSort}
                  onChange={(e) => setOfficeSort(e.target.value as OfficeSort)}
                  aria-label="Sort offices"
                  title="Sort offices"
                  style={{
                    maxWidth: 104,
                    padding: '3px 6px',
                    background: 'var(--bg-input)',
                    border: '1px solid var(--bd-1)',
                    borderRadius: 'var(--r-input)',
                    color: 'var(--tx-2)',
                    fontFamily: 'var(--font-sans)',
                    fontSize: 'var(--fs-desc)',
                    cursor: 'pointer'
                  }}
                >
                  {OFFICE_SORTS.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {showNewOffice && newOfficeForm}
        </div>

        <div style={{ flex: 1, overflow: 'auto', padding: 'var(--pad-rail)', display: 'flex', flexDirection: 'column', gap: 'var(--gap-rail)', minHeight: 0 }}>
          {railNotices}
          {/* Grouped rail: your offices on top (on this machine, then your other
              offices); offices run by another account or computer last, folded until
              their header is clicked — a fixed order the Sort control can't override. Within each
              group the existing officeSort order is preserved (sortedOffices is
              partitioned in place). Empty groups omit their header entirely. */}
          {officeSections.map((section) => {
            if (section.offices.length === 0) return null
            const folded = section.collapsible && !openSections.has(section.key)
            const headStyle: React.CSSProperties = {
              padding: '4px 2px 0',
              fontSize: 'var(--fs-section)',
              fontWeight: 600,
              letterSpacing: 'var(--ls-section)',
              textTransform: 'uppercase',
              color: 'var(--tx-dim)'
            }
            return (
              <React.Fragment key={section.key}>
                {section.collapsible ? (
                  <button
                    type="button"
                    aria-expanded={!folded}
                    title={folded ? 'Show these offices' : 'Hide these offices'}
                    onClick={() => toggleSection(section.key)}
                    style={{ ...headStyle, display: 'flex', alignItems: 'center', gap: 6, width: '100%', background: 'none', border: 'none', cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit', minHeight: 28 }}
                  >
                    <span aria-hidden="true" style={{ display: 'inline-block', width: 10, transform: folded ? 'none' : 'rotate(90deg)', transition: 'transform var(--dur) var(--ease)' }}>▸</span>
                    <span style={{ flex: 1, minWidth: 0 }}>{section.label}</span>
                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>{section.offices.length}</span>
                  </button>
                ) : (
                  <div style={headStyle}>{section.label}</div>
                )}
                {!folded && section.offices.map((g) => (
                  <OfficeCard
                    key={g.slug}
                    group={g}
                    selected={g.slug === selectedGroup?.slug}
                    running={g.onlineCount > 0 || spawnedOffices.has(g.slug)}
                    busy={spawningOffice === g.slug ? 'spawning' : stoppingOffice === g.slug ? 'stopping' : ''}
                    // Office has live characters but none are local to THIS app (neither
                    // tracked nor matched by same-host loop discovery) → a neutral hint
                    // that it's watch-only here (not an assertion it's on another machine).
                    // Online cloud teammates (☁, run by their own VM) don't make it "elsewhere".
                    liveElsewhere={g.agents.some((a) => a.online && !a.cloud) && !g.agents.some(isLocalAgent)}
                    startable={startableIn(g)}
                    onSelect={() => selectOffice(g.slug)}
                    onSpawn={() => spawnOffice(g)}
                    onRunHereAnyway={() => spawnOffice(g, { anyway: true })}
                    onStop={() => stopOffice(g)}
                    onOpenBrowser={() => openBrowser(g.slug)}
                    otherAccount={otherAccountOf.get(g.slug)}
                    workingIds={workingAgentIds}
                  />
                ))}
              </React.Fragment>
            )
          })}
        </div>
      </div>}

      {!modern && <Splitter direction="col" label="Resize office list" getSize={() => railW} onResize={setRailW} defaultSize={282} />}

      {/* ── office detail ── */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 }}>
        {!selectedGroup ? (
          goneOffice ? (
            <div role="status" style={{ margin: 'auto', maxWidth: 380, padding: 24, textAlign: 'center' }}>
              <div style={{ fontSize: 'var(--fs-agent-name)', fontWeight: 700, color: 'var(--tx-hi)' }}>This office was deleted</div>
              <div style={{ marginTop: 6, fontSize: 'var(--fs-meta)', color: 'var(--tx-dim)', lineHeight: 1.55 }}>
                “{goneOffice.name}” is no longer in your offices. Its folders on this computer are kept; they are no office’s characters any more. Pick another office from the list.
              </div>
            </div>
          ) : modern ? (
            navState !== 'ready' ? (
              // Still loading, or the list failed: the sidebar says which. Never
              // "No offices yet" before the list has actually answered.
              null
            ) : navOffices.length === 0 ? (
              <ModernEmpty
                icon="office"
                title="No offices yet"
                action={
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
                    <Button variant="primary" onClick={() => setShowNewOffice(true)}><Icon name="plus" size={12} /> New office</Button>
                    <Button variant="secondary" onClick={() => actions.navigate('makeapp')}><Icon name="sparkle" size={12} /> Make app</Button>
                  </div>
                }
              >
                An office is a shared room where your agents work as a team. Create an empty one, or describe what you want in Make app and get a whole team.
              </ModernEmpty>
            ) : (
              <ModernEmpty icon="office" title="Pick an office">
                Choose an office in the sidebar to see its characters, chat with them and watch them work.
              </ModernEmpty>
            )
          ) : (
          modern ? (
          <div style={{ margin: 'auto', textAlign: 'center', color: 'var(--tx-4)', fontSize: 'var(--fs-meta)' }}>
            Select an office to view its characters.
          </div>
          ) : (
          // Classic: the stage says what the list on the left is showing, instead of
          // asking the user to pick from a list that is empty or failed to load.
          <div data-testid="office-stage-empty" role="status" style={{ margin: 'auto', maxWidth: 400, padding: 24, textAlign: 'center' }}>
            {office.listError && grouped.length === 0 ? (
              <>
                <div style={{ fontSize: 'var(--fs-agent-name)', fontWeight: 700, color: 'var(--tx-hi)' }}>Your offices could not be loaded</div>
                <div style={{ margin: '6px 0 16px', fontSize: 'var(--fs-meta)', color: 'var(--tx-dim)', lineHeight: 1.55 }}>
                  {friendlyOfficeError(office.listError)} Agents on this computer keep running in the meantime.
                </div>
                <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
                  <Button variant="primary" onClick={onRetry}><Icon name="restart" size={11} /> Try again</Button>
                  <Button variant="secondary" danger onClick={onReconnect}>Reconnect</Button>
                </div>
              </>
            ) : office.loading && !office.loaded ? (
              <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-4)' }}>Loading your offices…</div>
            ) : office.loaded && grouped.length === 0 ? (
              <>
                <div style={{ fontSize: 'var(--fs-agent-name)', fontWeight: 700, color: 'var(--tx-hi)' }}>Create your first office</div>
                <div style={{ margin: '6px 0 16px', fontSize: 'var(--fs-meta)', color: 'var(--tx-dim)', lineHeight: 1.55 }}>
                  An office is a shared room for a team of agents. Each agent joins as a character, and you can watch them work and message them from here.
                </div>
                <Button variant="primary" onClick={() => setShowNewOffice(true)}><Icon name="plus" size={11} /> New office</Button>
              </>
            ) : (
              <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-4)' }}>Select an office on the left to see its characters.</div>
            )}
          </div>
          )
          )
        ) : (
          <>
            {/* Classic wraps onto a second line so the name is not crushed.
                Modern stays on one line: the title ellipsizes, and when the content
                is narrow the secondary actions move into the ··· menu. */}
            <div className={modern ? 'md-ohead' : undefined} style={{ display: 'flex', alignItems: 'center', flexWrap: modern ? 'nowrap' : 'wrap', gap: 'var(--gap-head)', rowGap: 6, padding: 'var(--pad-head-y) var(--pad-x)', borderBottom: '1px solid var(--bd-2)', minWidth: modern ? 0 : undefined }}>
              {/* Name and counts on ONE line (the counts used to be a second line that
                  made the whole header taller); the name truncates first. */}
              <div className={modern ? 'md-ohead__id' : undefined} style={{ minWidth: modern ? 0 : 120, maxWidth: '100%', flex: '0 1 auto', display: 'flex', alignItems: 'baseline', gap: 8 }}>
                <div className={modern ? 'md-ohead__title' : undefined} title={selectedGroup.name} style={{ minWidth: modern ? 56 : 0, flex: '0 1 auto', fontSize: 'var(--fs-panel-title)', fontWeight: 700, color: 'var(--tx-hi)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {selectedGroup.name}
                </div>
                <div className={modern ? 'md-ohead__count' : undefined} hidden={tightHeader || undefined} title={`${total} character${total === 1 ? '' : 's'} · ${online} connected`} style={{ flex: 'none', fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-tiny)', color: 'var(--tx-4)', whiteSpace: 'nowrap' }}>
                  {modern ? liveLabel(online, total) : `${online}/${total} connected`}
                </div>
              </div>
              {/* Modern: ONE switch for the four ways to look at an office (the Team |
                  Room and Cards | Table | Chat toggles, merged; same two states). */}
              {modern && (
                <div role="tablist" aria-label="Office view" className="md-seg">
                  {([['chat', 'Chat'], ['cards', 'Cards'], ['table', 'Table'], ['room', 'Room']] as const).map(([id, label]) => {
                    const on = id === 'room' ? officeTab === 'room' : officeTab === 'team' && officeViewMode === id
                    return (
                      <button
                        key={id}
                        role="tab"
                        aria-selected={on}
                        className={'md-seg__item' + (on ? ' is-on' : '')}
                        title={id === 'chat' ? 'One conversation at a time' : id === 'cards' ? 'Every character as a card' : id === 'table' ? 'Every character as a table row' : 'Everyone’s messages in one stream'}
                        onClick={() => { if (id === 'room') setOfficeTab('room'); else { setOfficeTab('team'); setViewMode(id) } }}
                      >
                        {label}
                      </button>
                    )
                  })}
                </div>
              )}
              {/* Team | Room sub-view toggle — Room is the unified all-character stream */}
              {!modern && <div role="tablist" aria-label="Office view" style={{ flex: 'none', display: 'flex', gap: 2, padding: 2, background: 'var(--bg-input)', border: '1px solid var(--bd-1)', borderRadius: 'var(--r-card)' }}>
                {(['team', 'room'] as const).map((t) => (
                  <button
                    key={t}
                    role="tab"
                    aria-selected={officeTab === t}
                    onClick={() => setOfficeTab(t)}
                    style={{
                      padding: '4px 12px',
                      borderRadius: 'var(--r-input)',
                      border: 'none',
                      cursor: 'pointer',
                      background: officeTab === t ? 'var(--bg-panel)' : 'transparent',
                      color: officeTab === t ? 'var(--tx-hi)' : 'var(--tx-4)',
                      fontFamily: 'var(--font-sans)',
                      fontSize: 'var(--fs-meta)',
                      fontWeight: 600,
                      boxShadow: officeTab === t ? 'inset 0 0 0 1px var(--bd-panel-sel)' : undefined
                    }}
                  >
                    {t === 'team' ? 'Team' : 'Room'}
                  </button>
                ))}
              </div>}
              {/* Cards | Table | Chat layout toggle — swaps the Team workspace between
                  the CharacterCard grid, the sortable agents table and the
                  chat-centric sidebar + large chat pane.
                  Only meaningful in the Team sub-view (Room is its own stream), so it
                  rides alongside the Team | Room toggle there. Choice persists. */}
              {!modern && officeTab === 'team' && (
                <div role="tablist" aria-label="Team layout" style={{ flex: 'none', display: 'flex', gap: 2, padding: 2, background: 'var(--bg-input)', border: '1px solid var(--bd-1)', borderRadius: 'var(--r-card)' }}>
                  {VIEW_MODES.map((m) => (
                    <button
                      key={m}
                      role="tab"
                      aria-selected={officeViewMode === m}
                      onClick={() => setViewMode(m)}
                      style={{
                        padding: '4px 12px',
                        borderRadius: 'var(--r-input)',
                        border: 'none',
                        cursor: 'pointer',
                        background: officeViewMode === m ? 'var(--bg-panel)' : 'transparent',
                        color: officeViewMode === m ? 'var(--tx-hi)' : 'var(--tx-4)',
                        fontFamily: 'var(--font-sans)',
                        fontSize: 'var(--fs-meta)',
                        fontWeight: 600,
                        boxShadow: officeViewMode === m ? 'inset 0 0 0 1px var(--bd-panel-sel)' : undefined
                      }}
                    >
                      {m === 'cards' ? 'Cards' : m === 'table' ? 'Table' : 'Chat'}
                    </button>
                  ))}
                </div>
              )}
              <div className={modern ? 'md-ohead__actions' : undefined} style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 'var(--gap-head)', flexWrap: modern ? 'nowrap' : 'wrap', justifyContent: 'flex-end', flex: modern ? 'none' : undefined }}>
              {steerToast && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--fs-desc)', color: steerToast === 'delivered' ? 'var(--st-running)' : steerToast === 'queued as a task' ? 'var(--tx-3)' : 'var(--st-error)', whiteSpace: 'nowrap' }}>
                  {steerToast === 'delivered' && <Icon name="bolt" size={11} />}{steerToast}
                </span>
              )}
              {/* Show buttons by STATE, not either/or: Stop all whenever the office
                  has running/online loops; Connect whenever any character is still
                  offline (labelled with the remaining count when partial). So: none
                  online → just "Connect all"; some online → BOTH; all online → just
                  "Stop all". */}
              {!collapseHeader && otherAccountOf.has(selectedGroup.slug) && (
                <span style={{ fontSize: 'var(--fs-desc)', color: 'var(--tx-3)' }} title="Start or stop it from that account. Starting it here would make a second copy.">
                  {otherAccountOf.get(selectedGroup.slug)}'s office · runs under that account on this computer
                </span>
              )}
              {!collapseHeader && otherAccountOf.has(selectedGroup.slug) && online === 0 && startable > 0 && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={spawningOffice === selectedGroup.slug}
                  onClick={() => spawnOffice(selectedGroup, { anyway: true })}
                  title="Asks first. Use it when this computer only looks like the other account's (cloned VM, container, copied Windows) or you ran it with sudo."
                >
                  {spawningOffice === selectedGroup.slug ? 'Starting…' : 'Run it here anyway'}
                </Button>
              )}
              {!collapseHeader && running && !watchOnlyHere && !otherAccountOf.has(selectedGroup.slug) && (
                <Button variant="secondary" size="sm" danger disabled={stoppingOffice === selectedGroup.slug} onClick={() => stopOffice(selectedGroup)}>
                  {stoppingOffice === selectedGroup.slug ? 'Stopping…' : 'Stop all'}
                </Button>
              )}
              {startable > 0 && !otherAccountOf.has(selectedGroup.slug) && (
                <Button variant="primary" size="sm" disabled={spawningOffice === selectedGroup.slug} onClick={() => spawnOffice(selectedGroup)}>
                  {spawningOffice === selectedGroup.slug ? 'Connecting…' : connectLabel(startable, total, online)}
                </Button>
              )}
              {/* Icon-only so the header row stays on one line even with many buttons.
                  The eye/eye-off glyph flips with state; title + aria-label carry the
                  full "Hide/Show events" meaning for hover + screen readers. */}
              {!collapseHeader && officeTab === 'team' && (
                <IconButton
                  label={eventsOn ? 'Hide events' : 'Show events'}
                  icon={modern ? 'bolt' : eventsOn ? 'eye' : 'eye-off'}
                  size={28}
                  iconSize={13}
                  active={eventsOn}
                  onClick={toggleEvents}
                />
              )}
              {!modern && <IconButton
                label="Open in browser"
                icon="external"
                size={28}
                iconSize={13}
                onClick={openBrowser}
              />}
              {/* Modern: the rest of the office-level actions, one click away. */}
              {modern && (
                <MenuButton
                  label={`More actions for the office ${selectedGroup.name}`}
                  size={28}
                  iconSize={14}
                  minWidth={220}
                  items={() => {
                    const folded: ContextMenuEntry[] = []
                    if (collapseHeader) {
                      const account = otherAccountOf.get(selectedGroup.slug)
                      if (account) {
                        folded.push({
                          label: `${account}'s office · runs under that account on this computer`,
                          disabled: true
                        })
                      }
                      if (account && online === 0 && startable > 0) {
                        folded.push({
                          label: spawningOffice === selectedGroup.slug ? 'Starting…' : 'Run it here anyway',
                          disabled: spawningOffice === selectedGroup.slug,
                          onClick: () => spawnOffice(selectedGroup, { anyway: true })
                        })
                      }
                      if (running && !watchOnlyHere && !account) {
                        folded.push({
                          label: stoppingOffice === selectedGroup.slug ? 'Stopping…' : 'Stop all',
                          danger: true,
                          disabled: stoppingOffice === selectedGroup.slug,
                          onClick: () => stopOffice(selectedGroup)
                        })
                      }
                      if (officeTab === 'team') {
                        folded.push({
                          label: eventsOn ? 'Hide events' : 'Show events',
                          icon: 'bolt',
                          onClick: toggleEvents
                        })
                      }
                      if (folded.length) folded.push({ separator: true })
                    }
                    return [
                    ...folded,
                    { label: officeDetailsOpen ? 'Hide office details' : 'Office details (folder, size, leader)', icon: 'gear', onClick: () => setOfficeDetailsOpen((v) => !v) },
                    { label: 'Open map in browser', icon: 'external', onClick: () => openBrowser() },
                    { label: 'Add character…', icon: 'plus', onClick: () => setShowAddChar(true) },
                    ...(advanced
                      ? ([{ separator: true }, { label: removingOffice === selectedGroup.slug ? 'Removing…' : 'Remove office…', icon: 'trash', danger: true, disabled: removingOffice === selectedGroup.slug, onClick: () => void removeOffice(selectedGroup) }] as ContextMenuEntry[])
                      : [])
                    ]
                  }}
                />
              )}
              {/* Destructive local cleanup — stops every character AND deletes their
                  local scratch workspaces for this office. De-emphasised (ghost +
                  danger) and gated to Advanced, matching how the other destructive /
                  power controls in this view are gated. */}
              {advanced && !modern && (
                <Button
                  variant="ghost"
                  size="sm"
                  danger
                  disabled={removingOffice === selectedGroup.slug}
                  onClick={() => removeOffice(selectedGroup)}
                  title="Stop all characters and delete their local scratch workspaces for this office"
                  aria-label="Remove office"
                >
                  <Icon name="trash" size={11} /> <span className="ad-compact-hide">{removingOffice === selectedGroup.slug ? 'Removing…' : 'Remove office'}</span>
                </Button>
              )}
              </div>
            </div>

            {/* "⚠ Grok is unavailable since 16:37 — 4 agents are waiting…" across this
                office's characters (local hooks + office report); gone on recovery. */}
            <ProviderOutageBanner outages={selectedOutages} />
            <WakeUndecidedLine agents={selectedGroup?.agents ?? []} />

            {/* ONE wrapping strip under the header: where the agent folders go, the
                team leader, and the team toolbar share it (they used to be three
                stacked rows); on a narrow window the parts wrap instead of clipping. */}
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 12px', padding: 'var(--pad-row-y) var(--pad-x) 0', minWidth: 0 }}>
            {/* Where this office's agent folders are / will be created (+ free space),
                shown BEFORE Connect/Spawn creates them, with a link to change it. */}
            {showOfficeDetails && <OfficeTargetLine
              slug={selectedGroup.slug}
              visible={visible}
              refreshKey={`${targetRev}:${online}`}
              error={isWorkspaceFolderError(actionErr) ? actionErr : ''}
              onOpenSettings={() => actions.navigate('settings')}
            />}
            {showOfficeDetails && <OfficeLeaderPicker group={selectedGroup} />}

            {/* Team leader for ⚡ Connect / Spawn — shown while there's someone left to
                start (or a note from the last start). An existing leader is shown, never
                offered for removal. The rail's ⚡ button follows the same choice. */}
            {showOfficeDetails && (startable > 0 || leaderNotes[selectedGroup.slug]) && (() => {
              const lead = selectedGroup.agents.find((a) => a.isLeader)
              const raw = leaderNotes[selectedGroup.slug]
              // Once the leader shows on the roster, "★ X leads the team" already says it;
              // only a freshly added Lead still deserves its own line.
              const note = raw && lead && raw.tone === 'ok'
                ? (raw.outcome === 'created' ? { ...raw, text: 'A dedicated lead was added to the team.' } : undefined)
                : raw
              // Older office server without leaders: show only a pending note, no switch.
              if ((leaderUnsupported || selectedGroup.leaderSupported === false) && !lead) {
                return note ? <div role="status" style={{ flex: '1 1 260px', fontSize: 'var(--fs-meta)', color: 'var(--st-needsyou)' }}>{note.text}</div> : null
              }
              // The Leader picker beside this already names the leader ("★ Lead"); saying
              // "★ Lead leads the team" again next to it only made the strip wrap.
              if (lead && !note && leaderControlsState(selectedGroup) !== 'unsupported') return null
              return (
                <div style={{ flex: '0 1 auto', minWidth: 0 }}>
                  <LeaderToggle
                    compact
                    checked={defaultWithLeader({ explicit: leaderChoices[selectedGroup.slug], officePref: selectedGroup.withLeader, teamSize: total })}
                    onChange={(v) => setLeaderChoices((prev) => ({ ...prev, [selectedGroup.slug]: v }))}
                    disabled={spawningOffice === selectedGroup.slug}
                    keptName={lead?.name}
                    // Not "kept": the leader may have just been changed by hand.
                    leadVerb="leads the team"
                    note={note?.text}
                    noteTone={note?.tone}
                  />
                </div>
              )
            })()}

            {/* team management toolbar — bulk-select + the two single-office actions
                (Add one character, Set model across the selection). A Team-view concern. */}
            <div
              // Its own row under the folder line and the Leader picker (flex-basis 100%
              // in styles.css). On a small window, where the folder line is dropped,
              // it shares the row with the Leader picker instead.
              className="ad-office-toolbar"
              style={{
                display: officeTab === 'team' && listMode ? 'flex' : 'none',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap'
              }}
            >
              {/* Bulk-select + Set model… is an Advanced power tool; Basic keeps the
                  toolbar to "Add agent" (per-character ⚙ handles a single character). */}
              {advanced && (
                <>
                  {/* The table has its own select-all checkbox in its header row, so
                      in Table mode this shows just the count. */}
                  {officeViewMode === 'table' ? (
                    <span style={{ fontSize: 'var(--fs-meta)', color: selectedIds.length ? 'var(--tx-2)' : 'var(--tx-4)', whiteSpace: 'nowrap' }}>
                      {selectedIds.length > 0 ? `${selectedIds.length} selected` : 'None selected'}
                    </span>
                  ) : (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 'var(--fs-meta)', color: 'var(--tx-3)', cursor: selectedGroup.agents.length ? 'pointer' : 'default', userSelect: 'none' }}>
                    <input
                      type="checkbox"
                      checked={allSelected}
                      disabled={selectedGroup.agents.length === 0}
                      ref={(el) => { if (el) el.indeterminate = selectedIds.length > 0 && !allSelected }}
                      onChange={(e) => setBulkSelected(e.target.checked ? new Set(selectedGroup.agents.map((a) => a.id)) : new Set())}
                      aria-label="Select all characters"
                      style={{ cursor: 'pointer', margin: 0 }}
                    />
                    {selectedIds.length > 0 ? `${selectedIds.length} selected` : 'Select'}
                  </label>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={selectedIds.length === 0}
                    onClick={() => setShowBulkModel(true)}
                    title={selectedIds.length === 0 ? 'Select characters to set a model' : 'Set the model across the selected characters'}
                  >
                    Set model…
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={selectedIds.length === 0}
                    onClick={() => setShowBulkMcp(true)}
                    title={selectedIds.length === 0 ? 'Select characters to edit their MCP servers' : 'Add / remove / enable MCP servers across the selected characters'}
                  >
                    MCP servers…
                  </Button>
                  {selectedIds.length > 0 && (
                    <Button variant="ghost" size="sm" onClick={() => setBulkSelected(new Set())}>Clear</Button>
                  )}
                </>
              )}
              <div style={{ flex: 1 }} />
              <Button variant="primary" size="sm" onClick={() => setShowAddChar(true)} title={`Add one character to ${selectedGroup.name}`}>
                <Icon name="plus" size={11} /> Add character
              </Button>
            </div>
            </div>

            {/* Hosted office followed a roster change by itself — e.g. the team leader
                added a character (auto-started here) or removed one (stopped here). */}
            {hostedNotes[selectedGroup.slug] && (
              <div role="status" style={{ padding: 'var(--pad-row-y) var(--pad-x) 0', fontSize: 'var(--fs-meta)', lineHeight: 1.45, color: hostedNotes[selectedGroup.slug].tone === 'warn' ? 'var(--st-needsyou)' : 'var(--st-running)' }}>
                {hostedNotes[selectedGroup.slug].text}
              </div>
            )}


            {/* character grid — a Team-view concern (hidden in the Room stream). Not
                mounted at all in Table mode: cards hold no state of their own (focus,
                pins and bulk selection live here), so the table never pays for a
                hidden grid; Room / Chat keep it mounted-but-hidden as before (scroll
                position survives a Team ↔ Room switch). */}
            {officeViewMode !== 'table' && (
            <div
              ref={gridRef}
              style={{
                display: officeTab === 'team' && officeViewMode === 'cards' ? 'grid' : 'none',
                // Fluid columns (was a fixed 4): at ~1024px a quarter-width card was too
                // narrow, so 212px is the floor; 4-up stays at 1440.
                gridTemplateColumns: 'repeat(auto-fill, minmax(212px, 1fr))',
                gap: 'var(--gap-grid)',
                padding: 'var(--pad-grid-y) var(--pad-x)',
                marginTop: 'var(--pad-row-y)',
                borderBottom: '1px solid var(--bd-2)',
                // The dragged height; on a short window the grid gives way (scrolls) so
                // the lower pane keeps its --office-lower-min (see below).
                maxHeight: gridH,
                flex: '0 1 auto',
                minHeight: 0,
                overflow: 'auto',
                // Reserve the scrollbar's space up front: the cards are size containers
                // (their footer copy adapts to the card width), so a scrollbar that came
                // and went would make the footers jump.
                scrollbarGutter: 'stable'
              }}
            >
              {orderedAgents.map((a) => {
                const work = workingFor(a)
                const local = a.ownSession?.setUp ? undefined : localOf(a)
                const ended = endedSessionFor(a)
                const key = a.officeSlug + a.id
                return (
                <CharacterCard
                  key={a.id}
                  agent={a}
                  selected={a.id === focusedChar?.id}
                  pinned={isPinned(a.id)}
                  busy={operatingId === key}
                  stopping={stoppingId === key}
                  running={!!liveOpTermId(a.officeSlug, a.id)}
                  activity={local?.activity}
                  failed={paneEndKind(ended?.reason) === 'error' || local?.activity === 'crashed'}
                  stuck={local?.activity === 'stalled'}
                  liveElsewhere={liveElsewhere(a)}
                  working={work.working}
                  activityText={work.text}
                  workingSince={work.since}
                  lastActivity={work.lastActivity}
                  needsAuth={work.needsAuth}
                  authProvider={work.authProvider}
                  waitingFor={work.wait?.label}
                  waitingDetail={work.wait ? waitDetail(work.wait) : undefined}
                  sessionEnd={ended}
                  latestEvent={latestByAgent.get(a.id)}
                  // Card ↔ console-tab sync: selecting a card also switches the
                  // active console tab to this character IF one is already open.
                  onSelect={() => selectCharacter(a)}
                  sessionOpen={sessionTabs.has(a.id)}
                  {...characterHandlers(a)}
                  modelLabel={modelNameFor(a)}
                  selectable={advanced}
                  checked={bulkSelected.has(a.id)}
                  onToggleSelect={() => toggleBulk(a.id)}
                />
                )
              })}
              {/* create-character tile — opens the single-character Add modal (name +
                  engine/model + face), distinct from the "Generate team" wizard. */}
              <NewCharacterTile officeName={selectedGroup.name} onClick={() => setShowAddChar(true)} />
            </div>
            )}

            {/* agents TABLE — the same characters, selection and actions as the cards,
                as sortable rows. Mounted only in Table mode (it holds no live PTY). */}
            {officeTab === 'team' && officeViewMode === 'table' && (
              <AgentTable
                wrapRef={tableRef}
                agents={orderedAgents}
                officeName={selectedGroup.name}
                focusedId={focusedChar?.id ?? ''}
                onSelect={selectCharacter}
                info={rowInfo}
                handlers={characterHandlers}
                advanced={advanced}
                selectable={advanced}
                selected={bulkSelected}
                onToggleSelect={toggleBulk}
                onSelectAll={(all) => setBulkSelected(all ? new Set(selectedGroup.agents.map((a) => a.id)) : new Set())}
                style={{ maxHeight: gridH, flex: '0 1 auto', minHeight: 0, borderBottom: '1px solid var(--bd-2)', paddingBottom: 4 }}
              />
            )}

            {/* Drag to trade card-grid height for terminal/stream height. Starts from the
                grid's RENDERED height so a short grid (few cards) resizes from what you see. */}
            {officeTab === 'team' && listMode && (
              <Splitter
                direction="row"
                label={officeViewMode === 'table' ? 'Resize the agents table' : 'Resize character cards'}
                getSize={() => (officeViewMode === 'table' ? tableRef : gridRef).current?.getBoundingClientRect().height ?? gridH}
                // Always leave room for the terminal tab strip + a few lines below.
                onResize={(h) => setGridH(Math.min(h, ((officeViewMode === 'table' ? tableRef : gridRef).current?.parentElement?.clientHeight ?? 2000) - 180))}
                defaultSize={OFFICE_GRID_H}
              />
            )}

            {/* lower area: TEAM (focused stream / live terminals) or the unified ROOM.
                The Team container is kept MOUNTED (display-toggled) so switching to the
                Room tab never unmounts — and SIGKILLs — a live Operate PTY. */}
            {/* minHeight: the card grid / table above shrinks first, so the stream or
                terminal keeps a usable height on a short window. */}
            <div style={{ flex: 1, display: 'flex', minHeight: 'var(--office-lower-min)' }}>
              {/* Team CARDS lower area — focused stream / live Operate terminals. Kept
                  MOUNTED (display-toggled) in Chat mode too so switching layouts never
                  unmounts — and SIGKILLs — a live Operate PTY. */}
              <div style={{ display: officeTab === 'team' && listMode ? 'flex' : 'none', flex: 1, flexDirection: 'column', minHeight: 0, minWidth: 0 }}>
                {/* Keep every office's terminals mounted; show only the selected office's.
                    Each bucket carries a stable `term-<slug>` key (offices that churned
                    out of the poll keep their own bucket) so switching/polling never
                    remounts — and SIGKILLs — a live PTY. */}
                {termOffices.map((slug) => renderTermPane(termRegistry.listForOffice(slug), slug === selectedGroup.slug, `term-${slug}`))}
                {/* No tabs at all in this office → just the focused character's stream. */}
                {!operating && focusedView}
              </div>

              {/* Team CHAT layout — scrollable all-characters sidebar + the dominant
                  reused ChatTab. Shown only in the Team sub-view's Chat mode; the cards
                  lower area above stays mounted (display:none) to keep live PTYs alive. */}
              {officeTab === 'team' && officeViewMode === 'chat' && (
                <OfficeChat
                  agents={orderedAgents}
                  selectedId={focusedChar?.id ?? ''}
                  onSelect={setFocusedId}
                  // The user's own session: its conversation once its tab is open, else the
                  // step to it; with none running, the last conversation and Connect.
                  renderSession={(a) => {
                    const t = officeTerms.find((x) => x.kind === 'session' && x.agentId === a.id)
                    return t && existingSession(a.ownSession) ? sessionPane(a, t.cwd ?? '', () => termRegistry.close(t.id)) : ownSessionView(a)
                  }}
                  previews={latestByAgent}
                  lastActivity={lastActivityById}
                  localPaths={localPathById}
                  onOperate={(a) => operate(a)}
                  operatingId={operatingId}
                  isLiveElsewhere={liveElsewhere}
                  // Backend-sourced read-only watch (no local session needed) for a
                  // character running on another PC — the SAME focused-character
                  // conversation the cards view streams.
                  watchMessages={watchMessages}
                  confirmedIds={confirmedIds}
                  advanced={advanced}
                  onOpenAgent={openAgentTab}
                  // Modern: the characters are listed in the app sidebar, and the
                  // pane's header carries the SAME controls the character's card has.
                  hideList={modern}
                  listWidth={teamCols.listW}
                  compactList={teamCols.compactList}
                  renderActions={modern ? (a) => (
                    <CharacterActionBar agent={a} state={rowInfo(a)} handlers={characterHandlers(a)} advanced={advanced} onWatch={() => selectCharacter(a)} />
                  ) : undefined}
                  renderNotice={(a) => reauthNotice(a, modern)}
                  onAddCharacter={modern ? () => setShowAddChar(true) : undefined}
                  statusOf={(a) => { const st = navRowView(a); return { label: workingFor(a).needsAuth && a.online ? 'Needs sign-in' : st.status, live: st.tone === 'working' || st.tone === 'idle', dot: st.dot } }}
                  // Live instant-message to a watched character — routes through the
                  // office backend (officeService.steer → /api/agents/{id}/steer), so a
                  // character running on another PC is still messageable from here.
                  onSteer={(id, t) => steer(id, t, true)}
                />
              )}

              {officeTab === 'room' && (
                <OfficeRoom
                  officeName={selectedGroup.name}
                  agents={selectedGroup.agents}
                  entries={room.entries}
                  loading={room.loading}
                  onSend={(agentId, t) => { void steer(agentId, t) }}
                />
              )}

              {/* Live server-side event stream for the focused character — tool
                  calls / narration / status straight from the office's authoritative
                  hook_events (the same feed the web "Events" tab shows). Lets the user
                  WATCH a working agent's real activity instead of trusting the badge.
                  Rendered LAST so this fixed 320px rail (flex:none, borderLeft) is the
                  rightmost flex child in BOTH Cards and Chat layouts. Shown in Team view
                  regardless of Cards/Chat mode whenever the user keeps events on. */}
              {officeTab === 'team' && eventsOn && (
                <>
                  <Splitter direction="col" sign={-1} label="Resize events panel" getSize={() => teamCols.eventsW} onResize={resizeEvents} defaultSize={320} />
                  <EventsPanel agent={focusedChar ?? null} officeSlug={selectedGroup.slug} active={visible && officeTab === 'team'} width={teamCols.eventsW} />
                </>
              )}
            </div>
          </>
        )}
      </div>

      {/* Per-character SETTINGS editor — provider / model / name, saved through the
          office API (officeService.updateCharacter). Resolved from the live list so
          it always edits the current character (survives polls). */}
      <CharacterSettingsModal
        // Resolve from the flat store list OR the selected office's roster (both
        // include OFFLINE and just-added optimistic characters) so the ⚙ gear opens
        // a functional editor regardless of the character's connection state — an
        // offline character's model must stay viewable/editable.
        agent={
          office.agents.find((a) => a.id === settingsCharId) ??
          selectedGroup?.agents.find((a) => a.id === settingsCharId) ??
          null
        }
        open={!!settingsCharId}
        // Re-read just this character's folder (one IPC call) when a folder change
        // was actually saved — never on open or a plain close.
        onFolderSaved={onCharacterFolderSaved}
        onClose={() => setSettingsCharId('')}
      />

      {/* Per-character RENAME — small in-app dialog (never window.prompt). Resolved
          from the live list so it always edits the current character (survives
          polls); persists via officeService.updateCharacter(id, { name }). */}
      <RenameCharacterModal
        agent={
          office.agents.find((a) => a.id === renameCharId) ??
          selectedGroup?.agents.find((a) => a.id === renameCharId) ??
          null
        }
        open={!!renameCharId}
        onClose={() => setRenameCharId('')}
      />

      {/* Per-character DELETE — danger-styled in-app confirm (never window.confirm).
          On success clear any selection pointing at the removed character and drop
          it from the bulk selection. */}
      <DeleteCharacterModal
        agent={
          office.agents.find((a) => a.id === deleteCharId) ??
          selectedGroup?.agents.find((a) => a.id === deleteCharId) ??
          null
        }
        open={!!deleteCharId}
        onClose={() => setDeleteCharId('')}
        onDeleted={(id) => {
          if (focusedId === id) setFocusedId('')
          setBulkSelected((prev) => {
            if (!prev.has(id)) return prev
            const n = new Set(prev); n.delete(id); return n
          })
        }}
      />

      {/* Bulk Set-model across the selected characters — persisted via the OFFICE path
          (updateCharacter), mixed-provider aware, with a reconnect-office follow-up. */}
      <BulkModelModal
        open={showBulkModel}
        adapter={bulkAdapter}
        onClose={() => setShowBulkModel(false)}
        onApplied={() => { setShowBulkModel(false); setBulkSelected(new Set()) }}
      />

      {/* Bulk MCP editor — mass-apply one MCP-server change (add / remove / enable
          a creative app) across the bulk-selected characters. Each change routes
          through the SAME CLI seam the per-character McpEditorModal uses, scoped to
          each character's own resolved workspace. Selection is kept so the user can
          apply several ops in a row. */}
      <BulkOfficeMcpModal
        open={showBulkMcp}
        agents={bulkMcpAgents}
        onClose={() => setShowBulkMcp(false)}
      />

      {/* Add ONE character to the selected office (distinct from Generate team). */}
      {selectedGroup && (
        <AddCharacterModal
          open={showAddChar}
          officeSlug={selectedGroup.slug}
          officeName={selectedGroup.name}
          existingCount={selectedGroup.agents.length}
          existingNames={selectedGroup.agents.map((a) => a.name)}
          onClose={() => setShowAddChar(false)}
          onCreated={({ id }) => { setFocusedId(id); void officeService.refresh() }}
          onTeamGenerated={() => { void officeService.refresh() }}
        />
      )}

      {/* Per-character EVENTS modal (item 7) — the enriched EventsPanel, locked to
          this agent, with search + full-history paging. Reuses the same component the
          sidebar renders, so there's one events implementation. */}
      {(() => {
        const evAgent =
          office.agents.find((a) => a.id === eventsCharId) ??
          selectedGroup?.agents.find((a) => a.id === eventsCharId) ??
          null
        return (
          <Modal
            open={!!eventsCharId && !!evAgent}
            onClose={() => setEventsCharId('')}
            width={640}
            title={<>{evAgent?.name ?? 'Character'} <span style={{ color: 'var(--tx-5)', fontWeight: 400 }}>· events</span></>}
            subtitle="tool calls · narration · task lifecycle — search or load older"
          >
            <div style={{ height: 460, display: 'flex', minHeight: 0, margin: '-4px -2px' }}>
              <EventsPanel agent={evAgent} active={!!eventsCharId} officeSlug={selectedGroup?.slug} lockAgent embedded />
            </div>
          </Modal>
        )
      })()}

      {/* Provider-aware "Sign in to grok" action (item 2) for a needs-auth grok
          character — device-code login terminal / XAI_API_KEY, with a headless retry. */}
      <GrokSignInModal
        open={!!signInAgent}
        onClose={() => setSignInAgent(null)}
        name={signInAgent?.name}
        message={signInAgent ? workingFor(signInAgent).authMessage : undefined}
        onOpenTerminal={signInAgent ? () => void openSignInTerminal(signInAgent) : undefined}
        onRetry={() => { if (signInAgent) void retrySignIn(signInAgent) }}
        retrying={signInRetrying}
      />
    </div>
  )
}

/** The steer input under an active Operate terminal (its own local text state). */
function TermSteer({ disabled, name, onSend }: { disabled: boolean; name: string; onSend: (t: string) => void }): React.JSX.Element {
  const [text, setText] = useState('')
  return (
    <>
      <span title="Live instant-message (steer)" style={{ display: 'inline-flex', color: 'var(--role-violet)' }}><Icon name="bolt" size={13} /></span>
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        disabled={disabled}
        placeholder={disabled ? 'Select a tab…' : `Instant-message ${name} now…`}
        aria-label="Instant message to this office character"
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); const t = text.trim(); if (t) { onSend(t); setText('') } }
        }}
        style={{
          flex: 1, minWidth: 0, background: 'var(--bg-input)', border: '1px solid var(--bd-1)',
          borderRadius: 'var(--r-card)', padding: '7px 11px', color: 'var(--tx-1)',
          fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-body)'
        }}
      />
      <Button variant="primary" size="sm" disabled={disabled || !text.trim()} onClick={() => { const t = text.trim(); if (t) { onSend(t); setText('') } }}>
        <Icon name="bolt" size={12} /> Send
      </Button>
    </>
  )
}

/**
 * Create-character dashed tile — a launcher for the single-character Add modal
 * (name + engine/model + face). The rich create flow lives in AddCharacterModal;
 * this is just the in-grid affordance that opens it (there's also an "Add agent"
 * button in the team toolbar). Distinct from the "Generate team" wizard.
 */
function NewCharacterTile({ officeName, onClick }: { officeName: string; onClick: () => void }): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      title={`Add a character to ${officeName}`}
      style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
        gap: 6, padding: '10px 11px', borderRadius: 'var(--r-card)', background: 'var(--bg-2)',
        border: '1px dashed var(--bd-idle-box)', color: 'var(--tx-4)', minHeight: 78, cursor: 'pointer'
      }}
    >
      <Icon name="plus" size={14} />
      <span style={{ fontSize: 'var(--fs-desc)' }}>New character</span>
    </button>
  )
}

export default OfficeView
