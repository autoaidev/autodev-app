/**
 * Folder REMOVAL decisions — an ALLOWLIST: a recursive delete is allowed only for
 * a path strictly inside a known AutoDev workspace root (both realpath-resolved),
 * that is not equal to, inside, or containing any folder a character is (or was)
 * attached to (realpath-resolved too). Everything else is only stopped and
 * untracked ("removed from AutoDev, folder kept") or refused outright. The
 * denylist (characterFolders.deleteBlockedReason + AgentManager's root/home/
 * operate checks) stays as a second layer.
 *
 * Used by AgentManager.removeFolder (Agents-tab Remove), office:removeOffice,
 * office:deleteAgent and the hosted-office removal — all driven through the
 * functions below so the tests exercise the same code.
 *
 * Electron-free; no sibling value imports (node --test).
 */
import * as nodePath from 'path'
import { realpathSync } from 'fs'

export type RemovalDecision =
  | { action: 'delete'; real: string }
  | { action: 'untrack'; reason: string }
  | { action: 'refuse'; reason: string }

export interface RemovalCtx {
  /** Known AutoDev workspace roots (current, legacy, default). */
  roots: string[]
  /** Folders that are or were attached; null = the map is corrupt (prove nothing). */
  attached: string[] | null
  win?: boolean
}

function real(p: string): string {
  try { return realpathSync.native(p) } catch { /* missing — resolve its parent */ }
  const parent = nodePath.dirname(nodePath.resolve(p))
  if (parent === nodePath.resolve(p)) return nodePath.resolve(p)
  return nodePath.join(real(parent), nodePath.basename(p))
}
function key(p: string, win: boolean): string {
  let r = nodePath.resolve(p)
  while (r.length > 1 && /[\\/]$/.test(r) && !/^[A-Za-z]:[\\/]$/.test(r)) r = r.slice(0, -1)
  return win ? r.toLowerCase() : r
}
function inside(child: string, parent: string, win: boolean): boolean {
  const c = key(child, win); const p = key(parent, win)
  return c !== p && c.startsWith(p.endsWith(nodePath.sep) ? p : p + nodePath.sep)
}

/** What may happen to `p` when the user removes it (see header). */
export function removalDecision(p: string, ctx: RemovalCtx): RemovalDecision {
  const win = ctx.win ?? process.platform === 'win32'
  if (ctx.attached === null) return { action: 'refuse', reason: 'AutoDev can’t read its list of character folders (~/.autodev/character-folders.json), so it won’t delete anything right now.' }
  const rp = real(p)
  for (const a of ctx.attached) {
    const ra = real(a)
    for (const [x, raw] of [[ra, a], [nodePath.resolve(a), a]] as const) {
      if (key(rp, win) === key(x, win) || key(nodePath.resolve(p), win) === key(x, win)) return { action: 'untrack', reason: `${raw} is your own folder — removed from AutoDev, the folder is kept.` }
      if (inside(rp, x, win) || inside(nodePath.resolve(p), x, win)) return { action: 'untrack', reason: `That’s inside ${raw}, your own folder — removed from AutoDev, nothing deleted.` }
      if (inside(x, rp, win) || inside(x, nodePath.resolve(p), win)) return { action: 'refuse', reason: `That folder contains ${raw}, a folder of yours a character works in — AutoDev never deletes it.` }
    }
  }
  const inRoot = ctx.roots.some((r) => r && (inside(rp, real(r), win)))
  if (!inRoot) return { action: 'untrack', reason: 'That folder isn’t one AutoDev made, so it was removed from AutoDev and kept on disk.' }
  return { action: 'delete', real: rp }
}

export interface RemoveFolderDeps {
  ctx: RemovalCtx
  /** Stop + untrack (never touches the disk). */
  untrack: (p: string) => void
  /** The recursive delete (rmSync). Only ever called with an allowlisted path. */
  rm: (realPath: string) => void
  /** Second-layer denylist (root / home / operate / not-a-workspace …); a string = refuse. */
  deny?: (p: string) => string | null
}

export type RemoveFolderResult = { ok: true; kept?: true; reason?: string } | { error: string }

/** Agents-tab Remove: delete only an allowlisted AutoDev folder; otherwise untrack. */
export function removeWorkspaceFolder(p: string, deps: RemoveFolderDeps): RemoveFolderResult {
  const d = removalDecision(p, deps.ctx)
  if (d.action === 'refuse') return { error: d.reason }
  if (d.action === 'untrack') { deps.untrack(p); return { ok: true, kept: true, reason: d.reason } }
  const denied = deps.deny?.(p) ?? null
  if (denied) return { error: denied }
  deps.untrack(p)
  try { deps.rm(d.real); return { ok: true } } catch (e) { return { error: String((e as Error)?.message ?? e) || 'Failed to delete the workspace folder.' } }
}

/** "Remove office": attached characters are untracked only; the rest go through
 *  removeWorkspaceFolder (allowlist). Returns how many were removed + kept. */
export function removeOfficeFolders(
  paths: string[], attachedOfOffice: string[], deps: RemoveFolderDeps,
  /** The real Agents-tab remove (AgentManager.removeFolder); defaults to removeWorkspaceFolder(deps). */
  removeOne: (p: string) => RemoveFolderResult = (p) => removeWorkspaceFolder(p, deps)
): { removed: number; kept: number; errors: string[] } {
  let removed = 0, kept = 0
  const errors: string[] = []
  const win = deps.ctx.win ?? process.platform === 'win32'
  for (const p of paths) {
    if (attachedOfOffice.some((a) => key(real(a), win) === key(real(p), win))) { deps.untrack(p); removed++; kept++; continue }
    const r = removeOne(p)
    if ('error' in r) errors.push(r.error)
    else { removed++; if (r.kept) kept++ }
  }
  return { removed, kept, errors }
}

/**
 * A character attached to the user's folder was deleted / dropped from the
 * roster: stop + untrack its loop there (unless an Operate session owns it) and
 * detach (drop the mapping, undo only what AutoDev added). Never deletes anything.
 */
export function forgetCharacter(path: string, deps: { tracked: (p: string) => boolean; operating: (p: string) => boolean; untrack: (p: string) => void; detach: () => void }): void {
  if (deps.tracked(path) && !deps.operating(path)) deps.untrack(path)
  deps.detach()
}
