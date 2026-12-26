/**
 * Connect must not kill a folder's loop until every operate() check has passed.
 * A terminal `autodev office` (or any loop this app did not start) stays up when
 * auth, bind, the Node gate, or LOOP_WOULD_JOIN fails. The lock wait happens
 * only after those checks, and only then is the new session handed back.
 */

export interface PreviousLoop {
  path: string
  provider?: string
}

export async function handoffOperate<T extends { ok: true }>(opts: {
  path: string | null
  /** A loop was visible before the checks. releaseLock's return is authoritative. */
  loopRunning: boolean
  alreadyOperating: boolean
  provider?: string
  /** Every operate() check. Must not stop a loop. */
  prepare: () => Promise<{ error: string } | T>
  /**
   * Stop the old loop and resolve only after the lock is free.
   * true = a loop was actually stopped.
   */
  releaseLock: () => Promise<boolean>
  /** The new session. Called only after releaseLock resolves. */
  launch?: (prepared: T) => Promise<{ error: string } | T>
}): Promise<
  | (T & { previousLoop?: PreviousLoop })
  | { error: string; restartPrevious?: PreviousLoop }
> {
  const prepared = await opts.prepare()
  if (!prepared || typeof prepared !== 'object' || !('ok' in prepared) || prepared.ok !== true) {
    const error = prepared && typeof prepared === 'object' && 'error' in prepared && prepared.error
      ? prepared.error
      : 'Could not prepare the operate workspace'
    return { error }
  }
  // Nothing was stopped on the way into this branch. A throw here is the
  // caller's to turn into "Restart previous" — the loop may already be gone.
  let stopped = false
  if (opts.path && !opts.alreadyOperating) stopped = (await opts.releaseLock()) === true
  const previousLoop: PreviousLoop | undefined = stopped && opts.path
    ? { path: opts.path, ...(opts.provider ? { provider: opts.provider } : {}) }
    : undefined
  if (!opts.launch) return previousLoop ? { ...prepared, previousLoop } : prepared
  const launched = await opts.launch(prepared)
  if (!launched || typeof launched !== 'object' || !('ok' in launched) || launched.ok !== true) {
    const error = launched && typeof launched === 'object' && 'error' in launched && launched.error
      ? launched.error
      : 'Could not start the session'
    // The old loop is gone. The caller shows `error` and offers Restart previous.
    if (previousLoop) return { error, restartPrevious: previousLoop }
    return { error }
  }
  return previousLoop ? { ...launched, previousLoop } : launched
}
