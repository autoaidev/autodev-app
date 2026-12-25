/**
 * Round-3 item 4: the office sign-in file is written at once only when the DURABLE
 * cookie changes, debounced for session-cookie rotation, flushed on quit, never
 * re-created after sign-out, and always written atomically with mode 0600. Normal
 * writes are async (fs/promises, no fsync); an in-flight write never commits after
 * sign-out or over a newer one. Run: `npm test`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CookiePersister, DebouncedWriter, atomicWriteFileSync, durableCookieSig, isRotatingCookie,
  type TokenFs, type TokenSnapshot
} from '../src/main/tokenPersist.ts'

/** Manual timers: `run()` fires everything pending. */
function fakeTimers(): { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void; run: () => void; count: () => number } {
  let seq = 0
  const pending = new Map<number, () => void>()
  return {
    set: (fn) => { const id = ++seq; pending.set(id, fn); return id },
    clear: (h) => { pending.delete(h as number) },
    run: () => { const fns = [...pending.values()]; pending.clear(); fns.forEach((f) => f()) },
    count: () => pending.size
  }
}

const jar = (session: string, remember = 'R1'): Array<[string, string]> => [
  ['XSRF-TOKEN', `x-${session}`], ['laravel_session', session], ['remember_web_59ba36', remember]
]

test('isRotatingCookie / durableCookieSig: only the remember (non-rotating) part counts', () => {
  assert.equal(isRotatingCookie('XSRF-TOKEN'), true)
  assert.equal(isRotatingCookie('laravel_session'), true)
  assert.equal(isRotatingCookie('pixel_office_session'), true)
  assert.equal(isRotatingCookie('remember_web_59ba36'), false)
  assert.equal(durableCookieSig(jar('s1')), durableCookieSig(jar('s2')), 'session rotation is not durable')
  assert.notEqual(durableCookieSig(jar('s1', 'R1')), durableCookieSig(jar('s1', 'R2')))
})

/**
 * In-memory TokenFs: `disk` is the committed file content; writeTemp() is held until
 * release(i) / releaseAll() (or fail(i)), so a test can act while a write is in flight.
 */
function fakeFs() {
  const disk: { data: string | null } = { data: null }
  const temps = new Map<string, string>()
  const held: Array<{ tmp: string; resolve: () => void; reject: (e: Error) => void }> = []
  const log: string[] = []
  const fs: TokenFs = {
    writeTemp: (tmp, data) => new Promise<void>((resolve, reject) => {
      temps.set(tmp, data)
      held.push({ tmp, resolve, reject })
    }),
    commit: (tmp, _file) => {
      const d = temps.get(tmp)
      if (d === undefined) throw new Error('ENOENT')
      temps.delete(tmp); disk.data = d; log.push('commit ' + d)
    },
    discard: async (tmp) => { temps.delete(tmp); log.push('discard') },
    discardSync: (tmp) => { temps.delete(tmp); log.push('discardSync') },
    writeSync: (_file, data) => { disk.data = data; log.push('sync ' + data) }
  }
  const tick = () => new Promise((r) => setImmediate(r))
  return {
    fs, disk, temps, log, held,
    release: async (i: number) => { held[i].resolve(); await tick(); await tick() },
    fail: async (i: number) => { held[i].reject(new Error('EIO')); await tick(); await tick() },
    releaseAll: async () => { for (const h of held.splice(0)) h.resolve(); await tick(); await tick() }
  }
}

/** A persister over a mutable jar; `authed=false` makes snapshot() refuse. */
function setup(opts: { fs?: Partial<TokenFs>; file?: string } = {}) {
  const t = fakeTimers()
  const st = { cur: jar('s0'), authed: true, snaps: 0 }
  const snapshot = (): TokenSnapshot | null => {
    if (!st.authed) return null
    st.snaps++
    return { data: st.cur[1][1] + '|' + st.cur[2][1], entries: st.cur }
  }
  const p = new CookiePersister({ file: opts.file ?? '/nonexistent/pixel-office.json', snapshot, delayMs: 10_000, timers: t, fs: opts.fs })
  return { t, st, p }
}

test('CookiePersister: 170 session rotations → one trailing write; a remember change writes at once', async () => {
  const f = fakeFs()
  const { t, st, p } = setup({ fs: f.fs })
  p.saveNow() // login
  await f.releaseAll()
  assert.equal(f.disk.data, 's0|R1')
  for (let i = 1; i <= 170; i++) { st.cur = jar(`s${i}`); p.rotated(st.cur) }
  assert.equal(st.snaps, 1, 'no write per rotation')
  assert.equal(t.count(), 1, 'one pending trailing write')
  t.run(); await f.releaseAll()
  assert.equal(f.disk.data, 's170|R1', 'the trailing write persists the LATEST jar')
  // The durable token rotates → immediate, and it supersedes a pending debounce.
  st.cur = jar('s171'); p.rotated(st.cur)
  assert.equal(t.count(), 1)
  st.cur = jar('s172', 'R2'); p.rotated(st.cur)
  assert.equal(t.count(), 0, 'the pending session write was folded into the durable one')
  await f.releaseAll()
  assert.equal(f.disk.data, 's172|R2')
  assert.deepEqual(f.log, ['commit s0|R1', 'commit s170|R1', 'commit s172|R2'])
})

test('CookiePersister: rotations while an immediate write is in flight debounce (no write storm)', async () => {
  const f = fakeFs()
  const { t, st, p } = setup({ fs: f.fs })
  st.cur = jar('a', 'R9'); p.rotated(st.cur) // durable change → immediate (async, held)
  assert.equal(p.inFlight, 1)
  st.cur = jar('b', 'R9'); p.rotated(st.cur)
  st.cur = jar('c', 'R9'); p.rotated(st.cur)
  assert.equal(p.inFlight, 1, 'same durable part as the write in flight → debounced, not a second write')
  assert.equal(t.count(), 1)
  await f.releaseAll()
  t.run(); await f.releaseAll()
  assert.equal(f.disk.data, 'c|R9')
})

test('CookiePersister: flush() writes synchronously when a debounce is pending OR a write is in flight; no-op when clean', async () => {
  const f = fakeFs()
  const { t, st, p } = setup({ fs: f.fs })
  p.saveNow(); await f.releaseAll()
  p.flush()
  assert.deepEqual(f.log, ['commit s0|R1'], 'nothing pending → no write')
  st.cur = jar('s1'); p.rotated(st.cur)
  assert.equal(p.pending, true)
  p.flush()
  assert.equal(f.disk.data, 's1|R1')
  assert.equal(f.log.at(-1), 'sync s1|R1')
  assert.equal(p.pending, false)
  t.run(); await f.releaseAll()
  assert.equal(f.log.length, 2, 'the cancelled timer never writes again')
  // Quit while an async write has not committed yet: flush covers it synchronously,
  // and the late async write (older) never renames over the flushed file.
  st.cur = jar('s2', 'R2'); p.rotated(st.cur)
  assert.equal(p.inFlight, 1)
  st.cur = jar('s3', 'R2')
  p.flush()
  assert.equal(f.disk.data, 's3|R2')
  await f.releaseAll()
  assert.equal(f.disk.data, 's3|R2', 'superseded in-flight write discarded')
  assert.equal(f.temps.size, 0)
  assert.equal(p.inFlight, 0)
})

test('CookiePersister: sign-out clears a pending write so the deleted file is never re-created', async () => {
  const f = fakeFs()
  const { t, st, p } = setup({ fs: f.fs })
  p.saveNow(); await f.releaseAll()
  p.rotated(jar('s2'))
  assert.equal(p.pending, true)
  // logout(): clear, then unlink the file.
  st.authed = false
  p.clear(); f.disk.data = null
  t.run(); await f.releaseAll()
  p.flush()
  assert.equal(f.disk.data, null, 'no write after sign-out')
  // Next sign-in: the first rotation compares against nothing saved → durable → now.
  st.authed = true
  p.rotated(jar('s3'))
  assert.equal(p.inFlight, 1)
  await f.releaseAll()
  assert.equal(f.disk.data, 's0|R1')
})

test('CookiePersister: sign-out while an async write is IN FLIGHT → it discards its temp, never resurrects the file', async () => {
  const f = fakeFs()
  const { st, p } = setup({ fs: f.fs })
  p.saveNow()
  assert.equal(p.inFlight, 1)
  assert.equal(f.temps.size, 1, 'temp being written')
  // logout() while the temp write is still running.
  st.authed = false
  p.clear(); f.disk.data = null
  p.flush() // quit right after sign-out: snapshot refuses → nothing written
  await f.releaseAll()
  assert.equal(f.disk.data, null, 'file not re-created by the in-flight write')
  assert.equal(f.temps.size, 0, 'its temp is cleaned up')
  assert.ok(f.log.includes('discardSync'), 'signed-out temp is unlinked synchronously')
  assert.ok(!f.log.some((l) => l.startsWith('commit')))
  // Sign in again: a fresh write commits normally (the generation moved on, not stuck).
  st.authed = true; st.cur = jar('n1', 'R5')
  p.saveNow(); await f.releaseAll()
  assert.equal(f.disk.data, 'n1|R5')
})

test('CookiePersister: an older write finishing after a newer one has committed is discarded', async () => {
  const f = fakeFs()
  const { st, p } = setup({ fs: f.fs })
  st.cur = jar('old', 'R1'); p.saveNow() // held[0]
  st.cur = jar('new', 'R2'); p.rotated(st.cur) // durable change → second write, held[1]
  assert.equal(p.inFlight, 2)
  await f.release(1)
  assert.equal(f.disk.data, 'new|R2')
  await f.release(0)
  assert.equal(f.disk.data, 'new|R2', 'stale write did not overwrite the newer file')
  assert.equal(f.temps.size, 0)
})

test('CookiePersister: a failed async write is retried at once on the next rotation', async () => {
  const f = fakeFs()
  const { st, p } = setup({ fs: f.fs })
  p.saveNow()
  await f.fail(0)
  assert.equal(f.disk.data, null)
  assert.equal(f.temps.size, 0, 'failed temp discarded')
  st.cur = jar('s1'); p.rotated(st.cur) // same durable part, but nothing on disk → immediate
  assert.equal(p.inFlight, 1)
  await f.releaseAll()
  assert.equal(f.disk.data, 's1|R1')
})

test('CookiePersister: a refused write (signed out mid-way) keeps the durable baseline unset', async () => {
  const f = fakeFs()
  const { st, p } = setup({ fs: f.fs })
  st.authed = false
  p.saveNow()
  assert.equal(p.inFlight, 0)
  st.authed = true
  p.rotated(jar('b'))
  assert.equal(p.inFlight, 1, 'nothing was persisted yet, so the remember cookie still counts as unsaved → immediate')
})

test('CookiePersister (real fs): async write lands 0600, replaces a loose file, leaves no temp; flush is sync', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokpersist-'))
  try {
    const f = join(dir, 'pixel-office.json')
    writeFileSync(f, 'old'); chmodSync(f, 0o644)
    const { st, p } = setup({ file: f })
    p.saveNow()
    assert.equal(readFileSync(f, 'utf8'), 'old', 'async: not written synchronously')
    await p.idle()
    assert.equal(readFileSync(f, 'utf8'), 's0|R1')
    if (process.platform !== 'win32') assert.equal(statSync(f).mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(dir), ['pixel-office.json'], 'temp renamed away')
    st.cur = jar('s1'); p.rotated(st.cur)
    p.flush()
    assert.equal(readFileSync(f, 'utf8'), 's1|R1', 'quit flush is synchronous')
    // Sign-out with a write in flight on a real disk: file stays deleted, no temp.
    st.cur = jar('s2', 'R2'); p.rotated(st.cur)
    st.authed = false; p.clear(); rmSync(f)
    await p.idle()
    assert.deepEqual(readdirSync(dir), [], 'no resurrected token file, no temp')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('DebouncedWriter: later() coalesces; now() supersedes; cancel() drops', () => {
  const t = fakeTimers()
  let n = 0
  const w = new DebouncedWriter(() => { n++ }, 1000, t)
  w.later(); w.later(); w.later()
  assert.equal(t.count(), 1)
  w.now()
  assert.equal(n, 1)
  assert.equal(t.count(), 0)
  w.later(); w.cancel(); t.run()
  assert.equal(n, 1)
})

test('atomicWriteFileSync: replaces the file, 0600, no temp left behind, tightens a loose file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokpersist-'))
  try {
    const f = join(dir, 'pixel-office.json')
    writeFileSync(f, 'old')
    chmodSync(f, 0o644)
    atomicWriteFileSync(f, '{"enc":"x"}')
    assert.equal(readFileSync(f, 'utf8'), '{"enc":"x"}')
    if (process.platform !== 'win32') assert.equal(statSync(f).mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(dir), ['pixel-office.json'], 'temp file renamed away')
    atomicWriteFileSync(f, 'v2')
    assert.equal(readFileSync(f, 'utf8'), 'v2')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('atomicWriteFileSync: a failed write leaves the previous file intact and no temp', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokpersist-'))
  try {
    const f = join(dir, 'missing-subdir', 'pixel-office.json')
    assert.throws(() => atomicWriteFileSync(f, 'x'))
    const ok = join(dir, 'a.json')
    writeFileSync(ok, 'keep')
    // Renaming onto a directory fails → original target untouched, temp cleaned.
    const asDir = join(dir, 'd.json')
    mkdirSync(asDir)
    assert.throws(() => atomicWriteFileSync(asDir, 'x'))
    assert.deepEqual(readdirSync(dir).sort(), ['a.json', 'd.json'])
    assert.equal(readFileSync(ok, 'utf8'), 'keep')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
