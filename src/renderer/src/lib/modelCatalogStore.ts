/**
 * Renderer-side model catalog store — ONE fetch shared by every picker / label, plus
 * the live update main pushes (`models:changed`) once its background CLI refresh
 * lands. Pure (the window.api surface is injected) so it is unit-testable.
 *
 * main answers `models:list` instantly with the generated catalog (or [] with no CLI)
 * and refreshes from `autodev models --json` a few seconds after the window loaded;
 * when that differs it pushes the new catalog here. A push is always newer than the
 * initial invoke, so an invoke that resolves AFTER a push never overwrites it.
 */

export interface CatalogModel { id: string; label: string; contextLimit?: number }
export interface CatalogEntry { family: string; default: string; models: CatalogModel[] }
export interface CatalogState<E = CatalogEntry> { catalog: E[]; loading: boolean }

export interface CatalogApi<E> {
  listModels?: () => Promise<E[]> | E[] | undefined
  onModelsChanged?: (cb: (catalog: E[]) => void) => (() => void) | void
}

export interface CatalogStore<E> {
  /** Current snapshot (stable identity until it changes — fit for useSyncExternalStore). */
  getState: () => CatalogState<E>
  subscribe: (cb: () => void) => () => void
  /** Kick (once) the initial fetch; resolves to the LATEST catalog. */
  fetch: () => Promise<E[]>
}

export function createCatalogStore<E = CatalogEntry>(getApi: () => CatalogApi<E> | undefined): CatalogStore<E> {
  let state: CatalogState<E> = { catalog: [], loading: true }
  let pushed = false
  let started: Promise<void> | null = null
  const subs = new Set<() => void>()
  const set = (catalog: E[]): void => {
    state = { catalog, loading: false }
    for (const f of [...subs]) { try { f() } catch { /* a listener never breaks the store */ } }
  }
  const start = (): Promise<void> => {
    if (started) return started
    let api: CatalogApi<E> | undefined
    try { api = getApi() } catch { api = undefined }
    try {
      api?.onModelsChanged?.((c) => {
        if (!Array.isArray(c)) return
        pushed = true
        set(c)
      })
    } catch { /* older preload without the push — the initial fetch still works */ }
    let call: Promise<E[]> | E[] | undefined
    try { call = api?.listModels?.() } catch { call = undefined }
    started = Promise.resolve(call)
      .then((c) => (Array.isArray(c) ? c : []), () => [] as E[])
      .then((c) => { if (!pushed) set(c) })
    return started
  }
  return {
    getState: () => state,
    subscribe: (cb) => {
      subs.add(cb)
      return () => { subs.delete(cb) }
    },
    fetch: () => start().then(() => state.catalog)
  }
}
