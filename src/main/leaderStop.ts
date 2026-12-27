import { spawn } from 'child_process'
import { resolveCliJs, nodeRunner } from './cli'

/**
 * Reap a grok agent's DETACHED leader + keepalive backend for a workspace `root`
 * via the bundled CLI's hidden `leader-stop <root>` (see autodev-cli
 * commands/leaderStop.ts). The CLI reads `<root>/.autodev/leader.json` and reaps
 * BOTH pid-trees (`pid` = the leader daemon, `keepalivePid` = the session holder)
 * BY PID, then removes the socket / sid / json. This is the ONLY portable reap:
 * once the loop exits the detached leader/keepalive reparent to init and are no
 * longer descendants of anything we can walk, and `grok leader kill` cannot see a
 * per-socket relay-on-demand leader — so we reap by the pids the CLI recorded.
 *
 * Called on every FULL teardown (office stop / remove / quit) for each grok
 * agent workspace, so the always-open feature never leaks detached daemons.
 *
 * Best-effort ONLY: fire-and-forget, never throws, never blocks the stop flow.
 * A no-op (exit 0, "no live grok leader") when there is no leader.json — so it is
 * safe to call for any grok workspace regardless of whether a leader was spawned.
 *
 * `detached: true` (the default) is what makes the QUIT reap correct: on
 * `before-quit` the app process is about to exit, and a non-detached child would
 * be torn down with it before it finished reaping. A detached + unref'd reaper
 * runs to completion independently, so the leader/keepalive are killed even as the
 * app exits. It is harmless for the app-stays-alive case too (it just exits after
 * reaping), so we use it uniformly.
 *
 * Returns a promise that resolves once the reaper exits (never rejects). Callers
 * on the teardown path ignore it; a restart waits on it (bounded) so the new
 * loop does not adopt the leader that is being reaped.
 */
export function reapGrokLeader(root: string, opts?: { detached?: boolean }): Promise<void> {
  try {
    const r = String(root ?? '').trim()
    if (!r) return Promise.resolve()
    const cliJs = resolveCliJs()
    if (!cliJs) return Promise.resolve()
    const { cmd, baseEnv, error: nodeError } = nodeRunner()
    if (nodeError || !cmd) return Promise.resolve()
    const detached = opts?.detached !== false
    const child = spawn(cmd, [cliJs, 'leader-stop', r], {
      env: baseEnv,
      windowsHide: true,
      detached,
      stdio: 'ignore'
    })
    // Detach from our lifecycle; a spawn failure must never surface. The promise
    // settles when the reaper is done (or failed to spawn) and never rejects, so a
    // caller that must not race the reap (Restart → start) can wait for it.
    const done = new Promise<void>((resolve) => {
      child.once('exit', () => resolve())
      child.once('error', () => resolve())
    })
    child.on('error', () => {})
    child.unref?.()
    return done
  } catch {
    /* best-effort — a failed reap must never block or throw in the teardown flow */
    return Promise.resolve()
  }
}
