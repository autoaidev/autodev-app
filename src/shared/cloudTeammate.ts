/**
 * cloudTeammate — "Where it runs" in Add character: Local (default), Remote or
 * Ephemeral. Remote/ephemeral characters run on their own cloud VM, created by the
 * office (pixel-office `POST /api/offices/{slug}/cloud-teammates`, the same path the
 * team leader's spawn_agent placement uses), billed to the office owner and never
 * started on this computer. Pure and import-free so it is unit tested
 * (test/cloudTeammate.test.mts) and shared by main (normalize) and the renderer (view).
 */

export type CloudKind = 'remote' | 'ephemeral'
export type Placement = 'local' | CloudKind
export type EntitlementReason = 'setting_off' | 'premium_required' | 'hours_exhausted'

export interface CloudTeammateOptions {
  canCreate: boolean
  isOwner: boolean
  saasMode: boolean
  entitlement: { allowed: boolean; reason: EntitlementReason | null; message: string | null; upgradeUrl: string | null }
  kinds: CloudKind[]
  providers: string[]
  clouds: string[]
  defaultCloud: string
  limits: { maxConcurrent: number; ephemeralMaxMinutes: number; remoteMaxHours: number }
  active: number
}

export const CLOUD_KINDS: CloudKind[] = ['remote', 'ephemeral']
export const CLOUD_LABELS: Record<string, string> = { do_microvm: 'DigitalOcean MicroVM', hetzner: 'Hetzner' }
export const MIN_MINUTES = 10

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const int = (v: unknown, def: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : def)
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : [])

/** The server's `data` → options, or null when it is not usable (older server, junk). */
export function normalizeCloudOptions(raw: unknown): CloudTeammateOptions | null {
  const d = (raw && typeof raw === 'object' && 'data' in (raw as object) ? (raw as { data: unknown }).data : raw) as Record<string, any> | null
  if (!d || typeof d !== 'object' || !d.entitlement || typeof d.entitlement !== 'object') return null
  const e = d.entitlement as Record<string, unknown>
  const reason = ['setting_off', 'premium_required', 'hours_exhausted'].includes(str(e.reason)) ? (e.reason as EntitlementReason) : null
  const lim = (d.limits && typeof d.limits === 'object' ? d.limits : {}) as Record<string, unknown>
  const clouds = list(d.clouds)
  return {
    canCreate: d.canCreate === true,
    isOwner: d.isOwner === true,
    saasMode: d.saasMode === true,
    entitlement: { allowed: e.allowed === true, reason, message: str(e.message) || null, upgradeUrl: /^https?:\/\//.test(str(e.upgradeUrl)) ? str(e.upgradeUrl) : null },
    kinds: list(d.kinds).filter((k): k is CloudKind => (CLOUD_KINDS as string[]).includes(k)),
    providers: list(d.providers),
    clouds,
    defaultCloud: str(d.defaultCloud) || clouds[0] || 'do_microvm',
    limits: {
      maxConcurrent: Math.max(1, int(lim.maxConcurrent, 2)),
      ephemeralMaxMinutes: Math.max(MIN_MINUTES, int(lim.ephemeralMaxMinutes, 60)),
      remoteMaxHours: Math.max(1, int(lim.remoteMaxHours, 8))
    },
    active: Math.max(0, int(d.active, 0))
  }
}

export interface PlacementOption { value: Placement; label: string; enabled: boolean }
export interface PlacementView {
  /** false = no "Where it runs" choice at all: today's Local-only dialog. */
  show: boolean
  options: PlacementOption[]
  /** Why the cloud options are disabled (shown under the choice), else null. */
  note: string | null
  upgradeUrl: string | null
}

const HIDDEN: PlacementView = { show: false, options: [{ value: 'local', label: 'Local', enabled: true }], note: null, upgradeUrl: null }
const LABEL: Record<Placement, string> = { local: 'Local', remote: 'Remote', ephemeral: 'Ephemeral' }

/**
 * The visibility matrix:
 *   no options (fetch failed / 404 / junk), can't create (read-only member), owner's
 *   setting off, or no kinds allowed          → hidden (Local only)
 *   allowed                                   → Local + the allowed kinds, enabled
 *   premium_required                          → Local + kinds DISABLED, "Available on Premium"
 *   hours_exhausted                           → Local + kinds DISABLED, the server's message
 */
export function placementView(o: CloudTeammateOptions | null | undefined): PlacementView {
  if (!o || !o.canCreate) return HIDDEN
  const reason = o.entitlement.allowed ? null : o.entitlement.reason
  if (!o.entitlement.allowed && (reason === 'setting_off' || reason === null)) return HIDDEN
  // Premium-gated accounts may have no kinds saved yet: offer both, disabled.
  const kinds = o.kinds.length ? o.kinds : (reason === 'premium_required' ? CLOUD_KINDS : [])
  if (!kinds.length) return HIDDEN
  const enabled = o.entitlement.allowed
  const cloud = CLOUD_KINDS.filter((k) => kinds.includes(k)).map((k) => ({ value: k, label: LABEL[k], enabled }))
  let note: string | null = null
  if (reason === 'premium_required') note = 'Available on Premium'
  else if (reason === 'hours_exhausted') note = o.entitlement.message || 'This month’s cloud hours are used up.'
  return { show: true, options: [{ value: 'local', label: LABEL.local, enabled: true }, ...cloud], note, upgradeUrl: reason === 'premium_required' ? o.entitlement.upgradeUrl : null }
}

/** Highest max-minutes for a kind (ephemeral: its own cap; remote: hours × 60). */
export function maxMinutesFor(o: CloudTeammateOptions, kind: CloudKind): number {
  return kind === 'ephemeral' ? o.limits.ephemeralMaxMinutes : o.limits.remoteMaxHours * 60
}

export interface CloudForm {
  placement: CloudKind
  name: string
  role?: string
  brief: string
  provider: string
  model?: string
  cloud?: string
  maxMinutes?: number | null
  repo?: string
  baseBranch?: string
}

export interface CloudPayload {
  placement: CloudKind
  name?: string
  role?: string
  brief?: string
  provider: string
  model?: string
  cloud?: string
  max_minutes?: number
  repo?: string
  base_branch?: string
}

/** Validate the form against the options; the request body, or the first problem as a sentence. */
export function buildCloudPayload(f: CloudForm, o: CloudTeammateOptions): { body: CloudPayload } | { error: string } {
  if (!o.entitlement.allowed || !o.kinds.includes(f.placement)) return { error: `${LABEL[f.placement]} agents aren’t available for this office.` }
  const provider = f.provider.trim()
  if (!provider || (o.providers.length > 0 && !o.providers.includes(provider))) return { error: 'Pick a provider the office owner allows on cloud VMs.' }
  const brief = f.brief.trim()
  if (f.placement === 'ephemeral' && !brief) return { error: 'An ephemeral agent needs a first task — it is deleted once that work is done.' }
  const cap = maxMinutesFor(o, f.placement)
  const mm = f.maxMinutes
  if (mm != null && (!Number.isInteger(mm) || mm < MIN_MINUTES || mm > cap)) return { error: `Max minutes must be between ${MIN_MINUTES} and ${cap}.` }
  const repo = (f.repo ?? '').trim()
  if (repo && !/^(https:\/\/github\.com\/)?[\w.-]+\/[\w.-]+?(\.git)?\/?$/.test(repo)) return { error: 'Repo must be a GitHub repository like https://github.com/owner/name.' }
  const cloud = (f.cloud ?? '').trim() || o.defaultCloud
  if (o.clouds.length && !o.clouds.includes(cloud)) return { error: 'Pick one of the listed clouds.' }
  const body: CloudPayload = { placement: f.placement, provider, cloud }
  const name = f.name.trim()
  if (name) body.name = name
  if (f.role?.trim()) body.role = f.role.trim()
  if (brief) body.brief = brief
  if (f.model?.trim()) body.model = f.model.trim()
  if (mm != null) body.max_minutes = mm
  if (repo) {
    body.repo = repo
    if (f.baseBranch?.trim()) body.base_branch = f.baseBranch.trim()
  }
  return { body }
}

/** One line on cost and boot time for the chosen kind. */
export function cloudCostNote(kind: CloudKind, cloud: string): string {
  const price = cloud === 'hetzner' ? '≈ €0.01/h on Hetzner, billed per started hour' : '≈ $0.08/h on DO MicroVM, billed per second'
  const end = kind === 'ephemeral' ? 'its VM is deleted when the work is done.' : 'it stays up between tasks until you remove it or its time limit.'
  return `Runs on its own cloud VM billed to the office owner (${price}), boots in ~2–4 min; ${end}`
}
