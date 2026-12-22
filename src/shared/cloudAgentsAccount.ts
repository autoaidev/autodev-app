/**
 * Account-level remote & ephemeral agents (`GET`/`PUT /api/account/cloud-agents`).
 *
 * Pixel Office owns the preference and the included cloud time. This app only
 * reads and writes that contract. `enabled` is the user's switch (default true).
 * `available` is what pickers may offer. `reason` is human text when a kind is
 * not available.
 *
 * The free tier is included VM time: 2 hours a month, counted in minutes.
 * An older cents-shaped `credit` is ignored (no dollar sign).
 *
 * Pure and import-free so node --test can lock the shape (test/cloudAgentsAccount.test.mts).
 */

export interface CloudAgentKind {
  available: boolean
  enabled: boolean
  /** Human text when `available` is false; null when the kind can be used. */
  reason: string | null
  /**
   * `off` or `turned_off` when Pixel Office sent that `reason_code` (the account
   * switch). The office gate sends `turned_off`; older servers send `off` or omit
   * the code, and then the English `reason` is the fallback. Other codes
   * (`hours_exhausted`, `not_signed_in`) stay as the server's sentence.
   */
  reasonCode?: 'off' | 'turned_off' | null
}

/** The sentence the settings link matches. Same words as cloudTeammate's constant. */
export const TURNED_OFF_IN_SETTINGS = 'Turned off in settings'

export type CloudAgentPlan = 'free' | 'starter' | 'pro'

/** Included cloud VM time for the current period. Minutes, never cents. */
export interface CloudAgentCredit {
  unit: 'minutes'
  included_minutes: number
  used_minutes: number
  remaining_minutes: number
  plan: CloudAgentPlan
  /** ISO-8601 end of the period. */
  period_end: string
}

export interface CloudAgentsAccount {
  remote: CloudAgentKind
  ephemeral: CloudAgentKind
  /** Present when the server is metering included minutes. Null otherwise. */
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

/**
 * Older Pixel Office (404/405 on this route). Both kinds stay available; the
 * office's own settings still decide. No credit line.
 */
export const UNSUPPORTED_SETTINGS_NOTE = "Your Pixel Office doesn't report cloud-agent settings yet."

const NOT_AVAILABLE = 'Not available'

export function signedOutAccount(): CloudAgentsAccount {
  return {
    remote: { available: false, enabled: false, reason: SIGN_IN_REMOTE },
    ephemeral: { available: false, enabled: false, reason: SIGN_IN_EPHEMERAL },
    credit: null,
    saas_mode: false
  }
}

/** A signed-in older server: both kinds available, no credit, no switches to save. */
export function unsupportedAccount(): CloudAgentsAccount {
  return {
    remote: { available: true, enabled: true, reason: null },
    ephemeral: { available: true, enabled: true, reason: null },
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
  let reason = typeof o.reason === 'string' && o.reason.trim() ? o.reason.trim() : null
  const code = typeof o.reason_code === 'string' ? o.reason_code.trim() : ''
  // The account switch is the code, not the sentence. Pixel Office sends
  // `turned_off`; older servers send `off`. A localized or rewritten reason still
  // has to become the sentence the settings link matches. No code (or any other
  // code): leave the text alone, so the English sentence still works.
  const reasonCode = code === 'off' || code === 'turned_off' ? code : null
  if (!o.available && reasonCode) reason = TURNED_OFF_IN_SETTINGS
  return {
    available: o.available,
    enabled: o.enabled,
    reason: o.available ? null : reason,
    reasonCode: o.available ? null : reasonCode
  }
}

function nonNegInt(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  return Math.max(0, Math.trunc(v))
}

function planOf(v: unknown): CloudAgentPlan {
  return v === 'starter' || v === 'pro' || v === 'free' ? v : 'free'
}

/**
 * Minutes credit, or null. A cents-shaped object (the retired $5 credit) is
 * unknown: null, so the UI hides the line and never prints "$".
 */
function creditOf(v: unknown): CloudAgentCredit | null {
  if (v == null || typeof v !== 'object') return null
  const c = v as Record<string, unknown>
  if (c.unit !== 'minutes') return null
  const included = nonNegInt(c.included_minutes)
  const used = nonNegInt(c.used_minutes)
  const remaining = nonNegInt(c.remaining_minutes)
  if (included == null || used == null || remaining == null) return null
  if (typeof c.period_end !== 'string' || !c.period_end.trim()) return null
  return {
    unit: 'minutes',
    included_minutes: included,
    used_minutes: used,
    remaining_minutes: remaining,
    plan: planOf(c.plan),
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
  // A malformed or retired credit object must not drop the switches.
  const credit = d.credit == null ? null : creditOf(d.credit)
  return { remote, ephemeral, credit, saas_mode: d.saas_mode === true }
}

const PLAN_LABEL: Record<Exclude<CloudAgentPlan, 'free'>, string> = {
  starter: 'Starter',
  pro: 'Pro'
}

/** "1 h 20 min of 2 h left · resets Jan 1". Plan name when it is not free. Null when there is no minutes credit. */
export function formatCreditLine(credit: CloudAgentCredit | null | undefined, now: Date = new Date()): string | null {
  if (!credit || credit.unit !== 'minutes') return null
  const left = formatMinutes(credit.remaining_minutes)
  const cap = formatMinutes(credit.included_minutes)
  const parts = [`${left} of ${cap} left`]
  if (credit.plan !== 'free') parts.push(PLAN_LABEL[credit.plan])
  const when = formatResetDay(credit.period_end, now)
  if (when) parts.push(`resets ${when}`)
  const line = parts.join(' · ')
  return line.includes('$') ? null : line
}

/** 0 → "0 min", 40 → "40 min", 60 → "1 h", 80 → "1 h 20 min". */
function formatMinutes(mins: number): string {
  const m = Math.max(0, Math.trunc(mins))
  const h = Math.floor(m / 60)
  const rem = m % 60
  if (h <= 0) return `${rem} min`
  if (rem === 0) return `${h} h`
  return `${h} h ${rem} min`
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
 *
 * The run uses the CLI's own login (`autodev login --status`), not the app's
 * office connection. Signed-out, still loading, an older server, and a network
 * error do not block — the CLI and the server enforce the gate. Block only on
 * an explicit answer of `remote.available === false`.
 */
export function remoteRunGate(view: CloudAgentsView | null | undefined): { blocked: boolean; reason: string | null } {
  if (!view || view.state !== 'ok') return { blocked: false, reason: null }
  if (!view.account.remote.available) {
    return { blocked: true, reason: view.account.remote.reason || NOT_AVAILABLE }
  }
  return { blocked: false, reason: null }
}

/**
 * The Run remotely dialog's CLI sign-in form. An app that is not connected to
 * an office must not hide it. An explicit `available: false` does.
 */
export function remoteCliSignInVisible(
  view: CloudAgentsView | null | undefined,
  cliNeedsSignIn: boolean,
  running = false
): boolean {
  return cliNeedsSignIn && !running && !remoteRunGate(view).blocked
}

/**
 * One in-flight GET per connection key. A refresh keeps the previous view
 * (stale-while-revalidate) instead of flipping back to loading.
 */
export class CloudAgentsCache {
  key = ''
  view: CloudAgentsView = { state: 'loading' }
  private snap: { key: string; view: CloudAgentsView } = { key: '', view: { state: 'loading' } }
  private listeners = new Set<() => void>()
  private inflight: { key: string; promise: Promise<void> } | null = null
  private gen = 0

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb)
    return () => { this.listeners.delete(cb) }
  }

  snapshot = (): { key: string; view: CloudAgentsView } => this.snap

  private emit(): void {
    this.snap = { key: this.key, view: this.view }
    for (const l of this.listeners) l()
  }

  /** A PUT response replaces the cache so every open picker updates at once. */
  publish(account: CloudAgentsAccount, key: string): void {
    this.gen++
    this.inflight = null
    this.key = key
    this.view = { state: 'ok', account }
    this.emit()
  }

  /**
   * Load `key`. Without `fresh`, a key that already has an answer is a no-op.
   * Concurrent calls for the same key share one request.
   */
  async load(key: string, fetchView: () => Promise<CloudAgentsFetch>, opts?: { fresh?: boolean }): Promise<void> {
    // An empty key is "the app is not connected". Do this before the in-flight
    // join: signing out and back in while a GET is still running must not reuse
    // that GET. Its generation is already stale, so joining it would drop the
    // new answer and leave the UI on signed-out.
    if (!key) {
      if (this.inflight) {
        this.gen++
        this.inflight = null
      }
      if (this.key === '' && this.view.state === 'signed-out') return
      this.gen++
      this.key = ''
      this.view = { state: 'signed-out' }
      this.emit()
      return
    }

    if (this.inflight && this.inflight.key === key) return this.inflight.promise

    const same = this.key === key
    const hasAnswer = same && this.view.state !== 'loading'
    if (hasAnswer && !opts?.fresh) return

    if (!same) {
      this.gen++
      this.inflight = null
      this.key = key
      this.view = { state: 'loading' }
      this.emit()
    }

    const gen = this.gen
    const keepOnError = hasAnswer
    // The async function reads `box.promise` only after it settles, which is
    // after the assignment below. A direct `const promise = (async () => … promise)`
    // is a use-before-assign to the type checker.
    const box: { promise?: Promise<void> } = {}
    box.promise = (async (): Promise<void> => {
      try {
        const view = await fetchView()
        if (gen !== this.gen) return
        // cloudAgents() turns a network failure into {state:'error'} and does not
        // throw. The catch below only sees a throw, so without this a refresh
        // replaces a good account with the error card.
        if (view.state === 'error' && this.view.state === 'ok' && this.key === key) return
        this.key = key
        this.view = view
      } catch (e) {
        if (gen !== this.gen) return
        if (keepOnError) return
        this.key = key
        this.view = { state: 'error', message: String((e as Error)?.message ?? e) }
      } finally {
        if (this.inflight?.promise === box.promise) this.inflight = null
      }
      if (gen === this.gen) this.emit()
    })()
    const promise = box.promise
    this.inflight = { key, promise }
    return promise
  }
}
