/**
 * The CLI's workspace-lock exit, shared by the main process and the renderer.
 * CLI ≥1.6.0 takes `.autodev/harness.lock` and exits 75 (EX_TEMPFAIL) when
 * another live loop or harness still owns it. That is "already running here",
 * not a crash.
 */

/** CLI EXIT_ROOT_BUSY (commands/start.ts). */
export const EXIT_ROOT_BUSY = 75

export const ROOT_BUSY_MESSAGE =
  'Already running in this workspace — another autodev loop or harness owns it (.autodev/harness.lock). Stop that one first, then Start.'
