/**
 * What the MCP setup check (the CLI's `mcp doctor`) shows for a folder. Import-free,
 * so the node tests load it directly. The shape mirrors window.api.mcpDoctor
 * (preload McpDoctorSummary / main mcpDoctor.ts DoctorSummary).
 */

export interface DoctorProblemLike { status: 'warn' | 'error'; server?: string; reason: string; fix?: string; command?: string; repairable?: boolean }
export type DoctorSummaryLike =
  | { ok: true; status: 'ok' | 'warn' | 'error'; problems: DoctorProblemLike[]; repairable: boolean; checked: number; checkedAt: number; repaired?: number }
  | { ok: false; unavailable?: boolean; error: string }

export interface DoctorView {
  tone: 'ok' | 'warn' | 'error'
  headline: string
  items: DoctorProblemLike[]
  /** Problems not shown (`max`). */
  more: number
  canRepair: boolean
}

/**
 * Null = show nothing: a passive note (`quiet`) says nothing while all is well or
 * when this CLI has no check; the on-demand check always answers.
 */
export function doctorView(s: DoctorSummaryLike | null, o: { quiet: boolean; max?: number }): DoctorView | null {
  if (!s) return null
  if (!s.ok) {
    if (o.quiet) return null
    return { tone: 'warn', headline: s.unavailable ? 'This AutoDev CLI can’t check the MCP setup yet — update AutoDev.' : `The MCP check didn’t finish: ${s.error}`, items: [], more: 0, canRepair: false }
  }
  if (s.status === 'ok' || !s.problems.length) {
    if (o.quiet) return null
    return { tone: 'ok', headline: s.checked ? `The MCP servers here will start (${s.checked} checked).` : 'No AutoDev or npx MCP servers to check here.', items: [], more: 0, canRepair: false }
  }
  const max = o.max ?? 3
  const errors = s.problems.filter((p) => p.status === 'error')
  const servers = [...new Set(errors.map((p) => p.server ?? ''))]
  const what = servers.length === 1 && servers[0] ? `“${servers[0]}” won’t start` : servers.length > 1 ? `${servers.length} MCP servers here won’t start` : 'The MCP servers here won’t start'
  const headline = errors.length
    ? `${what}.${s.repairable ? ' Repair fixes it.' : ''}`
    : 'The MCP servers here may be slow to start.'
  return { tone: errors.length ? 'error' : 'warn', headline, items: s.problems.slice(0, max), more: Math.max(0, s.problems.length - max), canRepair: s.repairable }
}

/** After a repair: what changed, in plain words. */
export function repairedNote(s: DoctorSummaryLike): string {
  if (!s.ok) return `The repair didn’t finish: ${s.error}`
  const n = s.repaired ?? 0
  const done = n ? `Deleted ${n} broken ${n === 1 ? 'copy' : 'copies'} of AutoDev from the npx cache; npx downloads a fresh one on the next start.` : 'Nothing needed deleting.'
  return s.status === 'error' ? `${done} Something is still wrong — see below.` : `${done} Reload the editor window (or reconnect the MCP server) to use it.`
}

/** Split text on `backticks` → [plain, code, plain, …] (odd indexes are code). */
export function codeSpans(text: string): string[] {
  const parts = text.split('`')
  return parts.length % 2 === 1 ? parts : [text]
}
