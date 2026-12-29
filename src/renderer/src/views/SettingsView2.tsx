import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Pill, StatusPill, StatusDot, InfoTip, Icon, IconButton, AdvancedSection } from '@renderer/ui'
import { runnerBadge, vendorBadge, signInFamilies } from '@renderer/lib/providerStatus'
import { runsElsewhere } from '@renderer/services/model'
import {
  PROVIDER_GROUPS,
  ALL_PROVIDER_IDS,
  providerLabel,
  providerAuthFor,
  runModeLabel,
  vendorOf,
  fetchDefaultModels
} from '@renderer/lib/providers'
import { ModelSelect } from '@renderer/components/ModelSelect'
import { ServerRow } from '@renderer/components/mcp/ServerRow'
import { McpCatalogPicker } from '@renderer/components/mcp/McpCatalogPicker'
import { summarize, type McpServerStatus } from '@renderer/components/mcp/mcpStatus'
import { useDefaultMcp, saveDefaultMcp, CORE_BUILTIN_MCP, CORE_BUILTIN_IDS, type DefaultMcpEntry } from '@renderer/lib/mcp'
import { leaderFirst, isLeaderRow } from '@renderer/lib/leader'
import { useAdvancedMode } from '@renderer/services/advancedMode'
import { useAppActions } from '@renderer/services/appActions'
import { useOfficeConnection } from '@renderer/services/officeService'
import { useAgents } from '@renderer/services/agentStore'
import { useTheme, type ThemePref } from '@renderer/services/theme'
import { useSkin, SKINS } from '@renderer/services/skin'
import { TailPath } from '@renderer/components/TailPath'
import { onSettingsSectionRequest, takeSettingsSection } from '@renderer/services/sidebarSlot'
import { CloudAgentsSection } from '@renderer/components/settings/CloudAgentsSection'
import { applyPathRemap } from '@renderer/services/pathRemap'
import {
  localizeHint,
  formatBytes,
  formatCount,
  formatSpace,
  spaceLevel,
  spaceColor,
  spaceWarning,
  samePath,
  takeSettingsFocus,
  onSettingsFocus,
  type DiskSpace,
  type WorkspaceRootInfo,
  type WorkspaceRootCheckOk,
  type WorkspaceMoveProgress,
  type WorkspaceSetRootResult
} from '@renderer/lib/workspace'

/**
 * 2h — Settings, sectioned (replaces the legacy SettingsView).
 *
 * A 208px settings-nav on the left + a single scrolling, sectioned form on the
 * right. Nav items scroll to / highlight their section; every control shows a
 * REAL value so nothing reads as an empty zero.
 *
 * Backing reality (CURRENT-APP.md §1h + §1g):
 *   - The ONLY app preference the main process persists today is `officeBaseUrl`
 *     (getSettings/setSettings). That drives the "Pixel Office" section.
 *   - officeStatus()/officeOffices() give the live connection badge + office count.
 *   - appVersion() (app:version) → the installed app version, shown in the footer
 *     and About.
 *   - officeKeyUsage() (office:keyUsage) → per-account provider key usage from the
 *     connected office's deployer vault; FAILS SOFT to [] when not connected.
 *   - listAgents() → the REAL tracked workspaces (Storage) + the MCP agent picker.
 *   - agentMcpStatus(path) → the live per-agent MCP connectivity list.
 */

type SectionId =
  | 'general'
  | 'providers'
  | 'default-models'
  | 'pixel-office'
  | 'cloud-agents'
  | 'mcp'
  | 'storage'
  | 'about'

// Full nav. The MCP servers section is always reachable from Settings (view / add /
// remove / enable-disable custom servers; the 4 built-ins show as always-on).
const NAV_ALL: { id: SectionId; label: string; advancedOnly?: boolean }[] = [
  { id: 'general', label: 'General' },
  { id: 'providers', label: 'Providers' },
  { id: 'default-models', label: 'Default runner & model' },
  { id: 'pixel-office', label: 'Pixel Office' },
  { id: 'cloud-agents', label: 'Remote & ephemeral agents' },
  { id: 'mcp', label: 'MCP servers' },
  { id: 'storage', label: 'Storage & logs' },
  { id: 'about', label: 'About' }
]

// The vendors that carry a per-provider default model (#8), keyed by the family
// the model catalog uses, labelled from the single provider vocabulary.
const DEFAULT_MODEL_VENDORS: { key: string; label: string }[] = PROVIDER_GROUPS.map((g) => ({
  key: vendorOf(g.options[0].id),
  label: g.vendor
}))

// Per-provider onboarding hint, keyed by the provider id. Labels come from
// lib/providers (the single source of provider vocabulary); this only adds the
// "how to authenticate / what it is" prose the mockup calls out. Any id not
// listed falls back to a generic line built from its vendor.
const PROVIDER_HINTS: Record<string, string> = {
  'claude-tui':
    'Anthropic Claude via the Claude Code TUI. Authenticate with `claude` (subscription or API key). Subscription tokens expire periodically and need re-login.',
  'claude-cli':
    'Anthropic Claude run headless (no terminal UI) for long unattended loops. Same `claude` sign-in as the interactive variant.',
  'copilot-cli':
    'GitHub Copilot via its CLI. Sign in with `copilot`; requires a Copilot plan that permits the model you pick.',
  'copilot-sdk':
    'GitHub Copilot via its SDK — headless, for unattended loops. Same `copilot` sign-in; the plan must allow the model.',
  'opencode-cli':
    'OpenCode via its CLI. Authenticate with `opencode auth login` on this machine.',
  'opencode-sdk':
    'OpenCode run headless via its SDK — no terminal UI, ideal for long unattended loops. Same `opencode auth login`.',
  'grok-cli':
    'xAI Grok, driven through its CLI. Authenticate with `grok login`; tokens refresh automatically but can still expire.',
  'grok-tui':
    'xAI Grok via its interactive TUI. Same `grok login` sign-in as the CLI variant.',
  'grok-acp':
    'xAI Grok driven through its persistent ACP session — one warm session kept alive across turns. Same `grok login` sign-in as the other variants.'
}
const providerHint = (id: string): string =>
  PROVIDER_HINTS[id] ??
  `${providerLabel(id)} — sign in with \`${providerAuthFor(id).cmd}\` on this machine.`

// About / footer links. The app has no `homepage` in package.json, so these are
// the canonical product URLs, opened in the system browser via openExternal.
const LINKS = {
  homepage: 'https://autoaidev.com',
  docs: 'https://autoaidev.com/docs',
  download: 'https://app.pixeloffice.org/download'
}
// Static package.json facts (renderer can't read package.json at runtime).
const AUTHOR = 'Peter Ivanov <peter@microweber.com>'
const LICENSE = 'MIT'

interface OfficeStatus {
  connected: boolean
  base: string
  email?: string
}

// Mirror of the preload KeyUsage shape without a cross-package import — derived
// straight from the exposed IPC signature so it can never drift.
type KeyUsage = Awaited<ReturnType<typeof window.api.officeKeyUsage>>[number]
type KeyUsageLimit = KeyUsage['limits'][number]

type AgentLite = { path: string; name: string; isLeader?: boolean }

// One runner as the bundled CLI reports it (`autodev providers --json`), derived
// from the exposed IPC signature so it can never drift from preload.
type RunnerStatus = Extract<Awaited<ReturnType<typeof window.api.listProviders>>, { providers: unknown }>['providers'][number]

/** The vendor display name for a family, in PROVIDER_GROUPS order ('Grok', 'Claude', …). */
const FAMILY_ORDER: { family: string; label: string }[] = PROVIDER_GROUPS.map((g) => ({ family: vendorOf(g.options[0].id), label: g.vendor }))

/** Plain-words machine status for a runner — drives the option suffix + the status line. */
function runnerState(r: RunnerStatus | undefined): { tone: 'ok' | 'warn' | 'bad' | 'muted'; text: string; suffix: string } {
  if (!r) return { tone: 'muted', text: '', suffix: '' }
  if (!r.installed) return { tone: 'bad', text: `Not installed on this computer. ${r.hint || ''}`.trim(), suffix: ' · not installed' }
  if (r.auth === 'signed-out') return { tone: 'warn', text: `Installed, but not signed in. ${r.hint || ''}`.trim(), suffix: ' · needs sign-in' }
  // The CLI sees that a login exists (a file or a key), not that it still works.
  if (r.auth === 'signed-in') return { tone: 'ok', text: 'Installed, and a login was found.', suffix: '' }
  return { tone: 'muted', text: `Installed. Sign-in can't be checked from here — if an agent asks you to log in, run \`${providerAuthFor(r.id).cmd}\`.`, suffix: '' }
}
/** Pill skin + text ink for a provider status (lib/providerStatus). */
const PILL_FOR_TONE = { ok: 'good', warn: 'warn', muted: 'neutral' } as const
const STATUS_INK = { ok: 'var(--st-good-ink)', warn: 'var(--st-needsyou-ink)', muted: 'var(--tx-3)' } as const

/** Copy a command, and say so at the button for a moment. */
function CopyCommand({ cmd, what }: { cmd: string; what: string }): React.JSX.Element {
  const [done, setDone] = useState<'' | 'ok' | 'fail'>('')
  useEffect(() => {
    if (!done) return
    const t = window.setTimeout(() => setDone(''), 2000)
    return () => window.clearTimeout(t)
  }, [done])
  return (
    <Button
      size="sm"
      variant="secondary"
      aria-label={`Copy ${what}`}
      onClick={() => {
        const p = navigator.clipboard?.writeText(cmd)
        if (p) p.then(() => setDone('ok'), () => setDone('fail'))
        else setDone('fail')
      }}
    >
      <span role="status">{done === 'ok' ? 'Copied' : done === 'fail' ? 'Select and copy it' : 'Copy'}</span>
    </Button>
  )
}

const TONE_COLOR = { ok: 'var(--st-running)', warn: 'var(--st-needsyou)', bad: 'var(--st-error)', muted: 'var(--tx-4)' } as const
/** Render `code` spans in a hint line (the CLI hints quote commands in backticks). */
function withCode(text: string): React.ReactNode {
  return text.split('`').map((part, i) =>
    i % 2 ? <code key={i} style={{ fontFamily: 'var(--font-mono)', fontSize: 11, padding: '0 3px', borderRadius: 3, background: 'var(--bg-input)', color: 'var(--tx-2)' }}>{part}</code> : part
  )
}
/** Display order of a provider id inside its family (app's PROVIDER_GROUPS order; unknown last). */
const ID_ORDER = new Map(ALL_PROVIDER_IDS.map((id, i) => [id, i]))

/** severity → bar colour, with a pct-based fallback when the deployer sent none. */
function sevColor(sev?: string, pct?: number): string {
  if (sev === 'critical') return 'var(--st-error)'
  if (sev === 'warning') return 'var(--st-needsyou)'
  if (typeof pct === 'number') {
    if (pct >= 90) return 'var(--st-error)'
    if (pct >= 70) return 'var(--st-needsyou)'
  }
  return 'var(--st-running)'
}

/** compact relative time, e.g. "in 3h" / "5d ago" — empty for a bad/absent iso. */
function fmtWhen(iso?: string | null): string {
  if (!iso) return ''
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return ''
  const diff = t - Date.now()
  const abs = Math.abs(diff)
  let rel: string
  if (abs < 3_600_000) rel = `${Math.max(1, Math.round(abs / 60_000))}m`
  else if (abs < 86_400_000) rel = `${Math.round(abs / 3_600_000)}h`
  else rel = `${Math.round(abs / 86_400_000)}d`
  return diff >= 0 ? `in ${rel}` : `${rel} ago`
}

export function SettingsView2({ visible = true }: { visible?: boolean } = {}): JSX.Element {
  // App-wide Advanced flag — gates the MCP section + the Providers detail below.
  // Permanently ON since 0.3.63 (services/advancedMode).
  const { advanced } = useAdvancedMode()
  const appActions = useAppActions()
  // App-wide theme preference (System/Dark/Light) — mirrors the top-nav ThemeToggle.
  const { theme, setTheme } = useTheme()
  // App-wide skin (Classic / Modern) — the whole look and layout; applied live.
  const { skin, setSkin } = useSkin()
  const NAV = useMemo(() => NAV_ALL.filter((n) => advanced || !n.advancedOnly), [advanced])

  // Open on the General pane (Appearance first).
  const [active, setActive] = useState<SectionId>('general')

  // --- REAL, persisted preference: Pixel Office server URL ---------------------
  const [base, setBase] = useState('')
  const [savedBase, setSavedBase] = useState('')
  const [defaultBase, setDefaultBase] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedPulse, setSavedPulse] = useState(false)
  const [urlErr, setUrlErr] = useState('')
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null)

  // --- Cozempic long-session guard (app preference, seeds new agents) ---------
  // Stored in app-settings.json (same mechanism as defaultModels) and seeded into
  // each new agent's `.autodev/settings.json` at create — where the CLI reads
  // `cozempicAutoInit` at loop start. Default false. `cozempicSaved` briefly flags
  // the just-persisted write for feedback.
  const [cozempic, setCozempic] = useState(false)
  const [cozempicSaved, setCozempicSaved] = useState(false)
  const cozempicTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // --- Reset session every N turns (optional loop-session preference) ----------
  // Stored in app-settings.json and seeded into each new agent's settings at create
  // (`resetSessionEveryNTurns`), read by the CLI at loop start. Default 0 = OFF =
  // ALWAYS RESUME (one evolving session). The CLI only resets when resumeSession is
  // on (loop default) AND the interval > 0. `resetTurns` holds the persisted value;
  // `resetDraft` is the live number-input text so a partial edit isn't clobbered.
  const RESET_DEFAULT_TURNS = 20
  const [resetTurns, setResetTurns] = useState(0)
  const [resetDraft, setResetDraft] = useState('20')
  const [resetSaved, setResetSaved] = useState(false)
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // --- Desktop notifications (app preference) ---------------------------------
  // Stored in app-settings.json. Default false. When on, the main process shows
  // OS notifications ONLY for agent exceptions (needs re-auth / crashed /
  // rate-limited); routine progress stays in-app. `desktopNotifSaved` briefly
  // flags the just-persisted write for feedback.
  const [desktopNotif, setDesktopNotif] = useState(false)
  const [desktopNotifSaved, setDesktopNotifSaved] = useState(false)
  const desktopNotifTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // --- Always-open sessions (app preference) ----------------------------------
  // Stored in app-settings.json. Default TRUE (ON). When on, the office grok LOOP
  // is spawned with AUTODEV_GROK_LEADER=1 so a detached leader+keepalive holds the
  // grok session warm across loop restarts (no cold reload); the app reaps both
  // pid-trees via `autodev leader-stop` on every full teardown so nothing leaks.
  // Off = the CLI's default no-leader behavior. `alwaysOpenSaved` briefly flags the
  // just-persisted write for feedback.
  const [alwaysOpen, setAlwaysOpen] = useState(true)
  const [alwaysOpenSaved, setAlwaysOpenSaved] = useState(false)
  const [telemetry, setTelemetry] = useState<TelemetryFlags | null>(null)
  const alwaysOpenTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // --- Skill sync from Pixel Office by default (app preference) ----------------
  // Stored in app-settings.json. Default TRUE (ON). When on, agents the app
  // launches/operates start with the CLI's per-agent `skillUpdateEnabled` gate on,
  // so skills assigned to them in Pixel Office are delivered automatically (the CLI
  // writes `.claude/skills/<slug>/SKILL.md` from office `skill_update` frames). A UI
  // seed only — the app conveys it per agent at create/spawn/operate; existing
  // agents are untouched. `skillSyncSaved` briefly flags the just-persisted write.
  const [skillSync, setSkillSync] = useState(true)
  const [skillSyncSaved, setSkillSyncSaved] = useState(false)
  const skillSyncTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // --- MCP sync from Pixel Office by default (app preference) ------------------
  // Stored in app-settings.json. Default TRUE (ON). When on, agents the app
  // launches/operates start with the CLI's per-agent `mcpUpdateEnabled` gate on,
  // so MCP servers pushed to them in Pixel Office are applied automatically (the CLI
  // honors office MCP-update frames). A UI seed only — the app conveys it per agent at
  // create/spawn/operate; existing agents are untouched. `mcpSyncSaved` briefly flags
  // the just-persisted write.
  const [mcpSync, setMcpSync] = useState(true)
  const [mcpSyncSaved, setMcpSyncSaved] = useState(false)
  const mcpSyncTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // --- Windows shell integration ("Open as AutoDev agent" right-click) --------
  // Whether the Explorer folder right-click menu is registered. `shellIntegWin`
  // gates the whole row off entirely on Linux/mac (hidden); `shellIntegAvail` is
  // false in a dev run (Windows but not packaged) so the toggle is disabled with a
  // note. Reflects the real HKCU state read from the main process on load, and
  // stays in sync with the tray checkbox via `onShellIntegrationChanged`.
  const [shellInteg, setShellInteg] = useState(false)
  const [shellIntegWin, setShellIntegWin] = useState(false)
  const [shellIntegAvail, setShellIntegAvail] = useState(false)
  const [shellIntegBusy, setShellIntegBusy] = useState(false)
  const [shellIntegSaved, setShellIntegSaved] = useState(false)
  const shellIntegTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // --- Per-provider default models (#8) — an app preference that seeds new agents.
  // `defaultModels[vendor]` = '' means "provider default". `savedVendor` briefly
  // flags the row that just persisted so a select-to-save gives real feedback.
  const [defaultModels, setDefaultModels] = useState<Record<string, string>>({})
  const [savedVendor, setSavedVendor] = useState<string | null>(null)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // --- Global default provider — a single provider id (e.g. `claude-tui`,
  // `grok-acp`) the new-agent/office spawn flows pre-select. '' / unset falls back
  // to 'claude-tui' at each seed point. A UI seed only; existing agents are untouched.
  // '' = NOT SET: every flow keeps its historic built-in (Claude), byte-for-byte as
  // before. Also mirrored into ~/.autodev/config.json by main so the CLI loops agree.
  const [defaultProvider, setDefaultProvider] = useState('')
  const [defaultProviderSaved, setDefaultProviderSaved] = useState(false)
  const defaultProviderTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Failure feedback AT the runner/model controls (never silent).
  const [runnerErr, setRunnerErr] = useState<{ at: 'runner' | 'model'; text: string } | null>(null)
  // The runner list from the bundled CLI (`autodev providers --json`): its REAL
  // provider map + installed / signed-in on this machine. null = loading.
  const [runners, setRunners] = useState<RunnerStatus[] | null>(null)
  const [runnersNote, setRunnersNote] = useState('')
  const [runnersChecking, setRunnersChecking] = useState(false)
  // One check at a time: coming back to Settings while a check is still running must
  // not start another (main also answers concurrent requests with one CLI run).
  const runnersBusy = useRef(false)
  const loadRunners = useCallback(async () => {
    if (runnersBusy.current) return
    runnersBusy.current = true
    setRunnersChecking(true)
    // A stale "Couldn't check…" beside "Checking…" said two things at once.
    setRunnersNote('')
    try {
      const r = await window.api.listProviders?.()
      if (r && 'providers' in r && Array.isArray(r.providers) && r.providers.length) {
        setRunners(r.providers.filter((p) => !p.internal))
        setRunnersNote('')
      } else {
        // Older bundled CLI / CLI error: still offer every runner the app knows, but
        // say plainly that install/sign-in couldn't be checked.
        setRunners(ALL_PROVIDER_IDS.map((id) => ({ id, label: providerLabel(id), family: vendorOf(id), runMode: runModeLabel(id), bin: '', installed: true, auth: 'unknown' as const, hint: '' })))
        setRunnersNote(`Couldn't check which runners are installed${r && 'error' in r && r.error ? ` (${r.error})` : ''}.`)
      }
    } catch (e) {
      setRunners(ALL_PROVIDER_IDS.map((id) => ({ id, label: providerLabel(id), family: vendorOf(id), runMode: runModeLabel(id), bin: '', installed: true, auth: 'unknown' as const, hint: '' })))
      setRunnersNote(`Couldn't check which runners are installed (${String((e as Error)?.message ?? e)}).`)
    } finally {
      runnersBusy.current = false
      setRunnersChecking(false)
    }
  }, [])
  useEffect(() => { void loadRunners() }, [loadRunners])
  // Settings stays mounted, and the usual way to fix "Needs sign-in" is to leave the
  // app for a terminal: check again when the user comes back to this screen (at most
  // every 20s — each check starts the CLI once).
  const runnersCheckedAt = useRef(Date.now())
  useEffect(() => {
    if (!visible || runnersBusy.current || Date.now() - runnersCheckedAt.current < 20_000) return
    runnersCheckedAt.current = Date.now()
    void loadRunners()
  }, [visible, loadRunners])
  const [otherModelsOpen, setOtherModelsOpen] = useState(false)

  // --- REAL, live connection signal for the Pixel Office card header ----------
  const [status, setStatus] = useState<OfficeStatus | null>(null)
  const [officeCount, setOfficeCount] = useState<number | null>(null)

  // --- REAL, resolved CLI availability for the About / footer block -----------
  const [cli, setCli] = useState<{ found: boolean; path: string } | null>(null)

  // --- REAL app version (app:version) for the footer + About ------------------
  const [appVer, setAppVer] = useState<string>('')
  const [checkingUpd, setCheckingUpd] = useState(false)
  // Manual update check. The main process surfaces the actual result (up to date /
  // downloading / ready to install) as a native dialog; here we only show a short
  // "Checking…" state on the button so the click has immediate feedback.
  const onCheckUpdates = useCallback(async () => {
    setCheckingUpd(true)
    try { await window.api.checkForUpdates?.() } catch { /* dialog/logs surface it */ }
    window.setTimeout(() => setCheckingUpd(false), 2500)
  }, [])

  // --- Per-account provider key usage (office:keyUsage; fails soft to []) ------
  // null = still loading; [] = none available (not connected / no readable keys).
  const [keyUsage, setKeyUsage] = useState<KeyUsage[] | null>(null)

  // --- REAL tracked workspaces (listAgents) → Storage + the MCP agent picker --
  // From the SHARED fleet store (services/agentStore) — the same live list the
  // Agents tab shows. Settings is a keep-alive view: it used to listAgents() once
  // (+ on agents:changed), which missed agents discovered by the 5 s poll (office
  // loops found in /proc emit no change event) and kept saying "no agents".
  const fleet = useAgents()
  // Vendors with an agent on this computer that is paused for sign-in right now.
  // Not the ones that run on ANOTHER computer: their sign-in is fixed there, and
  // says nothing about the logins on this one.
  const familiesNeedingSignIn = useMemo(() => signInFamilies(fleet, vendorOf, runsElsewhere), [fleet])
  // Office team leaders first (same order as the Fleet + Agents lists).
  const agents = useMemo<AgentLite[]>(() => leaderFirst(fleet, isLeaderRow).map((a) => ({ path: a.path, name: a.name, isLeader: a.isLeader })), [fleet])

  // --- Editable DEFAULT MCP servers (seed for NEW agents) ---------------------
  // Mirrors "Default models": persisted app-side (app-settings.json defaultMcp),
  // applied by SEEDING at agent create. Existing agents are untouched — use
  // "Apply to folder/selection" (BulkMcpModal) for those.
  const { defaults: defaultMcp, reload: reloadDefaultMcp } = useDefaultMcp()
  // The 4 core built-ins are ALWAYS-on (rendered in their own locked section); drop
  // any that somehow sit in the persisted seed list so they never show twice.
  const extraDefaultMcp = defaultMcp.filter((d) => !CORE_BUILTIN_IDS.has(d.name))

  // --- Live per-agent MCP connectivity (agentMcpStatus) -----------------------
  const [mcpSel, setMcpSel] = useState<string>('')
  const [mcpData, setMcpData] = useState<{ servers: McpServerStatus[]; error?: string } | null>(null)
  const [mcpLoading, setMcpLoading] = useState(false)

  const pulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const sectionRefs = useRef<Partial<Record<SectionId, HTMLElement | null>>>({})

  // Load the persisted URL once.
  useEffect(() => {
    void (async () => {
      const cfg = (await window.api.getSettings()) as { officeBaseUrl: string; cozempicAutoInit?: boolean; desktopNotifications?: boolean; resetSessionEveryNTurns?: number; alwaysOpenSessions?: boolean; skillSyncByDefault?: boolean; mcpSyncByDefault?: boolean; grokTraceUpload?: boolean; claudeTelemetry?: boolean; opencodeTelemetry?: boolean }
      const v = cfg.officeBaseUrl || ''
      setBase(v)
      setSavedBase(v)
      setDefaultBase(v)
      setCozempic(cfg.cozempicAutoInit === true)
      setDesktopNotif(cfg.desktopNotifications === true)
      setAlwaysOpen(cfg.alwaysOpenSessions !== false)
      setTelemetry({ claudeTelemetry: cfg.claudeTelemetry === true, opencodeTelemetry: cfg.opencodeTelemetry === true, grokTraceUpload: cfg.grokTraceUpload === true })
      setSkillSync(cfg.skillSyncByDefault !== false)
      setMcpSync(cfg.mcpSyncByDefault !== false)
      const rn = typeof cfg.resetSessionEveryNTurns === 'number' && cfg.resetSessionEveryNTurns > 0 ? Math.floor(cfg.resetSessionEveryNTurns) : 0
      setResetTurns(rn)
      if (rn > 0) setResetDraft(String(rn))
      setLoaded(true)
    })()
    // Shell integration reflects the REAL HKCU registry state (not just the stored
    // preference) so the toggle is honest even if a manual reg edit diverged it.
    void window.api.shellIntegrationStatus().then((s) => {
      setShellIntegWin(s.windows)
      setShellIntegAvail(s.available)
      setShellInteg(s.installed)
    })
    // Keep in sync when the tray checkbox flips it (both surfaces broadcast).
    const offShell = window.api.onShellIntegrationChanged((d) => setShellInteg(d.installed))
    return () => {
      if (pulseTimer.current) clearTimeout(pulseTimer.current)
      if (cozempicTimer.current) clearTimeout(cozempicTimer.current)
      if (resetTimer.current) clearTimeout(resetTimer.current)
      if (desktopNotifTimer.current) clearTimeout(desktopNotifTimer.current)
      if (alwaysOpenTimer.current) clearTimeout(alwaysOpenTimer.current)
      if (skillSyncTimer.current) clearTimeout(skillSyncTimer.current)
      if (mcpSyncTimer.current) clearTimeout(mcpSyncTimer.current)
      if (shellIntegTimer.current) clearTimeout(shellIntegTimer.current)
      offShell()
    }
  }, [])

  // Toggle the Cozempic guard preference — optimistic, then persist + flash Saved.
  const toggleCozempic = useCallback(async (next: boolean) => {
    setCozempic(next) // optimistic; a failed write is corrected on next open
    try {
      await window.api.setSettings({ cozempicAutoInit: next })
      setCozempicSaved(true)
      if (cozempicTimer.current) clearTimeout(cozempicTimer.current)
      cozempicTimer.current = setTimeout(() => setCozempicSaved(false), 1600)
    } catch {
      /* leave the optimistic value; the next open re-reads truth */
    }
  }, [])

  // Toggle the Always-open sessions preference — optimistic, then persist + flash Saved.
  const toggleAlwaysOpen = useCallback(async (next: boolean) => {
    setAlwaysOpen(next) // optimistic; a failed write is corrected on next open
    try {
      await window.api.setSettings({ alwaysOpenSessions: next })
      setAlwaysOpenSaved(true)
      if (alwaysOpenTimer.current) clearTimeout(alwaysOpenTimer.current)
      alwaysOpenTimer.current = setTimeout(() => setAlwaysOpenSaved(false), 1600)
    } catch {
      /* leave the optimistic value; the next open re-reads truth */
    }
  }, [])

  // Toggle the Skill-sync-by-default preference — optimistic, then persist + flash Saved.
  const toggleSkillSync = useCallback(async (next: boolean) => {
    setSkillSync(next) // optimistic; a failed write is corrected on next open
    try {
      await window.api.setSettings({ skillSyncByDefault: next })
      setSkillSyncSaved(true)
      if (skillSyncTimer.current) clearTimeout(skillSyncTimer.current)
      skillSyncTimer.current = setTimeout(() => setSkillSyncSaved(false), 1600)
    } catch {
      /* leave the optimistic value; the next open re-reads truth */
    }
  }, [])

  // Toggle the MCP-sync-by-default preference — optimistic, then persist + flash Saved.
  const toggleMcpSync = useCallback(async (next: boolean) => {
    setMcpSync(next) // optimistic; a failed write is corrected on next open
    try {
      await window.api.setSettings({ mcpSyncByDefault: next })
      setMcpSyncSaved(true)
      if (mcpSyncTimer.current) clearTimeout(mcpSyncTimer.current)
      mcpSyncTimer.current = setTimeout(() => setMcpSyncSaved(false), 1600)
    } catch {
      /* leave the optimistic value; the next open re-reads truth */
    }
  }, [])

  // Persist the reset-session interval (optional). `next` 0 = OFF = always resume;
  // >0 = reset every N turns. Optimistic, then persist + flash Saved.
  const saveResetTurns = useCallback(async (next: number) => {
    const v = Number.isFinite(next) && next > 0 ? Math.floor(next) : 0
    setResetTurns(v)
    if (v > 0) setResetDraft(String(v))
    try {
      await window.api.setSettings({ resetSessionEveryNTurns: v })
      setResetSaved(true)
      if (resetTimer.current) clearTimeout(resetTimer.current)
      resetTimer.current = setTimeout(() => setResetSaved(false), 1600)
    } catch {
      /* leave the optimistic value; the next open re-reads truth */
    }
  }, [])

  // Toggle the Desktop notifications preference — optimistic, then persist + flash Saved.
  const toggleDesktopNotif = useCallback(async (next: boolean) => {
    setDesktopNotif(next) // optimistic; a failed write is corrected on next open
    try {
      await window.api.setSettings({ desktopNotifications: next })
      setDesktopNotifSaved(true)
      if (desktopNotifTimer.current) clearTimeout(desktopNotifTimer.current)
      desktopNotifTimer.current = setTimeout(() => setDesktopNotifSaved(false), 1600)
    } catch {
      /* leave the optimistic value; the next open re-reads truth */
    }
  }, [])

  // Toggle the Windows shell integration. Unlike the other preferences this does a
  // real side-effect (installs/uninstalls HKCU registry entries), so we reflect the
  // ACTUAL post-op installed state the main process returns rather than the
  // requested value — a failed registry write must not leave the toggle lying.
  const toggleShellInteg = useCallback(async (next: boolean) => {
    if (shellIntegBusy) return
    setShellIntegBusy(true)
    setShellInteg(next) // optimistic
    try {
      const r = await window.api.shellIntegrationSet(next)
      setShellInteg(r.installed)
      if (r.ok) {
        setShellIntegSaved(true)
        if (shellIntegTimer.current) clearTimeout(shellIntegTimer.current)
        shellIntegTimer.current = setTimeout(() => setShellIntegSaved(false), 1600)
      }
    } catch {
      // Re-read the truth on failure so the toggle matches the registry.
      try {
        const s = await window.api.shellIntegrationStatus()
        setShellInteg(s.installed)
      } catch { /* leave optimistic */ }
    } finally {
      setShellIntegBusy(false)
    }
  }, [shellIntegBusy])

  // Live connection status + office count (guarded: officeOffices THROWS on a dead
  // session, so only probe when connected and swallow failures).
  const refreshStatus = useCallback(async () => {
    try {
      const s = (await window.api.officeStatus()) as OfficeStatus
      setStatus(s)
      if (s.connected) {
        try {
          const offs = (await window.api.officeOffices()) as { slug: string }[]
          setOfficeCount(Array.isArray(offs) ? offs.length : null)
        } catch {
          setOfficeCount(null)
        }
      } else {
        setOfficeCount(null)
      }
    } catch {
      setStatus({ connected: false, base: '' })
      setOfficeCount(null)
    }
  }, [])

  // Settings is a keep-alive view, so a mount-time probe goes stale: it ran before
  // the start-up auto-connect finished (→ "not connected") and never saw a sign-in
  // or sign-out made on the Office tab. Re-probe whenever the shared office
  // connection (the same store the Office tab uses) changes, and on every re-show.
  const conn = useOfficeConnection()
  useEffect(() => {
    if (!visible) return
    void refreshStatus()
  }, [refreshStatus, visible, conn.ready, conn.connected, conn.base, conn.email, conn.authError])

  // Resolve CLI availability + app version once for the About section + footer.
  useEffect(() => {
    void (async () => {
      try {
        const r = (await window.api.cliCheck()) as { found: boolean; path: string }
        setCli({ found: !!r?.found, path: r?.path || '' })
      } catch {
        setCli({ found: false, path: '' })
      }
    })()
    void (async () => {
      try {
        setAppVer((await window.api.appVersion()) || '')
      } catch {
        setAppVer('')
      }
    })()
  }, [])

  // Per-account key usage. officeKeyUsage() is documented to fail soft to [], but
  // guard anyway so a rejection can never blank the page.
  useEffect(() => {
    void (async () => {
      try {
        const u = await window.api.officeKeyUsage()
        setKeyUsage(Array.isArray(u) ? u : [])
      } catch {
        setKeyUsage([])
      }
    })()
  }, [status?.connected])

  // Per-provider default models — read once; each change persists on select.
  // The global default provider is read in the same pass (fallback 'claude-tui').
  useEffect(() => {
    void fetchDefaultModels().then(setDefaultModels)
    void (async () => {
      try {
        const s = (await window.api.getSettings()) as { defaultProvider?: string }
        if (typeof s?.defaultProvider === 'string' && s.defaultProvider) setDefaultProvider(s.defaultProvider)
      } catch {
        /* keep the 'claude-tui' fallback */
      }
    })()
    return () => {
      if (savedTimer.current) clearTimeout(savedTimer.current)
      if (defaultProviderTimer.current) clearTimeout(defaultProviderTimer.current)
    }
  }, [])

  // Persist the global default provider — optimistic, then persist + flash Saved;
  // a failed write reverts and says why right under the picker.
  const saveDefaultProvider = useCallback(async (id: string) => {
    let prev = ''
    setDefaultProvider((p) => { prev = p; return id })
    setRunnerErr(null)
    try {
      const r = await window.api.setSettings({ defaultProvider: id })
      if (r && 'error' in r) throw new Error(r.error)
      setDefaultProviderSaved(true)
      if (defaultProviderTimer.current) clearTimeout(defaultProviderTimer.current)
      defaultProviderTimer.current = setTimeout(() => setDefaultProviderSaved(false), 1600)
    } catch (e) {
      setDefaultProvider(prev)
      setRunnerErr({ at: 'runner', text: `Couldn't save the default runner — ${String((e as Error)?.message ?? e)}` })
    }
  }, [])

  const saveDefaultModel = useCallback(async (vendor: string, id: string) => {
    // Optimistic local update so the picker reflects the choice immediately.
    setDefaultModels((prev) => {
      const next = { ...prev }
      if (id.trim()) next[vendor] = id.trim()
      else delete next[vendor]
      return next
    })
    setRunnerErr(null)
    try {
      const r = await window.api.setSettings({ defaultModels: { [vendor]: id.trim() } })
      if (r && 'error' in r) throw new Error(r.error)
      setSavedVendor(vendor)
      if (savedTimer.current) clearTimeout(savedTimer.current)
      savedTimer.current = setTimeout(() => setSavedVendor((v) => (v === vendor ? null : v)), 1600)
    } catch (e) {
      setRunnerErr({ at: 'model', text: `Couldn't save the default model — ${String((e as Error)?.message ?? e)}` })
      void fetchDefaultModels().then(setDefaultModels) // re-read truth
    }
  }, [])

  // Persist the whole default-MCP list, then re-read truth (replace semantics).
  const persistDefaultMcp = useCallback(async (next: DefaultMcpEntry[]) => {
    await saveDefaultMcp(next)
    reloadDefaultMcp()
  }, [reloadDefaultMcp])

  const addDefaultMcp = useCallback(
    (pick: { name: string; server: DefaultMcpEntry['server']; kind: DefaultMcpEntry['kind']; id?: string; label?: string }) => {
      if (defaultMcp.some((d) => d.name === pick.name)) return // dedupe by name
      void persistDefaultMcp([...defaultMcp, { id: pick.id, name: pick.name, label: pick.label, server: pick.server, kind: pick.kind }])
    },
    [defaultMcp, persistDefaultMcp]
  )
  const removeDefaultMcp = useCallback(
    (name: string) => void persistDefaultMcp(defaultMcp.filter((d) => d.name !== name)),
    [defaultMcp, persistDefaultMcp]
  )
  const toggleDefaultMcp = useCallback(
    (name: string) =>
      void persistDefaultMcp(
        defaultMcp.map((d) =>
          d.name === name ? { ...d, server: { ...d.server, enabled: d.server?.enabled === false } } : d
        )
      ),
    [defaultMcp, persistDefaultMcp]
  )

  const loadMcp = useCallback(async (path: string) => {
    setMcpSel(path)
    setMcpData(null)
    if (!path) return
    setMcpLoading(true)
    try {
      const r = (await window.api.agentMcpStatus(path)) as {
        servers?: McpServerStatus[]
        error?: string
      }
      setMcpData({ servers: Array.isArray(r?.servers) ? r.servers : [], error: r?.error })
    } catch (e) {
      setMcpData({ servers: [], error: String((e as Error)?.message ?? e) })
    } finally {
      setMcpLoading(false)
    }
  }, [])

  // Scroll-spy: highlight the nav item whose section is nearest the top.
  useEffect(() => {
    const root = contentRef.current
    if (!root) return
    const obs = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
        if (visible[0]) setActive(visible[0].target.id as SectionId)
      },
      { root, rootMargin: '0px 0px -70% 0px', threshold: 0 }
    )
    for (const el of Object.values(sectionRefs.current)) if (el) obs.observe(el)
    return () => obs.disconnect()
    // Re-observe when Advanced toggles a section (MCP) in/out of the DOM.
  }, [advanced])

  const goTo = useCallback((id: SectionId) => {
    setActive(id)
    sectionRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [])

  // The Modern sidebar's "MCP servers" row opens Settings on that section. The
  // request is kept until Settings is shown (it mounts on its first visit).
  useEffect(() => {
    const take = (): void => {
      if (!visible) return
      const id = takeSettingsSection()
      if (id && NAV_ALL.some((n) => n.id === id)) requestAnimationFrame(() => goTo(id as SectionId))
    }
    take()
    return onSettingsSectionRequest(take)
  }, [visible, goTo])

  const looksValid = useCallback((v: string): boolean => {
    const s = v.trim()
    if (!s) return true
    try {
      const u = new URL(s)
      return u.protocol === 'https:' || u.protocol === 'http:'
    } catch {
      return false
    }
  }, [])

  const flashSaved = useCallback(() => {
    setSavedPulse(true)
    if (pulseTimer.current) clearTimeout(pulseTimer.current)
    pulseTimer.current = setTimeout(() => setSavedPulse(false), 1800)
  }, [])

  const saveUrl = useCallback(async () => {
    setUrlErr('')
    setSaving(true)
    const r = (await window.api.setSettings({ officeBaseUrl: base.trim() })) as {
      ok?: true
      officeBaseUrl?: string
      error?: string
    }
    setSaving(false)
    if (r?.error) {
      setUrlErr(r.error)
      return
    }
    const resolved = r.officeBaseUrl ?? ''
    setBase(resolved)
    setSavedBase(resolved)
    flashSaved()
    void refreshStatus()
  }, [base, flashSaved, refreshStatus])

  const resetUrl = useCallback(async () => {
    setUrlErr('')
    setSaving(true)
    const r = (await window.api.setSettings({ officeBaseUrl: '' })) as {
      officeBaseUrl?: string
      error?: string
    }
    setSaving(false)
    if (r?.error) {
      setUrlErr(r.error)
      return
    }
    const resolved = r.officeBaseUrl ?? ''
    setBase(resolved)
    setSavedBase(resolved)
    setDefaultBase(resolved)
    flashSaved()
  }, [flashSaved])

  const testConnection = useCallback(async () => {
    const b = base.trim()
    if (!b) {
      setTestResult({ ok: false, msg: 'Enter a Server URL first.' })
      return
    }
    if (!looksValid(base)) {
      setTestResult({ ok: false, msg: 'That doesn’t look like an http(s) URL.' })
      return
    }
    setTesting(true)
    setTestResult(null)
    try {
      const r = (await window.api.officePing(b)) as { ok?: true; error?: string }
      setTestResult(r?.ok ? { ok: true, msg: 'Reachable — this is a Pixel Office.' } : { ok: false, msg: r?.error || 'Could not reach that server.' })
    } catch (e) {
      setTestResult({ ok: false, msg: String((e as Error)?.message ?? e) })
    } finally {
      setTesting(false)
    }
  }, [base, looksValid])

  const urlDirty = base.trim() !== savedBase.trim()
  const urlInvalid = !looksValid(base)

  const setRef = (id: SectionId) => (el: HTMLElement | null): void => {
    sectionRefs.current[id] = el
  }

  const connOffices = officeCount == null ? null : officeCount
  // The server this session is ACTUALLY signed in to (may differ from the URL field,
  // which is only the address the next sign-in will use).
  const connHost = useMemo(() => {
    const b = status?.base ?? ''
    try { return b ? new URL(b).host : '' } catch { return b }
  }, [status?.base])
  const connLabel = useMemo(() => {
    if (!status) return 'checking…'
    if (!status.connected) return 'not signed in'
    const where = connHost ? `connected to ${connHost}` : 'connected'
    return connOffices == null
      ? where
      : `${where} · ${connOffices} office${connOffices === 1 ? '' : 's'}`
  }, [status, connOffices, connHost])
  const normUrl = (u: string): string => u.trim().replace(/\/+$/, '').toLowerCase()
  // Signed in to a different server than the one the URL field shows.
  const signedInElsewhere =
    !!status?.connected && !!status.base && normUrl(status.base) !== normUrl(base || defaultBase)

  const openLink = useCallback((url: string) => {
    void window.api.openExternal(url)
  }, [])

  return (
    <div style={S.root}>
      <style>{CSS}</style>

      {/* left settings-nav (208) */}
      <nav style={S.nav} aria-label="Settings sections">
        <div className="ad-dup-title" style={S.navLabel}>SETTINGS</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {NAV.map((n) => {
            const on = active === n.id
            return (
              <button
                key={n.id}
                className="sv2-nav-item"
                aria-current={on ? 'page' : undefined}
                onClick={() => goTo(n.id)}
                style={{
                  ...S.navItem,
                  background: on ? 'var(--bg-selected)' : 'transparent',
                  color: on ? 'var(--tx-hi)' : 'var(--tx-3)',
                  fontWeight: on ? 600 : 400,
                  boxShadow: on ? 'inset 2px 0 0 var(--accent)' : 'none'
                }}
              >
                {n.label}
              </button>
            )
          })}
        </div>
        <div style={S.navFooter}>
          <div>AutoDev desktop{appVer ? ` v${appVer}` : ''}</div>
          {cli && <div>{cli.found ? 'AutoDev CLI ready' : 'AutoDev CLI not installed'}</div>}
          <button
            type="button"
            style={{ ...S.updateBtn, opacity: checkingUpd ? 0.6 : 1, cursor: checkingUpd ? 'default' : 'pointer' }}
            onClick={onCheckUpdates}
            disabled={checkingUpd}
            title="Check for a newer version of AutoDev"
          >
            {!checkingUpd && <Icon name="restart" size={11} />}
            {checkingUpd ? 'Checking…' : 'Check for updates'}
          </button>
        </div>
      </nav>

      {/* right sectioned form (flex, scrolls) */}
      <div ref={contentRef} style={S.content}>
        <div style={S.inner}>
          {/* ── General ────────────────────────────────── */}
          <Section
            id="general"
            innerRef={setRef('general')}
            title="General"
            subtitle="What the app shows and how it looks."
          >
            {/* Appearance — System / Dark / Light. Default System follows the OS. */}
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18, padding: 'var(--pad-set-row) 0' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={S.rowLabel}>Appearance</div>
                <div style={S.rowDesc}>
                  The app theme. System follows your OS light/dark setting; Dark and Light pin it.
                </div>
              </div>
              <div style={{ flexShrink: 0, display: 'inline-flex', borderRadius: 'var(--r-button)', border: '1px solid var(--bd-field)', background: 'var(--bg-input)', overflow: 'hidden' }}>
                {(['system', 'dark', 'light'] as ThemePref[]).map((opt) => {
                  const on = theme === opt
                  const lbl = opt === 'system' ? 'System' : opt === 'dark' ? 'Dark' : 'Light'
                  return (
                    <button
                      key={opt}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() => setTheme(opt)}
                      style={{
                        padding: '6px 14px',
                        border: 'none',
                        cursor: 'pointer',
                        fontFamily: 'var(--font-sans)',
                        fontSize: 'var(--fs-desc)',
                        fontWeight: on ? 700 : 500,
                        background: on ? 'var(--accent)' : 'transparent',
                        color: on ? 'var(--tx-onaccent)' : 'var(--tx-3)'
                      }}
                    >
                      {lbl}
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Skin — Classic (the original look, default) or Modern (rounded,
                chat-first, agents in a sidebar). Independent of light/dark above;
                saved at once and applied without a restart. */}
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18, padding: 'var(--pad-set-row) 0', borderTop: '1px solid var(--bd-2)' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={S.rowLabel}>Skin</div>
                <div style={S.rowDesc}>
                  {SKINS.find((k) => k.id === skin)?.hint} Changes right away; works with both light and dark.
                </div>
              </div>
              <div role="radiogroup" aria-label="Skin" style={{ flexShrink: 0, display: 'inline-flex', borderRadius: 'var(--r-button)', border: '1px solid var(--bd-field)', background: 'var(--bg-input)', overflow: 'hidden' }}>
                {SKINS.map((opt) => {
                  const on = skin === opt.id
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      title={opt.hint}
                      data-testid={`skin-${opt.id}`}
                      onClick={() => setSkin(opt.id)}
                      style={{
                        padding: '6px 14px',
                        border: 'none',
                        cursor: 'pointer',
                        fontFamily: 'var(--font-sans)',
                        fontSize: 'var(--fs-desc)',
                        fontWeight: on ? 700 : 500,
                        background: on ? 'var(--accent)' : 'transparent',
                        color: on ? 'var(--tx-onaccent)' : 'var(--tx-3)'
                      }}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Skill sync from Pixel Office by default — ON by default. When on, agents
                the app launches/operates start with the CLI's `skillUpdateEnabled` gate
                on, so skills assigned to them in Pixel Office are delivered automatically
                (written to `.claude/skills/<slug>/SKILL.md`). A UI seed only — existing
                agents are untouched. */}
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18, padding: 'var(--pad-set-row) 0', borderTop: '1px solid var(--bd-2)' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={S.rowLabel}>
                  Enable skill sync from Pixel Office by default
                  {skillSyncSaved && (
                    <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: 'var(--st-running)' }} role="status">
                      Saved <Icon name="check" size={9} strokeWidth={2} />
                    </span>
                  )}
                </div>
                <div style={S.rowDesc}>
                  New agents the app launches or operates accept skills assigned to them
                  in Pixel Office automatically, synced into <code>.claude/skills/</code>.
                  On by default; applies to agents you create after changing this —
                  existing agents are untouched.
                </div>
              </div>
              <div style={{ flexShrink: 0, display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  role="switch"
                  aria-checked={skillSync}
                  aria-label="Enable skill sync from Pixel Office by default"
                  disabled={!loaded}
                  onClick={() => void toggleSkillSync(!skillSync)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 9,
                    background: 'transparent',
                    border: 'none',
                    padding: 0,
                    cursor: loaded ? 'pointer' : 'default'
                  }}
                >
                  <span style={{ fontSize: 12, color: skillSync ? 'var(--st-running)' : 'var(--tx-4)', fontWeight: 600 }}>
                    {skillSync ? 'On' : 'Off'}
                  </span>
                  <span
                    aria-hidden
                    style={{
                      position: 'relative',
                      width: 34,
                      height: 18,
                      borderRadius: 'var(--r-pill)',
                      background: skillSync ? 'var(--accent)' : 'var(--bg-input)',
                      border: `1px solid ${skillSync ? 'var(--accent)' : 'var(--bd-1)'}`,
                      transition: 'background var(--dur) var(--ease)'
                    }}
                  >
                    <span
                      style={{
                        position: 'absolute',
                        top: 1,
                        left: skillSync ? 17 : 1,
                        width: 14,
                        height: 14,
                        borderRadius: '50%',
                        background: skillSync ? 'var(--tx-onaccent)' : 'var(--tx-4)',
                        transition: 'left var(--dur) var(--ease)'
                      }}
                    />
                  </span>
                </button>
              </div>
            </div>

            {/* MCP sync from Pixel Office by default — ON by default. When on, agents
                the app launches/operates start with the CLI's `mcpUpdateEnabled` gate
                on, so MCP servers pushed to them in Pixel Office are applied
                automatically. A UI seed only — existing agents are untouched. */}
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18, padding: 'var(--pad-set-row) 0', borderTop: '1px solid var(--bd-2)' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={S.rowLabel}>
                  Enable MCP sync from Pixel Office by default
                  {mcpSyncSaved && (
                    <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: 'var(--st-running)' }} role="status">
                      Saved <Icon name="check" size={9} strokeWidth={2} />
                    </span>
                  )}
                </div>
                <div style={S.rowDesc}>
                  New agents the app launches or operates accept MCP servers pushed to
                  them in Pixel Office automatically. On by default; applies to agents
                  you create after changing this — existing agents are untouched.
                </div>
              </div>
              <div style={{ flexShrink: 0, display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  role="switch"
                  aria-checked={mcpSync}
                  aria-label="Enable MCP sync from Pixel Office by default"
                  disabled={!loaded}
                  onClick={() => void toggleMcpSync(!mcpSync)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 9,
                    background: 'transparent',
                    border: 'none',
                    padding: 0,
                    cursor: loaded ? 'pointer' : 'default'
                  }}
                >
                  <span style={{ fontSize: 12, color: mcpSync ? 'var(--st-running)' : 'var(--tx-4)', fontWeight: 600 }}>
                    {mcpSync ? 'On' : 'Off'}
                  </span>
                  <span
                    aria-hidden
                    style={{
                      position: 'relative',
                      width: 34,
                      height: 18,
                      borderRadius: 'var(--r-pill)',
                      background: mcpSync ? 'var(--accent)' : 'var(--bg-input)',
                      border: `1px solid ${mcpSync ? 'var(--accent)' : 'var(--bd-1)'}`,
                      transition: 'background var(--dur) var(--ease)'
                    }}
                  >
                    <span
                      style={{
                        position: 'absolute',
                        top: 1,
                        left: mcpSync ? 17 : 1,
                        width: 14,
                        height: 14,
                        borderRadius: '50%',
                        background: mcpSync ? 'var(--tx-onaccent)' : 'var(--tx-4)',
                        transition: 'left var(--dur) var(--ease)'
                      }}
                    />
                  </span>
                </button>
              </div>
            </div>

            {/* Desktop notifications — off by default. When on, the main process
                only toasts for agent exceptions (needs re-auth / crashed /
                rate-limited); routine progress stays in-app. */}
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18, padding: 'var(--pad-set-row) 0', borderTop: '1px solid var(--bd-2)' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={S.rowLabel}>
                  Desktop notifications
                  {desktopNotifSaved && (
                    <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: 'var(--st-running)' }} role="status">
                      Saved <Icon name="check" size={9} strokeWidth={2} />
                    </span>
                  )}
                </div>
                <div style={S.rowDesc}>
                  Off by default. When on, show OS notifications only for agent
                  exceptions (needs sign-in, failed, rate-limited). Routine progress
                  stays in-app.
                </div>
              </div>
              <div style={{ flexShrink: 0, display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  role="switch"
                  aria-checked={desktopNotif}
                  aria-label="Desktop notifications"
                  disabled={!loaded}
                  onClick={() => void toggleDesktopNotif(!desktopNotif)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 9,
                    background: 'transparent',
                    border: 'none',
                    padding: 0,
                    cursor: loaded ? 'pointer' : 'default'
                  }}
                >
                  <span style={{ fontSize: 12, color: desktopNotif ? 'var(--st-running)' : 'var(--tx-4)', fontWeight: 600 }}>
                    {desktopNotif ? 'On' : 'Off'}
                  </span>
                  <span
                    aria-hidden
                    style={{
                      position: 'relative',
                      width: 34,
                      height: 18,
                      borderRadius: 'var(--r-pill)',
                      background: desktopNotif ? 'var(--accent)' : 'var(--bg-input)',
                      border: `1px solid ${desktopNotif ? 'var(--accent)' : 'var(--bd-1)'}`,
                      transition: 'background var(--dur) var(--ease)'
                    }}
                  >
                    <span
                      style={{
                        position: 'absolute',
                        top: 1,
                        left: desktopNotif ? 17 : 1,
                        width: 14,
                        height: 14,
                        borderRadius: '50%',
                        background: desktopNotif ? 'var(--tx-onaccent)' : 'var(--tx-4)',
                        transition: 'left var(--dur) var(--ease)'
                      }}
                    />
                  </span>
                </button>
              </div>
            </div>

            {/* Windows: "Open as AutoDev agent" right-click menu. Hidden entirely
                off-Windows; disabled (with a note) in an unpackaged dev run where
                the registry can't be safely touched. Installs/uninstalls HKCU
                context-menu entries; stays in sync with the tray checkbox. */}
            {shellIntegWin && (
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18, padding: 'var(--pad-set-row) 0', borderTop: '1px solid var(--bd-2)' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={S.rowLabel}>
                    Windows: &ldquo;Open as AutoDev agent&rdquo; right-click menu
                    {shellIntegSaved && (
                      <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: 'var(--st-running)' }} role="status">
                        Saved <Icon name="check" size={9} strokeWidth={2} />
                      </span>
                    )}
                  </div>
                  <div style={S.rowDesc}>
                    Adds &ldquo;Open as AutoDev agent&rdquo; to the Explorer right-click
                    menu for a folder (and a folder&rsquo;s empty background). Picking it
                    launches AutoDev and adds that folder as an agent.
                    {!shellIntegAvail && (
                      <span style={{ color: 'var(--tx-4)' }}> Only available in the installed app.</span>
                    )}
                  </div>
                </div>
                <div style={{ flexShrink: 0, display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={shellInteg}
                    aria-label="Windows Open as AutoDev agent right-click menu"
                    disabled={!shellIntegAvail || shellIntegBusy}
                    onClick={() => void toggleShellInteg(!shellInteg)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 9,
                      background: 'transparent',
                      border: 'none',
                      padding: 0,
                      opacity: shellIntegAvail ? 1 : 0.5,
                      cursor: shellIntegAvail && !shellIntegBusy ? 'pointer' : 'default'
                    }}
                  >
                    <span style={{ fontSize: 12, color: shellInteg ? 'var(--st-running)' : 'var(--tx-4)', fontWeight: 600 }}>
                      {shellInteg ? 'On' : 'Off'}
                    </span>
                    <span
                      aria-hidden
                      style={{
                        position: 'relative',
                        width: 34,
                        height: 18,
                        borderRadius: 'var(--r-pill)',
                        background: shellInteg ? 'var(--accent)' : 'var(--bg-input)',
                        border: `1px solid ${shellInteg ? 'var(--accent)' : 'var(--bd-1)'}`,
                        transition: 'background var(--dur) var(--ease)'
                      }}
                    >
                      <span
                        style={{
                          position: 'absolute',
                          top: 1,
                          left: shellInteg ? 17 : 1,
                          width: 14,
                          height: 14,
                          borderRadius: '50%',
                          background: shellInteg ? 'var(--tx-onaccent)' : 'var(--tx-4)',
                          transition: 'left var(--dur) var(--ease)'
                        }}
                      />
                    </span>
                  </button>
                </div>
              </div>
            )}

            {/* Advanced — session tuning most people never touch. Same stored
                settings as before; only grouped and re-described. */}
            <AdvancedSection label="Advanced" style={{ marginTop: 12 }}>
              {/* Cozempic long-session guard — an optional, off-by-default guard that
                  seeds new agents (same app-preference mechanism as default models).
                  The CLI reads `cozempicAutoInit` from each agent's settings at loop
                  start and only acts for Claude agents with cozempic on PATH. */}
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18, padding: 'var(--pad-set-row) 0' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={S.rowLabel}>
                    Cozempic
                    {cozempicSaved && (
                      <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: 'var(--st-running)' }} role="status">
                        Saved <Icon name="check" size={9} strokeWidth={2} />
                      </span>
                    )}
                  </div>
                  <div style={S.rowDesc}>
                    Trims very long Claude sessions automatically. Needs <code>pip install cozempic</code>; applies to new agents.
                  </div>
                </div>
                <div style={{ flexShrink: 0, display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={cozempic}
                    aria-label="Cozempic long-session guard"
                    disabled={!loaded}
                    onClick={() => void toggleCozempic(!cozempic)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 9,
                      background: 'transparent',
                      border: 'none',
                      padding: 0,
                      cursor: loaded ? 'pointer' : 'default'
                    }}
                  >
                    <span style={{ fontSize: 12, color: cozempic ? 'var(--st-running)' : 'var(--tx-4)', fontWeight: 600 }}>
                      {cozempic ? 'On' : 'Off'}
                    </span>
                    <span
                      aria-hidden
                      style={{
                        position: 'relative',
                        width: 34,
                        height: 18,
                        borderRadius: 'var(--r-pill)',
                        background: cozempic ? 'var(--accent)' : 'var(--bg-input)',
                        border: `1px solid ${cozempic ? 'var(--accent)' : 'var(--bd-1)'}`,
                        transition: 'background var(--dur) var(--ease)'
                      }}
                    >
                      <span
                        style={{
                          position: 'absolute',
                          top: 1,
                          left: cozempic ? 17 : 1,
                          width: 14,
                          height: 14,
                          borderRadius: '50%',
                          background: cozempic ? 'var(--tx-onaccent)' : 'var(--tx-4)',
                          transition: 'left var(--dur) var(--ease)'
                        }}
                      />
                    </span>
                  </button>
                </div>
              </div>

              {/* Always-open sessions — keep a grok agent's warm session alive across
                  loop restarts via the CLI leader+keepalive daemon. Default ON. When
                  off, the CLI's default no-leader behavior. Only affects grok agents. */}
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18, padding: 'var(--pad-set-row) 0', borderTop: '1px solid var(--bd-2)' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={S.rowLabel}>
                    Always-open sessions
                    {alwaysOpenSaved && (
                      <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: 'var(--st-running)' }} role="status">
                        Saved <Icon name="check" size={9} strokeWidth={2} />
                      </span>
                    )}
                  </div>
                  <div style={S.rowDesc}>
                    Keeps grok agents running in the background so a restart picks up where it left off instantly.
                  </div>
                </div>
                <div style={{ flexShrink: 0, display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={alwaysOpen}
                    aria-label="Always-open sessions"
                    disabled={!loaded}
                    onClick={() => void toggleAlwaysOpen(!alwaysOpen)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 9,
                      background: 'transparent',
                      border: 'none',
                      padding: 0,
                      cursor: loaded ? 'pointer' : 'default'
                    }}
                  >
                    <span style={{ fontSize: 12, color: alwaysOpen ? 'var(--st-running)' : 'var(--tx-4)', fontWeight: 600 }}>
                      {alwaysOpen ? 'On' : 'Off'}
                    </span>
                    <span
                      aria-hidden
                      style={{
                        position: 'relative',
                        width: 34,
                        height: 18,
                        borderRadius: 'var(--r-pill)',
                        background: alwaysOpen ? 'var(--accent)' : 'var(--bg-input)',
                        border: `1px solid ${alwaysOpen ? 'var(--accent)' : 'var(--bd-1)'}`,
                        transition: 'background var(--dur) var(--ease)'
                      }}
                    >
                      <span
                        style={{
                          position: 'absolute',
                          top: 1,
                          left: alwaysOpen ? 17 : 1,
                          width: 14,
                          height: 14,
                          borderRadius: '50%',
                          background: alwaysOpen ? 'var(--tx-onaccent)' : 'var(--tx-4)',
                          transition: 'left var(--dur) var(--ease)'
                        }}
                      />
                    </span>
                  </button>
                </div>
              </div>

              <ProviderTelemetryRows initial={telemetry} />

              {/* Reset session every N turns — OPTIONAL, off by default. Off = the app's
                  default behavior: every loop agent keeps ONE evolving session forever
                  (always resume). On seeds new agents with `resetSessionEveryNTurns`, so
                  the CLI starts a fresh session every N turns (only while the loop is
                  resuming, which is the default). A UI seed only — existing agents are
                  unaffected. */}
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18, padding: 'var(--pad-set-row) 0', borderTop: '1px solid var(--bd-2)' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={S.rowLabel}>
                    Reset session every N turns
                    {resetSaved && (
                      <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: 'var(--st-running)' }} role="status">
                        Saved <Icon name="check" size={9} strokeWidth={2} />
                      </span>
                    )}
                  </div>
                  <div style={S.rowDesc}>
                    After every N finished tasks, the agent writes a summary and starts a fresh session. Applies to new agents.
                  </div>
                </div>
                <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 10, justifyContent: 'flex-end' }}>
                  {resetTurns > 0 && (
                    <input
                      type="number"
                      min={1}
                      step={1}
                      aria-label="Number of turns before resetting the session"
                      disabled={!loaded}
                      value={resetDraft}
                      onChange={(e) => setResetDraft(e.target.value)}
                      onBlur={() => {
                        const n = parseInt(resetDraft, 10)
                        void saveResetTurns(Number.isFinite(n) && n > 0 ? n : RESET_DEFAULT_TURNS)
                      }}
                      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
                      style={{ ...S.input, width: 64, textAlign: 'center' }}
                    />
                  )}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={resetTurns > 0}
                    aria-label="Reset session every N turns"
                    disabled={!loaded}
                    onClick={() => {
                      if (resetTurns > 0) void saveResetTurns(0)
                      else {
                        const n = parseInt(resetDraft, 10)
                        void saveResetTurns(Number.isFinite(n) && n > 0 ? n : RESET_DEFAULT_TURNS)
                      }
                    }}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 9, background: 'transparent', border: 'none', padding: 0, cursor: loaded ? 'pointer' : 'default' }}
                  >
                    <span style={{ fontSize: 12, color: resetTurns > 0 ? 'var(--st-running)' : 'var(--tx-4)', fontWeight: 600 }}>
                      {resetTurns > 0 ? 'On' : 'Off'}
                    </span>
                    <span
                      aria-hidden
                      style={{
                        position: 'relative',
                        width: 34,
                        height: 18,
                        borderRadius: 'var(--r-pill)',
                        background: resetTurns > 0 ? 'var(--accent)' : 'var(--bg-input)',
                        border: `1px solid ${resetTurns > 0 ? 'var(--accent)' : 'var(--bd-1)'}`,
                        transition: 'background var(--dur) var(--ease)'
                      }}
                    >
                      <span
                        style={{
                          position: 'absolute',
                          top: 1,
                          left: resetTurns > 0 ? 17 : 1,
                          width: 14,
                          height: 14,
                          borderRadius: '50%',
                          background: resetTurns > 0 ? 'var(--tx-onaccent)' : 'var(--tx-4)',
                          transition: 'left var(--dur) var(--ease)'
                        }}
                      />
                    </span>
                  </button>
                </div>
              </div>
            </AdvancedSection>
          </Section>

          {/* ── Providers ──────────────────────────────────────────────── */}
          <Section
            id="providers"
            innerRef={setRef('providers')}
            title="Providers"
            subtitle="The AI tools your agents run on. Each has to be installed and signed in on this computer; its sign-in command is shown beside it."
          >
            {/* One honest status per vendor and per runner, from the bundled CLI's own
                report (the same one Default runner & model uses below). The old green
                "recognized" pill only meant "the app knows this id" and lit up for
                tools that were not installed or not signed in. */}
            {PROVIDER_GROUPS.map((g) => {
              const auth = providerAuthFor(g.options[0].id)
              const family = vendorOf(g.options[0].id)
              const mine = (runners ?? []).filter((r) => r.family === family)
              // The check itself failed: the list is then a stand-in ("installed" for
              // every runner), which must not be shown as a finding.
              const unchecked = runners != null && !!runnersNote
              // An agent of this vendor that is paused for sign-in outranks the file
              // check: a login that expired still has its file.
              const asked = familiesNeedingSignIn.has(family)
              const vb = runners == null ? { tone: 'muted' as const, label: 'Checking…' } : unchecked ? vendorBadge([], asked) : vendorBadge(mine, asked)
              return (
                <div key={g.vendor} style={S.providerGroup}>
                  <div style={S.providerGroupHead}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <span style={S.providerVendor}>{g.vendor}</span>
                      <StatusPill variant={PILL_FOR_TONE[vb.tone]} label={vb.label} size="sm" mono={false} />
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      <code style={S.authCmd}>sign in:&nbsp;{auth.cmd}</code>
                      <CopyCommand cmd={auth.cmd} what={`the ${g.vendor} sign-in command`} />
                    </span>
                  </div>
                  {advanced && g.options.map((o, i) => {
                    const rb = runners == null ? { tone: 'muted' as const, label: 'Checking…' } : runnerBadge(unchecked ? undefined : mine.find((r) => r.id === o.id), asked)
                    return (
                      <SettingRow
                        key={o.id}
                        label={
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            {providerLabel(o.id)}
                            <InfoTip label={providerLabel(o.id)} width={260}>
                              {providerHint(o.id)}
                            </InfoTip>
                          </span>
                        }
                        desc={o.id}
                        last={i === g.options.length - 1}
                      >
                        <span style={{ fontSize: 'var(--fs-desc)', fontWeight: rb.tone === 'muted' ? 400 : 600, color: STATUS_INK[rb.tone], whiteSpace: 'nowrap' }}>
                          {rb.label}
                        </span>
                      </SettingRow>
                    )
                  })}
                </div>
              )
            })}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 0 0' }}>
              <Button size="sm" variant="secondary" onClick={() => void loadRunners()} disabled={runnersChecking}>
                {runnersChecking ? 'Checking…' : 'Check again'}
              </Button>
              {runnersNote && <span role="status" style={{ fontSize: 'var(--fs-desc)', color: 'var(--tx-3)' }}>{runnersNote}</span>}
            </div>

            {/* Per-account key usage from the office vault (Claude 5h+weekly,
                OpenRouter credit, …). An expert diagnostic (usage limit bars) — shown
                only in Advanced; Basic keeps the Providers pane to sign-in commands. */}
            {advanced && (
              <>
                <div style={S.subHead}>
                  <span style={S.subHeadTitle}>Key usage</span>
                  <InfoTip label="Key usage" width={270}>
                    Live provider key usage/limits from the connected Pixel Office’s deployer vault —
                    one card per credential. Not connected to an office ⇒ nothing to show here.
                  </InfoTip>
                </div>
                {keyUsage == null ? (
                  <div style={S.usageMuted}>Checking key usage…</div>
                ) : keyUsage.length === 0 ? (
                  <div style={S.emptyNote}>
                    No provider key usage to show. Sign in to a Pixel Office on the Office tab — its
                    credential vault reports the live usage/limits for each provider account here.
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {keyUsage.map((u, i) => (
                      <KeyUsageCard key={`${u.provider}-${u.label ?? i}`} u={u} />
                    ))}
                  </div>
                )}
              </>
            )}

            <div style={{ ...S.helpText, borderTop: 'none', paddingTop: 8 }}>
              <strong style={{ color: 'var(--tx-3)' }}>Sign in to the ones you want to use before you start agents.</strong>{' '}
              Open a terminal, run the command shown for that tool and follow its login, then press
              Check again. “Login found” means a saved login exists on this computer; the app cannot
              tell whether it still works. If an agent stops with “Needs sign-in”, run the same command again.
            </div>
          </Section>

          {/* ── Default runner & model ─────────────────────────────────── */}
          <Section
            id="default-models"
            innerRef={setRef('default-models')}
            title="Default runner & model"
            subtitle="Used for new agents and offices unless an agent has its own runner."
          >
            {(() => {
              const list = runners ?? []
              const current = list.find((r) => r.id === defaultProvider)
              const st = runnerState(current)
              const fam = defaultProvider ? vendorOf(defaultProvider) : ''
              const famLabel = FAMILY_ORDER.find((f) => f.family === fam)?.label ?? fam
              // Group the CLI's runners by family, in the app's canonical vendor order
              // (unknown families last, in CLI order).
              const fams = [...FAMILY_ORDER.map((f) => f.family), ...list.map((r) => r.family).filter((f) => !FAMILY_ORDER.some((x) => x.family === f))]
                .filter((f, i, a) => a.indexOf(f) === i)
              const groups = fams
                .map((f) => ({
                  family: f,
                  label: FAMILY_ORDER.find((x) => x.family === f)?.label ?? f,
                  items: list.filter((r) => r.family === f).sort((a, b) => (ID_ORDER.get(a.id) ?? 99) - (ID_ORDER.get(b.id) ?? 99))
                }))
                .filter((g) => g.items.length)
              const otherVendors = DEFAULT_MODEL_VENDORS.filter((v) => v.key !== fam)
              const otherSet = otherVendors.filter((v) => (defaultModels[v.key] ?? '').trim()).length
              const savedChip = (
                <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: 'var(--st-running)' }} role="status">
                  Saved <Icon name="check" size={9} strokeWidth={2} />
                </span>
              )
              return (
                <>
                  {/* RUNNER */}
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18, padding: '0 0 var(--pad-set-row)', borderBottom: '1px solid var(--bd-2)' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={S.rowLabel}>
                        Runner
                        {defaultProviderSaved && savedChip}
                      </div>
                      <div style={S.rowDesc}>
                        Which engine runs your agents. Grok ACP, for example, keeps one warm Grok session alive between tasks.
                      </div>
                    </div>
                    <div style={{ width: 300, flexShrink: 0 }}>
                      <div style={{ position: 'relative' }}>
                        <select
                          className="sv2-select"
                          aria-label="Default runner"
                          value={defaultProvider}
                          disabled={runners === null}
                          onChange={(e) => void saveDefaultProvider(e.target.value)}
                          style={S.select}
                        >
                          <option value="">Not set — Claude, as before</option>
                          {defaultProvider && !list.some((r) => r.id === defaultProvider) && (
                            <option value={defaultProvider}>{providerLabel(defaultProvider)} — not available in this CLI</option>
                          )}
                          {groups.map((g) => (
                            <optgroup key={g.family} label={g.label}>
                              {g.items.map((r) => (
                                <option key={r.id} value={r.id}>
                                  {providerLabel(r.id) !== r.id ? providerLabel(r.id) : r.label}
                                  {runnerState(r).suffix}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                        <span style={S.selectCaret}>
                          <Icon name="chevron" size={13} />
                        </span>
                      </div>
                      {/* Status AT the control: installed / signed in / how to fix. */}
                      <div
                        role="status"
                        style={{ marginTop: 6, display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 11, lineHeight: 1.45, color: defaultProvider ? TONE_COLOR[st.tone] : 'var(--tx-4)' }}
                      >
                        {runners === null ? (
                          <span>Checking which runners are installed…</span>
                        ) : defaultProvider ? (
                          <>
                            <span aria-hidden style={{ marginTop: 4, width: 6, height: 6, borderRadius: 3, flexShrink: 0, background: TONE_COLOR[st.tone] }} />
                            <span style={{ flex: 1 }}>{withCode(st.text)}</span>
                          </>
                        ) : (
                          <span>Nothing set — each flow keeps its built-in Claude runner.</span>
                        )}
                      </div>
                      {runnersNote && <div style={{ marginTop: 4, fontSize: 11, color: 'var(--st-needsyou)', lineHeight: 1.45 }}>{runnersNote}</div>}
                      {runnerErr?.at === 'runner' && <div role="alert" style={{ marginTop: 4, fontSize: 11, color: 'var(--st-error)', lineHeight: 1.45 }}>{runnerErr.text}</div>}
                      <button
                        type="button"
                        onClick={() => void loadRunners()}
                        disabled={runnersChecking}
                        style={{ marginTop: 5, padding: 0, background: 'none', border: 'none', color: 'var(--accent)', fontSize: 11, cursor: runnersChecking ? 'default' : 'pointer', opacity: runnersChecking ? 0.6 : 1 }}
                      >
                        {runnersChecking ? 'Checking…' : 'Re-check installed runners'}
                      </button>
                    </div>
                  </div>

                  {/* MODEL for the chosen runner */}
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18, padding: 'var(--pad-set-row) 0', borderBottom: '1px solid var(--bd-2)' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={S.rowLabel}>
                        Model{fam ? ` for ${famLabel}` : ''}
                        {fam && savedVendor === fam && savedChip}
                      </div>
                      <div style={S.rowDesc}>
                        {fam
                          ? <>Only {famLabel} models are listed. “Provider default” lets the runner pick its own; choose “Custom…” to type any model id.</>
                          : 'Pick a runner first — a model belongs to a runner.'}
                      </div>
                    </div>
                    <div style={{ width: 300, flexShrink: 0 }}>
                      {fam ? (
                        <ModelSelect compact vendor={fam} value={defaultModels[fam] ?? ''} onChange={(id) => void saveDefaultModel(fam, id)} />
                      ) : (
                        <div style={{ ...S.select, color: 'var(--tx-5)', cursor: 'default' }}>Provider default</div>
                      )}
                      {runnerErr?.at === 'model' && <div role="alert" style={{ marginTop: 6, fontSize: 11, color: 'var(--st-error)', lineHeight: 1.45 }}>{runnerErr.text}</div>}
                    </div>
                  </div>


                  {/* Other families' default models — still honoured for agents on those runners. */}
                  <div style={{ paddingTop: 12 }}>
                    <button
                      type="button"
                      aria-expanded={otherModelsOpen}
                      onClick={() => setOtherModelsOpen((o) => !o)}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: 0, background: 'none', border: 'none', color: 'var(--tx-3)', fontSize: 12, cursor: 'pointer' }}
                    >
                      <span style={{ display: 'inline-flex', transform: otherModelsOpen ? 'rotate(0deg)' : 'rotate(-90deg)', transition: 'transform var(--dur) var(--ease)' }}>
                        <Icon name="chevron" size={12} />
                      </span>
                      Default models for other runners{otherSet ? ` (${otherSet} set)` : ''}
                    </button>
                    {otherModelsOpen && (
                      <div style={{ marginTop: 4 }}>
                        <div style={{ ...S.rowDesc, marginTop: 0, marginBottom: 2 }}>
                          Used when an agent runs on one of these runners but has no model of its own.
                        </div>
                        {otherVendors.map((v, i) => (
                          <div
                            key={v.key}
                            style={{ display: 'flex', alignItems: 'center', gap: 18, padding: '12px 0', borderBottom: i === otherVendors.length - 1 ? 'none' : '1px solid var(--bd-2)' }}
                          >
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={S.rowLabel}>
                                {v.label}
                                {savedVendor === v.key && savedChip}
                              </div>
                            </div>
                            <div style={{ width: 300, flexShrink: 0 }}>
                              <ModelSelect compact vendor={v.key} value={defaultModels[v.key] ?? ''} onChange={(id) => void saveDefaultModel(v.key, id)} />
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )
            })()}
          </Section>

          {/* ── Pixel Office (REAL, wired) ─────────────────────────────── */}
          <Section
            id="pixel-office"
            innerRef={setRef('pixel-office')}
            title="Pixel Office"
            subtitle="The remote office server the app connects to when you sign in."
          >
            <div style={S.card}>
              <div style={S.cardHead}>
                <span style={S.cardTitle}>Pixel Office</span>
                <span
                  style={{
                    ...S.connMeta,
                    color: status?.connected ? 'var(--st-good-ink)' : 'var(--tx-4)'
                  }}
                >
                  <StatusDot status={status?.connected ? 'running' : 'idle'} />
                  {connLabel}
                </span>
              </div>
              {/* "not signed in" used to be the end of the line: say where to sign in. */}
              {status && !status.connected && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', margin: '0 0 12px' }}>
                  <span style={{ ...S.rowDesc, flex: '1 1 240px', minWidth: 0, marginTop: 0 }}>
                    You are not signed in. Signing in is optional; it shows your offices and lets you message agents from any computer.
                  </span>
                  <Button variant="primary" size="sm" onClick={() => appActions.navigate('office')}>Sign in</Button>
                </div>
              )}

              <label htmlFor="sv2-office-url" style={{ ...S.fieldLabel, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                SERVER ADDRESS
                <InfoTip label="Server address" width={250}>
                  Where your Pixel Office lives. <code>https://app.pixeloffice.org</code> is the public one; change it only if your team gave you another address or you host your own. https only — http is allowed for localhost.
                </InfoTip>
              </label>
              <input
                id="sv2-office-url"
                className="sv2-input"
                value={base}
                disabled={!loaded}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                placeholder={defaultBase || 'https://app.pixeloffice.org'}
                onChange={(e) => {
                  setBase(e.target.value)
                  setUrlErr('')
                  setTestResult(null)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && urlDirty && !urlInvalid && !saving) void saveUrl()
                }}
                style={{
                  ...S.input,
                  fontFamily: 'var(--font-mono)',
                  borderColor: urlInvalid ? 'var(--st-error-bd)' : 'var(--bd-1)'
                }}
              />

              {/* Which server this session really uses — the field above is only the
                  address for the NEXT sign-in, so say so when they differ. */}
              {signedInElsewhere && status ? (
                <div role="note" style={{ ...S.rowDesc, marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ flex: '1 1 240px', minWidth: 0 }}>
                    You’re signed in to <code style={{ fontFamily: 'var(--font-mono)', color: 'var(--tx-2)' }}>{status.base}</code>
                    {status.email ? <> as {status.email}</> : null}. The URL above is only used the next time you sign in.
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => { setBase(status.base); setUrlErr(''); setTestResult(null) }}
                  >
                    Use this server
                  </Button>
                </div>
              ) : status?.connected && status.email ? (
                <div style={{ ...S.rowDesc, marginTop: 8 }}>Signed in as {status.email}.</div>
              ) : null}

              <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!loaded || saving || urlInvalid || !urlDirty}
                  onClick={() => void saveUrl()}
                >
                  {saving ? 'Saving…' : savedPulse ? <>Saved <Icon name="check" size={10} strokeWidth={2} /></> : 'Save'}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!loaded || saving || base.trim() === ''}
                  onClick={() => void resetUrl()}
                >
                  Reset
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!loaded || testing || urlInvalid || base.trim() === ''}
                  onClick={() => void testConnection()}
                >
                  {testing ? 'Testing…' : 'Test connection'}
                </Button>
              </div>

              {testResult && (
                <div
                  role="status"
                  style={{
                    ...S.errText,
                    color: testResult.ok ? 'var(--st-running)' : 'var(--st-error-bright)'
                  }}
                >
                  {testResult.ok && <Icon name="check" size={11} strokeWidth={2} style={{ marginRight: 4, verticalAlign: '-1px' }} />}
                  {testResult.msg}
                </div>
              )}

              {urlInvalid && (
                <div role="alert" style={S.errText}>
                  That doesn’t look like an http(s) URL.
                </div>
              )}
              {urlErr && (
                <div role="alert" style={S.errText}>
                  {urlErr}
                </div>
              )}

              <div style={S.helpText}>
                Used the next time you sign in. If you are signed in now, nothing changes
                until you sign in again.
              </div>
            </div>
          </Section>

          {/* ── Remote & ephemeral agents (account preference) ─────────── */}
          <Section
            id="cloud-agents"
            innerRef={setRef('cloud-agents')}
            title="Remote & ephemeral agents"
            subtitle="Agents that run on a cloud computer instead of this one. Choose whether your account may start them."
          >
            <CloudAgentsSection active={visible} />
          </Section>

          {/* ── MCP servers ────────────────────────────────────────────── */}
          {/* Always reachable from Settings: view/add/remove/enable-disable custom
              MCP servers; the 4 built-ins (Memory, Playwright, Sequential Thinking,
              Computer Use) are shown as always-on and can't be removed or disabled. */}
          <Section
            id="mcp"
            innerRef={setRef('mcp')}
            title={
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                MCP servers
                <InfoTip label="MCP" showHeading width={270}>
                  Model Context Protocol — the standard that lets an agent talk to external
                  tools/servers (a shared office, a memory store, the filesystem). Each server
                  is an entry in the agent’s <code>.mcp.json</code>.
                </InfoTip>
              </span>
            }
            subtitle="Extra tools your agents can use, such as a browser or a memory. Every new agent starts with the servers listed here. To change the servers of one agent, open that agent and use Setup → MCP."
          >
            {/* Locked, always-on core built-ins — the CLI seeds + enables these 4 in
                every agent regardless of the editable list, so the UI reflects that
                truth: shown even when the seed list is empty, with no remove/disable. */}
            <div style={S.subHead}>
              <span style={S.subHeadTitle}>Built-in servers</span>
              <InfoTip label="Built-in servers" width={290}>
                Memory, Playwright, Sequential Thinking and Computer Use are always seeded and
                enabled in every agent. They can’t be disabled or removed.
              </InfoTip>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {CORE_BUILTIN_MCP.map((b) => (
                <div key={b.id} style={S.mcpCard}>
                  <div style={S.mcpCardHead}>
                    <span style={S.mcpName} title={b.id}>{b.label}</span>
                    <span style={S.transportBadge}>stdio</span>
                    <Pill variant="neutral" style={{ fontSize: 10 }}>Built-in · always on</Pill>
                    <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled
                        title="Built-in server — always added, can't be disabled"
                      >
                        Always on
                      </Button>
                    </div>
                  </div>
                  <code style={S.mcpDetail}>{b.detail}</code>
                </div>
              ))}
            </div>

            <div style={S.subHead}>
              <span style={S.subHeadTitle}>Additional default MCP servers</span>
              <InfoTip label="Default MCP servers" width={290}>
                These seed every NEW agent you create (single-agent Setup, Make-app teams, add-a-folder)
                <em> in addition to</em> the 4 built-ins above. Existing agents are unaffected — use the
                rail/Fleet <strong>Set MCP…</strong> action to apply them to agents you already have.
                Every write goes through the AutoDev CLI.
              </InfoTip>
              <div style={{ marginLeft: 'auto' }}>
                <McpCatalogPicker
                  buttonLabel="Add server"
                  hideBuiltins
                  exclude={new Set([...extraDefaultMcp.map((d) => d.name), ...CORE_BUILTIN_IDS])}
                  onPick={addDefaultMcp}
                />
              </div>
            </div>
            {extraDefaultMcp.length === 0 ? (
              <div style={S.emptyNote}>
                Every agent always gets the 4 built-in servers above. Add more with{' '}
                <strong>Add server</strong> to seed them into new agents too.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {extraDefaultMcp.map((m) => {
                  const enabled = m.server?.enabled !== false
                  const remote = typeof m.server?.url === 'string' && m.server.url
                  const detail = remote
                    ? m.server.url
                    : [m.server?.command, ...(m.server?.args ?? [])].filter(Boolean).join(' ')
                  return (
                    <div key={m.name} style={S.mcpCard}>
                      <div style={S.mcpCardHead}>
                        <span style={S.mcpName} title={m.name}>{m.label || m.name}</span>
                        <span style={S.transportBadge}>{remote ? 'remote' : 'stdio'}</span>
                        {m.kind && m.kind !== 'custom' && (
                          <Pill variant="neutral" style={{ fontSize: 10 }}>{m.kind}</Pill>
                        )}
                        <span style={{ fontSize: 10, fontFamily: 'var(--font-mono)', color: enabled ? 'var(--st-running)' : 'var(--tx-dim)' }}>
                          {enabled ? 'enabled' : 'disabled'}
                        </span>
                        <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                          <Button variant="ghost" size="sm" onClick={() => toggleDefaultMcp(m.name)}>
                            {enabled ? 'Disable' : 'Enable'}
                          </Button>
                          <Button variant="ghost" size="sm" onClick={() => removeDefaultMcp(m.name)}>
                            Remove
                          </Button>
                        </div>
                      </div>
                      {detail && <code style={S.mcpDetail}>{detail}</code>}
                    </div>
                  )
                })}
              </div>
            )}

            <div style={S.subHead}>
              <span style={S.subHeadTitle}>Check an agent</span>
              <InfoTip label="Connectivity check" width={270}>
                Pick a tracked agent to probe its configured MCP servers live — ready (green),
                failing (red) or disabled. This is the same check the agent’s Inspector → MCP runs.
              </InfoTip>
            </div>
            {agents.length === 0 ? (
              <div style={S.emptyNote}>
                No agents added yet. Add one on the Agents tab, then pick it here to run a live
                MCP connectivity check.
              </div>
            ) : (
              <>
                <div style={{ position: 'relative', maxWidth: 320 }}>
                  <select
                    className="sv2-select"
                    aria-label="Agent to check MCP connectivity for"
                    value={mcpSel}
                    onChange={(e) => void loadMcp(e.target.value)}
                    style={S.select}
                  >
                    <option value="">Select an agent…</option>
                    {agents.map((a) => (
                      <option key={a.path} value={a.path}>
                        {a.isLeader ? '★ ' : ''}{a.name || a.path}{a.isLeader ? ' (Leader)' : ''}
                      </option>
                    ))}
                  </select>
                  <span style={S.selectCaret}>
                    <Icon name="chevron" size={13} />
                  </span>
                </div>

                {mcpLoading && <div style={{ ...S.usageMuted, marginTop: 10 }}>Checking servers…</div>}

                {!mcpLoading && mcpData && (
                  <div style={{ marginTop: 10 }}>
                    {mcpData.error ? (
                      <div role="alert" style={S.errText}>
                        {mcpData.error}
                      </div>
                    ) : mcpData.servers.length === 0 ? (
                      <div style={S.usageMuted}>
                        No MCP servers configured for this agent.
                      </div>
                    ) : (
                      <>
                        {(() => {
                          const c = summarize(mcpData.servers)
                          return (
                            <div style={S.mcpSummary}>
                              <span style={{ color: 'var(--st-running)' }}>{c.ready} ready</span>
                              <span style={S.mcpSummaryDot}>·</span>
                              <span style={{ color: c.failing ? 'var(--st-error)' : 'var(--tx-4)' }}>
                                {c.failing} failing
                              </span>
                              <span style={S.mcpSummaryDot}>·</span>
                              <span style={{ color: 'var(--tx-dim)' }}>{c.disabled} disabled</span>
                            </div>
                          )
                        })()}
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 6 }}>
                          {mcpData.servers.map((s) => (
                            <ServerRow key={s.name} server={s} />
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </>
            )}
          </Section>

          {/* ── Storage & logs ─────────────────────────────────────────── */}
          <Section
            id="storage"
            innerRef={setRef('storage')}
            title="Storage & logs"
            subtitle="Where agent folders are created on this machine, plus the workspaces and logs the app keeps."
          >
            <WorkspaceFolderRow />
            {/* REAL tracked workspaces from listAgents() — each is a folder on disk
                you added. Replaces the former single fabricated root. */}
            <div style={{ padding: 'var(--pad-set-row) 0', borderBottom: '1px solid var(--bd-2)' }}>
              <div style={S.rowLabel}>Agent workspaces</div>
              <div style={S.rowDesc}>
                Every agent folder the app is tracking right now — office agents and the ones you added on the Agents tab.
              </div>
              {agents.length === 0 ? (
                <div style={{ ...S.usageMuted, marginTop: 8 }}>
                  None yet — they appear here once an office agent starts on this computer or you add one on the Agents tab.
                </div>
              ) : (
                <div style={S.pathList}>
                  {agents.map((a) => (
                    <div key={a.path} style={{ ...S.pathRow, cursor: 'default' }}>
                      <Icon name="folder" size={12} />
                      <TailPath path={a.path} style={{ fontSize: 11, flex: 1 }} />
                      <IconButton
                        label={`Open this folder in your file manager — ${a.path}`}
                        icon="external"
                        size={20}
                        iconSize={10}
                        onClick={() => void window.api.openPath(a.path)}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
            <LogsRow />
            <FreeSpaceRow />
          </Section>

          {/* ── About ──────────────────────────────────────────────────── */}
          <Section
            id="about"
            innerRef={setRef('about')}
            title="About"
            subtitle="AutoDev desktop."
            last
          >
            <SettingRow label="Application" desc="AutoDev desktop">
              <span style={{ ...S.mutedValue, fontFamily: 'var(--font-mono)' }}>autodev-app</span>
            </SettingRow>
            <SettingRow label="Version">
              <span style={{ ...S.mutedValue, fontFamily: 'var(--font-mono)' }}>
                {appVer ? `v${appVer}` : 'checking…'}
              </span>
            </SettingRow>
            <SettingRow label="Author">
              <span style={{ ...S.mutedValue, textAlign: 'right', overflowWrap: 'anywhere' }}>{AUTHOR}</span>
            </SettingRow>
            <SettingRow label="License">
              <span style={{ ...S.mutedValue, fontFamily: 'var(--font-mono)' }}>{LICENSE}</span>
            </SettingRow>
            <SettingRow
              label="AutoDev CLI"
              desc={cli?.found ? cli.path : 'The runner that drives agents (bundled autodev CLI)'}
            >
              <span style={S.mutedValue}>
                {cli == null ? 'checking…' : cli.found ? 'ready' : 'not installed'}
              </span>
            </SettingRow>
            <SettingRow label="Links" desc="Home, docs and downloads. They open in your browser." last wide>
              <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                {(
                  [
                    ['Homepage', LINKS.homepage],
                    ['Docs', LINKS.docs],
                    ['Download', LINKS.download]
                  ] as const
                ).map(([label, url]) => (
                  <button
                    key={label}
                    type="button"
                    className="sv2-link"
                    onClick={() => openLink(url)}
                    style={S.linkBtn}
                  >
                    {label}
                    <Icon name="external" size={10} />
                  </button>
                ))}
              </span>
            </SettingRow>
          </Section>
        </div>
      </div>
    </div>
  )
}

/* ── local subcomponents ─────────────────────────────────────────────────── */

function KeyUsageCard({ u }: { u: KeyUsage }): JSX.Element {
  const title = u.label || providerLabel(u.provider) || u.provider
  const errMsg =
    u.error === 'reauth_required'
      ? 'Sign-in expired — sign in to this account again to resume.'
      : u.error === 'rate_limited'
        ? 'Rate-limited by the provider — resumes when the window clears.'
        : u.error
  return (
    <div style={S.usageCard}>
      <div style={S.usageHead}>
        <span style={S.usageLabel}>{title}</span>
        <span style={S.usageProvider}>
          {u.provider}
          {u.kind ? ` · ${u.kind}` : ''}
        </span>
      </div>
      {errMsg ? (
        <div style={{ ...S.errText, marginTop: 6 }}>{errMsg}</div>
      ) : u.unlimited ? (
        <div style={{ ...S.usageMuted, marginTop: 6 }}>No spend cap on this key.</div>
      ) : u.limits.length === 0 ? (
        <div style={{ ...S.usageMuted, marginTop: 6 }}>No usage reported.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 9 }}>
          {u.limits.map((lim, i) => (
            <UsageBar key={`${lim.label}-${i}`} lim={lim} />
          ))}
        </div>
      )}
      {u.expiresAt && (
        <div style={S.usageExpiry}>
          Key expires {fmtWhen(u.expiresAt)}
          <span style={{ color: 'var(--tx-gutter)' }}> · {new Date(u.expiresAt).toLocaleDateString()}</span>
        </div>
      )}
    </div>
  )
}

function UsageBar({ lim }: { lim: KeyUsageLimit }): JSX.Element {
  const derived =
    typeof lim.used === 'number' && typeof lim.limit === 'number' && lim.limit > 0
      ? Math.round((lim.used / lim.limit) * 100)
      : null
  const raw = typeof lim.pct === 'number' ? lim.pct : derived
  const pct = raw == null ? null : Math.max(0, Math.min(100, raw))
  const color = sevColor(lim.severity, pct ?? undefined)
  const value =
    typeof lim.used === 'number' && typeof lim.limit === 'number'
      ? `$${lim.used.toFixed(2)} / $${lim.limit.toFixed(2)}`
      : pct != null
        ? `${pct}%`
        : '—'
  return (
    <div>
      <div style={S.barTop}>
        <span style={S.barLabel}>{lim.label}</span>
        <span style={S.barVal}>{value}</span>
      </div>
      {pct != null && (
        <div style={S.barTrack}>
          <div style={{ ...S.barFill, width: `${pct}%`, background: color }} />
        </div>
      )}
      {lim.resetAt && <div style={S.barReset}>resets {fmtWhen(lim.resetAt)}</div>}
    </div>
  )
}

function Section(props: {
  id: string
  innerRef: (el: HTMLElement | null) => void
  title: React.ReactNode
  subtitle: string
  tag?: string
  last?: boolean
  children: React.ReactNode
}): JSX.Element {
  return (
    <section
      id={props.id}
      ref={props.innerRef}
      style={{ scrollMarginTop: 12, marginBottom: props.last ? 0 : 34 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <h2 style={S.sectionTitle}>{props.title}</h2>
        {props.tag && (
          <Pill variant="neutral" style={{ fontSize: 10, letterSpacing: '.04em', textTransform: 'uppercase' }}>
            {props.tag}
          </Pill>
        )}
      </div>
      <p style={S.sectionSub}>{props.subtitle}</p>
      <div>{props.children}</div>
    </section>
  )
}

/** Storage & logs → Logs: where the app's diagnostic log lives + open it. Feedback
 *  (an error from the OS file manager) shows right at the button. */
function LogsRow(): JSX.Element {
  const [info, setInfo] = useState<{ dir: string; file: string | null } | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let alive = true
    void window.api.logsInfo().then((i) => { if (alive) setInfo(i) }).catch(() => { /* row still offers Open */ })
    return () => { alive = false }
  }, [])
  const open = async (): Promise<void> => {
    setErr('')
    setBusy(true)
    try {
      const r = await window.api.openLogsFolder()
      if ('error' in r) setErr(`Couldn’t open the folder — ${r.error}`)
    } catch (e) {
      setErr(`Couldn’t open the folder — ${String((e as Error)?.message ?? e)}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18, padding: 'var(--pad-set-row) 0' }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={S.rowLabel}>Logs</div>
        <div style={S.rowDesc}>
          The app’s diagnostic log (<code>main.log</code>). Attach it when you report a problem.
        </div>
        {info?.dir && (
          <div style={{ ...S.pathRow, cursor: 'default', marginTop: 8 }}>
            <Icon name="folder" size={12} />
            <TailPath path={info.dir} style={{ fontSize: 11, flex: 1 }} />
          </div>
        )}
      </div>
      <div style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, maxWidth: 240 }}>
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void open()}>
          {busy ? 'Opening…' : 'Open logs folder'}
        </Button>
        {err && <div role="alert" style={{ ...S.errText, marginTop: 0, textAlign: 'right' }}>{err}</div>}
      </div>
    </div>
  )
}

/** Storage → Free up space. Same row in both skins (tokens, not a second layout). */
function FreeSpaceRow(): JSX.Element {
  const [bytes, setBytes] = useState<number | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [label, setLabel] = useState<string | null>(null)
  const inFlight = useRef(false)
  useEffect(() => {
    let alive = true
    void window.api.tempSpace().then((r) => {
      if (!alive) return
      if ('error' in r) setErr(r.error)
      else setBytes(r.bytes)
    }).catch((e) => { if (alive) setErr(String((e as Error)?.message ?? e)) })
    return () => { alive = false }
  }, [])
  const clean = async (): Promise<void> => {
    // Set before the dialog: a double click must not open two confirms / run twice.
    if (inFlight.current) return
    inFlight.current = true
    try { await cleanOnce() } finally { inFlight.current = false }
  }
  const cleanOnce = async (): Promise<void> => {
    const ok = await window.api.confirmDialog(
      'Free up space?',
      'This removes AutoDev temporary files and update downloads older than 24 hours that nothing is using. Anything still in use is left alone.',
      true
    )
    if (!ok) return
    setErr('')
    setBusy(true)
    try {
      const r = await window.api.tempCleanup()
      if ('error' in r) { setErr(r.error); return }
      setLabel(r.label)
      if (r.cli === 'failed') setErr('The AutoDev command-line cleanup did not finish. Temporary files in this app were still removed.')
      const again = await window.api.tempSpace()
      if (!('error' in again)) setBytes(again.bytes)
    } catch (e) {
      setErr(String((e as Error)?.message ?? e))
    } finally {
      setBusy(false)
    }
  }
  const desc = bytes == null
    ? 'Checking how much space AutoDev’s temporary files and update downloads are using…'
    : bytes === 0
      ? 'No temporary files or update downloads right now. Cleanup removes anything older than 24 hours that nothing is using.'
      : `Temporary files and update downloads are using ${formatBytes(bytes)}. Cleanup removes anything older than 24 hours that nothing is using.`
  return (
    <div
      data-testid="free-up-space"
      style={{ display: 'flex', alignItems: 'flex-start', gap: 18, flexWrap: 'wrap', padding: 'var(--pad-set-row) 0', borderTop: '1px solid var(--bd-2)' }}
    >
      <div style={{ flex: '1 1 220px', minWidth: 0 }}>
        <div style={S.rowLabel}>Free up space</div>
        <div style={S.rowDesc}>{desc}</div>
      </div>
      <div style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, maxWidth: 280 }}>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy || (bytes == null && !err)}
          data-testid="free-up-space-clean"
          onClick={() => void clean()}
        >
          {busy ? 'Cleaning…' : (label ?? 'Clean up')}
        </Button>
        {err && <div role="alert" style={{ ...S.errText, marginTop: 0, textAlign: 'right' }}>{err}</div>}
      </div>
    </div>
  )
}

function SettingRow(props: {
  label: React.ReactNode
  desc?: string
  last?: boolean
  /** The control sets its own width (a row of buttons) instead of the 210px column. */
  wide?: boolean
  children: React.ReactNode
}): JSX.Element {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 18,
        padding: 'var(--pad-set-row) 0',
        borderBottom: props.last ? 'none' : '1px solid var(--bd-2)'
      }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={S.rowLabel}>{props.label}</div>
        {props.desc && <div style={S.rowDesc}>{props.desc}</div>}
      </div>
      <div style={{ width: props.wide ? 'auto' : 210, flexShrink: 0, display: 'flex', justifyContent: 'flex-end' }}>
        {props.children}
      </div>
    </div>
  )
}

/* ── Provider telemetry ──────────────────────────────────────────────────── */

type TelemetryFlags = Record<'claudeTelemetry' | 'opencodeTelemetry' | 'grokTraceUpload', boolean>

const TELEMETRY_ROWS: { key: keyof TelemetryFlags; label: string; desc: string }[] = [
  { key: 'claudeTelemetry', label: 'Claude Code error reports and feedback', desc: 'Remote Control works either way. Basic usage statistics stay on because Remote Control relies on them.' },
  { key: 'opencodeTelemetry', label: 'OpenCode session sharing', desc: 'When on, OpenCode can upload a session to a share link.' },
  { key: 'grokTraceUpload', label: 'Grok session traces', desc: 'When on, Grok uploads a copy of each session to xAI, including the whole conversation and your code.' }
]

/** What the agent tools may send beyond the model requests themselves. All off by
 *  default; stored in the CLI's ~/.autodev/config.json. `initial` null = still loading. */
function ProviderTelemetryRows({ initial }: { initial: TelemetryFlags | null }): JSX.Element {
  const [changed, setChanged] = useState<Partial<TelemetryFlags>>({})
  const [note, setNote] = useState<{ key: keyof TelemetryFlags; error?: string } | null>(null)
  useEffect(() => {
    if (!note || note.error) return
    const t = setTimeout(() => setNote(null), 1600)
    return () => clearTimeout(t)
  }, [note])
  const toggle = async (key: keyof TelemetryFlags, next: boolean): Promise<void> => {
    setChanged((c) => ({ ...c, [key]: next }))
    const r = await window.api.setSettings({ [key]: next }).catch((e) => ({ error: String((e as Error)?.message ?? e) }))
    if ('error' in r) { setChanged((c) => ({ ...c, [key]: !next })); setNote({ key, error: r.error }) }
    else setNote({ key })
  }
  return (
    <div role="group" aria-label="Provider telemetry" style={{ padding: 'var(--pad-set-row) 0', borderTop: '1px solid var(--bd-2)' }}>
      <div style={S.rowLabel}>Provider telemetry</div>
      <div style={S.rowDesc}>What the agent tools may send besides the conversation with the model. Off by default. Applies to agents and terminals started after the change.</div>
      {TELEMETRY_ROWS.map(({ key, label, desc }) => {
        const on = changed[key] ?? initial?.[key] ?? false
        return (
          <div key={key} style={{ display: 'flex', alignItems: 'flex-start', gap: 18, marginTop: 12 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ ...S.rowLabel, fontWeight: 500 }}>
                {label}
                {note?.key === key && !note.error && (
                  <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: 'var(--st-running)' }} role="status">
                    Saved <Icon name="check" size={9} strokeWidth={2} />
                  </span>
                )}
              </div>
              <div style={S.rowDesc}>{desc}</div>
              {note?.key === key && note.error && <div role="alert" style={S.errText}>{note.error}</div>}
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={on}
              aria-label={label}
              disabled={!initial}
              onClick={() => void toggle(key, !on)}
              style={{ flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 9, background: 'transparent', border: 'none', padding: 0, cursor: initial ? 'pointer' : 'default' }}
            >
              <span style={{ fontSize: 12, color: on ? 'var(--st-running)' : 'var(--tx-4)', fontWeight: 600 }}>{on ? 'On' : 'Off'}</span>
              <span aria-hidden style={{ position: 'relative', width: 34, height: 18, borderRadius: 'var(--r-pill)', background: on ? 'var(--accent)' : 'var(--bg-input)', border: `1px solid ${on ? 'var(--accent)' : 'var(--bd-1)'}`, transition: 'background var(--dur) var(--ease)' }}>
                <span style={{ position: 'absolute', top: 1, left: on ? 17 : 1, width: 14, height: 14, borderRadius: '50%', background: on ? 'var(--tx-onaccent)' : 'var(--tx-4)', transition: 'left var(--dur) var(--ease)' }} />
              </span>
            </button>
          </div>
        )
      })}
    </div>
  )
}

/* ── Workspace folder (where office agent workspaces are created) ─────────── */

type WsResult = {
  tone: 'ok' | 'partial' | 'error'
  title: string
  hint?: string
  failed?: Array<{ slug: string; error: string; hint?: string }>
  warnings?: string[]
  /** The effective root this result describes — a later change elsewhere clears it. */
  root?: string
}

/** Phase → plain-English progress line + an overall fraction (null = indeterminate). */
/** Phase → plain-English progress line, a per-office step ("Office 2 of 3") and an
 *  overall fraction (null = indeterminate). officeIndex is 1-based. */
function moveProgressText(p: WorkspaceMoveProgress | null): { text: string; step?: string; sub?: string; frac: number | null } {
  if (!p) return { text: 'Getting ready…', frac: null }
  const count = p.officeCount && p.officeCount > 0 ? p.officeCount : 0
  const idx = count && p.officeIndex ? Math.min(Math.max(p.officeIndex, 1), count) : 0
  const step = count > 1 && idx ? `Office ${idx} of ${count}` : undefined
  const name = p.office ? `‘${p.office}’` : 'the office'
  const part = p.bytesTotal && p.bytesTotal > 0
    ? Math.min(1, (p.bytesDone ?? 0) / p.bytesTotal)
    : p.filesTotal && p.filesTotal > 0
      ? Math.min(1, (p.filesDone ?? 0) / p.filesTotal)
      : null
  // Overall progress across offices: finished offices + this one's share.
  const overall = (within: number | null): number | null =>
    within == null ? (count && idx ? (idx - 1) / count : null) : count && idx ? ((idx - 1) + within) / count : within
  const amount = p.bytesTotal && p.bytesTotal > 0
    ? ` — ${formatBytes(p.bytesDone ?? 0)} of ${formatBytes(p.bytesTotal)}`
    : p.filesTotal && p.filesTotal > 0
      ? ` — ${formatCount(p.filesDone ?? 0)} of ${formatCount(p.filesTotal)} files`
      : ''
  // The office is named once, in the main line — never echo it via a message that
  // just repeats the line.
  const sub = p.message && p.message.trim() ? p.message.trim() : undefined
  switch (p.phase) {
    case 'stopping': return p.office
      ? { text: `Stopping agents in ${name}…`, step, sub, frac: overall(0) || null }
      : { text: sub || 'Stopping running agents…', frac: null }
    case 'scanning': return { text: `Measuring ${name}…`, step, sub, frac: overall(0) || null }
    case 'copying': return { text: `Copying ${name}${amount}`, step, sub, frac: overall(part) }
    case 'verifying': return { text: `Checking the copied files of ${name}${amount}`, step, sub, frac: overall(part ?? 1) }
    case 'fixing': return { text: 'Updating saved folder locations…', sub, frac: p.office ? overall(1) : null }
    case 'removing-source': return { text: `Removing the old copy of ${name}…`, step, sub, frac: overall(1) }
    case 'rolling-back': return { text: `Something went wrong — putting ${name} back where it was…`, step, sub, frac: null }
    case 'restarting': return p.office
      ? { text: `Restarting agents in ${name}…`, step, frac: 1 }
      // Global restart: main's own line ("Restarting 3 agents…"), no office/counter.
      : { text: sub || 'Restarting your agents…', frac: 1 }
    case 'done': return { text: 'Finishing up…', frac: 1 }
    case 'error': return { text: p.message || 'Something went wrong.', frac: null }
    default: return { text: p.message || 'Working…', step, frac: null }
  }
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

function summarizeSetRoot(r: WorkspaceSetRootResult, mode: 'move' | 'new-only', prevRoot: string): WsResult {
  const core = summarizeSetRootCore(r, mode, prevRoot)
  // Main's example paths are Windows-style; show a home-folder example elsewhere.
  const base: WsResult = {
    ...core,
    root: r.root,
    title: localizeHint(core.title),
    hint: localizeHint(core.hint),
    failed: core.failed?.map((f) => ({ ...f, error: localizeHint(f.error), hint: localizeHint(f.hint) }))
  }
  const warnings = (r.warnings ?? []).filter(Boolean).map((w) => localizeHint(w))
  if (!warnings.length) return base
  // `hint` mirrors the first warning on success (back-compat) — don't print it twice.
  const hint = base.tone !== 'error' && base.hint && warnings.includes(base.hint) ? undefined : base.hint
  return { ...base, hint, warnings, tone: base.tone === 'ok' ? 'partial' : base.tone }
}

function summarizeSetRootCore(r: WorkspaceSetRootResult, mode: 'move' | 'new-only', prevRoot: string): WsResult {
  const moved = r.moved.length
  const failedN = r.failed.length
  const where = r.root
  if (failedN > 0 && moved > 0) {
    return {
      tone: 'partial',
      title: `Moved ${moved} of ${moved + failedN} offices. New agents will be created in ${where}. The offices below stayed in the old folder and keep working there:`,
      failed: r.failed
    }
  }
  if (!r.ok || failedN > 0) {
    const unchanged = samePath(where, prevRoot)
    return {
      tone: 'error',
      title: (r.error || (failedN ? 'Couldn’t move the agent workspaces.' : 'Couldn’t change the workspace folder.')) +
        (unchanged ? ' Nothing was changed — your agents keep working in the old folder.' : ''),
      hint: r.hint,
      failed: r.failed
    }
  }
  const restarted = r.restarted > 0 ? ` Restarted ${plural(r.restarted, 'agent')}.` : ''
  if (mode === 'move' && moved > 0) {
    return { tone: 'ok', title: `Moved ${plural(moved, 'office')}. New agents will be created in ${where}.${restarted}`, hint: r.hint }
  }
  if (mode === 'new-only' && r.kept.length > 0) {
    return { tone: 'ok', title: `Done. New agents will be created in ${where}. Existing agents stay where they are.`, hint: r.hint }
  }
  return { tone: 'ok', title: `Done. New agents will be created in ${where}.${restarted}`, hint: r.hint }
}

/** Result line at the button: green / amber / red, with the per-office failures. */
function WsResultView({ r, onDismiss }: { r: WsResult; onDismiss: () => void }): JSX.Element {
  const color = r.tone === 'ok' ? 'var(--st-good-ink)' : r.tone === 'partial' ? 'var(--st-warn-ink)' : 'var(--st-error-bright)'
  const bg = r.tone === 'ok' ? 'var(--st-good-tint)' : r.tone === 'partial' ? 'var(--st-warn-tint)' : 'var(--st-error-wash)'
  return (
    <div role={r.tone === 'ok' ? 'status' : 'alert'} style={{ marginTop: 10, padding: '9px 11px', borderRadius: 7, background: bg, border: `1px solid ${color}`, fontSize: 12, lineHeight: 1.5, color: 'var(--tx-1)' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 7 }}>
        <span style={{ color, flex: 'none', marginTop: 2 }}><Icon name={r.tone === 'ok' ? 'check' : 'warn'} size={12} /></span>
        <div style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
          {r.title}
          {r.hint && <div style={{ color: 'var(--tx-3)', marginTop: 3 }}>{r.hint}</div>}
          {r.warnings && r.warnings.length > 0 && (
            <div style={{ marginTop: 5 }}>
              <div style={{ fontWeight: 600, color: 'var(--st-warn-ink)' }}>Worth a look:</div>
              <ul style={{ margin: '2px 0 0', paddingLeft: 16 }}>
                {r.warnings.map((w, i) => <li key={i} style={{ marginTop: 2 }}>{w}</li>)}
              </ul>
            </div>
          )}
          {r.failed && r.failed.length > 0 && (
            <ul style={{ margin: '5px 0 0', paddingLeft: 16 }}>
              {r.failed.map((f) => (
                <li key={f.slug} style={{ marginTop: 2 }}>
                  <strong style={{ fontWeight: 700 }}>{f.slug}</strong> — {f.error}
                  {f.hint && <span style={{ color: 'var(--tx-3)' }}> {f.hint}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
        <button type="button" onClick={onDismiss} aria-label="Dismiss" title="Dismiss" style={{ flex: 'none', padding: 2, background: 'transparent', border: 'none', color: 'var(--tx-4)', cursor: 'pointer', display: 'flex' }}>
          <Icon name="close" size={10} />
        </button>
      </div>
    </div>
  )
}

/** Free-space line + thin drive-fill bar, tinted amber/red when the drive is low. */
function DriveSpace({ space }: { space: DiskSpace | null | undefined }): JSX.Element {
  const level = spaceLevel(space)
  if (level === 'unknown' || !space) {
    return <div style={{ ...S.usageMuted, marginTop: 6 }}>Free space on this drive is unknown.</div>
  }
  const usedPct = space.total > 0 ? Math.min(100, Math.max(0, ((space.total - space.free) / space.total) * 100)) : 0
  // Same thresholds as the text, plus a nearly-full drive by percentage.
  const barLevel = level === 'critical' || usedPct >= 97 ? 'critical' : level === 'low' || usedPct >= 90 ? 'low' : 'ok'
  const tint = barLevel === 'critical' ? 'var(--st-error)' : barLevel === 'low' ? 'var(--st-warn-ink)' : 'var(--accent)'
  const warn = spaceWarning(space)
  return (
    <div style={{ marginTop: 7 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 11, color: spaceColor(level), fontWeight: level === 'ok' ? 500 : 700, whiteSpace: 'nowrap' }}>
          {formatSpace(space)}
        </span>
        {space.total > 0 && (
          <span
            role="img"
            aria-label={`${Math.round(usedPct)}% of this drive is used`}
            title={`${Math.round(usedPct)}% used`}
            style={{ flex: 1, maxWidth: 180, height: 6, borderRadius: 3, background: 'var(--st-track)', boxShadow: 'inset 0 0 0 1px var(--bd-1)', overflow: 'hidden' }}
          >
            <span style={{ display: 'block', height: '100%', width: `${Math.max(usedPct, usedPct > 0 ? 2 : 0)}%`, background: tint, opacity: barLevel === 'ok' ? 0.7 : 1, borderRadius: 3 }} />
          </span>
        )}
      </div>
      {warn && (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 5, marginTop: 4, fontSize: 11, color: spaceColor(level), lineHeight: 1.45 }}>
          <Icon name="warn" size={11} style={{ marginTop: 2 }} /> <span>{warn}</span>
        </div>
      )}
    </div>
  )
}

/** One choice in the move/new-only radio pair. */
function WsChoice(props: {
  checked: boolean
  disabled: boolean
  onSelect: () => void
  title: string
  badge?: string
  children: React.ReactNode
}): JSX.Element {
  return (
    <label
      style={{
        display: 'flex', alignItems: 'flex-start', gap: 9, padding: '9px 11px', borderRadius: 7,
        border: `1px solid ${props.checked ? 'var(--bd-accent)' : 'var(--bd-1)'}`,
        background: props.checked ? 'var(--bg-accent-soft)' : 'transparent',
        cursor: props.disabled ? 'default' : 'pointer'
      }}
    >
      <input type="radio" name="ws-mode" checked={props.checked} disabled={props.disabled} onChange={props.onSelect} style={{ marginTop: 2, accentColor: 'var(--accent)', flex: 'none' }} />
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', fontSize: 12, fontWeight: 600, color: 'var(--tx-1)' }}>
          {props.title}
          {props.badge && <Pill variant="green" style={{ fontSize: 10 }}>{props.badge}</Pill>}
        </span>
        <span style={{ display: 'block', ...S.rowDesc }}>{props.children}</span>
      </span>
    </label>
  )
}

/**
 * Settings → Storage → "Workspace folder". Shows where office agent folders are
 * created (+ free space on that drive) and lets the user pick another folder — e.g.
 * D:\AutoDev when C: is full — optionally MOVING existing agent workspaces there
 * (copy → check → only then delete from the old drive; running agents are stopped
 * and restarted for them). Every step reports at the button.
 */
function WorkspaceFolderRow(): JSX.Element {
  const [info, setInfo] = useState<WorkspaceRootInfo | null>(null)
  const [infoErr, setInfoErr] = useState('')
  const [checking, setChecking] = useState<'pick' | 'reset' | 'legacy' | null>(null)
  const [pickMsg, setPickMsg] = useState<{ tone: 'error' | 'info'; text: string; hint?: string } | null>(null)
  const [cand, setCand] = useState<{ check: WorkspaceRootCheckOk; reset: boolean } | null>(null)
  const [mode, setMode] = useState<'move' | 'new-only'>('move')
  const [applying, setApplying] = useState(false)
  const [progress, setProgress] = useState<WorkspaceMoveProgress | null>(null)
  const [result, setResult] = useState<WsResult | null>(null)
  const [flash, setFlash] = useState(false)
  const rowRef = useRef<HTMLDivElement | null>(null)
  const applyingRef = useRef(false)

  const load = useCallback(async () => {
    try {
      const i = await window.api.workspaceRootInfo()
      setInfo(i)
      setInfoErr('')
    } catch (e) {
      setInfoErr(String((e as Error)?.message ?? e) || 'Couldn’t read the workspace folder.')
    }
  }, [])

  // Re-read whenever the row is shown again (Settings is a keep-alive layer, and
  // free space / the folder may have changed since) — never mid-move.
  useEffect(() => {
    void load()
    const el = rowRef.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    let wasVisible = true
    const obs = new IntersectionObserver((entries) => {
      const vis = entries.some((e) => e.isIntersecting)
      if (vis && !wasVisible && !applyingRef.current) {
        void load()
        // Coming back to the section: an old success note is no longer news.
        setResult((r) => (r && r.tone === 'ok' ? null : r))
      }
      wasVisible = vis
    })
    obs.observe(el)
    return () => obs.disconnect()
  }, [load])

  // "Change in Settings" from the Office / Make-app screens lands here.
  useEffect(() => {
    const go = (t?: string): void => {
      if (t && t !== 'workspace-folder') return
      takeSettingsFocus('workspace-folder')
      window.setTimeout(() => {
        rowRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        setFlash(true)
        window.setTimeout(() => setFlash(false), 1800)
      }, 90)
    }
    if (takeSettingsFocus('workspace-folder')) go()
    return onSettingsFocus(go)
  }, [])

  useEffect(() => window.api.onWorkspaceMoveProgress((p) => {
    if (!applyingRef.current) return
    // Carry the current office forward when an event omits it, so the line never
    // falls back to a generic "Stopping…" mid-move; a new office index resets it.
    setProgress((prev) => {
      // Only per-office phases inherit; global ones (stop-all, fix paths, restart,
      // done) never borrow an office name or counter.
      const perOffice = p.phase === 'scanning' || p.phase === 'copying' || p.phase === 'verifying' ||
        p.phase === 'removing-source' || p.phase === 'rolling-back'
      if (!prev || !perOffice || p.office || p.officeIndex != null) return p
      return { ...p, office: prev.office, officeIndex: prev.officeIndex, officeCount: p.officeCount ?? prev.officeCount }
    })
  }), [])
  // A root change from anywhere refreshes the row; a result banner about a DIFFERENT
  // root is now stale ("Moved … to X" after something else switched to Y) — drop it.
  useEffect(() => window.api.onWorkspaceRootChanged((i) => {
    setInfo(i)
    setInfoErr('')
    if (applyingRef.current) return
    setResult((r) => (r && r.root && !samePath(r.root, i.root) ? null : r))
  }), [])

  const begin = useCallback(async (path: string, kind: 'pick' | 'reset' | 'legacy') => {
    setPickMsg(null)
    setResult(null)
    setCand(null)
    setChecking(kind)
    try {
      const c = await window.api.workspaceCheckRoot(path)
      if (!c.ok) { setPickMsg({ tone: 'error', text: localizeHint(c.error), hint: localizeHint(c.hint) }); return }
      if (c.sameAsCurrent && c.movable.length === 0 && kind !== 'reset') {
        setPickMsg({ tone: 'info', text: kind === 'legacy' ? 'Nothing left to move — every office is already in the current folder.' : 'That’s already your workspace folder — nothing to change.' })
        return
      }
      setMode(c.movable.length > 0 ? 'move' : 'new-only')
      setCand({ check: c, reset: kind === 'reset' })
    } catch (e) {
      setPickMsg({ tone: 'error', text: String((e as Error)?.message ?? e) || 'Couldn’t check that folder.' })
    } finally {
      setChecking(null)
    }
  }, [])

  const onChange = useCallback(async () => {
    setPickMsg(null)
    const p = await window.api.workspacePickRoot()
    if (!p) return // picker cancelled — nothing to say
    await begin(p, 'pick')
  }, [begin])

  const apply = useCallback(async () => {
    if (!cand || applyingRef.current) return
    const m: 'move' | 'new-only' = cand.check.movable.length > 0 ? mode : 'new-only'
    const prevRoot = info?.root ?? ''
    applyingRef.current = true
    setApplying(true)
    setProgress(null)
    setResult(null)
    try {
      const r = await window.api.workspaceSetRoot(cand.reset ? null : cand.check.path, m)
      // Re-point open log panes / selections at the moved folders (the IPC event
      // does the same; applying twice is harmless).
      applyPathRemap(r.remapped)
      const s = summarizeSetRoot(r, m, prevRoot)
      setResult(s)
      // Close the confirm panel unless nothing happened at all (then keep it so the
      // user can retry, pick the other option, or cancel — the error sits right there).
      if (s.tone !== 'error') setCand(null)
    } catch (e) {
      setResult({ tone: 'error', title: `Couldn’t change the workspace folder: ${String((e as Error)?.message ?? e)}` })
    } finally {
      applyingRef.current = false
      setApplying(false)
      setProgress(null)
      void load()
    }
  }, [cand, mode, info, load])

  const busy = applying || checking != null
  const officesIn = (root: string): number => info?.offices.filter((o) => samePath(o.root, root)).length ?? 0

  // ── confirm-panel copy ──
  const c = cand?.check
  const movable = c?.movable ?? []
  const consolidate = !!c && c.sameAsCurrent && !cand?.reset // pulling legacy offices into the current folder
  const showChoice = movable.length > 0 && !consolidate
  const effMode: 'move' | 'new-only' = movable.length > 0 ? (consolidate ? 'move' : mode) : 'new-only'
  const running = c?.running ?? []
  // Going back to the built-in default (via Reset, or by picking that folder).
  const toDefault = !!c && (!!cand?.reset || (!!info && samePath(c.path, info.defaultRoot)))
  // Room for a move on the new drive: false = definitely not enough (block the move,
  // new-agents-only still works), null = couldn't tell (warn), true = fine.
  const noRoom = effMode === 'move' && movable.length > 0 && c?.enoughSpace === false
  const roomUnknown = effMode === 'move' && movable.length > 0 && c?.enoughSpace == null
  const primaryLabel = !c
    ? ''
    : effMode === 'move'
      ? consolidate
        ? `Move ${plural(movable.length, 'office')} here`
        : `Move ${plural(movable.length, 'office')} & ${cand?.reset ? 'reset' : 'switch'}`
      : cand?.reset
        ? (movable.length > 0 ? 'Reset for new agents' : 'Reset to default')
        : (movable.length > 0 ? 'Use for new agents' : 'Use this folder')
  const prog = moveProgressText(progress)
  const resultInPanel = !!cand && !!result

  return (
    <div
      ref={rowRef}
      style={{
        padding: 'var(--pad-set-row) 0', borderBottom: '1px solid var(--bd-2)',
        // brief highlight when another screen sent the user here
        boxShadow: flash ? '0 0 0 2px var(--accent)' : 'none', borderRadius: flash ? 6 : 0,
        transition: 'box-shadow .3s var(--ease)'
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={S.rowLabel}>Workspace folder</span>
        {info?.isDefault && <Pill variant="neutral" style={{ fontSize: 10 }}>Default</Pill>}
        {info && !info.isDefault && <Pill variant="accent" style={{ fontSize: 10 }}>Custom</Pill>}
      </div>
      <div style={S.rowDesc}>
        Where your office agents’ folders are created — their code, packages and files.
        Each office gets its own folder inside. If this drive is filling up, pick an empty folder
        (or create a new one) on a roomier drive.
      </div>

      {/* current folder + free space */}
      <div style={{ marginTop: 10, padding: '10px 12px', background: 'var(--bg-panel)', border: '1px solid var(--bd-nav)', borderRadius: 8 }}>
        {infoErr ? (
          <div style={S.errText}>{infoErr}</div>
        ) : !info ? (
          <div style={S.usageMuted}>Checking…</div>
        ) : (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
              <Icon name="folder" size={13} color="var(--tx-dim)" />
              <TailPath path={info.root} style={{ fontSize: 12, color: 'var(--tx-1)', flex: 1 }} />
              <button type="button" className="sv2-link" onClick={() => void window.api.openPath(info.root)} title={`Open ${info.root}`} style={{ ...S.linkBtn, padding: '2px 7px', flex: 'none' }}>
                Open <Icon name="external" size={9} />
              </button>
            </div>
            <DriveSpace space={info.space} />
          </>
        )}
      </div>

      {/* actions — feedback lands right here */}
      {!cand && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 10, flexWrap: 'wrap' }}>
            <Button size="sm" variant="secondary" onClick={() => void onChange()} disabled={busy || !info}>
              {checking === 'pick' ? 'Checking folder…' : <><Icon name="folder" size={11} /> Change folder…</>}
            </Button>
            {info && !info.isDefault && (
              <button
                type="button"
                onClick={() => void begin(info.defaultRoot, 'reset')}
                disabled={busy}
                title={`Go back to ${info.defaultRoot}`}
                style={{ padding: 0, background: 'transparent', border: 'none', color: 'var(--accent)', fontSize: 12, fontWeight: 600, cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.5 : 1 }}
              >
                {checking === 'reset' ? 'Checking…' : 'Reset to default'}
              </button>
            )}
          </div>
          {!pickMsg && !result && (
            <div style={{ ...S.usageMuted, marginTop: 6 }}>Pick an empty folder (or create a new one), ideally on a drive with plenty of free space.</div>
          )}
          {pickMsg && (
            <div role={pickMsg.tone === 'error' ? 'alert' : 'status'} style={{ marginTop: 8, fontSize: 12, lineHeight: 1.5, color: pickMsg.tone === 'error' ? 'var(--st-error-bright)' : 'var(--tx-3)' }}>
              {pickMsg.tone === 'error' && <Icon name="warn" size={11} style={{ verticalAlign: '-1px', marginRight: 5 }} />}
              {pickMsg.text}
              {pickMsg.hint && <div style={{ color: 'var(--tx-3)', marginTop: 2 }}>{pickMsg.hint}</div>}
            </div>
          )}
          {result && !resultInPanel && <WsResultView r={result} onDismiss={() => setResult(null)} />}
        </>
      )}

      {/* confirm panel — the new folder, its free space, and what happens to existing agents */}
      {cand && c && (
        <div style={{ marginTop: 12, padding: '13px 14px', background: 'var(--bg-panel)', border: '1px solid var(--bd-accent)', borderRadius: 9 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--tx-hi)' }}>
            {consolidate ? 'Bring older offices into this folder' : toDefault ? 'Go back to the default folder' : 'Switch to this folder'}
          </div>
          <div style={{ marginTop: 9, display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
            <Icon name="folder" size={13} color="var(--accent)" />
            <TailPath path={c.path} style={{ fontSize: 12, color: 'var(--tx-1)', flex: '0 1 auto' }} />
            {c.willCreate && <Pill variant="neutral" style={{ fontSize: 10, flex: 'none' }}>will be created</Pill>}
          </div>
          <DriveSpace space={c.space} />

          {showChoice && (
            <div style={{ marginTop: 14 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--tx-2)', marginBottom: 7 }}>
                You have {plural(movable.length, 'office')} with agent folders elsewhere. What should happen to {movable.length === 1 ? 'it' : 'them'}?
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <WsChoice checked={mode === 'move'} disabled={applying} onSelect={() => setMode('move')} title={toDefault ? 'Move existing agent workspaces back to the default folder' : 'Move existing agent workspaces to the new folder'} badge="Recommended">
                  Frees up the old drive. Files are copied, checked, and only then removed from the old folder.
                </WsChoice>
                <WsChoice checked={mode === 'new-only'} disabled={applying} onSelect={() => setMode('new-only')} title={toDefault ? 'Only use the default folder for new agents' : 'Only use the new folder for new agents'}>
                  Existing agents stay where they are and keep working. Nothing is moved.
                </WsChoice>
              </div>
            </div>
          )}
          {consolidate && (
            <div style={{ ...S.rowDesc, marginTop: 10 }}>
              {plural(movable.length, 'office')} still {movable.length === 1 ? 'lives' : 'live'} in an older folder. Files are copied here, checked, and only then removed from the old folder.
            </div>
          )}
          {movable.length === 0 && (
            <div style={{ ...S.rowDesc, marginTop: 10 }}>
              No existing agent folders need moving — new agents will simply be created here.
            </div>
          )}

          {effMode === 'move' && movable.length > 0 && (
            <div style={{ marginTop: 10, fontSize: 11, color: 'var(--tx-3)', lineHeight: 1.5 }}>
              <div style={{ fontSize: 12, color: 'var(--tx-2)' }}>
                <strong style={{ fontWeight: 700 }}>{c.movableBytes != null ? `About ${formatBytes(c.movableBytes)} to move` : 'Size to move unknown'}</strong>
                {formatSpace(c.space) ? <span style={{ color: 'var(--tx-3)' }}> · {formatBytes(c.space?.free)} free there</span> : null}
              </div>
              <div style={{ marginTop: 3 }}>
                <span style={{ color: 'var(--tx-2)', fontWeight: 600 }}>Moving: </span>
                {movable.map((o) => (o.bytes != null ? `${o.slug} (about ${formatBytes(o.bytes)})` : o.slug)).join(', ')}
              </div>
              {noRoom && (
                <div role="alert" style={{ display: 'flex', alignItems: 'flex-start', gap: 5, marginTop: 6, padding: '7px 9px', borderRadius: 6, background: 'var(--st-error-wash)', border: '1px solid var(--st-error-bd)', color: 'var(--st-error-bright)', fontSize: 12 }}>
                  <Icon name="warn" size={11} style={{ marginTop: 2 }} />
                  <span>
                    Not enough free space on that drive to move {movable.length === 1 ? 'this office' : 'these offices'}.
                    {' '}Pick a folder on a bigger drive{showChoice ? `, or choose “Only use the ${toDefault ? 'default' : 'new'} folder for new agents”` : ''}.
                  </span>
                </div>
              )}
              {roomUnknown && (
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 5, marginTop: 6, color: 'var(--st-warn-ink)' }}>
                  <Icon name="warn" size={11} style={{ marginTop: 2 }} />
                  <span>Couldn’t measure everything in time — make sure the new drive has room before moving. If it runs out, nothing is lost: offices that don’t fit stay in the old folder.</span>
                </div>
              )}
              {running.length > 0 && (
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 5, marginTop: 5, color: 'var(--st-warn-ink)' }}>
                  <Icon name="restart" size={11} style={{ marginTop: 2 }} />
                  <span>
                    {running.length === 1 ? '1 running agent' : `${running.length} running agents`} will be stopped and restarted automatically
                    <span style={{ color: 'var(--tx-3)' }}> ({running.map((a) => a.name).join(', ')})</span>.
                  </span>
                </div>
              )}
            </div>
          )}

          {applying && (
            <div style={{ marginTop: 14 }} role="status" aria-live="polite">
              <div style={{ height: 6, borderRadius: 3, background: 'var(--st-track)', boxShadow: 'inset 0 0 0 1px var(--bd-1)', overflow: 'hidden', position: 'relative' }}>
                {prog.frac == null ? (
                  <span className="ad-indet" style={{ position: 'absolute', top: 0, bottom: 0, width: '30%', background: 'var(--accent)', borderRadius: 3 }} />
                ) : (
                  <span style={{ display: 'block', height: '100%', width: `${Math.max(2, prog.frac * 100)}%`, background: 'var(--accent)', borderRadius: 3, transition: 'width .3s var(--ease)' }} />
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginTop: 6 }}>
                <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: 'var(--tx-2)', overflowWrap: 'anywhere' }}>{prog.text}</span>
                {prog.step && <span style={{ flex: 'none', fontSize: 11, fontWeight: 600, color: 'var(--tx-4)', fontFeatureSettings: 'var(--fvn-tabular)' }}>{prog.step}</span>}
              </div>
              {prog.sub && <div style={{ marginTop: 2, fontSize: 11, color: 'var(--tx-5)', overflowWrap: 'anywhere' }}>{prog.sub}</div>}
            </div>
          )}

          {resultInPanel && result && <WsResultView r={result} onDismiss={() => setResult(null)} />}

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
            {applying ? (
              // Busy, not "disabled": a readable label + spinner from the very first
              // frame, inert (aria-disabled, no click) — and no Cancel while files move.
              <Button size="sm" variant="secondary" aria-disabled aria-busy onClick={() => undefined} style={{ cursor: 'progress', color: 'var(--tx-1)' }}>
                <Icon name="spinner" size={11} className="ad-spin" />
                {effMode === 'move' ? 'Moving… keep the app open' : 'Switching…'}
              </Button>
            ) : (
              <>
                <Button size="sm" variant="primary" onClick={() => void apply()} disabled={noRoom} title={noRoom ? 'Not enough free space on that drive for a move' : undefined}>
                  {primaryLabel}
                </Button>
                <Button size="sm" variant="secondary" onClick={() => { setCand(null); setResult(null) }}>
                  Cancel
                </Button>
              </>
            )}
          </div>
        </div>
      )}

      {/* older roots still holding offices ("only new agents" was chosen before) */}
      {info && info.legacyRoots.length > 0 && !cand && (
        <div style={{ marginTop: 12, fontSize: 11, color: 'var(--tx-3)', lineHeight: 1.5 }}>
          <div style={{ fontWeight: 600, color: 'var(--tx-2)' }}>Older folders still in use:</div>
          {info.legacyRoots.map((r) => {
            const n = officesIn(r)
            return (
              <div key={r} style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, marginTop: 3 }}>
                <Icon name="folder" size={11} color="var(--tx-dim)" />
                <TailPath path={r} style={{ fontSize: 11, flex: '0 1 auto' }} />
                {n > 0 && <span style={{ flex: 'none', color: 'var(--tx-5)' }}>· {plural(n, 'office')}</span>}
              </div>
            )
          })}
          <div style={{ color: 'var(--tx-5)', marginTop: 4 }}>
            Some existing agents still live here and keep working as before.{' '}
            <button
              type="button"
              disabled={busy}
              onClick={() => void begin(info.root, 'legacy')}
              style={{ padding: 0, background: 'transparent', border: 'none', color: 'var(--accent)', fontSize: 11, fontWeight: 600, cursor: busy ? 'default' : 'pointer' }}
            >
              {checking === 'legacy' ? 'Checking…' : 'Move them into the current folder…'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/* ── styles (tokens only) ────────────────────────────────────────────────── */

const S: Record<string, React.CSSProperties> = {
  root: {
    display: 'flex',
    flex: 1,
    minHeight: 0,
    background: 'var(--bg-0)',
    fontFamily: 'var(--font-sans)'
  },
  nav: {
    width: 208,
    flexShrink: 0,
    borderRight: '1px solid var(--bd-nav)',
    padding: 'calc(var(--pad-page-y) - 6px) 10px',
    display: 'flex',
    flexDirection: 'column',
    background: 'var(--bg-0)'
  },
  navLabel: {
    fontSize: 10,
    fontWeight: 700,
    letterSpacing: '.11em',
    color: 'var(--tx-4)',
    padding: '0 8px',
    marginBottom: 10
  },
  navItem: {
    textAlign: 'left',
    border: 'none',
    borderRadius: 6,
    padding: '6px 12px',
    fontSize: 12,
    fontFamily: 'inherit',
    cursor: 'pointer',
    background: 'transparent'
  },
  navFooter: {
    marginTop: 'auto',
    paddingTop: 14,
    // Readable, not a watermark: this is where the user looks for "which version am I on".
    fontFamily: 'var(--font-sans)',
    fontSize: 11,
    lineHeight: 1.6,
    color: 'var(--tx-dim)',
    padding: '14px 8px 0'
  },
  updateBtn: {
    marginTop: 8,
    padding: '6px 8px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    fontFamily: 'var(--font-sans)',
    fontSize: 12,
    fontWeight: 600,
    color: 'var(--tx-2)',
    background: 'var(--bg-input)',
    border: '1px solid var(--bd-field)',
    borderRadius: 'var(--r-button)',
    width: '100%',
    textAlign: 'center'
  },
  content: {
    flex: 1,
    minWidth: 0,
    overflow: 'auto',
    padding: 'var(--pad-page-y) var(--pad-page-x)'
  },
  inner: { maxWidth: 660 },
  sectionTitle: {
    margin: 0,
    fontSize: 18,
    fontWeight: 700,
    letterSpacing: '-.01em',
    color: 'var(--tx-hi)'
  },
  sectionSub: {
    margin: '4px 0 8px',
    fontSize: 12,
    color: 'var(--tx-5)',
    lineHeight: 1.5
  },
  rowLabel: { fontSize: 13, fontWeight: 600, color: 'var(--tx-1)' },
  rowDesc: { fontSize: 11, color: 'var(--tx-5)', marginTop: 3, lineHeight: 1.45 },
  input: {
    width: '100%',
    boxSizing: 'border-box',
    padding: '7px 10px',
    background: 'var(--bg-input)',
    border: '1px solid var(--bd-1)',
    borderRadius: 6,
    color: 'var(--tx-1)',
    fontSize: 12,
    outline: 'none'
  },
  select: {
    width: '100%',
    boxSizing: 'border-box',
    padding: '7px 30px 7px 10px',
    background: 'var(--bg-input)',
    border: '1px solid var(--bd-1)',
    borderRadius: 6,
    color: 'var(--tx-1)',
    fontSize: 12,
    fontFamily: 'var(--font-sans)',
    appearance: 'none',
    WebkitAppearance: 'none',
    cursor: 'pointer',
    outline: 'none'
  },
  selectCaret: {
    position: 'absolute',
    right: 9,
    top: '50%',
    transform: 'translateY(-50%)',
    pointerEvents: 'none',
    color: 'var(--tx-4)',
    display: 'flex'
  },
  card: {
    background: 'var(--bg-panel)',
    border: '1px solid var(--bd-nav)',
    borderRadius: 9,
    padding: 'var(--pad-card) var(--pad-card)'
  },
  cardHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14
  },
  cardTitle: { fontSize: 13, fontWeight: 700, color: 'var(--tx-hi)' },
  connMeta: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    fontFamily: 'var(--font-mono)',
    fontSize: 11,
    letterSpacing: '.02em'
  },
  fieldLabel: {
    display: 'block',
    fontSize: 10,
    fontWeight: 700,
    letterSpacing: '.11em',
    color: 'var(--tx-4)',
    marginBottom: 6
  },
  helpText: {
    fontSize: 11,
    color: 'var(--tx-5)',
    lineHeight: 1.5,
    marginTop: 12,
    borderTop: '1px solid var(--bd-2)',
    paddingTop: 10
  },
  errText: { color: 'var(--st-error-bright)', fontSize: 11, marginTop: 8 },
  mutedValue: { fontSize: 12, color: 'var(--tx-4)' },
  authCmd: {
    fontFamily: 'var(--font-mono)',
    fontSize: 11,
    color: 'var(--tx-3)',
    background: 'var(--bg-input)',
    border: '1px solid var(--bd-field)',
    borderRadius: 'var(--r-chip)',
    padding: '2px 7px',
    whiteSpace: 'nowrap'
  },
  emptyNote: {
    fontSize: 12,
    color: 'var(--tx-4)',
    lineHeight: 1.55,
    padding: '14px 16px',
    background: 'var(--bg-panel)',
    border: '1px solid var(--bd-nav)',
    borderRadius: 8
  },
  // provider grouping
  providerGroup: { marginBottom: 6 },
  providerGroupHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    padding: '12px 0 4px'
  },
  providerVendor: {
    fontSize: 11,
    fontWeight: 700,
    letterSpacing: '.06em',
    textTransform: 'uppercase',
    color: 'var(--tx-4)'
  },
  // subsection heads (Key usage, Default servers, Check an agent)
  subHead: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    margin: '20px 0 10px'
  },
  subHeadTitle: {
    fontSize: 11,
    fontWeight: 700,
    letterSpacing: '.08em',
    textTransform: 'uppercase',
    color: 'var(--tx-3)'
  },
  // key-usage cards
  usageCard: {
    background: 'var(--bg-panel)',
    border: '1px solid var(--bd-nav)',
    borderRadius: 9,
    padding: '12px 14px'
  },
  usageHead: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 10
  },
  usageLabel: { fontSize: 12, fontWeight: 700, color: 'var(--tx-hi)' },
  usageProvider: {
    fontFamily: 'var(--font-mono)',
    fontSize: 10,
    color: 'var(--tx-4)'
  },
  usageMuted: { fontSize: 11, color: 'var(--tx-5)' },
  usageExpiry: {
    marginTop: 10,
    fontSize: 10,
    fontFamily: 'var(--font-mono)',
    color: 'var(--tx-4)'
  },
  barTop: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 10,
    marginBottom: 4
  },
  barLabel: { fontSize: 11, color: 'var(--tx-2)' },
  barVal: { fontFamily: 'var(--font-mono)', fontSize: 10, color: 'var(--tx-3)' },
  barTrack: {
    height: 5,
    borderRadius: 3,
    background: 'var(--st-track-bg)',
    overflow: 'hidden'
  },
  barFill: { height: '100%', borderRadius: 3, transition: 'width .3s var(--ease)' },
  barReset: {
    marginTop: 3,
    fontSize: 10,
    fontFamily: 'var(--font-mono)',
    color: 'var(--tx-gutter)'
  },
  // default MCP cards
  mcpCard: {
    background: 'var(--bg-panel)',
    border: '1px solid var(--bd-nav)',
    borderRadius: 8,
    padding: '10px 12px'
  },
  mcpCardHead: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 5 },
  mcpName: { fontSize: 12, fontWeight: 700, color: 'var(--tx-1)' },
  transportBadge: {
    fontFamily: 'var(--font-mono)',
    fontSize: 10,
    letterSpacing: '.04em',
    color: 'var(--tx-4)',
    background: 'var(--bg-chip-idle)',
    border: '1px solid var(--bd-1)',
    borderRadius: 'var(--r-chip)',
    padding: '1px 5px'
  },
  mcpDetail: {
    display: 'block',
    fontFamily: 'var(--font-mono)',
    fontSize: 11,
    color: 'var(--tx-dim)',
    wordBreak: 'break-all'
  },
  mcpHint: { fontSize: 11, color: 'var(--tx-5)', lineHeight: 1.45, marginTop: 4 },
  mcpSummary: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    fontFamily: 'var(--font-mono)',
    fontSize: 11,
    letterSpacing: '.04em'
  },
  mcpSummaryDot: { color: 'var(--tx-gutter)' },
  // storage — real workspace paths
  pathList: { display: 'flex', flexDirection: 'column', gap: 2, marginTop: 8 },
  pathRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 7,
    width: '100%',
    textAlign: 'left',
    background: 'transparent',
    border: 'none',
    borderRadius: 5,
    padding: '4px 6px',
    cursor: 'pointer',
    color: 'var(--tx-3)'
  },
  pathText: {
    fontFamily: 'var(--font-mono)',
    fontSize: 11,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap'
  },
  // about links
  linkBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    background: 'var(--bg-input)',
    border: '1px solid var(--bd-1)',
    borderRadius: 'var(--r-button)',
    color: 'var(--tx-2)',
    fontFamily: 'var(--font-sans)',
    fontSize: 11,
    fontWeight: 600,
    padding: '4px 9px',
    cursor: 'pointer'
  }
}

const CSS = `
.sv2-nav-item:hover { color: var(--tx-2) !important; }
.sv2-input:focus { border-color: var(--accent) !important; }
.sv2-select:focus { border-color: var(--accent) !important; }
.sv2-input::placeholder { color: var(--tx-faint); }
.sv2-select option { background: var(--bg-elev); color: var(--tx-1); }
.sv2-path:hover { background: var(--bg-selected) !important; color: var(--tx-1) !important; }
.sv2-link:hover { border-color: var(--accent) !important; color: var(--tx-1) !important; }
`
