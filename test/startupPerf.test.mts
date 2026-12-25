// Startup/rendering perf (round 3): model-catalog session cache (generated first, no
// first-screen spawn, failure cached = no respawn, push on change), the renderer
// catalog store, the software-compositing verdict, and deferred-start ordering.
// Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ModelCatalogService, parseCatalog, type ModelCatalog } from '../src/main/modelCatalog.ts'
import { isSoftwareCompositing } from '../src/main/gpuMode.ts'
import { runAfterFirstLoad, type DeferTimers } from '../src/main/deferredStart.ts'
import { createCatalogStore } from '../src/renderer/src/lib/modelCatalogStore.ts'

const GEN: ModelCatalog = [{ family: 'claude', default: 'claude-sonnet-4-5', models: [{ id: 'claude-sonnet-4-5', label: 'Sonnet 4.5', contextLimit: 200000 }] }]
const LIVE: ModelCatalog = [
  { family: 'claude', default: 'claude-sonnet-4-5', models: [{ id: 'claude-sonnet-4-5', label: 'Sonnet 4.5', contextLimit: 200000 }] },
  { family: 'grok', default: 'grok-4', models: [{ id: 'grok-4', label: 'Grok 4', contextLimit: 256000 }] }
]

function svc(opts: { gen?: ModelCatalog | null; cli?: () => Promise<{ code: number; stdout: string }>; now?: () => number } = {}) {
  const pushes: ModelCatalog[] = []
  let reads = 0
  let cliCalls = 0
  const s = new ModelCatalogService({
    runCli: async () => { cliCalls++; return opts.cli ? opts.cli() : { code: 0, stdout: JSON.stringify(LIVE) } },
    readGenerated: async () => { reads++; return opts.gen ?? null },
    onChange: (c) => pushes.push(c),
    now: opts.now
  })
  return { s, pushes, reads: () => reads, cliCalls: () => cliCalls }
}

test('modelCatalog: generated catalog is served instantly — no CLI spawn on the first screen', async () => {
  const t = svc({ gen: GEN })
  t.s.holdUntilGateOpens()
  assert.deepEqual(await t.s.get(), GEN)
  assert.deepEqual(await t.s.get(), GEN)
  assert.equal(t.cliCalls(), 0, 'models:list before the deferred refresh never spawns')
  assert.equal(t.reads(), 1, 'the generated file is read once')
})

test('modelCatalog: background refresh caches live for the session and pushes only a real change', async () => {
  const t = svc({ gen: GEN })
  await t.s.get() // renderer got GEN
  t.s.openGate()
  assert.deepEqual(await t.s.refresh(), LIVE)
  assert.deepEqual(t.pushes, [LIVE], 'differs from what the renderer had → pushed once')
  assert.deepEqual(await t.s.get(), LIVE)
  await t.s.refresh()
  assert.equal(t.cliCalls(), 1, 'live catalog is cached — never respawned')

  const same = svc({ gen: LIVE })
  await same.s.get()
  await same.s.refresh()
  assert.equal(same.pushes.length, 0, 'identical live catalog → no push')
})

test('modelCatalog: with no generated catalog, get() waits for the gate instead of spawning', async () => {
  const t = svc({ gen: null })
  t.s.holdUntilGateOpens()
  let resolved: ModelCatalog | null = null
  const p = t.s.get().then((c) => { resolved = c })
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(resolved, null, 'still waiting for the deferred refresh')
  assert.equal(t.cliCalls(), 0)
  t.s.openGate()
  void t.s.refresh() // the scheduled refresh and the waiting get share ONE spawn
  await p
  assert.deepEqual(resolved, LIVE)
  assert.equal(t.cliCalls(), 1)
})

test('modelCatalog: a failed refresh is cached — no respawn within the TTL, retried after it', async () => {
  let clock = 1_000
  let fail = true
  const t = svc({ gen: null, now: () => clock, cli: async () => (fail ? { code: 1, stdout: '' } : { code: 0, stdout: JSON.stringify(LIVE) }) })
  assert.deepEqual(await t.s.get(), [])
  assert.equal(t.cliCalls(), 1)
  clock += 8_000 // the old code respawned here (+8 s)
  assert.deepEqual(await t.s.get(), [])
  assert.deepEqual(await t.s.refresh(), null)
  assert.equal(t.cliCalls(), 1, 'failure cached → no respawn')
  clock += 10 * 60_000
  fail = false
  assert.deepEqual(await t.s.refresh(), LIVE, 'retried after the TTL')
  assert.equal(t.cliCalls(), 2)
  assert.deepEqual(t.pushes, [LIVE], 'a renderer that was handed [] gets the late live catalog pushed')
})

test('modelCatalog: failure with a generated catalog keeps serving it; concurrent refreshes dedupe', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const t = svc({ gen: GEN, cli: async () => { await gate; return { code: 0, stdout: 'not json' } } })
  const a = t.s.refresh(); const b = t.s.refresh()
  release()
  assert.equal(await a, null); assert.equal(await b, null)
  assert.equal(t.cliCalls(), 1, 'one in-flight spawn shared')
  assert.deepEqual(await t.s.get(), GEN)
  assert.equal(t.pushes.length, 0)
})

test('parseCatalog: accepts only a non-empty [{family, models[]}] array', () => {
  assert.deepEqual(parseCatalog(JSON.stringify(LIVE)), LIVE)
  assert.equal(parseCatalog(''), null)
  assert.equal(parseCatalog('[]'), null)
  assert.equal(parseCatalog('[{"x":1}]'), null)
  assert.equal(parseCatalog('[oops'), null)
})

test('catalog store: one fetch shared, a push always beats a late invoke, subscribers notified', async () => {
  let pushCb: ((c: ModelCatalog) => void) | null = null
  let calls = 0
  let resolveInvoke!: (c: ModelCatalog) => void
  const store = createCatalogStore(() => ({
    listModels: () => { calls++; return new Promise<ModelCatalog>((r) => { resolveInvoke = r }) },
    onModelsChanged: (cb: (c: ModelCatalog) => void) => { pushCb = cb; return () => {} }
  }))
  const s0 = store.getState()
  assert.equal(s0.loading, true)
  let notified = 0
  store.subscribe(() => notified++)
  const f1 = store.fetch(); const f2 = store.fetch()
  assert.equal(calls, 1, 'one models:list round-trip')
  pushCb!(LIVE) // background refresh lands before the invoke resolves
  resolveInvoke(GEN)
  assert.deepEqual(await f1, LIVE); assert.deepEqual(await f2, LIVE)
  assert.deepEqual(store.getState(), { catalog: LIVE, loading: false }, 'stale invoke result did not overwrite the push')
  assert.equal(notified, 1)
  const snap = store.getState()
  assert.equal(store.getState(), snap, 'snapshot identity is stable (useSyncExternalStore-safe)')
})

test('catalog store: no api / rejected invoke → empty, not loading', async () => {
  const a = createCatalogStore(() => undefined)
  assert.deepEqual(await a.fetch(), [])
  assert.equal(a.getState().loading, false)
  const b = createCatalogStore(() => ({ listModels: () => Promise.reject(new Error('x')) }))
  assert.deepEqual(await b.fetch(), [])
})

test('gpu-soft: software compositing verdict from app.getGPUFeatureStatus()', () => {
  assert.equal(isSoftwareCompositing({ gpu_compositing: 'disabled_software' }), true)
  assert.equal(isSoftwareCompositing({ gpu_compositing: 'unavailable_software' }), true)
  assert.equal(isSoftwareCompositing({ gpu_compositing: 'disabled_off' }), true)
  assert.equal(isSoftwareCompositing({ gpu_compositing: 'enabled' }), false)
  assert.equal(isSoftwareCompositing({ gpu_compositing: 'enabled_on' }), false)
  assert.equal(isSoftwareCompositing({ gpu_compositing: 'enabled_readback' }), false)
  assert.equal(isSoftwareCompositing({}), false, 'unknown → keep full motion')
  assert.equal(isSoftwareCompositing(undefined), false)
  assert.equal(isSoftwareCompositing({ gpu_compositing: 'enabled' }, '1'), true, 'AUTODEV_GPU_SOFT=1 forces soft')
  assert.equal(isSoftwareCompositing({ gpu_compositing: 'disabled_software' }, 'off'), false, 'AUTODEV_GPU_SOFT=off forces motion')
  assert.equal(isSoftwareCompositing({ gpu_compositing: 'disabled_software' }, 'maybe'), true, 'junk override ignored')
})

function fakeTimers() {
  let now = 0
  const q: Array<{ at: number; cb: () => void; id: number; dead?: boolean }> = []
  let id = 0
  const timers: DeferTimers = {
    setTimeout: (cb, ms) => { const t = { at: now + ms, cb, id: ++id }; q.push(t); return t },
    clearTimeout: (h) => { (h as { dead?: boolean }).dead = true }
  }
  const advance = (ms: number): void => {
    const end = now + ms
    for (;;) {
      const next = q.filter((t) => !t.dead && t.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      now = next.at; next.dead = true; next.cb()
    }
    now = end
  }
  return { timers, advance }
}

test('deferred start: runs once, delayMs AFTER the first did-finish-load (not before)', () => {
  const { timers, advance } = fakeTimers()
  let onLoad: (() => void) | null = null
  const wc = { isLoading: () => true, once: (_e: 'did-finish-load', cb: () => void) => { onLoad = cb } }
  let ran = 0
  runAfterFirstLoad(wc, 4000, () => ran++, { timers, maxWaitMs: 30_000 })
  advance(10_000)
  assert.equal(ran, 0, 'nothing before the window loaded')
  onLoad!()
  advance(3_999)
  assert.equal(ran, 0, 'waits the short delay after load')
  advance(1)
  assert.equal(ran, 1)
  advance(60_000)
  assert.equal(ran, 1, 'failsafe never double-fires')
})

test('deferred start: already-loaded page → delay only; never-loading page → failsafe', () => {
  const a = fakeTimers(); let ranA = 0
  runAfterFirstLoad({ isLoading: () => false, once: () => {} }, 500, () => ranA++, { timers: a.timers })
  a.advance(500); assert.equal(ranA, 1)
  const b = fakeTimers(); let ranB = 0
  runAfterFirstLoad({ isLoading: () => true, once: () => {} }, 500, () => ranB++, { timers: b.timers, maxWaitMs: 20_000 })
  b.advance(19_999); assert.equal(ranB, 0)
  b.advance(1); assert.equal(ranB, 1, 'a load that never finishes still runs the deferred work')
  const c = fakeTimers(); let ranC = 0
  runAfterFirstLoad(null, 250, () => ranC++, { timers: c.timers })
  c.advance(250); assert.equal(ranC, 1, 'no window → plain delay')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
