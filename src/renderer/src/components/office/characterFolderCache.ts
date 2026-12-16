/**
 * Where each office character works (its attached folder or the default one), for
 * the agents table's Folder column — fetched ONCE per character and kept across
 * table mounts, Cards ↔ Table switches and the view being hidden. A character is
 * re-read only when something says its folder may have changed (`invalidate`):
 * its Settings closing, or a workspace move.
 *
 * Pure apart from the default fetcher, which touches `window.api` only when called,
 * so the node tests can drive `createFolderCache` with a fake.
 */

export interface FolderInfo {
  path: string
  attached: boolean
}

export interface FolderRef {
  officeSlug: string
  id: string
  slug?: string
}

export type FolderFetcher = (ref: FolderRef) => Promise<FolderInfo | null>

export function folderKey(ref: FolderRef): string {
  return `${ref.officeSlug}\u0000${ref.id}\u0000${ref.slug ?? ''}`
}

export interface FolderCache {
  /** Start fetching every character not known (or in flight) yet. */
  ensure: (refs: readonly FolderRef[]) => void
  /** The known folder, null when the lookup failed, undefined while unknown. */
  get: (ref: FolderRef) => FolderInfo | null | undefined
  /** Forget matching characters (all when no predicate) so the next ensure re-reads them. */
  invalidate: (match?: (ref: FolderRef) => boolean) => void
  subscribe: (fn: () => void) => () => void
  /** Bumped on every change — a useSyncExternalStore snapshot. */
  version: () => number
}

export function createFolderCache(fetcher: FolderFetcher): FolderCache {
  const data = new Map<string, FolderInfo | null>()
  const refs = new Map<string, FolderRef>()
  const inflight = new Map<string, Promise<unknown>>()
  const subs = new Set<() => void>()
  let ver = 0
  const notify = (): void => {
    ver++
    for (const fn of subs) fn()
  }
  return {
    ensure(list) {
      for (const ref of list) {
        const k = folderKey(ref)
        if (data.has(k) || inflight.has(k)) continue
        refs.set(k, ref)
        const settle = (v: FolderInfo | null): void => {
          // A newer request (after an invalidate) owns this key now.
          if (inflight.get(k) !== p) return
          inflight.delete(k)
          data.set(k, v)
          notify()
        }
        const p: Promise<unknown> = fetcher(ref).then(
          (v) => settle(v && v.path ? { path: v.path, attached: !!v.attached } : null),
          () => settle(null)
        )
        inflight.set(k, p)
      }
    },
    get: (ref) => data.get(folderKey(ref)),
    invalidate(match) {
      let changed = false
      for (const [k, ref] of refs) {
        if (match && !match(ref)) continue
        changed = data.delete(k) || changed
        changed = inflight.delete(k) || changed
        refs.delete(k)
      }
      if (changed) notify()
    },
    subscribe(fn) {
      subs.add(fn)
      return () => { subs.delete(fn) }
    },
    version: () => ver
  }
}

/** The app-wide cache, reading through the existing characterFolderGet IPC. */
export const characterFolders = createFolderCache(async (ref) => {
  const f = await window.api.characterFolderGet(ref.officeSlug, ref.slug ?? '', ref.id)
  return f && f.path ? { path: f.path, attached: !!f.attached } : null
})
