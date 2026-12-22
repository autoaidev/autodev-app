/**
 * Account-level remote & ephemeral agents (`GET`/`PUT /api/account/cloud-agents`).
 *
 * Pixel Office owns the preference and the credit. This app only reads and
 * writes that contract. `enabled` is the user's switch (default true).
 * `available` is what pickers may offer: signed in, feature allowed, credit
 * left when saas_mode is on, and enabled. `reason` is human text when a kind
 * is not available.
 *
 * Pure and import-free so node --test can lock the shape (test/cloudAgentsAccount.test.mts).
 */

export interface CloudAgentKind {
  available: boolean
  enabled: boolean
  /** Human text when `available` is false; null when the kind can be used. */
  reason: string | null
}

export interface CloudAgentCredit {
  currency: 'usd'
  monthly_cents: number
  used_cents: number
  remaining_cents: number
  /** ISO-8601 end of the credit period. */
  period_end: string
}

export interface CloudAgentsAccount {
  remote: CloudAgentKind
  ephemeral: CloudAgentKind
  /** Present when the server is metering a monthly credit. Null otherwise. */
  credit: CloudAgentCredit | null
  saas_mode: boolean
}

export interface CloudAgentsPrefs {
  remote_enabled: boolean
  ephemeral_enabled: boolean
}

export type CloudAgentsFetch =
  | { state: 'signed-out' }
  | { state: 'unsupported' }
  | { state: 'ok'; account: CloudAgentsAccount }
  | { state: 'error'; message: string }

export type CloudAgentsSave =
  | { ok: true; account: CloudAgentsAccount }
  | { error: string }

/** Shown when the desktop session is not signed in (the endpoint itself requires auth). */
export const SIGN_IN_REMOTE = 'Sign in to Pixel Office to use remote agents'
export const SIGN_IN_EPHEMERAL = 'Sign in to Pixel Office to use ephemeral agents'

const NOT_AVAILABLE = 'Not available'

export function signedOutAccount(): CloudAgentsAccount {
  return {
    remote: { available: false, enabled: false, reason: SIGN_IN_REMOTE },
    ephemeral: { available: false, enabled: false, reason: SIGN_IN_EPHEMERAL },
    credit: null,
    saas_mode: false
  }
}

function unwrap(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw
  const data = (raw as { data?: unknown }).data
  if (data && typeof data === 'object' && 'remote' in (data as object)) return data
  return raw
}

function kindOf(v: unknown): CloudAgentKind | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (typeof o.available !== 'boolean' || typeof o.enabled !== 'boolean') return null
  if (o.reason != null && typeof o.reason !== 'string') return null
  const reason = typeof o.reason === 'string' && o.reason.trim() ? o.reason.trim() : null
  return { available: o.available, enabled: o.enabled, reason: o.available ? null : reason }
}

function nonNegInt(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  return Math.max(0, Math.trunc(v))
}

function creditOf(v: unknown): CloudAgentCredit | null {
  if (v == null) return null
  if (typeof v !== 'object') return null
  const c = v as Record<string, unknown>
  if (c.currency != null && c.currency !== 'usd') return null
  const monthly = nonNegInt(c.monthly_cents)
  const used = nonNegInt(c.used_cents)
  const remaining = nonNegInt(c.remaining_cents)
  if (monthly == null || used == null || remaining == null) return null
  if (typeof c.period_end !== 'string' || !c.period_end.trim()) return null
  return {
    currency: 'usd',
    monthly_cents: monthly,
    used_cents: used,
    remaining_cents: remaining,
    period_end: c.period_end.trim()
  }
}

/** The server's JSON → account, or null when it is not this contract. */
export function normalizeCloudAgentsAccount(raw: unknown): CloudAgentsAccount | null {
  const d = unwrap(raw) as Record<string, unknown> | null
  if (!d || typeof d !== 'object') return null
  const remote = kindOf(d.remote)
  const ephemeral = kindOf(d.ephemeral)
  if (!remote || !ephemeral) return null
  if (d.saas_mode != null && typeof d.saas_mode !== 'boolean') return null
  // A malformed credit object must not drop the switches — treat it as absent.
  const credit = d.credit == null ? null : creditOf(d.credit)
  return { remote, ephemeral, credit, saas_mode: d.saas_mode === true }
}

/** "$3.50 of $5 left, resets on Jan 1". Null when there is no credit block. */
export function formatCreditLine(credit: CloudAgentCredit | null | undefined, now: Date = new Date()): string | null {
  if (!credit) return null
  const left = formatUsd(credit.remaining_cents)
  const cap = formatUsd(credit.monthly_cents)
  const when = formatResetDay(credit.period_end, now)
  return when ? `${left} of ${cap} left, resets on ${when}` : `${left} of ${cap} left`
}

function formatUsd(cents: number): string {
  const abs = Math.max(0, Math.trunc(cents))
  const dollars = Math.floor(abs / 100)
  const rem = abs % 100
  if (rem === 0) return `$${dollars}`
  return `$${dollars}.${String(rem).padStart(2, '0')}`
}

/** Calendar day of an ISO timestamp in UTC, so the label does not depend on the machine's zone. */
function formatResetDay(iso: string, now: Date): string | null {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  const month = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })
  const day = d.getUTCDate()
  const year = d.getUTCFullYear()
  if (year === now.getUTCFullYear()) return `${month} ${day}`
  return `${month} ${day}, ${year}`
}

export type CloudAgentsView = CloudAgentsFetch | { state: 'loading' }

/**
 * Whether a "Run remotely" action may proceed.
 * Unknown (still loading, older server, network error) fails open so a missing
 * endpoint does not take the action away. A real answer fails closed.
 */
export function remoteRunGate(view: CloudAgentsView | null | undefined): { blocked: boolean; reason: string | null } {
  if (!view || view.state === 'loading' || view.state === 'unsupported' || view.state === 'error') {
    return { blocked: false, reason: null }
  }
  if (view.state === 'signed-out') return { blocked: true, reason: SIGN_IN_REMOTE }
  if (!view.account.remote.available) {
    return { blocked: true, reason: view.account.remote.reason || NOT_AVAILABLE }
  }
  return { blocked: false, reason: null }
}
