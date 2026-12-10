/**
 * Workspace path remaps — after a workspace-folder move (Settings), the main
 * process reports every moved workspace as an explicit old→new path pair (IPC
 * 'workspace:pathsRemapped', also returned on the setRoot result). This module is
 * the ONE renderer fan-out: it re-points the terminal registry (log panes + Operate
 * cwd) itself, then notifies any view holding path-keyed state of its own (log text
 * buffers, the selected agent, …). Applying the same map twice is harmless — a
 * remapped path no longer matches its `from`.
 */
import * as termRegistry from './termRegistry'
import type { PathRemap } from '../lib/workspace'

const listeners = new Set<(map: readonly PathRemap[]) => void>()
let wired = false

function wire(): void {
  if (wired) return
  wired = true
  try {
    window.api.onWorkspacePathsRemapped((m) => applyPathRemap(m))
  } catch {
    /* older bridge — the presence-based fallback in OfficeView still applies */
  }
}

/** Apply a remap everywhere (idempotent). Safe to call with the setRoot result too. */
export function applyPathRemap(map: readonly PathRemap[] | null | undefined): void {
  wire()
  const m = (map ?? []).filter((x) => x && x.from && x.to && x.from !== x.to)
  if (!m.length) return
  termRegistry.remapPaths(m)
  for (const fn of listeners) {
    try { fn(m) } catch { /* one bad subscriber can't block the rest */ }
  }
}

/** Subscribe to remaps (also starts listening to the IPC on first use). */
export function onPathRemap(fn: (map: readonly PathRemap[]) => void): () => void {
  wire()
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
