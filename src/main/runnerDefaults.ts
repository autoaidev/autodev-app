/**
 * runnerDefaults.ts — the global default runner (provider) + model, main side.
 *
 * Electron-free (unit-tested in test/runnerDefaults.test.mts). Two jobs:
 *
 *  1. WHICH RUNNER a spawn path launches when the agent has none of its own.
 *     Precedence is the CLI's (autodev-cli core/runnerDefaults.ts), so the app and
 *     a terminal `autodev office` agree:
 *        explicit per-spawn override (Spawn-office row dropdown)
 *      > the character's own provider (office row)
 *      > the user's default runner (Settings → Default runner & model)
 *      > built-in — exactly what each path did before this setting existed.
 *
 *  2. MIRROR the setting into the CLI's ~/.autodev/config.json
 *     (`defaultProvider` + `defaultModels`) so the bundled CLI loop — and a
 *     terminal `autodev start`/`autodev office` — resolve the same default model at
 *     run time (model: flag > agent's own <family>Model > default > runner's own).
 *     The app never writes a default model into an agent's workspace, so changing
 *     the default later still reaches agents that never picked a model.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync } from 'fs'
import { homedir } from 'os'
import * as nodePath from 'path'

/** Every concrete `autodev start -p` id the app can launch (the CLI's PROVIDERS minus dummy). */
export const LAUNCHABLE_PROVIDER_IDS = [
  'claude-cli', 'claude-tui', 'copilot-cli', 'copilot-sdk', 'opencode-cli', 'opencode-sdk', 'grok-cli', 'grok-tui', 'grok-acp'
] as const

const VALID = new Set<string>(LAUNCHABLE_PROVIDER_IDS)

/** True for a concrete launchable provider id (not a bare family like `grok`). */
export function isProviderId(id: unknown): boolean {
  return typeof id === 'string' && VALID.has(id.trim().toLowerCase())
}

/** `grok-acp` → `grok`. Lower-cased; '' for empty. */
export function providerFamily(id?: string | null): string {
  return String(id ?? '').trim().toLowerCase().split('-')[0]
}

/** Normalize an office provider to a VALID `autodev start -p <id>` provider id.
 *  The pixel-office stores the FAMILY name ("grok" / "claude"), but the CLI only
 *  accepts the full id ("grok-tui" / "claude-cli") — passing the bare family gives
 *  `Unknown provider "grok"` and the loop exits code=1 immediately. Maps family →
 *  the -tui/-cli id; passes a full id through. Empty → 'claude-cli' (historic). */
export function toAutodevProvider(provider?: string): string {
  const p = String(provider ?? '').trim().toLowerCase()
  if (VALID.has(p)) return p
  // Only a BARE/unknown grok family falls back to grok-tui. An explicit variant
  // (grok-cli / grok-acp) is a VALID id handled above and must NOT be coerced —
  // coercing grok-acp here would silently downgrade the persistent ACP session.
  if (p.startsWith('grok')) return 'grok-tui'
  if (p.startsWith('claude')) return 'claude-cli'
  if (p.startsWith('opencode')) return 'opencode-cli'
  if (p.startsWith('copilot')) return 'copilot-cli'
  return 'claude-cli'
}

/** With no session of its own stored, does this runner's CLI take the folder's newest one?
 *  (autodev-cli dispatcher; never in an attached folder.) */
export function fallsBackToNewest(providerId: string): boolean {
  return providerId.startsWith('grok') || providerId === 'opencode-cli'
}

export type ProviderSource = 'override' | 'agent' | 'user-default' | 'built-in'

/**
 * The runner a Spawn-office loop launches with. `override` and `agent` may be a
 * family or a full id (normalized via toAutodevProvider); `userDefault` counts only
 * when it is a valid id. With no default set this returns exactly the old result
 * (`toAutodevProvider(override ?? agent ?? 'claude')`).
 */
export function resolveSpawnProvider(i: { override?: string | null; agent?: string | null; userDefault?: string | null }): { provider: string; source: ProviderSource } {
  const o = String(i.override ?? '').trim()
  if (o) return { provider: toAutodevProvider(o), source: 'override' }
  const a = String(i.agent ?? '').trim()
  if (a) return { provider: toAutodevProvider(a), source: 'agent' }
  const u = String(i.userDefault ?? '').trim().toLowerCase()
  if (VALID.has(u)) return { provider: u, source: 'user-default' }
  return { provider: 'claude-cli', source: 'built-in' }
}

/**
 * The provider an Operate ("Connect & operate") launch uses: the character's own
 * provider, else the user's default runner, else '' (operate's historic fallback —
 * the interactive `claude` TUI). Returned as-is (family or id) because operate maps
 * it itself (providerCommand / isLoopProvider).
 */
export function resolveOperateProvider(agentProvider?: string | null, userDefault?: string | null): string {
  const a = String(agentProvider ?? '').trim()
  if (a) return a
  const u = String(userDefault ?? '').trim().toLowerCase()
  return VALID.has(u) ? u : ''
}

// ── CLI mirror (~/.autodev/config.json) ──────────────────────────────────────
/** The CLI's user config file (holds its login token — never log its contents). */
export function cliUserConfigFile(): string { return nodePath.join(homedir(), '.autodev', 'config.json') }

/** Non-empty `{ family: modelId }` entries only, keys lower-cased. */
export function cleanModels(models: Record<string, string> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(models ?? {})) {
    const fam = String(k || '').trim().toLowerCase()
    const val = typeof v === 'string' ? v.trim() : ''
    if (fam && val) out[fam] = val
  }
  return out
}

/**
 * Mirror the default runner + per-family default models into the CLI config.
 * Merge-write (every other key — incl. the login token and workspaceRoot — is
 * preserved), owner-only 0600, atomic tmp+rename. Unset values REMOVE the keys
 * (plus the legacy `defaultModel` shorthand, which the per-family map supersedes)
 * unless `opts.keepUnset` (startup: only (re)assert what the app has, never strip
 * a default the user set from a terminal). Never touches a file it can't parse.
 */
export function mirrorCliRunnerDefaults(
  d: { provider: string | null | undefined; models: Record<string, string> | null | undefined },
  opts: { keepUnset?: boolean; file?: string } = {}
): boolean {
  const file = opts.file ?? cliUserConfigFile()
  try {
    const provider = isProviderId(d.provider) ? String(d.provider).trim().toLowerCase() : null
    const models = cleanModels(d.models)
    const hasModels = Object.keys(models).length > 0
    let obj: Record<string, unknown> = {}
    if (existsSync(file)) {
      let parsed: unknown
      try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { return false }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
      obj = parsed as Record<string, unknown>
    } else if (!provider && !hasModels) {
      return true // nothing to write, nothing to remove
    }
    const before = JSON.stringify(obj)
    if (provider) obj.defaultProvider = provider
    else if (!opts.keepUnset) delete obj.defaultProvider
    if (hasModels) { obj.defaultModels = models; delete obj.defaultModel }
    else if (!opts.keepUnset) { delete obj.defaultModels; delete obj.defaultModel }
    if (JSON.stringify(obj) === before) return true
    mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.autodev-app-${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch { /* best effort */ }
    renameSync(tmp, file)
    return true
  } catch { return false }
}
