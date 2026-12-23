/**
 * The global toast's rules, kept apart from React so they can be tested.
 *
 * One toast at a time, bottom centre. Before this module every toast — a one-word
 * "Copied" and a three-line "2 agents not started: …" alike — vanished after 4
 * seconds with no way to keep it or close it, and a second identical toast restarted
 * the first (a bulk action that failed twice looked like two messages).
 */
export interface ToastState {
  /** Changes only when a DIFFERENT message replaces the shown one. */
  id: number
  msg: string
  err: boolean
  /** How long it stays once nothing is hovering or focusing it (ms). */
  ms: number
}

const INFO_MIN_MS = 4000
const ERROR_MIN_MS = 8000
const MAX_MS = 20000
/** A comfortable reading pace: ~15 characters a second, on top of a second to notice it. */
const MS_PER_CHAR = 65

/** How long a toast stays. An error stays longer: it carries the reason and the fix. */
export function toastDuration(msg: string, err: boolean): number {
  const reading = 1000 + msg.trim().length * MS_PER_CHAR
  return Math.min(MAX_MS, Math.max(err ? ERROR_MIN_MS : INFO_MIN_MS, reading))
}

/**
 * The toast to show after `incoming` arrives while `prev` is (maybe) on screen.
 * The same message again keeps the SAME toast (same id, so it does not animate in a
 * second time) and only renews its time. A different message replaces it.
 */
export function nextToast(prev: ToastState | null, incoming: { msg: string; err?: boolean }): ToastState | null {
  const msg = String(incoming.msg ?? '').trim()
  if (!msg) return prev
  const err = !!incoming.err
  if (prev && prev.msg === msg && prev.err === err) return { ...prev }
  return { id: (prev?.id ?? 0) + 1, msg, err, ms: toastDuration(msg, err) }
}
