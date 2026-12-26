import { spawn } from 'child_process'
import { resolveCliJs, nodeRunner } from './cli'

/**
 * Reap a process's WHOLE tree cross-platform via the bundled CLI's
 * `kill-tree <pid>` (which runs `taskkill /PID <pid> /T /F` on win32, and a
 * tree walk elsewhere). This is the ONLY portable way to kill a loop's grok
 * child tree on Windows, where the app's own /proc-based descendant reaping
 * (AgentManager._descendantPids) finds nothing.
 *
 * `killTree` is fire-and-forget: never throws, never blocks the caller, and
 * no-ops when the pid is missing/invalid or the CLI can't be resolved.
 * `killTreeSettled` is the same reap, but it resolves when that process exits
 * (or after a few seconds). Connect has to await it before killing the loop
 * pid: on Windows that next kill is TerminateProcess, and `taskkill /T` does
 * not follow children that have already reparented.
 * Idempotent — safe to call alongside SIGKILL fallbacks on any platform.
 */
const KILL_TREE_WAIT_MS = 8000

function spawnKillTree(pid: number | undefined, wait: boolean): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, KILL_TREE_WAIT_MS)
    if (!wait) timer.unref?.()
    try {
      if (!pid || pid <= 1) { done(); return }
      const cliJs = resolveCliJs()
      if (!cliJs) { done(); return }
      const { cmd, baseEnv, error: nodeError } = nodeRunner()
      if (nodeError || !cmd) { done(); return }
      const child = spawn(cmd, [cliJs, 'kill-tree', String(pid)], {
        env: baseEnv,
        windowsHide: true,
        detached: false,
        stdio: 'ignore'
      })
      child.on('error', done)
      child.on('exit', done)
      // A caller that does not await must not keep the app alive on quit.
      // A caller that awaits keeps this handle until the reap exits.
      if (!wait) child.unref?.()
    } catch {
      done()
    }
  })
}

export function killTree(pid: number | undefined): void {
  void spawnKillTree(pid, false)
}

/** Same reap as `killTree`, resolving when it finishes or the wait expires. */
export function killTreeSettled(pid: number | undefined): Promise<void> {
  return spawnKillTree(pid, true)
}
