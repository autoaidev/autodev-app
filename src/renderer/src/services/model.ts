/**
 * services/model.ts — the SINGLE SOURCE for the renderer's agent domain model.
 *
 * Before Stage 1 the `AgentState` shape + activity vocabulary + label/helper maps
 * were declared THREE times (components/agent/AgentRow.tsx, components/fleet/
 * fleet-helpers.ts, and re-imported through App.tsx). This module unifies them so
 * every view/component/store shares ONE type and ONE set of pure helpers. It is
 * intentionally pure — no `window.api`, no React, no side effects — so it can be
 * imported anywhere (store, hooks, components) without pulling in the data layer.
 *
 * Migration note: AgentRow.tsx and fleet-helpers.ts should re-export from here
 * (`export { AgentState, ATTENTION_STATES, ... } from '@renderer/services/model'`)
 * and then delete their local copies. The names below are chosen to be a superset
 * of both so those re-exports are a drop-in swap.
 *
 * The only non-data import is a TYPE-ONLY import of `PillVariant` from the UI kit
 * (design tokens) used by `pillVariantFor`; it emits no runtime dependency.
 */
import type { PillVariant } from '@renderer/ui'
// TYPE-ONLY: the node tests import this module directly (no bundler), so it must not
// value-import an extension-less path. The few wait helpers below mirror
// shared/providerOutage (waitingLabel / clockHHMM / sameWait) on purpose.
import type { ProviderWait } from '../../../shared/providerOutage'
export type { ProviderWait } from '../../../shared/providerOutage'

/* --------------------------------------------------------------- vocabulary -- */

/** The lifecycle/attention state an agent can be in. Mirrors main/agentManager. */
export type Activity =
  | 'working'
  | 'idle'
  | 'stopped'
  | 'stalled'
  | 'needs-auth'
  | 'rate-limited'
  | 'crashed'
  /** The provider is down (e.g. a Grok outage); the loop keeps the task and retries
   *  on its own. Not a failure, not work, not idle — and not "needs you". */
  | 'provider-wait'

/**
 * The canonical agent record. Mirrors AgentManager.readState in the main process
 * (there is no shared import path across the process boundary, so the shape is
 * declared here and kept in sync). This is the shape `window.api.listAgents()`
 * and the `agent:updated` event both deliver.
 */
export interface AgentState {
  path: string
  name: string
  provider?: string
  /** Runner the loop actually uses: the folder's provider, or the default runner
   *  when it has none. Same value needsFreshBackend uses. */
  effectiveProvider?: string
  /** Settings always-open sessions. Off means there is no grok leader to drop. */
  alwaysOpenSessions?: boolean
  /** The persisted per-vendor model id ('' / undefined = provider default), from
   *  the main-process readState. Surfaced in the rail so the model is visible at a
   *  glance across the fleet (resolved to a friendly label via the model catalog). */
  model?: string
  sessionName?: string
  wsUrl?: string
  running: boolean
  external?: boolean
  /** A loop for this folder runs on THIS computer (main's readState). */
  localLoop?: boolean
  /** Which computer the office's host report places it on; absent = cannot tell. */
  runsOn?: 'here' | 'elsewhere'
  online?: boolean
  activity: Activity
  tasks: { total: number; remaining: number; done: number }
  currentTask?: string
  lastOutput?: string
  error?: string
  exitCode?: number | null
  officeAgentSlug?: string
  officeSlug?: string
  officeAgentId?: string
  /** Inline pixel-art sprite (`data:image/png…`) of the bound office character —
   *  present only while it is office-online, so the avatar shows the real face
   *  when connected and falls back to the initials monogram otherwise. */
  officeAvatarUrl?: string
  /** The bound office character's identity color (e.g. '#00d4ff'). */
  officeColor?: string
  /** The bound office character's CURRENT name in its office. A rename changes this
   *  but not the slug or the folder, so it wins over both as the headline. */
  officeAgentName?: string
  /** What the FOLDER says about whose it is, with no office asked: its office (the
   *  `<office>` segment of the app's workspace layout, or a stored binding's) and,
   *  for a stored binding, the character id. The office-character match goes by
   *  this when presence has not identified the folder (localMatch). */
  folderOffice?: string
  folderAgentId?: string
  /** The bound office character is its office's team leader (presence poll; undefined for
   *  local, non-office agents — they have no leader). Lists sort it first + badge it. */
  isLeader?: boolean
  /** This row is an office character being OPERATED locally (an interactive
   *  "Connect & operate" PTY in an app-owned office scratch dir), not a normal loop
   *  workspace. The Agents tab hides the destructive folder-delete Remove for these
   *  (deleting the scratch dir would nuke a live Operate session) and maps Stop to
   *  closing the Operate session. Set by the main-process readState. */
  officeOperate?: boolean
  /** When `activity === 'needs-auth'`, the provider's own reason (the reauth_required
   *  hook `message`, e.g. grok's "Not signed in… Please run: grok login"). Drives the
   *  provider-specific sign-in affordance's instruction text. */
  authMessage?: string
  /** The provider that raised the needs-auth (`grok-cli` / `grok-tui` / `claude…`) —
   *  selects the sign-in action (grok → `grok login`). Falls back to `provider`. */
  authProvider?: string
  /** Set with `activity === 'provider-wait'`: which provider is down and since when
   *  (from the loop's provider_unavailable hook lines; shared/providerOutage.ts). */
  providerWait?: ProviderWait
}

/**
 * The ONE status vocabulary, used everywhere in the app (and matched by the web
 * office): Working · Idle · Offline · Needs you — plus Stopped, only where a local
 * loop really is stopped. Sentence case, UI font. The finer reason (re-auth, rate
 * limit, stalled, timed out) lives in the colour, the tooltip and the attention
 * sentence (attentionSummary), never in a second set of status words.
 *   needs-auth / rate-limited → Needs you (only the user can unblock it; the
 *             same set as NEEDS_YOU_STATES, so the "N need you" count matches)
 *   stalled / crashed → Failed while the loop lives (it offers Retry); a crashed
 *             loop that has exited reads Stopped (see stateLabelForAgent)
 * `Offline` belongs to office characters (agentTableModel.characterStatus).
 */
export const STATE_LABEL: Record<Activity, string> = {
  working: 'Working',
  idle: 'Idle',
  stopped: 'Stopped',
  stalled: 'Failed',
  'needs-auth': 'Needs you',
  'rate-limited': 'Needs you',
  crashed: 'Failed',
  // Per agent this reads "Waiting for Grok" (stateLabelForAgent names the provider).
  'provider-wait': 'Waiting'
}

/** Kept as an alias of STATE_LABEL so older call sites read the same words. */
export const ACTIVITY_LABEL: Record<Activity, string> = STATE_LABEL

/**
 * The broad TRIAGE set — states worth the operator's eye, whether the agent is
 * blocked on the user (needs-auth / rate-limited) OR has failed (crashed /
 * stalled). Drives fleet SORT (float to top), the "not-dim" row treatment, and
 * the per-agent attention SUMMARY. It is deliberately NOT the "needs you" tally:
 * a crashed / retries-exhausted agent is a failure to retry, not one awaiting the
 * user — for that count use `needsUserAttention` / `NEEDS_YOU_STATES` below.
 */
export const ATTENTION_STATES = new Set<Activity>([
  'stalled',
  'needs-auth',
  'rate-limited',
  'crashed',
  'provider-wait'
])

/**
 * The GENUINE "needs you" set — the agent is blocked on the operator's input or
 * attention and cannot proceed without it:
 *   - needs-auth   → the user must re-authenticate (reauth_required)
 *   - rate-limited → the user's attention/action on a provider rate-limit pause
 * (A pending choice/question from the ask_user / choice-wizard would belong here
 * too; the app's Activity model does not yet carry that state — add it here when
 * it does, so this stays the one place "needs you" is defined.)
 *
 * This EXCLUDES terminal failure/stopped states — `crashed` (interrupted /
 * retries-exhausted / timed-out), `stalled`, `stopped` — which have their own
 * "!" / Retry affordance and must NOT inflate the "N need you" tally. It is the
 * SINGLE source for the toolbar "need you" pill, the rail "Needs you" chip (count
 * + filter + focus jump), and the per-agent needs-you row flag.
 */
export const NEEDS_YOU_STATES = new Set<Activity>(['needs-auth', 'rate-limited'])

/* ------------------------------------------------------------- predicates ---- */

/** True when the agent is worth the operator's eye (any TRIAGE state — includes
 *  failures). For the "needs you" COUNT use `needsUserAttention`, not this. */
export const isAttention = (a: AgentState): boolean => ATTENTION_STATES.has(a.activity)

/**
 * True ONLY when the agent genuinely NEEDS THE USER — it is blocked awaiting the
 * operator's input/attention (re-auth, rate-limit pause, or a pending choice).
 * A crashed / interrupted / retries-exhausted / stalled / stopped agent is NOT
 * "needing you" (it failed and offers Retry). This is the shared predicate behind
 * every "need you" tally/chip/badge so they can never diverge.
 */
export const needsUserAttention = (a: AgentState): boolean => NEEDS_YOU_STATES.has(a.activity)

/** Hard-error states (red wash) vs. soft attention states (amber wash). */
export const isError = (a: AgentState): boolean =>
  a.activity === 'crashed' || a.activity === 'stalled'

/** Whether a row's name should be dimmed (idle / stopped, no live work). */
export const isDim = (a: AgentState): boolean =>
  (a.activity === 'idle' || a.activity === 'stopped') && !a.running

export type WashTone = 'none' | 'amber' | 'red'
export function washTone(a: AgentState): WashTone {
  if (isError(a)) return 'red'
  if (isAttention(a)) return 'amber'
  return 'none'
}

/* ----------------------------------------------------------- UI derivations -- */

/** WORKING/IDLE/… pill variant reserved strictly for state (AgentRow). */
export function pillVariantFor(a: Activity): PillVariant {
  if (a === 'working') return 'green'
  if (a === 'crashed') return 'red'
  if (ATTENTION_STATES.has(a)) return 'amber'
  return 'neutral'
}

/**
 * The STATE color for an activity — the SINGLE source every status LABEL/badge
 * draws from (CharacterCard subtitle, FleetTable StateBadge, AgentRow meta), so
 * the same state never reads green in one view and grey in another (the R-E fix):
 *   working                       → --st-running (green)
 *   needs-auth / rate-limited     → --st-needsyou (amber)
 *   crashed / stalled             → --st-error   (red)
 *   idle / stopped (no live work) → --tx-4       (dim, receding)
 * Mirrors pillVariantFor's buckets — kept as a CSS-var string so a bare text
 * label can consume it directly without a Pill wrapper.
 */
export function stateColor(a: Activity): string {
  if (a === 'working') return 'var(--st-running)'
  if (a === 'needs-auth' || a === 'rate-limited' || a === 'provider-wait') return 'var(--st-needsyou)'
  if (a === 'crashed' || a === 'stalled') return 'var(--st-error)'
  return 'var(--tx-4)'
}

/** State-badge label for a StatusPill — same data as STATE_LABEL. */
export function stateLabel(a: Activity): string {
  return STATE_LABEL[a]
}

/**
 * The beautifui.dev STATUS TINT-PAIR variant for an activity — the SINGLE source
 * mapping the agent lifecycle onto the {ink,tint} status language rendered by the
 * StatusPill / StatusDot kit. It reuses the exact same buckets as pillVariantFor /
 * stateColor so the pill can never disagree with the row spine or the meta line:
 *   working                    → good  (online / running)
 *   needs-auth / rate-limited   → warn  (genuinely needs you)
 *   crashed / stalled           → crit  (error / interrupted)
 *   idle / stopped              → neutral (resting)
 * `info` (awaiting-you) is reserved for the future pending-choice state; `violet`
 * is provider-only (copilot). Note we deliberately keep a cleanly STOPPED agent
 * `neutral`, not crit — matching the app's existing dotStatus/stateColor model,
 * which the kit is instructed to reuse rather than re-alarm a normal stop.
 */
export type StatusVariant = 'good' | 'warn' | 'crit' | 'info' | 'violet' | 'neutral'
export function statusVariant(a: Activity): StatusVariant {
  if (a === 'working') return 'good'
  if (a === 'needs-auth' || a === 'rate-limited' || a === 'provider-wait') return 'warn'
  if (a === 'crashed' || a === 'stalled') return 'crit'
  return 'neutral'
}

/** One-call {variant,label} for a StatusPill from an agent — variant from the
 *  shared statusVariant map, label from the exit-code-aware state label. */
export function agentStatus(a: AgentState): { variant: StatusVariant; label: string } {
  return { variant: statusVariant(a.activity), label: stateLabelForAgent(a) }
}

/**
 * Plain-language reason for a loop exit code (R8). Raw exit codes are meaningless
 * to a customer and often contradict the status word (130 is an interrupt, not a
 * timeout), so we never surface the number as the primary explanation.
 */
/** CLI ≥1.6.0 `autodev start` exit when another loop / harness owns the workspace
 *  root lock (EX_TEMPFAIL) — mirrors main/loopExit.ts. Shown as a stop, not a crash. */
export const EXIT_ROOT_BUSY = 75

/** Stopped because another autodev loop / harness already owns this workspace. */
export function isRootBusyStop(a: AgentState): boolean {
  return a.activity === 'stopped' && !a.running && a.exitCode === EXIT_ROOT_BUSY
}

export function describeExit(code?: number | null): string {
  if (code == null) return ''
  switch (code) {
    case 0:
      return 'finished cleanly'
    case 124:
      return 'timed out'
    case 130:
      return 'interrupted'
    case 137:
      return 'killed'
    case 143:
      return 'stopped'
    case EXIT_ROOT_BUSY:
      return 'already running elsewhere'
    default:
      // "stopped (code 1)" read as a calm stop; the activity line then said
      // "Agent stopped — stopped (code 1)". It failed — say so, and keep the code for support.
      return `failed (exit code ${code})`
  }
}

/**
 * State-badge label, exit-code aware (R8). A "crashed" agent that was actually
 * interrupted (130) or terminated (143) reads STOPPED, not the timeout-implying
 * TIMED OUT — so the badge never disagrees with the exit reason shown elsewhere.
 */
export function stateLabelForAgent(a: AgentState): string {
  // A run the user (or the system) interrupted or terminated really is stopped. Any
  // other crashed run FAILED, whether or not its loop is still alive: the pill used
  // to say "Stopped" over a banner and a rail row that said "failed (exit code 1)".
  if (a.activity === 'crashed' && (a.exitCode === 130 || a.exitCode === 143))
    return STATE_LABEL.stopped
  if (a.activity === 'provider-wait') return waitingLabel(providerWaitOf(a))
  return STATE_LABEL[a.activity]
}

/** The agent's provider wait, or a stand-in named after its own provider. */
export function providerWaitOf(a: AgentState): ProviderWait {
  if (a.providerWait) return a.providerWait
  const family = providerFamily(a.provider)
  const label = family === 'opencode' ? 'OpenCode' : family === 'unknown' ? 'the provider' : family[0].toUpperCase() + family.slice(1)
  return { family, label, seenAt: 0 }
}

/** "Waiting for Grok" (= shared/providerOutage waitingLabel). */
function waitingLabel(w: Pick<ProviderWait, 'label'>): string {
  return `Waiting for ${w.label}`
}

/** Local "HH:MM" of an ISO time, '' when absent (= shared/providerOutage clockHHMM). */
export function clockHHMM(iso?: string): string {
  const t = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(t)) return ''
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** Two waits render the same (= shared/providerOutage sameWait; seenAt ignored). */
export function sameWait(a?: ProviderWait | null, b?: ProviderWait | null): boolean {
  if (!a || !b) return !a === !b
  return a.family === b.family && a.label === b.label && a.since === b.since && a.provider === b.provider &&
    a.nextTryAt === b.nextTryAt && a.attempt === b.attempt && a.message === b.message
}

/**
 * Map an AgentState onto the 4-token dot status used by the fleet table/tiles
 * (running / needs-you / error / idle). Note StatusDot also accepts an Activity
 * directly; this is the collapsed-to-4 variant fleet-helpers exposed.
 */
export function dotStatus(a: AgentState): 'running' | 'needs-you' | 'error' | 'idle' {
  if (a.activity === 'crashed' || a.activity === 'stalled') return 'error'
  if (a.activity === 'needs-auth' || a.activity === 'rate-limited' || a.activity === 'provider-wait') return 'needs-you'
  if (a.running || a.activity === 'working') return 'running'
  return 'idle'
}

export type MetaTone = 'default' | 'amber' | 'red' | 'idle'

/**
 * The meta / state line under an agent name in the rail. It carries only what
 * DIFFERS between sibling rows, in the STATE colour:
 *  - attention rows → a coloured human reason ("waiting on you" / "timed out" …);
 *  - default rows → the session id (last path hash) in dim mono.
 *
 * The provider and office no longer appear here: they live on the GROUP HEADER
 * (AgentRail), so repeating "grok · <hash>" down the whole rail — the identical-
 * info anti-pattern flagged in R2 — is gone. When a working row has a live task
 * we surface that instead of the bare id, since it's the most differentiating bit.
 */
export function rowMeta(a: AgentState, modelLabel?: string, advanced = true): { text: string; tone: MetaTone; mono: boolean } {
  // "needs sign-in", the words every other surface uses for this state — "waiting on
  // you" did not say for what.
  if (a.activity === 'needs-auth') return { text: 'needs sign-in', tone: 'amber', mono: false }
  if (a.activity === 'rate-limited') return { text: a.error || 'rate-limited', tone: 'amber', mono: false }
  if (a.activity === 'provider-wait') {
    const w = providerWaitOf(a)
    const at = clockHHMM(w.since)
    return { text: `${w.label} down${at ? ` since ${at}` : ''} · continues automatically`, tone: 'amber', mono: false }
  }
  if (a.activity === 'stalled') return { text: a.error || 'stalled · no output', tone: 'amber', mono: false }
  if (a.activity === 'crashed') {
    // (A fixed " · retry 2/2" used to follow: no retry count reaches the app, so
    // the figure was invented.)
    const retry = ''
    // Plain-language reason (never the raw exit code) so the row can't read
    // "TIMED OUT" while the code says something else (R8).
    const reason = describeExit(a.exitCode) || a.error || 'timed out'
    return { text: reason + retry, tone: 'red', mono: false }
  }
  if (isRootBusyStop(a)) return { text: 'already running elsewhere', tone: 'amber', mono: false }
  if (a.activity === 'idle' && a.tasks.remaining === 0)
    return { text: 'idle · all done', tone: 'idle', mono: false }
  if (a.activity === 'working' && a.currentTask)
    return { text: stripTaskHash(a.currentTask), tone: 'default', mono: false }
  // The distinguishing "provider · <model | shortid>" meta (R3). When a non-default
  // model is set we surface it (resolved to a friendly label by the caller) — the
  // single most useful differentiator across a large fleet; otherwise fall back to
  // the trailing id hash. The id/model is suppressed entirely when it would only
  // echo the name (an office folder whose basename IS the role, …/director).
  const prov = providerShort(a.provider)
  if (modelLabel) return { text: `${prov} · ${modelLabel}`, tone: 'default', mono: false }
  // Basic: the bare "provider · <slug-hash>" line is triple-encoded identity noise
  // (provider already rides the avatar ring; the hash is a machine id) — drop it.
  // Advanced restores the id line for support/differentiation across a large fleet.
  if (!advanced) return { text: '', tone: 'default', mono: true }
  const id = agentIdHash(a.path)
  if (id && id.toLowerCase() !== a.name.trim().toLowerCase())
    return { text: `${prov} · ${id}`, tone: 'default', mono: true }
  return { text: '', tone: 'default', mono: true }
}

/** Strip a leading "[7ef6ecb4…] " id token from a task title so the row shows
 *  only human text (the id already lives in the mono session-id line/header). */
export function stripTaskHash(task: string): string {
  return task.replace(/^\s*\[[0-9a-f]{6,}\W*\]\s*/i, '').trim() || task
}

/* ------------------------------------------------------------- formatting ---- */

/** Vendor family of a provider id (grok / claude / opencode / copilot). */
export function providerFamily(provider?: string): string {
  if (!provider) return 'unknown'
  return provider.split('-')[0].toLowerCase()
}

/** Short provider label, e.g. "claude-tui" → "claude" (falls back to "local"). */
export function providerShort(p?: string): string {
  return (p || '').split('-')[0] || 'local'
}

/**
 * A single canonical, human-readable headline for an agent, used by BOTH the Fleet
 * table and the Agents rail so the two never mix identity schemes (a human
 * "Casting Director" sitting next to a slug-hash "art-director-9f68d" or a bare
 * lowercase "director"). Names that are already human — they contain a space or an
 * uppercase letter — are kept verbatim; a bare slug / slug-hash is stripped of its
 * trailing id hash and Title-Cased. The raw slug-hash still lives on the dim mono
 * meta line (agentSlugId), never as the headline.
 */
export function agentHeadline(a: AgentState): string {
  // The office knows the character's real, current name — after a rename the slug
  // and the folder still spell the old one ("project-liaison-7a7a9").
  if (a.officeAgentName?.trim()) return a.officeAgentName.trim()
  const stripped = a.name.replace(/[-_](?=[0-9a-f]*\d)[0-9a-f]{4,12}$/i, '').trim()
  const src = (a.officeAgentSlug || stripped || a.name || '').trim()
  if (!src) return a.name
  if (/\s/.test(src) || /[A-Z]/.test(src)) return src
  return officeLabel(src)
}

/** The raw slug-hash folder id (basename of the workspace path) — the machine id
 *  shown as dim mono meta beneath the human headline, never inline in a sentence. */
export function agentSlugId(a: AgentState): string {
  return a.path.replace(/\/+$/, '').split('/').filter(Boolean).pop() || a.name
}

/**
 * Short attention badge label for the agent-detail header pill. It reads as a
 * demand for the operator ("INTERRUPTED" / "NEEDS AUTH"), never a calm "STOPPED" —
 * so a retrying/interrupted agent can't look complete. null when the agent isn't
 * in an attention state (the caller falls back to the normal state label).
 */
export function attentionTitle(a: AgentState): string | null {
  // Same vocabulary as every other badge (STATE_LABEL); the reason is in
  // attentionSummary.
  return ATTENTION_STATES.has(a.activity) ? stateLabelForAgent(a) : null
}

/**
 * A full-sentence attention summary for the main pane / inspector — WHAT went wrong
 * (and, implicitly, that it needs the operator). null when not in an attention
 * state (one exception: a stop because another loop/harness owns the workspace
 * root lock, CLI exit 75), so callers can fall back to "All tasks complete." only
 * when it's true.
 */
export function attentionSummary(a: AgentState): string | null {
  // The human headline (same as the rail/Fleet row), not the raw folder id.
  const who = agentHeadline(a)
  switch (a.activity) {
    case 'needs-auth':
      return `${who} needs you to sign in again before it can continue.`
    case 'rate-limited':
      return a.error || `${who} is rate-limited and waiting to retry.`
    case 'provider-wait': {
      const w = providerWaitOf(a)
      const at = clockHHMM(w.since)
      return `${who} is waiting for ${w.label}, which is unavailable${at ? ` since ${at}` : ''}. It keeps its task and continues automatically once ${w.label} recovers.`
    }
    case 'stalled':
      return a.error ? `${who} stalled: ${a.error}` : `${who} stalled with no output.`
    case 'crashed': {
      const interrupted = a.exitCode === 130 || a.exitCode === 143
      const base = interrupted ? `${who} was interrupted` : `${who} ${describeExit(a.exitCode) || 'stopped unexpectedly'}`
      // What to do next, in the sentence. The old tail, "— retries exhausted (2/2)",
      // was a fixed string (no retry count reaches the app) next to three buttons.
      const next = a.running ? 'Retry restarts it.' : 'It is not running now — Retry starts it again.'
      return `${base}. ${next}`
    }
    case 'stopped':
      return isRootBusyStop(a)
        ? `${who} didn't start: another autodev loop or harness already owns this workspace (.autodev/harness.lock). Stop that one first, then Start.`
        : null
    default:
      return null
  }
}

/** The trailing hash of a workspace basename, e.g. balance-analyst-d271e → d271e. */
export function agentIdHash(path: string): string {
  const base = path.replace(/\/+$/, '').split('/').filter(Boolean).pop() || ''
  const m = base.match(/-([0-9a-z]{4,12})$/i)
  return m ? m[1] : base
}

/** Last-two path segments — the compact rail/header label. */
export function shortPath(p?: string): string {
  if (!p) return ''
  const parts = p.replace(/\/+$/, '').split('/').filter(Boolean)
  return parts.slice(-2).join('/') || p
}

/** Prettify an office slug into a display name (no extra API round-trip). */
export function officeLabel(slug?: string): string {
  if (!slug) return ''
  return slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

/** Compact "done/total" tasks label. */
export function tasksLabel(t: AgentState['tasks']): string {
  return `${t.done}/${t.total}`
}

/** done/total as a 0..1 fraction (0 when no tasks). */
export function tasksFraction(t: AgentState['tasks']): number {
  if (!t.total) return 0
  return Math.max(0, Math.min(1, t.done / t.total))
}

/** Human elapsed string from a ms duration. `null` ⇒ em-dash. */
export function formatElapsed(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—'
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return `${h}h${m % 60}`
}

/* ----------------------------------------------------------- store helpers --- */

/**
 * Structural equality for two agent records — used by the store to keep snapshot
 * references stable across a poll that returned identical data (so useSyncExternal
 * Store subscribers don't re-render on every 5s tick). Compares every field the
 * views read, including the nested tasks counters.
 */
export function agentEqual(a: AgentState, b: AgentState): boolean {
  return (
    a.path === b.path &&
    a.name === b.name &&
    a.provider === b.provider &&
    a.effectiveProvider === b.effectiveProvider &&
    a.alwaysOpenSessions === b.alwaysOpenSessions &&
    a.model === b.model &&
    a.sessionName === b.sessionName &&
    a.wsUrl === b.wsUrl &&
    a.running === b.running &&
    a.external === b.external &&
    a.online === b.online &&
    a.activity === b.activity &&
    a.tasks.total === b.tasks.total &&
    a.tasks.remaining === b.tasks.remaining &&
    a.tasks.done === b.tasks.done &&
    a.currentTask === b.currentTask &&
    // lastOutput deliberately NOT compared — it changes on every output write and
    // is served separately (agentStore.useAgentLastOutput), so an output-only change
    // keeps the agent object and re-renders nothing but the Activity pane.
    a.error === b.error &&
    a.exitCode === b.exitCode &&
    a.officeAgentSlug === b.officeAgentSlug &&
    a.officeSlug === b.officeSlug &&
    a.officeAgentId === b.officeAgentId &&
    a.officeAvatarUrl === b.officeAvatarUrl &&
    a.officeColor === b.officeColor &&
    a.officeAgentName === b.officeAgentName &&
    a.folderOffice === b.folderOffice &&
    a.folderAgentId === b.folderAgentId &&
    a.officeOperate === b.officeOperate &&
    !!a.isLeader === !!b.isLeader &&
    sameWait(a.providerWait, b.providerWait)
  )
}

/**
 * This character runs on ANOTHER computer — said only when the office's host report
 * names a different machine (`runsOn: 'elsewhere'`) while it is online and no loop
 * for it was found here. Starting it here would make a second copy that takes the
 * office connection away from the first.
 *
 * "No loop found here" alone proves nothing: loops the app did not start are only
 * detected on Linux for the same OS user. A terminal `autodev start` on macOS or
 * Windows is on THIS computer and reads `localLoop: false`. When the office did not
 * say where it runs, the answer is "can't tell" → false: the user gets the login
 * command and the retry (on one machine the CLI's workspace lock refuses a second loop).
 */
export function runsElsewhere(a: { online?: boolean; localLoop?: boolean; officeOperate?: boolean; runsOn?: 'here' | 'elsewhere' } | null | undefined): boolean {
  return !!a && a.online === true && a.localLoop === false && a.runsOn === 'elsewhere' && !a.officeOperate
}
export const RUNS_ELSEWHERE_NOTE = 'Running on another computer'

/** The sentence `agent:start` returns when it refuses a character that runs elsewhere. */
export const RUNS_ELSEWHERE_REFUSAL = 'runs on another computer, so it is not started here.'

/**
 * What `agent:start` handed back. A refusal is `{ error }`; a start that was
 * accepted (`{ ok: true }`, including one the workspace lock will later exit 75)
 * is undefined — the caller shows a refusal at the button instead of swallowing it.
 */
export function startRefusal(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined
  const err = (result as { error?: unknown }).error
  return typeof err === 'string' && err.trim() ? err : undefined
}

/**
 * After a retry spawned a second loop into a folder whose loop this app could
 * not see. Exit 75 is the CLI's workspace lock refusing that second loop — the
 * child is gone (`localLoop` false). While the child is still in its lock wait,
 * this stays pending.
 */
export function unseenRetrySettled(s: { localLoop?: boolean; exitCode?: number | null } | null | undefined): 'locked' | 'pending' {
  if (s && s.localLoop === false && s.exitCode === EXIT_ROOT_BUSY) return 'locked'
  return 'pending'
}

/**
 * How a retry reads the string `agent:start` refused with.
 * The workspace lock is not one of those strings — it shows up later as exit 75.
 * A move in progress ("your workspace folder is being changed") must not match.
 */
export function retryStartKind(err: string): 'elsewhere' | 'locked' | 'other' {
  if (/another computer/i.test(err)) return 'elsewhere'
  if (/harness\.lock/i.test(err)) return 'locked'
  return 'other'
}

/** What a retry says when the workspace lock refused the second loop. Not "Restarted". */
export const UNSEEN_LOOP_LOCK_NOTE = 'Not restarted. A loop is already running in this folder, and the workspace lock refused a second one. Sign in on this computer; that loop carries on.'

/**
 * Sign-in help for a character that has no folder on this computer. There is no
 * loop here to restart and no retry button — it may be running somewhere else.
 */
export function reauthNoFolderText(label: string): string {
  return `There is no folder for this character on this computer, so there is nothing to restart here. It may be running somewhere else — sign in to ${label} on the computer that runs it.`
}
