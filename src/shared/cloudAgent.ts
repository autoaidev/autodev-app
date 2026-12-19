/**
 * cloudAgent — does an office roster row run on a cloud VM? Such characters (a leader's
 * spawn_agent teammates with placement remote|ephemeral, the "Remote · …" characters
 * start_remote_task creates, characters bound to a deployer VM agent) are run by that
 * VM. This app must never start them locally: that would be a second copy of the agent
 * (the office now answers their credentials with HTTP 409). Mirrors the CLI's
 * isCloudRosterRow (autodev-cli src/core/officeRoster.ts). Import-free.
 */

const CLOUD_KINDS = new Set(['remote', 'ephemeral', 'cloud', 'vm', 'remote-run', 'remote_run', 'remote_task', 'remote-task'])
/** Name prefix of the characters start_remote_task creates (fallback for older offices). */
export const REMOTE_NAME_PREFIX = 'Remote · '

function cloudKind(v: unknown): boolean {
  if (typeof v === 'string') return CLOUD_KINDS.has(v.trim().toLowerCase())
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return cloudKind(o.kind) || cloudKind(o.type) || cloudKind(o.placement)
  }
  return false
}
const present = (v: unknown): boolean => v !== null && v !== undefined && v !== '' && v !== 0 && v !== false

/**
 * Markers, any one is enough: `runsOnVm: true`; `placement` remote|ephemeral|remote_task (pixel-office: `{kind, expiresAt}`
 * or a bare string) or a cloud `kind`/`runsOn`/`location`; a remote-run link
 * (`remoteRunId` / `remote_run_id` / `remoteRun`); `deployerAgentId`; else the
 * "Remote · " name prefix.
 */
export function isCloudOfficeRow(a: unknown): boolean {
  if (!a || typeof a !== 'object') return false
  const r = a as Record<string, unknown>
  // pixel-office 21a1446+: `runsOnVm` is authoritative when sent; the rest are fallbacks for older servers.
  if (typeof r.runsOnVm === 'boolean') return r.runsOnVm || cloudKind(r.placement)
  if (cloudKind(r.placement) || cloudKind(r.kind) || cloudKind(r.runsOn) || cloudKind(r.location)) return true
  if (r.cloud === true || r.isCloud === true || r.isRemote === true || r.runsOnVm === true) return true
  if (present(r.remoteRunId) || present(r.remote_run_id) || present(r.remoteRun)) return true
  if (present(r.deployerAgentId) || present(r.deployer_agent_id)) return true
  return typeof r.name === 'string' && r.name.startsWith(REMOTE_NAME_PREFIX)
}

/** The office refused this character's credentials because a cloud VM runs it (HTTP 409). */
export function isCloudRefusal(err: unknown): boolean {
  const m = String((err as { message?: unknown })?.message ?? err ?? '')
  return /(?:→|->|HTTP|status)\s*409\b/.test(m)
}

export const CLOUD_SKIP_REASON = 'runs on a cloud VM'
