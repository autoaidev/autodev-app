/**
 * folderSessions — the conversation in a character's folder (main: sessions:forFolder),
 * for the read-only session pane.
 *
 * One entry per folder + provider, polled while a pane shows it. Paused while the window is inactive. Entries keep their last answer, so a failed
 * lookup or a remount never flashes "no session".
 */
import { useEffect, useSyncExternalStore } from 'react'
import { isWindowActive, subscribeWindowActive } from './windowFocus'

export type FolderSessionInfo = Awaited<ReturnType<typeof window.api.sessionForFolder>>

export interface FolderSessionTarget { cwd: string; provider?: string }

type Fetch = (opts: { cwd: string; provider?: string; currentId?: string }) => Promise<FolderSessionInfo>

const same = (a: FolderSessionInfo | undefined, b: FolderSessionInfo): boolean => !!a && JSON.stringify(a) === JSON.stringify(b)

interface Entry {
  target: FolderSessionTarget
  info?: FolderSessionInfo
  /** Interval of each current reader. */
  readers: number[]
  timer: ReturnType<typeof setTimeout> | null
  busy: boolean
}

export function createFolderSessions(fetch: Fetch, isActive: () => boolean = () => true) {
  const entries = new Map<string, Entry>()
  const subs = new Set<() => void>()
  const keyOf = (t: FolderSessionTarget): string => `${(t.provider || '').toLowerCase()}\u0000${t.cwd}`

  const schedule = (e: Entry): void => {
    if (e.timer) clearTimeout(e.timer)
    e.timer = e.readers.length ? setTimeout(() => void refresh(e), Math.min(...e.readers)) : null
  }
  const refresh = async (e: Entry): Promise<void> => {
    if (e.busy) return
    if (isActive() || !e.info) { // the first answer is wanted even in an unfocused window
      e.busy = true
      try {
        const next = await fetch({ ...e.target, currentId: e.info?.session?.id })
        if (!same(e.info, next)) {
          e.info = next
          for (const l of subs) l()
        }
      } catch { /* keep the last answer */ } finally { e.busy = false }
    }
    schedule(e)
  }
  return {
    get: (t: FolderSessionTarget | null | undefined): FolderSessionInfo | undefined => (t ? entries.get(keyOf(t))?.info : undefined),
    /** Keep `t` fresh at least every `ms` until the returned function is called. */
    watch(t: FolderSessionTarget, ms: number): () => void {
      const k = keyOf(t)
      let e = entries.get(k)
      if (!e) entries.set(k, (e = { target: t, readers: [], timer: null, busy: false }))
      e.readers.push(ms)
      void refresh(e)
      return () => {
        e.readers.splice(e.readers.indexOf(ms), 1)
        schedule(e)
      }
    },
    /** Look again now (the window came back). */
    refreshAll(): void { for (const e of entries.values()) if (e.readers.length) void refresh(e) },
    subscribe(l: () => void): () => void { subs.add(l); return () => { subs.delete(l) } }
  }
}

const store = createFolderSessions((o) => window.api.sessionForFolder(o), isWindowActive)
if (typeof window !== 'undefined') subscribeWindowActive(() => { if (isWindowActive()) store.refreshAll() })

/** The conversation in one folder; undefined = still looking. */
export function useFolderSession(target: FolderSessionTarget | null, ms: number, active: boolean): FolderSessionInfo | undefined {
  const cwd = target?.cwd ?? ''
  const provider = target?.provider ?? ''
  useEffect(() => (active && cwd ? store.watch({ cwd, provider }, ms) : undefined), [cwd, provider, ms, active])
  const get = (): FolderSessionInfo | undefined => (cwd ? store.get({ cwd, provider }) : undefined)
  return useSyncExternalStore(store.subscribe, get, get)
}
