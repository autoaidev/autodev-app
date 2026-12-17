import type { ContextMenuEntry } from '../../ui/ContextMenu'

/**
 * The ⋯ "More actions" menu for one office character — the ONE item list shared
 * by the character card and the agents table, so both always offer the same
 * actions in the same order. Pure apart from the type import (node tests load it).
 *
 * Groups (an absent handler hides its item; empty groups and their separators
 * drop out):
 *   1. this character — Settings… · Show events · Open folder · Folder size
 *   2. standing     — Pin to top / Unpin · Make team leader / Remove as leader
 *   3. separate    — Start a separate agent… (the user's own session runs in its folder)
 *   4. manage      — Rename…
 *   5. destructive — Delete… (alone at the bottom, red)
 */
export interface CharacterMenuActions {
  /** Provider / model / name / folder editor. */
  onSettings?: () => void
  onOpenEvents?: () => void
  onOpenFolder?: () => void
  /** Measure the character's folder (the result floats next to the ⋯ button). */
  onFolderSize?: () => void
  /** Whether the character is pinned (drives Pin to top vs Unpin). */
  pinned?: boolean
  /** Toggle the per-viewer pin; absent → no pin item. */
  onTogglePin?: () => void
  onMakeLeader?: () => void
  onRemoveLeader?: () => void
  /** Start an agent of its own although the user's session runs in its folder. */
  onStartSeparate?: () => void
  onRename?: () => void
  onDelete?: () => void
}

export interface CharacterMenu {
  header?: string
  items: ContextMenuEntry[]
}

export function characterMenu(isLeader: boolean, h: CharacterMenuActions): CharacterMenu {
  const groups: ContextMenuEntry[][] = [
    [
      ...(h.onSettings ? [{ label: 'Settings…', icon: 'gear' as const, onClick: h.onSettings }] : []),
      ...(h.onOpenEvents ? [{ label: 'Show events', icon: 'bolt' as const, onClick: h.onOpenEvents }] : []),
      ...(h.onOpenFolder ? [{ label: 'Open folder', icon: 'folder' as const, onClick: h.onOpenFolder }] : []),
      ...(h.onFolderSize ? [{ label: 'Folder size', icon: 'disk' as const, onClick: h.onFolderSize }] : [])
    ],
    [
      ...(h.onTogglePin
        ? [h.pinned
            ? { label: 'Unpin', icon: 'star-fill' as const, iconColor: 'var(--accent)', onClick: h.onTogglePin }
            : { label: 'Pin to top', icon: 'star' as const, onClick: h.onTogglePin }]
        : []),
      ...(isLeader
        ? (h.onRemoveLeader ? [{ label: 'Remove as leader', icon: 'star' as const, iconColor: 'var(--leader)', onClick: h.onRemoveLeader }] : [])
        : (h.onMakeLeader ? [{ label: 'Make team leader', icon: 'star' as const, iconColor: 'var(--leader)', onClick: h.onMakeLeader }] : []))
    ],
    h.onStartSeparate ? [{ label: 'Start a separate agent…', icon: 'play' as const, onClick: h.onStartSeparate }] : [],
    h.onRename ? [{ label: 'Rename…', icon: 'editor' as const, onClick: h.onRename }] : [],
    h.onDelete ? [{ label: 'Delete…', icon: 'trash' as const, danger: true, onClick: h.onDelete }] : []
  ]
  const items: ContextMenuEntry[] = []
  for (const g of groups) {
    if (!g.length) continue
    if (items.length) items.push({ separator: true })
    items.push(...g)
  }
  return { header: isLeader && h.onRemoveLeader ? 'Team leader ★' : undefined, items }
}
