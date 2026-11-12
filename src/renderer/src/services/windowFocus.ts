/**
 * services/windowFocus.ts — the SINGLE "is the app being looked at right now?"
 * signal, shared by every focus-gated poller.
 *
 * ── Why ──────────────────────────────────────────────────────────────────────
 * The app keeps all views mounted (display:none) and several always-on timers
 * (local /proc + fs discovery, office presence). On a software-GPU VNC box those
 * timers burn CPU even when the window is blurred or hidden, where sub-10s
 * freshness buys nothing. This module derives ONE boolean — "active" = the window
 * has OS focus AND the document is visible — from the main-process `window:focus`
 * IPC (BrowserWindow focus/blur), the DOM `focus`/`blur` events (a reliable
 * in-renderer backup) and `document.visibilityState` (covers minimise / hidden).
 *
 * It also owns the BODY-LEVEL idle signal: `<html>` gets the `app-blurred` class
 * whenever the app is not active OR has seen no DOM input for INPUT_IDLE_MS, which
 * the CSS uses to PAUSE (never remove) the infinite "live/working" animations so an
 * idle or passively-watched window stops compositing frames. The input-idle half is
 * what makes this work under headless Xvnc, where the window never loses focus and
 * the main-process powerMonitor idle never trips. Animations resume instantly on any
 * input/refocus; prefers-reduced-motion still wins. Data pollers are gated on
 * `active` only (not input-idle), so a passively-watched office keeps refreshing.
 *
 * Listeners are installed ONCE at module load (not per hook), so the body signal is
 * always maintained even when no component subscribes.
 */
import { useSyncExternalStore } from 'react'

type FocusApi = {
  onWindowFocus?: (cb: (focused: boolean) => void) => (() => void)
  onWindowIdle?: (cb: (idle: boolean) => void) => (() => void)
}
const api = (): FocusApi => ((window as unknown as { api?: FocusApi }).api ?? {})

const hasDom = typeof window !== 'undefined' && typeof document !== 'undefined'

// Seed from the live truth so we never start wrong (the first `focus` IPC may not
// arrive until the user interacts). document.hasFocus() reflects renderer focus.
let focused = hasDom ? document.hasFocus() : true
let docVisible = hasDom ? document.visibilityState !== 'hidden' : true
// `systemIdle` — nobody has touched the machine for a while (main powerMonitor).
// On a headless VNC box the window is focused+visible forever, so without this
// the app would NEVER pause; idle is the signal that actually trips there. It is
// ANDed into `active`: the app is "active" only when focused, visible AND someone
// is present. Resets to false the instant input resumes (window:idle false).
let systemIdle = false
let active = focused && docVisible && !systemIdle
// `inputIdle` — the Xvnc-proof presence signal, used ONLY to pause the infinite
// "live/working" CSS animations (never to gate data pollers, so a passively-watched
// office keeps refreshing). powerMonitor.getSystemIdleTime() — which feeds
// `systemIdle` — returns 0 under headless Xvnc (no XScreenSaver), so on those boxes
// `systemIdle` never trips and those animations composite forever at pure software-
// raster CPU cost. This flag instead watches real DOM input (VNC forwards it to X,
// so the renderer does receive it) and goes true after INPUT_IDLE_MS with no
// pointer/key/wheel/touch; the next input clears it. It drives `animPaused` below.
let inputIdle = false
// Whether the idle-animation pause (<html>.app-blurred) is currently applied. A
// superset of "not active": animations also pause on input-idle, which the poller
// gate (`active`) deliberately ignores.
let animPaused = !active

const listeners = new Set<() => void>()

/**
 * Reflect state onto <html> + wake subscribers. Two distinct verdicts:
 *  • `animPaused` (→ `app-blurred`) pauses the infinite CSS animations — tripped by
 *    blur/hide/systemIdle OR input-idle, so it engages even on an always-focused
 *    Xvnc window where only input-idle ever moves.
 *  • `active` gates the data pollers — focus + visible + !systemIdle only, so a
 *    passively-watched office keeps refreshing even while its animations are paused.
 */
function recompute(): void {
  const nextActive = focused && docVisible && !systemIdle
  const nextPaused = !nextActive || inputIdle
  if (hasDom && nextPaused !== animPaused) {
    animPaused = nextPaused
    try { document.documentElement.classList.toggle('app-blurred', animPaused) } catch { /* ignore */ }
  }
  if (nextActive === active) return
  active = nextActive
  listeners.forEach((cb) => cb())
}

if (hasDom) {
  // Primary: the main process's authoritative BrowserWindow focus/blur.
  try { api().onWindowFocus?.((f) => { focused = f; recompute() }) } catch { /* no bridge (tests) */ }
  // System idle (powerMonitor) — the real presence signal on an always-focused VNC
  // window. Pauses animations/pollers after IDLE_THRESHOLD_S of no input anywhere.
  try { api().onWindowIdle?.((idle) => { systemIdle = idle; recompute() }) } catch { /* no bridge (tests) */ }
  // Backup: the renderer's own window focus/blur (fires on webContents focus too).
  window.addEventListener('focus', () => { focused = true; recompute() })
  window.addEventListener('blur', () => { focused = false; recompute() })
  // Hidden / minimised / tab-backgrounded.
  document.addEventListener('visibilitychange', () => {
    docVisible = document.visibilityState !== 'hidden'
    recompute()
  })
  // Renderer-side input-idle detector (drives `inputIdle` → animation pause). VNC
  // forwards real input to the X server, so these DOM events fire on a headless box
  // where the main-process powerMonitor idle never does. Capture + passive so it
  // observes every event cheaply without affecting handling.
  const INPUT_IDLE_MS = 60_000
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  const armIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => { if (!inputIdle) { inputIdle = true; recompute() } }, INPUT_IDLE_MS)
  }
  const onUserInput = (): void => {
    if (inputIdle) { inputIdle = false; recompute() }
    armIdle()
  }
  for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const) {
    window.addEventListener(ev, onUserInput, { passive: true, capture: true })
  }
  armIdle() // start the countdown so a never-touched window idles on its own
  // Apply the initial body signal.
  try { document.documentElement.classList.toggle('app-blurred', animPaused) } catch { /* ignore */ }
}

/** Imperative read — "is the window focused AND the document visible?" */
export function isWindowActive(): boolean {
  return active
}

/** Subscribe to active-state changes; returns an unsubscribe. */
export function subscribeWindowActive(cb: () => void): () => void {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

/**
 * useWindowActive() → boolean
 * True while the window has OS focus AND the document is visible. Re-renders only
 * when that verdict flips. Pair with a tab-visible flag for per-view gating.
 */
export function useWindowActive(): boolean {
  return useSyncExternalStore(subscribeWindowActive, isWindowActive, () => true)
}
