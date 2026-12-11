/**
 * Session cache for the provider model catalog behind IPC `models:list` — pure (deps
 * injected, no electron import) so the cache / fallback / no-respawn rules are
 * unit-testable.
 *
 * Why: OfficeView's useModelCatalog asks for the catalog on its FIRST render. The old
 * handler answered by synchronously probing `node -v` and spawning
 * `autodev models --json` (~450 ms of a second node process) right on the first
 * screen, and when that failed with no generated fallback it cached nothing, so the
 * next caller respawned it.
 *
 * Rules:
 *   1. A LIVE catalog (from the CLI) is cached for the whole session.
 *   2. Before that, the GENERATED catalog shipped beside the bundled CLI
 *      (model-catalog.json, written from that same `autodev models --json` at build
 *      time) is served immediately: no spawn on the first screen.
 *   3. The live refresh runs in the background (index.ts schedules it a few seconds
 *      after the window loaded, via `refresh()`); when it differs from what the
 *      renderer was already given, `onChange` pushes it (`models:changed`).
 *   4. With NO generated catalog, `get()` waits for the startup gate (the scheduled
 *      refresh) instead of spawning on the first screen; after the gate, it refreshes
 *      on demand.
 *   5. A failed refresh is cached for `failureTtlMs` (default 10 min): callers get
 *      the generated catalog or [] without respawning the CLI every few seconds.
 *   6. Concurrent refreshes share one in-flight spawn.
 */

export interface ModelCatalogEntry {
  family: string
  default: string
  models: Array<{ id: string; label: string; contextLimit: number }>
}
export type ModelCatalog = ModelCatalogEntry[]

export interface ModelCatalogDeps {
  /** Run `autodev models --json`. */
  runCli: () => Promise<{ code: number; stdout: string }>
  /** Read the generated on-disk catalog (null when absent/invalid). Called at most once. */
  readGenerated: () => Promise<ModelCatalog | null>
  /** Push a catalog that differs from what callers already received. */
  onChange?: (catalog: ModelCatalog) => void
  now?: () => number
  failureTtlMs?: number
}

export function parseCatalog(stdout: string): ModelCatalog | null {
  const s = (stdout || '').trim()
  if (!s.startsWith('[')) return null
  try {
    const parsed = JSON.parse(s) as unknown
    if (!Array.isArray(parsed) || parsed.length === 0) return null
    const ok = parsed.every((f) => f && typeof (f as ModelCatalogEntry).family === 'string' && Array.isArray((f as ModelCatalogEntry).models))
    return ok ? (parsed as ModelCatalog) : null
  } catch { return null }
}

export class ModelCatalogService {
  private live: ModelCatalog | null = null
  private generated: Promise<ModelCatalog | null> | null = null
  private inflight: Promise<ModelCatalog | null> | null = null
  private failedAt: number | null = null
  private served: string | null = null // JSON of the last catalog handed to a caller
  private gate: Promise<void> | null = null
  private releaseGate: (() => void) | null = null
  /** Number of CLI spawns so far (diagnostics + tests). */
  spawns = 0

  private deps: ModelCatalogDeps
  constructor(deps: ModelCatalogDeps) { this.deps = deps }

  private now(): number { return (this.deps.now ?? Date.now)() }
  private ttl(): number { return this.deps.failureTtlMs ?? 10 * 60_000 }

  /** Hold on-demand spawns (rule 4) until `openGate()` — call before the window loads. */
  holdUntilGateOpens(): void {
    if (this.gate) return
    this.gate = new Promise<void>((res) => { this.releaseGate = res })
  }

  openGate(): void {
    const r = this.releaseGate
    this.gate = null
    this.releaseGate = null
    r?.()
  }

  private recentlyFailed(): boolean {
    return this.failedAt != null && this.now() - this.failedAt < this.ttl()
  }

  private loadGenerated(): Promise<ModelCatalog | null> {
    if (!this.generated) {
      this.generated = this.deps.readGenerated().then(
        (c) => (Array.isArray(c) && c.length > 0 ? c : null),
        () => null
      )
    }
    return this.generated
  }

  private serve(c: ModelCatalog): ModelCatalog {
    // Recorded even when empty, so a later successful refresh is pushed to a
    // renderer that was handed [] (rule 3).
    this.served = JSON.stringify(c)
    return c
  }

  /** The catalog for `models:list` — never spawns on the first screen (see rules). */
  async get(): Promise<ModelCatalog> {
    if (this.live) return this.serve(this.live)
    const gen = await this.loadGenerated()
    if (this.live) return this.serve(this.live)
    if (gen) return this.serve(gen)
    if (this.recentlyFailed()) return this.serve([])
    if (this.gate) await this.gate
    const r = await this.refresh()
    return this.serve(r ?? [])
  }

  /** Background/on-demand live refresh. Deduped; a recent failure short-circuits. */
  refresh(): Promise<ModelCatalog | null> {
    if (this.live) return Promise.resolve(this.live)
    if (this.inflight) return this.inflight
    if (this.recentlyFailed()) return Promise.resolve(null)
    this.inflight = this.doRefresh().finally(() => { this.inflight = null })
    return this.inflight
  }

  private async doRefresh(): Promise<ModelCatalog | null> {
    this.spawns++
    let parsed: ModelCatalog | null = null
    try {
      const r = await this.deps.runCli()
      if (r.code === 0) parsed = parseCatalog(r.stdout)
    } catch { parsed = null }
    if (!parsed) {
      this.failedAt = this.now()
      return null
    }
    this.failedAt = null
    this.live = parsed
    const json = JSON.stringify(parsed)
    if (this.served != null && this.served !== json) {
      this.served = json
      try { this.deps.onChange?.(parsed) } catch { /* listener errors never break the cache */ }
    }
    return parsed
  }
}
