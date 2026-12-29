import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AppShell, ErrorBoundary, CommandPalette, Icon, type Command } from '@renderer/ui'
import { ToastController, type ToastState } from '@renderer/services/toastModel'
import { CliStatusProvider } from '@renderer/services/cliStatus'
import { AdvancedModeProvider } from '@renderer/services/advancedMode'
import { ThemeProvider } from '@renderer/services/theme'
import { SkinProvider, useSkin } from '@renderer/services/skin'
import { ModernSidebar } from '@renderer/components/modern/ModernSidebar'
import { ModernStatusBar } from '@renderer/components/modern/ModernStatusBar'
import { layersFor } from '@renderer/components/modern/shellModel'
import { AgentsView } from '@renderer/views/AgentsView'
import { OfficeView } from '@renderer/views/OfficeView'
import { SessionsView } from '@renderer/views/SessionsView'
// Code-split: these screens are only mounted on first visit (see `opened`), so
// their code needn't be parsed at start-up (~350 KB incl. Settings 125 KB).
const FleetView = lazy(() => import('@renderer/views/FleetView'))
const SettingsView2 = lazy(() => import('@renderer/views/SettingsView2').then((m) => ({ default: m.SettingsView2 })))
const MakeAppView = lazy(() => import('./MakeAppView'))
// A hosted office's auto-start / removal events must reach the log panes whichever
// view is mounted, so subscribe once at app load.
ensureHostedOfficeListener()
import { useFleetCounts } from '@renderer/services/agentStore'
import { AppActionsProvider, useAppActions } from '@renderer/services/appActions'
import { ensureHostedOfficeListener } from '@renderer/services/hostedOffice'
import { HelpPanel } from '@renderer/components/help/HelpPanel'
import { MAIN_NAV, SETTINGS_NAV, type NavId } from './nav'
import { LAYER_CHANGE_EVENT } from './lib/visibility'

/**
 * AutoDev redesign v2 — the app shell / router.
 *
 * Stages 1–2 built the primitives (@renderer/ui) and the eight screens
 * (views/*). This file is the seam that wires them into the running Electron
 * renderer: it owns the top-nav routing state, the shell-level chrome for the
 * content-only screens, the fleet-wide running/needs-you counts fed to the nav
 * bar, and the typed app-actions bus the screens talk through. The legacy shell is
 * preserved verbatim in _archive/App.legacy.tsx for reference (out of the compile
 * graph — see tsconfig.web.json `exclude`).
 *
 * ── Nav model ────────────────────────────────────────────────────────────────
 * Two screens (AgentsView, FleetView) render their OWN <AppShell> (they need the
 * search box + rail tied to their local state), so we render THEM directly and
 * let their embedded shell paint the nav — they call `useAppActions().navigate`
 * on a nav click and it routes to `go()` here. The remaining content-only screens
 * (Office / Sessions / Make-app / Settings) get their chrome from the <AppShell>
 * WE wrap them in, with `onNavChange` routing straight to `go()`. Both paths share
 * MAIN_NAV + SETTINGS_NAV so the nav is identical everywhere.
 *
 * ── Keep-alive terminals ─────────────────────────────────────────────────────
 * Office (Operate PTYs via TerminalTabs) and Sessions (Resume/New PTYs via
 * TerminalPane) MUST NOT be unmounted on a tab switch — unmount = SIGKILL of the
 * live child + lost scrollback. So once a view is opened it stays MOUNTED for the
 * rest of the session; switching tabs only toggles CSS `display`. `opened` never
 * shrinks; the inactive layers render with `display:none`. This applies to every
 * view uniformly, so no live PTY is ever destroyed by navigation.
 *
 * ── App-actions bus (services/appActions) ────────────────────────────────────
 * The screens talk to this shell through the typed <AppActionsProvider> we wrap
 * the whole tree in — no window CustomEvents. App supplies the single-consumer
 * handlers it owns; the provider fans the broadcast intents out to any view that
 * subscribed (kept mounted by the keep-alive layers).
 *  • navigate        → switch the top-nav tab (onNavigate = go)
 *  • newAgent        → route to the Make-app / spawn funnel (go('makeapp'))
 *  • openAgent(ref)  → bring the Agents tab forward (go('agents')); AgentsView
 *                      subscribes and resolves the office identity → workspace path
 *  • focusAttention  → bring the Agents tab forward; AgentsView subscribes and
 *                      selects the first agent that needs you
 *  • toast(msg,err)  → global toast (onToast = setToast)
 *  • stopAll         → fanned out to the mounted OfficeView, which kills its
 *                      Operate PTYs via termRegistry.stopAll (App wires no handler)
 *
 * ── Skins (services/skin) ────────────────────────────────────────────────────
 * Classic is this shell as described above. The Modern skin adds ONE element: a
 * left <ModernSidebar> (agent list + the other destinations) beside the keep-alive
 * layers, and AppShell drops its top nav bar for a slim page header. The layers
 * themselves are the same elements in both skins, so switching skin never remounts
 * a view (no PTY is lost) — it is a restyle plus one sibling.
 */
export default function App(): JSX.Element {
  return (
    <ThemeProvider>
      <SkinProvider>
        <AppBody />
      </SkinProvider>
    </ThemeProvider>
  )
}

function AppBody(): JSX.Element {
  const { skin } = useSkin()
  const modern = skin === 'modern'
  const [nav, setNav] = useState<NavId>('office')
  // Lazy-mount + keep-alive: a view is added on first visit and never removed, so
  // a mounted PTY survives every later tab switch (we only toggle `display`).
  const [openedByVisit, setOpened] = useState<Set<NavId>>(() => new Set<NavId>(['office']))
  // Modern's sidebar talks to the Agents view from every screen (open an agent, new
  // agent, "N need you"), and those are broadcasts: with nobody mounted they are
  // lost. So in Modern the Agents layer is mounted from the first render — hidden,
  // not navigated to — and it then stays, like any visited view (layersFor).
  const opened = layersFor(openedByVisit, modern)
  useEffect(() => {
    if (opened !== openedByVisit) setOpened(opened)
  }, [opened, openedByVisit])
  // Fleet-wide counts for the shell's RunPill ("N running · M need you"), fed to
  // the AppShell we wrap the content views in. Sourced from the shared agent store
  // so every consumer sees one live tally (no per-view listAgents poll).
  const { running, needsYou } = useFleetCounts()
  // Every toast in the app comes through one controller: one style, one place, no
  // duplicates. It owns the clock, so a re-render of this shell never restarts it.
  const [toast, setToastState] = useState<ToastState | null>(null)
  const toastFocusRef = useRef(false)
  // Where the keyboard focus was before it went into a toast, to give it back on Dismiss.
  const toastReturnRef = useRef<HTMLElement | null>(null)
  const toastCtl = useRef<ToastController | null>(null)
  if (!toastCtl.current) toastCtl.current = new ToastController(setToastState)
  const setToast = useCallback((t: { msg: string; err?: boolean }) => {
    // Replacing a toast removes its element; if the keyboard focus was on its
    // Dismiss button, hand it to the new one instead of dropping it on <body>.
    toastFocusRef.current = !!document.activeElement?.closest?.('.ad-toast')
    toastCtl.current?.show(t)
  }, [])
  // Optional folder seed for the Make-app funnel — set when a caller routes to
  // "new agent" with a specific folder (e.g. Sessions' "Open as agent" on a
  // non-workspace folder). Pre-fills the target folder in MakeAppView.
  const [makeSeedFolder, setMakeSeedFolder] = useState<string | undefined>(undefined)

  const [paletteOpen, setPaletteOpen] = useState(false)
  // Shared Help & getting-started panel — opened from the AppShell "?" button and
  // the ⌘K palette (both via useAppActions().openHelp → onOpenHelp below).
  const [helpOpen, setHelpOpen] = useState(false)

  const go = useCallback((id: NavId) => {
    setNav(id)
    setOpened((prev) => (prev.has(id) ? prev : new Set(prev).add(id)))
  }, [])

  // The ⌘K command surface — nav destinations + primary actions, runnable from any
  // screen. Wired through the same `go` router + Make-app funnel the nav uses.
  const commands = useMemo<Command[]>(
    () => [
      ...MAIN_NAV.map((n) => ({
        id: `go-${n.id}`,
        label: `Go to ${n.label}`,
        hint: 'Navigate',
        keywords: n.id,
        run: () => go(n.id as NavId)
      })),
      {
        id: `go-${SETTINGS_NAV.id}`,
        label: `Go to ${SETTINGS_NAV.label}`,
        hint: 'Navigate',
        keywords: 'preferences config',
        run: () => go(SETTINGS_NAV.id as NavId)
      },
      {
        // Honestly names the describe→team wizard. Adding ONE local agent is the
        // sidebar's "+ New agent" (single-agent create modal), not this funnel —
        // so this command must not be labeled the ambiguous "New agent".
        id: 'generate-team',
        label: 'Generate a team',
        hint: 'Action',
        keywords: 'spawn create make app team new agent single',
        run: () => go('makeapp')
      },
      {
        id: 'help',
        label: 'Help & getting started',
        hint: 'Help',
        keywords: 'onboarding checklist docs tutorial shortcuts keyboard guide',
        run: () => setHelpOpen(true)
      }
    ],
    [go]
  )


  // ⌘K / Ctrl+K opens the global command palette — a real command surface that
  // works from every screen (nav + primary actions), not just a jump to Agents.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault()
        setPaletteOpen((v) => !v)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const layer = (active: boolean): React.CSSProperties =>
    active
      ? { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }
      : { display: 'none' }
  // The Office layer is the heaviest DOM (cards, events rail, terminals). Hidden
  // with display:none, every return to it rebuilt its whole layout (~90 ms of style
  // + layout per visit). Instead it always sits absolutely over the content area and
  // an inactive one is skipped with content-visibility:hidden, which keeps its
  // layout cached, so switching back only repaints. visibility:hidden +
  // pointer-events:none keep it out of hit-testing, focus and the a11y tree.
  const officeLayer = (active: boolean): React.CSSProperties =>
    active
      ? { position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }
      : {
          position: 'absolute',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
          contentVisibility: 'hidden',
          visibility: 'hidden',
          pointerEvents: 'none'
        }
  // Tell self-detecting children (ChatTab) that a layer was shown/hidden: an
  // IntersectionObserver is not guaranteed to fire on a content-visibility toggle.
  useEffect(() => {
    window.dispatchEvent(new Event(LAYER_CHANGE_EVENT))
  }, [nav])

  // Chrome for the content-only screens. The inner flex:1 wrapper gives each view
  // a definite box to fill under the 34+46px chrome (their roots use height:100%
  // / flex:1, which resolve against it).
  //
  // No search box here: these screens (Office / Sessions / Make-app / Settings)
  // have no local list to filter, and focusing a box must never navigate. ⌘K
  // stays available as the global keyboard shortcut below.
  // `bare` (Modern only): the screen brings its own header, so no page-title bar.
  const contentShell = (content: React.ReactNode, bare = false): JSX.Element => (
    <AppShell
      activeNav={nav}
      nav={MAIN_NAV}
      rightNav={SETTINGS_NAV}
      onNavChange={(id) => go(id as NavId)}
      running={running}
      needsYou={needsYou}
      bare={bare}
      style={{ height: '100%' }}
    >
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>{content}</div>
    </AppShell>
  )

  return (
    <CliStatusProvider>
    <AdvancedModeProvider>
    <AppActionsProvider
      onNavigate={go}
      onOpenAgentTab={() => go('agents')}
      onNewAgent={(seed) => {
        setMakeSeedFolder(seed?.path)
        go('makeapp')
      }}
      onToast={(msg, err) => setToast({ msg, err })}
      onFocusAttention={() => go('agents')}
      onOpenHelp={() => setHelpOpen(true)}
    >
    <OpenFolderBridge />
    <div
      style={{
        height: '100vh',
        display: 'flex',
        flexDirection: modern ? 'row' : 'column',
        minHeight: 0,
        background: 'var(--bg-0)',
        // Modern: room for the fixed status bar along the bottom.
        ...(modern ? { boxSizing: 'border-box' as const, paddingBottom: 'var(--md-status-h)' } : null)
      }}
    >
      {/* Modern skin only: the agent list + navigation column. Always the first
          child slot, so toggling it never shifts (remounts) the layers below. */}
      {modern && <ModernSidebar activeNav={nav} onNav={go} />}
      <div
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          // Containing block for the absolutely-stacked Office layer.
          position: 'relative'
        }}
      >
      {/* Each keep-alive layer gets its OWN ErrorBoundary so a render throw in one
          view shows a local fallback card while SIBLING layers stay mounted and
          their live PTYs keep running — the whole point of the keep-alive design.
          `resetKey={nav}` (a prop, NOT React `key`) clears a caught error on the
          next navigation without ever remounting a healthy view's shell. */}
      {/* Agents + Fleet bring their own AppShell (own search/rail state). */}
      {opened.has('agents') && (
        <div style={layer(nav === 'agents')}>
          <ErrorBoundary resetKey={nav} label="Agents" onLeave={() => go('office')} leaveLabel="Go to Office">
            <AgentsView visible={nav === 'agents'} />
          </ErrorBoundary>
        </div>
      )}
      {opened.has('fleet') && (
        <div style={layer(nav === 'fleet')}>
          <ErrorBoundary resetKey={nav} label="Fleet" onLeave={() => go('office')} leaveLabel="Go to Office">
            <Suspense fallback={null}>
              <FleetView visible={nav === 'fleet'} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {/* Content-only screens get the shell from here; kept mounted for keep-alive. */}
      {opened.has('office') && (
        <div style={officeLayer(nav === 'office')} aria-hidden={nav !== 'office' || undefined}>
          <ErrorBoundary resetKey={nav} label="Office" onLeave={() => go('agents')} leaveLabel="Go to Agents">
            {contentShell(<OfficeView visible={nav === 'office'} />, true)}
          </ErrorBoundary>
        </div>
      )}
      {opened.has('sessions') && (
        <div style={layer(nav === 'sessions')}>
          <ErrorBoundary resetKey={nav} label="Sessions" onLeave={() => go('office')} leaveLabel="Go to Office">
            {contentShell(<SessionsView active={nav === 'sessions'} />)}
          </ErrorBoundary>
        </div>
      )}
      {opened.has('makeapp') && (
        <div style={layer(nav === 'makeapp')}>
          <ErrorBoundary resetKey={nav} label="Make app" onLeave={() => go('office')} leaveLabel="Go to Office">
            {contentShell(<Suspense fallback={null}><MakeAppView initialFolder={makeSeedFolder} /></Suspense>)}
          </ErrorBoundary>
        </div>
      )}
      {opened.has('settings') && (
        <div style={layer(nav === 'settings')}>
          <ErrorBoundary resetKey={nav} label="Settings" onLeave={() => go('office')} leaveLabel="Go to Office">
            {contentShell(<Suspense fallback={null}><SettingsView2 visible={nav === 'settings'} /></Suspense>)}
          </ErrorBoundary>
        </div>
      )}

      </div>

      {/* Modern only: the thin status bar. After the layers, so it never shifts them. */}
      {modern && <ModernStatusBar activeNav={nav} onNav={go} />}
      {toast && <Toast key={toast.id} toast={toast} ctl={toastCtl.current!} takeFocus={toastFocusRef.current} returnRef={toastReturnRef} />}
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} commands={commands} />
      <HelpPanel open={helpOpen} onClose={() => setHelpOpen(false)} />
    </div>
    </AppActionsProvider>
    </AdvancedModeProvider>
    </CliStatusProvider>
  )
}

/**
 * Bridges the main process's `--open-folder` launches (Windows Explorer's
 * right-click "Open as AutoDev agent") into the same "open as agent" flow the
 * Sessions view uses: register the folder as an agent and reveal it, or — if it
 * isn't yet an AutoDev workspace — route to the create-agent funnel seeded with it.
 *
 * Two delivery paths (see main/index.ts): a COLD-start folder is pulled once via
 * `consumeOpenFolder()` on mount; WARM deliveries (a second launch while the app
 * runs) arrive on the `app:openFolder` broadcast. Renders nothing — it only owns
 * the subscription, and must live inside <AppActionsProvider> to reach the bus.
 */
function OpenFolderBridge(): null {
  const { openAgent, newAgent, toast } = useAppActions()
  useEffect(() => {
    const openAsAgent = async (cwd: string): Promise<void> => {
      if (!cwd) return
      try {
        const r = (await window.api.addAgent(cwd)) as { error?: string; path?: string }
        if (r && typeof r === 'object' && 'error' in r && r.error) {
          newAgent({ path: cwd })
          return
        }
        openAgent({ path: cwd })
      } catch {
        toast('Could not open that folder as an agent.', true)
      }
    }
    // Cold start: pull a folder passed before this listener existed.
    void window.api.consumeOpenFolder().then((p) => { if (p) void openAsAgent(p) })
    // Warm: a second launch relayed a folder while we were already running.
    return window.api.onOpenFolder((p) => { void openAsAgent(p) })
  }, [openAgent, newAgent, toast])
  return null
}

/**
 * Global toast — floats above every screen; tokenised, no legacy CSS.
 * It stays as long as its text needs (toastModel), waits while the pointer or the
 * keyboard focus is on it, and can be closed. An error is announced at once.
 */
function Toast({ toast, ctl, takeFocus, returnRef }: { toast: ToastState; ctl: ToastController; takeFocus: boolean; returnRef: React.MutableRefObject<HTMLElement | null> }): JSX.Element {
  // One element per message (keyed by its id in AppBody): the timing and the
  // hover / focus holds live in the controller, which starts each message clean.
  const closeRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (takeFocus) closeRef.current?.focus()
    // only when this message appears
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const onClose = (): void => {
    // Dismiss removes the focused button: hand the focus back to where it came from
    // instead of dropping it on <body> (the user would Tab from the top again).
    const back = returnRef.current
    returnRef.current = null
    ctl.dismiss()
    if (back && back.isConnected) back.focus()
  }
  const err = toast.err
  return (
    <div
      className="ad-toast"
      role={err ? 'alert' : 'status'}
      aria-live={err ? 'assertive' : 'polite'}
      onMouseEnter={() => ctl.hold('hover', true)}
      onMouseLeave={() => ctl.hold('hover', false)}
      onFocus={(e) => {
        const from = e.relatedTarget as HTMLElement | null
        if (from && !from.closest('.ad-toast')) returnRef.current = from
        ctl.hold('focus', true)
      }}
      onBlur={() => ctl.hold('focus', false)}
      style={{
        position: 'fixed',
        // Above the Modern status bar (0 in Classic).
        bottom: 'calc(24px + var(--md-status-h, 0px))',
        left: '50%',
        maxWidth: 'min(560px, 92vw)',
        display: 'flex',
        alignItems: 'flex-start',
        gap: 8,
        background: err ? 'var(--st-error-soft)' : 'var(--bg-elev)',
        border: `1px solid ${err ? 'var(--st-error-bd)' : 'var(--bd-1)'}`,
        color: err ? 'var(--st-error-bright)' : 'var(--tx-1)',
        padding: '8px 8px 8px 16px',
        borderRadius: 'var(--r-card)',
        fontFamily: 'var(--font-sans)',
        fontSize: 'var(--fs-body)',
        lineHeight: 1.45,
        boxShadow: 'var(--depth-pop, 0 6px 24px rgba(0,0,0,.25))',
        zIndex: 1000
      }}
    >
      <span style={{ flex: 1, minWidth: 0, padding: '4px 0', overflowWrap: 'anywhere' }}>{toast.msg}</span>
      <button ref={closeRef} type="button" className="ad-toast__close" aria-label="Dismiss message" title="Dismiss" onClick={onClose}>
        <Icon name="close" size={12} />
      </button>
    </div>
  )
}
