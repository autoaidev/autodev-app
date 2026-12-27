/**
 * What the office character card and the bottom-panel agent tab show for
 * Operate / Stop. Pure (no React) so the node tests load it directly.
 *
 * Stop is a real control on the card and on the tab whenever the agent is
 * running, starting, failing, or stuck — not only an item inside the ⋯ menu,
 * and not only after some other click has refreshed the card.
 */

export interface StopInput {
  /** This app owns a live session it can kill. */
  running?: boolean
  /** Operate/start was just requested, or a pane exists but is not up yet. */
  starting?: boolean
  /** A stop was requested and the agent has not left the stoppable phase. */
  stopping?: boolean
  /** Local activity word (crashed, stalled, working, …). */
  activity?: string
  /** The pane ended in an error (crash, lock, missing runtime) — not a clean exit. */
  failed?: boolean
  /** Office status line, used when there is no structured activity. */
  status?: string
  /** Online somewhere this app does not manage. No Stop (we cannot kill it). */
  elsewhere?: boolean
  /** Runs on a cloud VM this computer does not start. */
  cloud?: boolean
}

function statusSays(status: string | undefined, re: RegExp): boolean {
  return re.test(status || '')
}

/** A local loop that is up (not idle, stopped, or crashed). Crashed/stalled are handled separately. */
function loopIsUp(activity: string): boolean {
  return activity === 'working' || activity === 'rate-limited' || activity === 'provider-wait'
}

/** True when the card and the agent's tab must show a Stop control. */
export function agentNeedsStop(input: StopInput): boolean {
  if (input.stopping) return true
  const activity = (input.activity || '').toLowerCase()
  const failed = !!input.failed || activity === 'crashed' || statusSays(input.status, /\b(failed|failure|crashed|crash)\b/i)
  const stuck = activity === 'stalled' || statusSays(input.status, /\b(stuck|stalled|hung|wedged)\b/i)
  // A session this app itself is running is stoppable even when presence also
  // says the character is live somewhere else. A loop on another machine, or a
  // cloud VM, is not — there is nothing here to kill.
  if (input.elsewhere || input.cloud) return !!(input.running || input.starting)
  return !!(input.running || input.starting || failed || stuck || loopIsUp(activity))
}

/** Lifecycle only. A poll that rewrites "Working… · 12s" must not close the menu. */
export function menuCloseToken(input: { running?: boolean; busy?: boolean; stopping?: boolean; failed?: boolean; stuck?: boolean }): string {
  return `${input.running ? 1 : 0}:${input.busy ? 1 : 0}:${input.stopping ? 1 : 0}:${input.failed ? 1 : 0}:${input.stuck ? 1 : 0}`
}

export function operateButtonState(input: { connected: boolean; pending: boolean }): { label: string; disabled: boolean } {
  if (input.pending) return { label: 'Connecting…', disabled: true }
  return { label: input.connected ? 'Operate' : 'Connect', disabled: false }
}

export function stopButtonState(input: { pending: boolean; verb?: 'Stop' | 'Close' }): { label: string; disabled: boolean } {
  const close = input.verb === 'Close'
  return input.pending
    ? { label: close ? 'Closing…' : 'Stopping…', disabled: true }
    : { label: close ? 'Close' : 'Stop', disabled: false }
}

/**
 * A bottom-panel Stop whose character is gone. The click closes the tab.
 * A log tab only hides the view, so the label says Close. A pty tab still
 * ends the session, so it stays Stop.
 */
export function tabStopWhenMissing(kind: string, agentFound: boolean): { closeTab: boolean; verb: 'Stop' | 'Close' } {
  if (agentFound) return { closeTab: false, verb: 'Stop' }
  return { closeTab: true, verb: kind === 'log' ? 'Close' : 'Stop' }
}

/**
 * Bottom-panel tab. A session tab is the user's own conversation and is not
 * stopped from here. A pty tab stops while it is live, still connecting,
 * failed, or still online after the pane ended (stuck). A log tab is a running
 * loop and always offers Stop.
 */
export function tabShowsStop(
  kind: string,
  opts: { ended?: boolean; failed?: boolean; online?: boolean } = {}
): boolean {
  if (kind === 'session') return false
  if (kind === 'log') return true
  if (kind !== 'pty') return false
  if (!opts.ended) return true
  return !!(opts.failed || opts.online)
}
