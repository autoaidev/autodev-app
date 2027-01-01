/**
 * providers.ts — the SINGLE source of provider vocabulary for the app.
 *
 * Before this, the provider list + model-key mapping + slugify helper were
 * copy-pasted (and DRIFTED) across MakeAppView, SpawnTeamModal, SettingsView2,
 * FleetView and AgentConfigModal — "OpenCode — headless" vs "OpenCode — CLI" vs
 * "OpenCode — SDK" for the same id. This module is the one place they agree.
 *
 * A provider id is `<vendor>-<variant>` (e.g. `claude-tui`, `opencode-cli`) and
 * is what the CLI's `-p`/`--provider` flag consumes. The per-vendor model config
 * key (`claudeModel`, `grokModel`, …) is what `autodev config set` writes.
 */

import { useEffect, useState, useSyncExternalStore } from 'react'
import { createCatalogStore, type CatalogApi } from './modelCatalogStore'
import {
  CLAUDE_MODELS,
  claudeDefaultId,
  claudeLabelFor,
  canonicalClaudeId,
  describeClaudeModel,
  isRecognisedClaudeModel
} from '../../../shared/claudeModels'

export interface ProviderOption {
  id: string
  label: string
}
export interface ProviderGroup {
  vendor: string
  options: ProviderOption[]
}

/**
 * The canonical grouped provider list (vendor → interactive/headless/SDK variants).
 *
 * DISPLAY ORDER: Grok leads every provider picker — `grok-acp` (the persistent ACP
 * session) is the first option shown app-wide, then the other Grok runners, then the
 * remaining vendors in their prior relative order. This order drives every dropdown
 * that maps PROVIDER_GROUPS (Make-app, Settings, the bulk "Convert all to" list) plus
 * ENGINE_FAMILIES. It is DISPLAY-only: the per-family default provider is pinned
 * explicitly in FAMILY_DEFAULT_PROVIDER below, so leading with grok-acp does NOT make
 * it the Grok family default — `defaultProviderIdForFamily('grok')` still resolves to
 * grok-cli. Reorder freely for presentation; change the default only there.
 */
export const PROVIDER_GROUPS: ProviderGroup[] = [
  {
    vendor: 'Grok',
    options: [
      // grok-acp leads the whole app's provider ordering (the persistent ACP session).
      // This is DISPLAY order only — the Grok family default stays grok-cli, pinned in
      // FAMILY_DEFAULT_PROVIDER (NOT derived from options[0]).
      { id: 'grok-acp', label: 'Grok — ACP (persistent)' },
      { id: 'grok-cli', label: 'Grok — CLI' },
      { id: 'grok-tui', label: 'Grok — interactive' }
    ]
  },
  {
    vendor: 'Claude',
    options: [
      { id: 'claude-tui', label: 'Claude — interactive' },
      { id: 'claude-cli', label: 'Claude — headless CLI' }
    ]
  },
  {
    vendor: 'GitHub Copilot',
    options: [
      { id: 'copilot-cli', label: 'Copilot — CLI' },
      { id: 'copilot-sdk', label: 'Copilot — SDK' }
    ]
  },
  {
    vendor: 'OpenCode',
    options: [
      { id: 'opencode-cli', label: 'OpenCode — CLI' },
      { id: 'opencode-sdk', label: 'OpenCode — SDK' }
    ]
  }
]

/**
 * Per-family default provider id — the concrete variant a bare family choice persists
 * as, kept EXPLICIT so reordering PROVIDER_GROUPS for display can't silently change it.
 * Only families whose default must differ from their first-listed option need an entry;
 * everything else falls back to the family's first grouped variant. Grok is pinned to
 * `grok-cli` (the deliberate, reliable-resume family default) even though grok-acp now
 * leads the Grok group visually.
 */
export const FAMILY_DEFAULT_PROVIDER: Record<string, string> = {
  grok: 'grok-cli'
}

/** Flat list of every provider id (for validation / lookups). */
export const ALL_PROVIDER_IDS: string[] = PROVIDER_GROUPS.flatMap((g) => g.options.map((o) => o.id))

/** Human label for a provider id, falling back to the id itself. */
export function providerLabel(id: string): string {
  for (const g of PROVIDER_GROUPS) {
    const o = g.options.find((x) => x.id === id)
    if (o) return o.label
  }
  return id
}

/**
 * A short RUN-MODE tag for a provider id — HOW it actually drives, not which
 * vendor. This is what makes `grok-acp` (a persistent ACP loop, driven by the CLI
 * task loop over JSON-RPC stdio) visibly distinct from `grok-tui` (an interactive
 * TUI in a PTY pane): the family badge says "Grok" for both, this says the engine.
 * Empty string for a bare family id with no variant suffix.
 */
export function runModeLabel(id: string): string {
  const s = String(id || '').toLowerCase()
  if (s.endsWith('-acp')) return 'ACP loop'
  if (s.endsWith('-tui')) return 'TUI'
  if (s.endsWith('-cli')) return 'CLI'
  if (s.endsWith('-sdk')) return 'SDK'
  return ''
}

/** The vendor (`claude`, `grok`, `opencode`, `copilot`) for a provider id. */
export const vendorOf = (p: string): string => p.split('-')[0]

/**
 * The default full provider id for a vendor FAMILY — the family's first grouped
 * variant, e.g. `grok` → `grok-cli`, `claude` → `claude-tui`. Used when a family
 * choice (as the office API stores it) must persist as a CONCRETE provider id the
 * local CLI expects (`autodev config set provider <id>`, the same ids Fleet's
 * provider picker writes). Falls back to the family itself if unrecognized.
 */
export const defaultProviderIdForFamily = (family: string): string => {
  // Idempotent for a CONCRETE provider id (e.g. `grok-tui`, `claude-cli`): the bulk
  // engine-switcher now passes exact variant ids, and re-collapsing one to its
  // family default would silently swap `grok-tui`→`grok-cli`. Pass those through.
  if (ALL_PROVIDER_IDS.includes(family)) return family
  const fam = vendorOf(family)
  // Explicit pin first (keeps the Grok family default at grok-cli regardless of the
  // display order that now leads the Grok group with grok-acp); else the family's
  // first grouped variant; else the family itself when unrecognized.
  if (FAMILY_DEFAULT_PROVIDER[fam]) return FAMILY_DEFAULT_PROVIDER[fam]
  const g = PROVIDER_GROUPS.find((grp) => vendorOf(grp.options[0].id) === fam)
  return g?.options[0].id ?? family
}

/**
 * The provider FAMILIES the bulk engine-switcher offers, in the canonical grouped
 * order — `{ family: 'grok', label: 'Grok' }`, one per vendor in PROVIDER_GROUPS
 * (Claude / GitHub Copilot / OpenCode / Grok). The `family` is what the office API
 * (`updateCharacter({ provider })`) and `modelKeyFor` consume; `label` is the
 * vendor display name.
 */
export const ENGINE_FAMILIES: { family: string; label: string }[] = PROVIDER_GROUPS.map((g) => ({
  family: vendorOf(g.options[0].id),
  label: g.vendor
}))

/** Per-vendor `autodev config set` model key. */
export const MODEL_KEY: Record<string, string> = {
  claude: 'claudeModel',
  opencode: 'opencodeModel',
  copilot: 'copilotModel',
  grok: 'grokModel',
  dummy: 'dummyModel'
}
export const modelKeyFor = (p: string): string => MODEL_KEY[vendorOf(p)] ?? 'claudeModel'

// ---------------------------------------------------------------------------
// Model catalog — per-family model lists for the pickers.
//
// Grok, OpenCode, Copilot and Dummy come from the bundled CLI
// (`autodev models --json`, exposed as window.api.listModels()), including the
// generated model-catalog.json main serves when that command has not run yet.
// There is no second hand-written list for those families.
//
// Claude is pinned in src/shared/claudeModels.ts. The CLI's static Claude list
// lags the models Claude serves (it still leads with claude-opus-4-8 /
// claude-sonnet-4-5). The picker shows the current family instead: Fable 5.2,
// Opus 5.5, Sonnet 5.5 and Haiku 5.5, then Opus 5, Opus 4.8 and Sonnet 5 (all
// 1M), and Haiku 4.5 (200K). The labelled default is Opus 5.5 unless the catalog's own
// default is a Sonnet or Haiku, in which case the current model of that tier is
// named. A saved older id (claude-sonnet-4-5, a dated id, opus/sonnet/haiku)
// stays recognised and is not rewritten.
// ---------------------------------------------------------------------------

/** One model the picker can offer (contextLimit is optional for fallback ids). */
export interface ModelInfo {
  id: string
  label: string
  contextLimit?: number
}
/** One provider family's catalog (mirrors the CLI `models --json` shape). */
export interface ModelCatalogEntry {
  family: string
  default: string
  models: ModelInfo[]
}

// ONE catalog store process-wide (lib/modelCatalogStore.ts): a single models:list
// round-trip shared by every picker, plus main's `models:changed` push once its
// background CLI refresh lands (main serves the generated catalog first).
const _catalogStore = createCatalogStore<ModelCatalogEntry>(() =>
  typeof window === 'undefined' ? undefined : (window.api as unknown as CatalogApi<ModelCatalogEntry> | undefined)
)
/** The latest catalog (kicks the one shared fetch on first use). */
export function fetchModelCatalog(): Promise<ModelCatalogEntry[]> {
  return _catalogStore.fetch()
}

/** React hook: the full catalog (empty until loaded / on older CLI); live-updates. */
export function useModelCatalog(): { catalog: ModelCatalogEntry[]; loading: boolean } {
  // getState doubles as the server snapshot so the picker can render to a string in tests.
  const state = useSyncExternalStore(_catalogStore.subscribe, _catalogStore.getState, _catalogStore.getState)
  useEffect(() => { void _catalogStore.fetch() }, [])
  return state
}

/**
 * The models to offer for a vendor/family, from the catalog. Empty when the
 * catalog has no entry for the family (older CLI with no `models` command AND no
 * generated fallback) — callers then degrade to "provider default / Custom…"
 * rather than showing stale, possibly-wrong hardcoded ids.
 */
export function modelsForFamily(catalog: ModelCatalogEntry[], vendor: string): ModelInfo[] {
  const fam = vendorOf(vendor)
  // Claude's picker is the pinned current family, not the bundled CLI's stale list.
  if (fam === 'claude') return CLAUDE_MODELS.map((m) => ({ id: m.id, label: m.label, contextLimit: m.contextLimit }))
  const entry = catalog.find((e) => e.family === fam)
  return entry && entry.models.length ? entry.models : []
}

/**
 * Models to show in a picker. The current family, plus the agent's saved id when
 * that id is an older Claude model the picker no longer lists — so the saved
 * setting stays selected instead of falling through to Custom.
 */
export function offeredModels(catalog: ModelCatalogEntry[], vendor: string, value: string): ModelInfo[] {
  const base = modelsForFamily(catalog, vendor)
  const v = value.trim()
  if (!v || vendorOf(vendor) !== 'claude') return base
  if (matchOfferedModel(base, vendor, v)) return base
  const described = describeClaudeModel(v)
  if (!described || base.some((m) => m.id === described.id)) return base
  return [...base, { id: v, label: described.label, contextLimit: described.contextLimit }]
}

/**
 * The picker row a saved id selects, or undefined (→ Custom). Other families match
 * the exact id only. Claude also matches case-insensitively and through a gateway
 * prefix, a context tag or a date tag (`anthropic/claude-opus-5-5`,
 * `claude-opus-5-5[1m]`), so the saved string keeps its row without being rewritten.
 */
export function matchOfferedModel(models: ModelInfo[], vendor: string, value: string): ModelInfo | undefined {
  if (!value) return undefined
  const exact = models.find((m) => m.id === value)
  if (exact || vendorOf(vendor) !== 'claude') return exact
  const canon = canonicalClaudeId(value).toLowerCase()
  return canon ? models.find((m) => m.id.toLowerCase() === canon) : undefined
}

/**
 * True when a non-empty Custom model id isn't in the vendor's catalog — the single
 * signal behind every picker's "Not a known … model" warning (per-agent ModelSelect,
 * the Fleet inline editor and the bulk Set-model modal, all via ModelSelect). Empty
 * ('' = provider default) and known catalog ids are fine. Warn-not-block: an unlisted
 * id is still allowed (power users need models the catalog doesn't yet list).
 */
export function isUnknownModel(catalog: ModelCatalogEntry[], vendor: string, value: string): boolean {
  const v = value.trim()
  if (!v) return false
  // Older Claude ids are still real settings. Anything else Claude-shaped that
  // we don't recognise (a typo) keeps the warning.
  if (vendorOf(vendor) === 'claude') return !isRecognisedClaudeModel(v)
  return !modelsForFamily(catalog, vendor).some((m) => m.id === v)
}

// ---------------------------------------------------------------------------
// Default-model preference — a per-vendor model id the new-agent flows pre-select
// so a fleet inherits a house model without editing each agent. Persisted app-side
// (main `app-settings.json`, via window.api.get/setSettings); '' for a vendor means
// "provider default" (today's behavior). This is a SEED only — the app writes the
// resolved model per workspace at create time; it never mutates an existing agent.
// ---------------------------------------------------------------------------

/** The persisted per-vendor default-model map (`{}` on an older main / read error). */
export function fetchDefaultModels(): Promise<Record<string, string>> {
  const call = window.api?.getSettings?.()
  return (call ? Promise.resolve(call) : Promise.resolve(undefined))
    .then((s) => {
      const dm = (s as { defaultModels?: Record<string, string> } | undefined)?.defaultModels
      return dm && typeof dm === 'object' ? dm : {}
    })
    .catch(() => ({}))
}

/** React hook: the per-vendor default-model map + a `reload` to re-read after a Save. */
export function useDefaultModels(): { defaults: Record<string, string>; loading: boolean; reload: () => void } {
  const [defaults, setDefaults] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    void fetchDefaultModels().then((d) => {
      if (!live) return
      setDefaults(d)
      setLoading(false)
    })
    return () => {
      live = false
    }
  }, [tick])
  return { defaults, loading, reload: () => setTick((t) => t + 1) }
}

/** The configured default model id for a vendor/provider ('' = none / provider default). */
export function defaultModelFor(defaults: Record<string, string>, vendor: string): string {
  return defaults[vendorOf(vendor)] ?? ''
}

/** Compact context-window hint, e.g. 256000 → "256k", 1_000_000 → "1M". Empty for 0/undefined. */
export function fmtCtx(n?: number): string {
  if (!n) return ''
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M` : `${Math.round(n / 1000)}k`
}

/**
 * The friendly label for a raw model id within a vendor family, e.g.
 * (`grok`, `grok-4`) → "Grok 4". Falls back to the raw id when the catalog is
 * empty (older CLI) or the id is a Custom… value not in the catalog, so a real
 * setting is never dropped. `withCtx` appends the context hint ("Grok 4 · 256k").
 */
export function modelLabel(catalog: ModelCatalogEntry[], vendor: string, id: string, withCtx = false): string {
  if (!id) return ''
  if (vendorOf(vendor) === 'claude') {
    const label = claudeLabelFor(id)
    if (!label) return id
    const listed = CLAUDE_MODELS.find((m) => m.id === canonicalClaudeId(id).toLowerCase())
    return withCtx && listed?.contextLimit ? `${label} · ${fmtCtx(listed.contextLimit)}` : label
  }
  const m = modelsForFamily(catalog, vendor).find((x) => x.id === id)
  if (!m) return id
  return withCtx && m.contextLimit ? `${m.label} · ${fmtCtx(m.contextLimit)}` : m.label
}

/** The provider's own default model as a friendly label (from `ModelCatalogEntry.default`),
 *  or '' when the catalog doesn't name one. */
export function providerDefaultLabel(catalog: ModelCatalogEntry[], vendor: string): string {
  const fam = vendorOf(vendor)
  if (fam === 'claude') {
    const entry = catalog.find((e) => e.family === 'claude')
    const id = claudeDefaultId(entry?.default)
    return claudeLabelFor(id) ?? id
  }
  const entry = catalog.find((e) => e.family === fam)
  if (!entry?.default) return ''
  return entry.models.find((x) => x.id === entry.default)?.label ?? entry.default
}

/**
 * The EFFECTIVE model stated in plain words for an at-a-glance value line:
 *   - a set model  → "Grok 4 · 256k" (friendly label + context)
 *   - empty (default) → "Provider default (Grok 4)" when the catalog names one,
 *                       else a bare "Provider default".
 */
export function effectiveModelDisplay(catalog: ModelCatalogEntry[], vendor: string, value: string): string {
  if (value) return modelLabel(catalog, vendor, value, true)
  const def = providerDefaultLabel(catalog, vendor)
  return def ? `Provider default (${def})` : 'Provider default'
}

/**
 * How you authenticate each vendor's CLI on THIS machine. The app cannot yet probe
 * a provider's signed-in state (there is no such IPC), so onboarding/pre-flight
 * surfaces show this as an honest advisory — the exact command to run — rather than
 * asserting a login it can't verify. `label` is the vendor's display name.
 */
export interface ProviderAuth {
  label: string
  cmd: string
}
export const PROVIDER_AUTH: Record<string, ProviderAuth> = {
  claude: { label: 'Claude', cmd: 'claude' },
  // `grok login`, the CLI's own sign-in (and the hint `autodev providers` prints):
  // a bare `grok` opens the tool instead of the login.
  grok: { label: 'Grok', cmd: 'grok login' },
  opencode: { label: 'OpenCode', cmd: 'opencode auth login' },
  copilot: { label: 'GitHub Copilot', cmd: 'copilot' }
}
export const providerAuthFor = (p: string): ProviderAuth =>
  PROVIDER_AUTH[vendorOf(p)] ?? { label: vendorOf(p) || p, cmd: vendorOf(p) || p }

/** Folder-safe slug from an agent name, with a stable per-index fallback. */
export const slugify = (s: string, i: number): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || `agent-${i + 1}`
