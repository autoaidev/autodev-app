/**
 * Persisted "a sign-out still owes clean-up" record (`<userData>/logout-pending.json`).
 *
 * Sign-out always drops the token and strips office API keys at once — except for
 * dirs inside a workspace root while a move / recovery / office op is touching
 * them. Those dirs (and the workspace-folder purge) are owed until it ends. The
 * debt must survive a quit/crash (so it is a file, not a flag in memory), and on an
 * account switch the OLD account's keys in those dirs must be stripped before the
 * new login provisions anything.
 *
 * Electron-free (fs only) so it is unit-testable.
 */
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, chmodSync } from 'fs'

export interface LogoutPending { at: string; dirs: string[] }

export function readLogoutPending(file: string): LogoutPending | null {
  try {
    if (!existsSync(file)) return null
    const j = JSON.parse(readFileSync(file, 'utf8'))
    const dirs = Array.isArray(j?.dirs) ? j.dirs.filter((x: unknown) => typeof x === 'string' && x) : []
    return { at: typeof j?.at === 'string' ? j.at : '', dirs }
  } catch {
    // Unreadable/corrupt: still a pending purge (fail toward cleaning up).
    return { at: '', dirs: [] }
  }
}

/** Record (merge) a pending clean-up. Atomic, owner-only. */
export function writeLogoutPending(file: string, dirs: string[]): void {
  const cur = readLogoutPending(file)
  const all = [...new Set([...(cur?.dirs ?? []), ...dirs])]
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), dirs: all }, null, 2), { mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch { /* best effort */ }
  renameSync(tmp, file)
}

export function clearLogoutPending(file: string): void {
  try { unlinkSync(file) } catch { /* gone */ }
}
