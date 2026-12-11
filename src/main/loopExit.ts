/**
 * How the app reads an `autodev start` loop's exit code.
 *
 * CLI ≥1.6.0 takes a workspace root lock (.autodev/harness.lock) on start. When
 * another live loop owns the workspace — another `autodev start`, an `autodev
 * harness serve`, or an `autodev harness stdio` host — the new loop waits for it
 * (shutdownTimeout + 1.5 s, ~4.5 s by default) and then exits 75 (EX_TEMPFAIL).
 * That is "already running here", not a crash: no crash retry, no red badge.
 * (The office-presence duplicate path still exits 0 = a clean end.)
 */

/** CLI EXIT_ROOT_BUSY (commands/start.ts): another loop/harness owns the workspace. */
export const EXIT_ROOT_BUSY = 75

export const ROOT_BUSY_MESSAGE =
  'Already running in this workspace — another autodev loop or harness owns it (.autodev/harness.lock). Stop that one first, then Start.'

/**
 * Restart overlap budget. A restart is stop → short gap → start, and the old loop
 * may still be shutting down (SIGINT/SIGTERM, then the app's SIGKILL fallback at
 * 4 s) while holding the root lock. start() waits up to this long for our own
 * previous child to exit before spawning, so the new loop never has to sit out the
 * CLI's ~4.5 s lock wait (or give up with 75) behind its predecessor.
 */
export const RESTART_EXIT_WAIT_MS = 5_000

export type LoopExitKind = 'clean' | 'root-busy' | 'crash'

/** Classify an UNEXPECTED loop exit (user stops are handled before this). */
export function classifyLoopExit(code: number | null): LoopExitKind {
  if (code === 0) return 'clean'
  if (code === EXIT_ROOT_BUSY) return 'root-busy'
  return 'crash'
}
