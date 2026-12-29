/**
 * What the Modern skin's bottom status bar says (unit-tested in
 * test/modernSidebar.test.mts). Every item comes from state the app already has —
 * the office connection, the fleet counts, the open conversation — and an item with
 * nothing true to say is left out rather than showing a zero or a placeholder.
 */
import { PROVIDER_GROUPS } from '@renderer/lib/providers'

export type StatusTone = 'good' | 'warn' | 'muted' | 'plain'
export type StatusAction = 'office' | 'fleet' | 'attention'

export interface StatusItem {
  key: string
  text: string
  tone: StatusTone
  /** Shows a dot before the text. */
  dot?: boolean
  /** Clicking it goes there; absent = plain text. */
  action?: StatusAction
  /** Longer words for the tooltip / screen readers. */
  title?: string
}

export interface StatusInput {
  conn: { ready: boolean; connected: boolean; base: string; sessionEnded: boolean }
  counts: { running: number; needsYou: number; total: number }
  /** The conversation that is open, if any. */
  subject: { name: string; where?: string; provider?: string; model?: string; elapsedMs?: number | null } | null
}

const hostOf = (base: string): string => {
  try { return new URL(base).host } catch { return '' }
}

/** "claude-cli" → "Claude", "grok" → "Grok"; an unknown id is shown as it is. */
export function vendorName(id: string | undefined): string {
  if (!id) return ''
  for (const g of PROVIDER_GROUPS) if (g.options.some((o) => o.id === id)) return g.vendor
  const fam = id.toLowerCase().split(/[-_\s]/)[0]
  for (const g of PROVIDER_GROUPS) {
    if (g.vendor.toLowerCase() === fam || g.options.some((o) => o.id.toLowerCase().split('-')[0] === fam)) return g.vendor
  }
  return id
}

/** "4m" / "1h5" — the time spent on the current task. */
export function shortElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`
}

export function statusItems(i: StatusInput): { left: StatusItem[]; right: StatusItem[] } {
  const left: StatusItem[] = []
  const { conn, counts, subject } = i
  if (!conn.ready) left.push({ key: 'office', text: 'Pixel Office…', tone: 'muted' })
  else if (conn.connected) {
    const host = hostOf(conn.base)
    left.push({ key: 'office', text: 'Pixel Office connected', tone: 'good', dot: true, action: 'office', title: host ? `Signed in to Pixel Office at ${host}` : 'Signed in to Pixel Office' })
  } else if (conn.sessionEnded) left.push({ key: 'office', text: 'Pixel Office sign-in ended', tone: 'warn', dot: true, action: 'office', title: 'Your Pixel Office sign-in ended. Open Office to sign in again.' })
  else left.push({ key: 'office', text: 'Not signed in', tone: 'muted', dot: true, action: 'office', title: 'Not signed in to a Pixel Office. Agents on this computer still work.' })

  if (counts.running > 0) left.push({ key: 'running', text: `${counts.running} ${counts.running === 1 ? 'agent' : 'agents'} running`, tone: 'plain', action: 'fleet', title: `${counts.running} of ${counts.total} agents on this computer are running` })
  else if (counts.total > 0) left.push({ key: 'running', text: 'No agents running', tone: 'muted', action: 'fleet' })
  if (counts.needsYou > 0) left.push({ key: 'needs', text: `${counts.needsYou} need${counts.needsYou === 1 ? 's' : ''} you`, tone: 'warn', dot: true, action: 'attention' })

  const right: StatusItem[] = []
  if (subject) {
    if (subject.elapsedMs != null && subject.elapsedMs >= 0) right.push({ key: 'elapsed', text: `Working ${shortElapsed(subject.elapsedMs)}`, tone: 'plain', title: 'Time on the current task' })
    right.push({ key: 'who', text: subject.where ? `${subject.name} · ${subject.where}` : subject.name, tone: 'muted' })
    const v = vendorName(subject.provider)
    if (v) right.push({ key: 'provider', text: v, tone: 'muted' })
    if (subject.model) right.push({ key: 'model', text: subject.model, tone: 'plain', title: 'Model' })
  }
  return { left, right }
}
