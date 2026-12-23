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

type TimerApi = { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void }
const REAL_TIMERS: TimerApi = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }

/**
 * The one toast on screen and its clock, outside React.
 *
 * The clock and the "wait while it is hovered or focused" flags used to live in the
 * component, which went wrong twice: the flags survived when a DIFFERENT message
 * replaced the one being hovered (its element was removed, so no mouseleave or blur
 * ever came and the new toast never left), and the timer restarted on every render
 * of the app shell. Here a new message starts with no holds, and nothing but
 * show / hold / dismiss touches the timer.
 */
export class ToastController {
  private toast: ToastState | null = null
  private holds = new Set<'hover' | 'focus'>()
  private timer: unknown = null

  private readonly onChange: (t: ToastState | null) => void
  private readonly timers: TimerApi

  constructor(onChange: (t: ToastState | null) => void, timers: TimerApi = REAL_TIMERS) {
    this.onChange = onChange
    this.timers = timers
  }

  get current(): ToastState | null { return this.toast }
  get held(): boolean { return this.holds.size > 0 }

  /** Show a message. The same one again renews its time; a different one starts clean. */
  show(incoming: { msg: string; err?: boolean }): void {
    const next = nextToast(this.toast, incoming)
    if (!next || next === this.toast) return
    const replaced = !this.toast || next.id !== this.toast.id
    // The old element is gone, and with it the pointer / focus that held it.
    if (replaced) this.holds.clear()
    this.toast = next
    this.arm()
    if (replaced) this.onChange(next)
  }

  /** The pointer or the keyboard focus entered (true) or left (false) the toast. */
  hold(kind: 'hover' | 'focus', on: boolean): void {
    if (!this.toast || this.holds.has(kind) === on) return
    if (on) this.holds.add(kind)
    else this.holds.delete(kind)
    this.arm()
  }

  dismiss(): void {
    this.stop()
    this.holds.clear()
    if (!this.toast) return
    this.toast = null
    this.onChange(null)
  }

  private stop(): void {
    if (this.timer !== null) this.timers.clear(this.timer)
    this.timer = null
  }

  /** (Re)start the clock for the current toast, unless something holds it. */
  private arm(): void {
    this.stop()
    if (!this.toast || this.held) return
    this.timer = this.timers.set(() => { this.timer = null; this.dismiss() }, this.toast.ms)
  }
}
