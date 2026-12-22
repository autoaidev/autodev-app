/**
 * Non-secret, plaintext app preferences persisted in `<userData>/app-settings.json`.
 *
 * Deliberately SEPARATE from `pixel-office.json` (the encrypted credential blob):
 *  - The office base URL is a preference, not a secret, and must be readable
 *    BEFORE any login (the login forms use it as their default) and even when the
 *    credential blob fails to decrypt.
 *  - `PixelOfficeClient.logout()` deletes `pixel-office.json` outright; keeping the
 *    base there would mean "log out → silently reset your configured server".
 *    A standalone file survives logout and account switches.
 *
 * Shape is intentionally extensible. Two preferences are stored today:
 *  - `officeBaseUrl` — the Pixel Office server URL (see above).
 *  - `defaultModels` — a per-vendor default model id (`{ claude: 'claude-opus-4-8',
 *    grok: 'grok-4', … }`) the new-agent flows pre-select so a fleet inherits a
 *    house model without editing each agent. Empty/absent for a vendor = the
 *    provider's own default (today's behavior). It is a UI seed only — the app
 *    writes the resolved model per workspace at create time; nothing here changes
 *    the CLI or an existing agent.
 * A tiny in-memory cache is busted on every write.
 */
import { app } from 'electron'
import { join } from 'path'
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'fs'
import { isSecureBaseUrl } from './officeSanitize'
import { DEFAULT_OFFICE_BASE } from './pixelOffice'
import { mirrorCliRunnerDefaults } from './runnerDefaults'
import { getGrokTraceUpload, getConfigFlag, setConfigFlag } from './grokTrace'
import { configureWorkspaceRoots, mirrorCliWorkspaceRoots, DEFAULT_WORKSPACE_ROOT, samePath, getCustomWorkspaceRoot, getLegacyWorkspaceRoots as resolvedLegacyRoots, listOfficesIn } from './workspaceRoot'

type ThemePref = 'system' | 'dark' | 'light'
type SkinPref = 'classic' | 'modern'

/**
 * A default MCP server that SEEDS new agents (mirrors `defaultModels`, but a list
 * rather than a per-vendor map since MCP servers aren't one-per-vendor). `server`
 * is a raw `.mcp.json` entry (stdio via command/args/env OR remote via url/headers)
 * the create flow feeds to `autodev mcp add`. `kind` is the catalog origin for the
 * UI badge; `id` is the catalog id when it came from the catalog (absent for a
 * custom entry). It is a UI SEED only — nothing here mutates an existing agent.
 */
export interface DefaultMcpEntry {
  id?: string
  name: string
  server: {
    command?: string
    args?: string[]
    env?: Record<string, string>
    url?: string
    headers?: Record<string, string>
    type?: string
    enabled?: boolean
  }
  kind?: 'builtin' | 'common' | 'creative' | 'custom'
}

interface AppSettings { officeBaseUrl?: string; defaultModels?: Record<string, string>; defaultProvider?: string; defaultMcp?: DefaultMcpEntry[]; advancedMode?: boolean; theme?: ThemePref; skin?: SkinPref; cozempicAutoInit?: boolean; desktopNotifications?: boolean; shellIntegration?: boolean; resetSessionEveryNTurns?: number; alwaysOpenSessions?: boolean; skillSyncByDefault?: boolean; mcpSyncByDefault?: boolean; workspaceRoot?: string; workspaceLegacyRoots?: string[]; workspaceRootsEverUsed?: string[]; remoteConsent?: Record<string, boolean>; lastOffice?: string }

const FILE = join(app.getPath('userData'), 'app-settings.json')
let cache: AppSettings | null = null

/** Read + memoize the settings file; a missing/corrupt file reads as empty. */
function load(): AppSettings {
  if (cache) return cache
  try {
    if (existsSync(FILE)) {
      const raw = JSON.parse(readFileSync(FILE, 'utf8'))
      cache = raw && typeof raw === 'object' ? (raw as AppSettings) : {}
    } else {
      cache = {}
    }
  } catch {
    cache = {}
  }
  return cache
}

function persist(s: AppSettings): void {
  cache = s
  writeFileSync(FILE, JSON.stringify(s, null, 2), { mode: 0o600 })
  try { chmodSync(FILE, 0o600) } catch { /* best effort */ }
}

/** Strip a single trailing slash so origins compare/interpolate cleanly. */
function trimUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

/** The configured Pixel Office base URL, or the built-in default when unset. */
export function getOfficeBaseUrl(): string {
  const v = load().officeBaseUrl
  return v && v.trim() ? trimUrl(v) : DEFAULT_OFFICE_BASE
}

/** The per-vendor default model map (a fresh copy; `{}` when none configured). */
export function getDefaultModels(): Record<string, string> {
  const m = load().defaultModels
  return m && typeof m === 'object' ? { ...m } : {}
}

/**
 * The global default provider id the new-agent/office spawn flows pre-select
 * (e.g. `grok-acp`, `claude-tui`). `''` when unset — callers fall back to their
 * own default (`claude-tui`). A UI seed only; nothing here changes an existing agent.
 */
export function getDefaultProvider(): string {
  const v = load().defaultProvider
  return typeof v === 'string' ? v.trim() : ''
}

/** Persist the global default provider id. An empty value clears it (back to the
 *  caller's own fallback). */
export function setDefaultProvider(id: string): string {
  const val = String(id ?? '').trim()
  const next = { ...load() }
  if (val) next.defaultProvider = val
  else delete next.defaultProvider
  persist(next)
  return getDefaultProvider()
}

/**
 * Mirror the default runner + per-vendor default models into ~/.autodev/config.json
 * (runnerDefaults.mirrorCliRunnerDefaults). At startup it only (re)asserts what the
 * app has — never removes a default set from a terminal (`autodev defaults`).
 */
export function applyRunnerDefaultsMirror(opts: { startup?: boolean } = {}): boolean {
  return mirrorCliRunnerDefaults({ provider: getDefaultProvider(), models: getDefaultModels() }, { keepUnset: !!opts.startup })
}

/** The default-MCP seed list (a fresh copy; `[]` when none configured). */
export function getDefaultMcp(): DefaultMcpEntry[] {
  const m = load().defaultMcp
  return Array.isArray(m) ? m.map((e) => ({ ...e, server: { ...e.server } })) : []
}

/**
 * Replace the whole default-MCP seed list. Unlike `defaultModels` (a per-vendor
 * patch-merge), MCP defaults are a list the Settings UI owns end-to-end, so the
 * renderer sends the complete next array. Entries missing a name are dropped.
 */
export function setDefaultMcp(list: DefaultMcpEntry[]): DefaultMcpEntry[] {
  const clean = Array.isArray(list)
    ? list
        .filter((e) => e && typeof e === 'object' && String(e.name || '').trim())
        .map((e) => ({ id: e.id, name: String(e.name).trim(), server: { ...(e.server ?? {}) }, kind: e.kind }))
    : []
  persist({ ...load(), defaultMcp: clean })
  return getDefaultMcp()
}

/** Whether the UI runs in Advanced mode (expert controls shown). Defaults false. */
export function getAdvancedMode(): boolean {
  return load().advancedMode === true
}

/** Persist the Advanced-mode flag (a plain boolean UI preference). */
export function setAdvancedMode(on: boolean): boolean {
  persist({ ...load(), advancedMode: !!on })
  return getAdvancedMode()
}

/**
 * The Cozempic long-session guard preference. Default false. A UI seed only —
 * like `defaultModels`, the app writes the resolved value into each new agent's
 * `.autodev/settings.json` at create time (via `autodev config set
 * cozempicAutoInit`), which is where the CLI reads it at loop start. Nothing here
 * mutates an existing agent or the global CLI.
 */
export function getCozempicAutoInit(): boolean {
  return load().cozempicAutoInit === true
}

/** Persist the Cozempic long-session guard flag (a plain boolean UI preference). */
export function setCozempicAutoInit(on: boolean): boolean {
  persist({ ...load(), cozempicAutoInit: !!on })
  return getCozempicAutoInit()
}

/**
 * Optional loop-session reset interval. Default 0 = never reset = ALWAYS RESUME
 * (one evolving session). A UI seed only — like `cozempicAutoInit`, the app writes
 * the resolved value into each new agent's `.autodev/settings.json` at create time
 * (`autodev config set resetSessionEveryNTurns <n>` / in-process merge for the
 * app-only spawn path), which is where the CLI reads it at loop start. The CLI only
 * resets when `resumeSession` is on AND the interval > 0; loop agents default
 * `resumeSession` on, so 0 here means the loop keeps resuming forever. Nothing here
 * mutates an existing agent. Coerced to a non-negative integer.
 */
export function getResetSessionEveryNTurns(): number {
  const n = load().resetSessionEveryNTurns
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** Persist the loop-session reset interval (non-negative int; 0 = always resume). */
export function setResetSessionEveryNTurns(n: number): number {
  const v = typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  persist({ ...load(), resetSessionEveryNTurns: v })
  return getResetSessionEveryNTurns()
}

/**
 * "Always-open sessions" — keep a grok agent's warm session ALIVE across loop
 * restarts (no cold reload) via the CLI's per-agent leader+keepalive daemon.
 * DEFAULT TRUE (ON): the user has repeatedly asked for this. When ON, the office
 * grok LOOP process is spawned with `AUTODEV_GROK_LEADER=1` (the CLI's opt-in
 * gate), so it spawns a detached leader that holds the grok session in memory and
 * survives loop restarts; the app reaps BOTH pid-trees via `autodev leader-stop`
 * on every full teardown (stop / remove / quit), so nothing leaks. When OFF the
 * env is not set → the CLI's default behavior (no leader), byte-for-byte unchanged.
 */
export function getAlwaysOpenSessions(): boolean {
  return load().alwaysOpenSessions !== false
}

/** The office the user last SELECTED (its slug; '' = none). Only a click on an office or
 *  creating one writes it, never the app's own pick. In this file rather than the
 *  window's localStorage, which Chromium flushes late: a kill would lose it. */
export function getLastOffice(): string {
  const v = load().lastOffice
  return typeof v === 'string' ? v : ''
}
export function setLastOffice(slug: unknown): void {
  const v = String(slug ?? '').trim()
  if (v !== getLastOffice()) persist({ ...load(), lastOffice: v })
}

/** Persist the always-open-sessions flag (a plain boolean UI preference). */
export function setAlwaysOpenSessions(on: boolean): boolean {
  persist({ ...load(), alwaysOpenSessions: !!on })
  return getAlwaysOpenSessions()
}

/**
 * "Run remotely" (AUT-54) consent — the credential KINDS (`github`, `claude`,
 * `grok`, `opencode`, `copilot`) the user allowed the app to forward to a cloud VM
 * via `autodev remote run --yes`. Recorded when the native consent dialog is
 * accepted with "Don't ask again" ticked; a kind not listed here makes the app ask
 * again. Kinds only — never a credential value.
 */
export function getRemoteConsent(): Record<string, boolean> {
  const c = load().remoteConsent
  const out: Record<string, boolean> = {}
  if (c && typeof c === 'object' && !Array.isArray(c)) {
    for (const [k, v] of Object.entries(c)) if (v === true) out[k] = true
  }
  return out
}

/** Remember consent for `kinds` (merged). `reset` clears every remembered kind first. */
export function setRemoteConsent(kinds: string[], opts: { reset?: boolean } = {}): Record<string, boolean> {
  const next: Record<string, boolean> = opts.reset ? {} : getRemoteConsent()
  for (const k of kinds ?? []) if (/^[a-z][a-z0-9-]{0,31}$/.test(String(k))) next[k] = true
  const s = { ...load() }
  if (Object.keys(next).length) s.remoteConsent = next
  else delete s.remoteConsent
  persist(s)
  return getRemoteConsent()
}

/**
 * "Skill sync from Pixel Office by default" — whether agents the app launches/
 * operates start with the CLI's per-agent `skillUpdateEnabled` gate ON, so skills
 * assigned to them in Pixel Office are delivered automatically (the CLI accepts the
 * office's `skill_update` WS frames and writes `.claude/skills/<slug>/SKILL.md`).
 * DEFAULT TRUE (ON): the CLI's own default for the gate is `false`, so without this
 * app-side default a brand-new app-managed agent would silently ignore pushed skills.
 * A UI seed only — like `cozempicAutoInit`, the app conveys it per agent (renderer
 * create flows run `autodev config set skillUpdateEnabled true`; the app-only "⚡
 * Spawn office" path materializes `.autodev/settings.json` in-process). Nothing here
 * mutates an existing agent or the global CLI. Only an explicitly persisted `false`
 * turns it off; absent/true = ON (so a new default is always ON).
 */
export function getSkillSyncByDefault(): boolean {
  return load().skillSyncByDefault !== false
}

/** Persist the skill-sync-by-default flag (a plain boolean UI preference). */
export function setSkillSyncByDefault(on: boolean): boolean {
  persist({ ...load(), skillSyncByDefault: !!on })
  return getSkillSyncByDefault()
}

/**
 * "MCP sync from Pixel Office by default" — whether agents the app launches/
 * operates start with the CLI's per-agent `mcpUpdateEnabled` gate ON, so MCP
 * servers pushed to them in Pixel Office are applied automatically (the CLI accepts
 * the office's MCP-update WS frames and writes the servers into the workspace).
 * DEFAULT TRUE (ON): the CLI's own default for the gate is `false`, so without this
 * app-side default a brand-new app-managed agent would silently ignore pushed MCP.
 * A UI seed only — like `skillSyncByDefault`, the app conveys it per agent (renderer
 * create flows run `autodev config set mcpUpdateEnabled true`; the app-only "⚡
 * Spawn office" path materializes `.autodev/settings.json` in-process). Nothing here
 * mutates an existing agent or the global CLI. Only an explicitly persisted `false`
 * turns it off; absent/true = ON (so a new default is always ON).
 */
export function getMcpSyncByDefault(): boolean {
  return load().mcpSyncByDefault !== false
}

/** Persist the mcp-sync-by-default flag (a plain boolean UI preference). */
export function setMcpSyncByDefault(on: boolean): boolean {
  persist({ ...load(), mcpSyncByDefault: !!on })
  return getMcpSyncByDefault()
}

/** The persisted theme preference (system | dark | light). Defaults 'system'. */
export function getTheme(): ThemePref {
  const t = load().theme
  return t === 'dark' || t === 'light' || t === 'system' ? t : 'system'
}

/** Persist the theme preference (a plain UI preference). */
export function setTheme(theme: ThemePref): ThemePref {
  const v: ThemePref = theme === 'dark' || theme === 'light' ? theme : 'system'
  persist({ ...load(), theme: v })
  return getTheme()
}

/** The persisted skin — the app's whole look and layout (classic | modern).
 *  Defaults 'classic', which is the app as it has always looked. */
export function getSkin(): SkinPref {
  return load().skin === 'modern' ? 'modern' : 'classic'
}

/** Persist the skin (a plain UI preference). Anything unknown reads as classic. */
export function setSkin(skin: SkinPref): SkinPref {
  persist({ ...load(), skin: skin === 'modern' ? 'modern' : 'classic' })
  return getSkin()
}

/**
 * Whether native desktop notifications are enabled. Default FALSE (OFF): toasts
 * are opt-in via Settings. The app's autonomy signals (working state, events)
 * live in-app; OS toasts were noisy/false-positive (a quiet-after-finish agent
 * mis-toasted as "stalled"), so they stay silent unless the user turns them on.
 */
export function getDesktopNotifications(): boolean {
  return load().desktopNotifications === true
}

/** Persist the desktop-notifications opt-in flag (a plain boolean UI preference). */
export function setDesktopNotifications(on: boolean): boolean {
  persist({ ...load(), desktopNotifications: !!on })
  return getDesktopNotifications()
}

/**
 * Whether the Windows Explorer "Open as AutoDev agent" right-click menu is
 * enabled. Default FALSE (opt-in). This preference is kept CONSISTENT with the
 * actual HKCU registry state: turning it on installs the context-menu entries,
 * off uninstalls them (see main/shellIntegration.ts), and on app start a `true`
 * value re-installs to self-heal after an update changed the exe path. Windows
 * only — on Linux/mac the flag is inert (the registry calls never run).
 */
export function getShellIntegration(): boolean {
  return load().shellIntegration === true
}

/** Persist the shell-integration opt-in flag (a plain boolean UI preference). */
export function setShellIntegration(on: boolean): boolean {
  persist({ ...load(), shellIntegration: !!on })
  return getShellIntegration()
}

/** Always-resolved settings for the renderer (never returns undefined fields). */
export function getSettings(): { officeBaseUrl: string; defaultModels: Record<string, string>; defaultProvider: string; defaultMcp: DefaultMcpEntry[]; advancedMode: boolean; theme: ThemePref; skin: SkinPref; cozempicAutoInit: boolean; desktopNotifications: boolean; shellIntegration: boolean; resetSessionEveryNTurns: number; alwaysOpenSessions: boolean; skillSyncByDefault: boolean; mcpSyncByDefault: boolean; grokTraceUpload: boolean; claudeTelemetry: boolean; opencodeTelemetry: boolean; lastOffice: string } {
  return { officeBaseUrl: getOfficeBaseUrl(), defaultModels: getDefaultModels(), defaultProvider: getDefaultProvider(), defaultMcp: getDefaultMcp(), advancedMode: getAdvancedMode(), theme: getTheme(), skin: getSkin(), cozempicAutoInit: getCozempicAutoInit(), desktopNotifications: getDesktopNotifications(), shellIntegration: getShellIntegration(), resetSessionEveryNTurns: getResetSessionEveryNTurns(), alwaysOpenSessions: getAlwaysOpenSessions(), skillSyncByDefault: getSkillSyncByDefault(), mcpSyncByDefault: getMcpSyncByDefault(), grokTraceUpload: getGrokTraceUpload(), claudeTelemetry: getConfigFlag('claudeTelemetry'), opencodeTelemetry: getConfigFlag('opencodeTelemetry'), lastOffice: getLastOffice() }
}

/**
 * Persist the office base URL. An empty value resets to the built-in default.
 * Validation mirrors what `login()` enforces (https, or http only for localhost)
 * so the Settings page can never store a base the login flow would later reject.
 */
export function setOfficeBaseUrl(url: string): { ok: true; officeBaseUrl: string } | { error: string } {
  const trimmed = trimUrl(String(url ?? ''))
  if (!trimmed) {
    const next = { ...load() }
    delete next.officeBaseUrl
    persist(next)
    return { ok: true, officeBaseUrl: getOfficeBaseUrl() }
  }
  if (!isSecureBaseUrl(trimmed)) {
    return { error: 'Enter a valid https:// URL (http:// is allowed only for localhost).' }
  }
  persist({ ...load(), officeBaseUrl: trimmed })
  return { ok: true, officeBaseUrl: trimmed }
}

/**
 * Merge a per-vendor default-model patch. Each entry with a non-empty id SETS
 * that vendor's default; an empty/absent id CLEARS it (back to provider default).
 * Vendors not present in the patch are left untouched.
 */
export function setDefaultModels(patch: Record<string, string>): Record<string, string> {
  const cur = getDefaultModels()
  for (const [vendor, id] of Object.entries(patch ?? {})) {
    const v = String(vendor || '').trim()
    if (!v) continue
    const val = String(id ?? '').trim()
    if (val) cur[v] = val
    else delete cur[v]
  }
  persist({ ...load(), defaultModels: cur })
  return cur
}

/**
 * The single settings writer the renderer's `setSettings` IPC drives. Applies
 * ONLY the keys present in the patch — so saving default models never resets the
 * office URL, and vice versa (`'key' in patch` distinguishes "clear to default"
 * from "left untouched"). Returns the fully-resolved settings.
 */
export function updateSettings(
  patch: { officeBaseUrl?: string; defaultModels?: Record<string, string>; defaultProvider?: string; defaultMcp?: DefaultMcpEntry[]; advancedMode?: boolean; theme?: ThemePref; skin?: SkinPref; cozempicAutoInit?: boolean; desktopNotifications?: boolean; shellIntegration?: boolean; resetSessionEveryNTurns?: number; alwaysOpenSessions?: boolean; skillSyncByDefault?: boolean; mcpSyncByDefault?: boolean; grokTraceUpload?: boolean; claudeTelemetry?: boolean; opencodeTelemetry?: boolean; lastOffice?: string }
): { ok: true; officeBaseUrl: string; defaultModels: Record<string, string>; defaultProvider: string; defaultMcp: DefaultMcpEntry[]; advancedMode: boolean; theme: ThemePref; skin: SkinPref; cozempicAutoInit: boolean; desktopNotifications: boolean; shellIntegration: boolean; resetSessionEveryNTurns: number; alwaysOpenSessions: boolean; skillSyncByDefault: boolean; mcpSyncByDefault: boolean; grokTraceUpload: boolean; claudeTelemetry: boolean; opencodeTelemetry: boolean; lastOffice: string } | { error: string } {
  if (patch && typeof patch === 'object') {
    if ('officeBaseUrl' in patch) {
      const r = setOfficeBaseUrl(patch.officeBaseUrl ?? '')
      if ('error' in r) return r
    }
    if ('defaultModels' in patch && patch.defaultModels && typeof patch.defaultModels === 'object') {
      setDefaultModels(patch.defaultModels)
    }
    if ('defaultProvider' in patch) {
      setDefaultProvider(patch.defaultProvider ?? '')
    }
    // Default runner/model are RUN-TIME defaults too (not only UI seeds): mirror them
    // into the CLI config so loops — bundled or a terminal `autodev office` — use them
    // for agents with no runner/model of their own. Explicit change → keys removed
    // when cleared.
    if ('defaultModels' in patch || 'defaultProvider' in patch) applyRunnerDefaultsMirror()
    if ('defaultMcp' in patch && Array.isArray(patch.defaultMcp)) {
      setDefaultMcp(patch.defaultMcp)
    }
    if ('advancedMode' in patch) {
      setAdvancedMode(patch.advancedMode === true)
    }
    if ('theme' in patch && patch.theme) {
      setTheme(patch.theme)
    }
    if ('skin' in patch && patch.skin) {
      setSkin(patch.skin)
    }
    if ('cozempicAutoInit' in patch) {
      setCozempicAutoInit(patch.cozempicAutoInit === true)
    }
    if ('desktopNotifications' in patch) {
      setDesktopNotifications(patch.desktopNotifications === true)
    }
    if ('shellIntegration' in patch) {
      // Persist only — the actual registry install/uninstall is driven through the
      // dedicated `shell:integrationSet` IPC so the two never drift; this keeps the
      // generic settings writer free of platform side-effects.
      setShellIntegration(patch.shellIntegration === true)
    }
    if ('resetSessionEveryNTurns' in patch) {
      setResetSessionEveryNTurns(Number(patch.resetSessionEveryNTurns) || 0)
    }
    for (const key of ['grokTraceUpload', 'claudeTelemetry', 'opencodeTelemetry'] as const) {
      // Stored in the CLI's ~/.autodev/config.json — the loop reads it there.
      if (key in patch && !setConfigFlag(key, patch[key] === true)) return { error: 'Could not update ~/.autodev/config.json' }
    }
    if ('lastOffice' in patch) setLastOffice(patch.lastOffice)
    if ('alwaysOpenSessions' in patch) {
      setAlwaysOpenSessions(patch.alwaysOpenSessions === true)
    }
    if ('skillSyncByDefault' in patch) {
      setSkillSyncByDefault(patch.skillSyncByDefault === true)
    }
    if ('mcpSyncByDefault' in patch) {
      setMcpSyncByDefault(patch.mcpSyncByDefault === true)
    }
  }
  return { ok: true, officeBaseUrl: getOfficeBaseUrl(), defaultModels: getDefaultModels(), defaultProvider: getDefaultProvider(), defaultMcp: getDefaultMcp(), advancedMode: getAdvancedMode(), theme: getTheme(), skin: getSkin(), cozempicAutoInit: getCozempicAutoInit(), desktopNotifications: getDesktopNotifications(), shellIntegration: getShellIntegration(), resetSessionEveryNTurns: getResetSessionEveryNTurns(), alwaysOpenSessions: getAlwaysOpenSessions(), skillSyncByDefault: getSkillSyncByDefault(), mcpSyncByDefault: getMcpSyncByDefault(), grokTraceUpload: getGrokTraceUpload(), claudeTelemetry: getConfigFlag('claudeTelemetry'), opencodeTelemetry: getConfigFlag('opencodeTelemetry'), lastOffice: getLastOffice() }
}

// ── Workspace root (where office agent workspaces live) ─────────────────────
// `workspaceRoot` = the user-chosen root (absent = the built-in default
// `~/.autodev-app/offices`). `workspaceLegacyRoots` = older roots that still hold
// offices, so sticky resolution keeps them working. Both are pushed into the
// electron-free resolver (main/workspaceRoot.ts) on load and on every change, and
// both are mirrored into the CLI's `~/.autodev/config.json` (`workspaceRoot`,
// `workspaceLegacyRoots`) so a terminal `autodev office <slug>` agrees with the app.

/** The persisted custom root, or null (= default). */
export function getWorkspaceRootSetting(): string | null {
  const v = load().workspaceRoot
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/** The persisted legacy roots (may include roots that no longer exist). */
export function getWorkspaceLegacyRoots(): string[] {
  const v = load().workspaceLegacyRoots
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []
}

/** Every root ever configured (cleanup of move leftovers only — never resolution). */
export function getWorkspaceRootsEverUsed(): string[] {
  const v = load().workspaceRootsEverUsed
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []
}

/** Never-a-root folders the resolver can't derive itself (Electron userData). */
function appSensitiveDirs(): string[] {
  try { return [app.getPath('userData')] } catch { return [] }
}

/**
 * Push the persisted roots into the resolver (which RE-VALIDATES them — a corrupted
 * settings file can't widen deletion scope) + mirror the effective custom/legacy
 * roots to the CLI config. At startup (`startup:true`) the mirror only (re)asserts
 * values — it never strips keys on launch; removal happens on an explicit change.
 */
export function applyWorkspaceRootSettings(opts: { startup?: boolean } = {}): void {
  configureWorkspaceRoots({ custom: getWorkspaceRootSetting(), legacy: getWorkspaceLegacyRoots(), sensitiveDirs: appSensitiveDirs(), everUsed: getWorkspaceRootsEverUsed() })
  const custom = getCustomWorkspaceRoot()
  // The CLI has no notion of the app's default root, so when a custom root is set
  // and the default still holds offices, mirror it as a legacy root too (the app
  // itself always searches the default, so it isn't persisted in our own list).
  const def = DEFAULT_WORKSPACE_ROOT()
  const legacy = resolvedLegacyRoots()
  if (custom && !legacy.some((r) => samePath(r, def)) && listOfficesIn(def).length > 0) legacy.push(def)
  // Best-effort: a missing/unparseable CLI config is never clobbered.
  if (custom || legacy.length || !opts.startup) mirrorCliWorkspaceRoots({ custom, legacy })
}

/**
 * Persist the workspace roots. `custom` null (or equal to the default) clears
 * the setting (back to the default). Legacy roots are deduped and never include
 * the effective root itself or the default (which is always searched anyway).
 */
export function setWorkspaceRoots(custom: string | null, legacy: string[]): { custom: string | null; legacy: string[] } {
  const def = DEFAULT_WORKSPACE_ROOT()
  const c = custom && custom.trim() && !samePath(custom.trim(), def) ? custom.trim() : null
  const eff = c ?? def
  const leg: string[] = []
  for (const r of legacy ?? []) {
    if (typeof r !== 'string' || !r.trim()) continue
    const x = r.trim()
    if (samePath(x, eff) || samePath(x, def) || leg.some((y) => samePath(y, x))) continue
    leg.push(x)
  }
  const next = { ...load() }
  // Remember every root ever used so move leftovers can be cleaned even after a
  // root drops off the legacy list (bounded; cleanup only).
  const ever = getWorkspaceRootsEverUsed()
  for (const r of [c, ...leg, getWorkspaceRootSetting(), ...getWorkspaceLegacyRoots()]) {
    if (r && !samePath(r, def) && !ever.some((y) => samePath(y, r))) ever.push(r)
  }
  next.workspaceRootsEverUsed = ever.slice(-20)
  if (c) next.workspaceRoot = c
  else delete next.workspaceRoot
  if (leg.length) next.workspaceLegacyRoots = leg
  else delete next.workspaceLegacyRoots
  persist(next)
  applyWorkspaceRootSettings()
  return { custom: c, legacy: leg }
}

// Configure the resolver as soon as settings are importable, so every consumer
// (AgentManager, PixelOfficeClient, IPC) resolves against the persisted root from
// the very first call.
try { configureWorkspaceRoots({ custom: getWorkspaceRootSetting(), legacy: getWorkspaceLegacyRoots(), sensitiveDirs: appSensitiveDirs(), everUsed: getWorkspaceRootsEverUsed() }) } catch { /* default root */ }
