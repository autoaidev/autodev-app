/**
 * Run startup-deferrable work AFTER the main window has painted, so it never competes
 * with the first screen (pure: no electron import, so it is unit-testable with a fake
 * webContents).
 *
 * Fires `fn` once, `delayMs` after the window's first `did-finish-load` (or right away
 * + delay when the page already finished loading). A `maxWaitMs` failsafe fires it
 * anyway if the load event never arrives (load error, window destroyed), so deferred
 * work — the auto-update check, the model-catalog refresh — can be postponed but
 * never lost.
 */

export interface LoadEmitter {
  isLoading?: () => boolean
  once(event: 'did-finish-load', cb: () => void): unknown
}

export interface DeferTimers {
  setTimeout: (cb: () => void, ms: number) => unknown
  clearTimeout: (h: unknown) => void
}

const realTimers: DeferTimers = {
  setTimeout: (cb, ms) => {
    const h = setTimeout(cb, ms)
    // Never keep the process alive just for deferred startup work.
    ;(h as { unref?: () => void }).unref?.()
    return h
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

export function runAfterFirstLoad(
  wc: LoadEmitter | null | undefined,
  delayMs: number,
  fn: () => void,
  opts: { maxWaitMs?: number; timers?: DeferTimers } = {}
): void {
  const timers = opts.timers ?? realTimers
  let done = false
  let failsafe: unknown = null
  const fire = (): void => {
    if (done) return
    done = true
    if (failsafe != null) timers.clearTimeout(failsafe)
    try { fn() } catch (e) { console.warn('[deferredStart] task failed:', e) }
  }
  const arm = (): void => { timers.setTimeout(fire, Math.max(0, delayMs)) }
  if (!wc) { arm(); return }
  let loading = true
  try { loading = wc.isLoading ? wc.isLoading() : true } catch { loading = true }
  if (!loading) { arm(); return }
  wc.once('did-finish-load', arm)
  failsafe = timers.setTimeout(fire, Math.max(delayMs, opts.maxWaitMs ?? 30_000))
}
