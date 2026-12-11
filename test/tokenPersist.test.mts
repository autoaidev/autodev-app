/**
 * Round-3 item 4: the office sign-in file is written at once only when the DURABLE
 * cookie changes, debounced for session-cookie rotation, flushed on quit, never
 * re-created after sign-out, and always written atomically with mode 0600.
 * Run: `npm test`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CookiePersister, DebouncedWriter, atomicWriteFileSync, durableCookieSig, isRotatingCookie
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

test('CookiePersister: 170 session rotations → one trailing write; a remember change writes at once', () => {
  const t = fakeTimers()
  let cur = jar('s0')
  const writes: string[] = []
  const p = new CookiePersister(() => { writes.push(cur[1][1]); return cur }, 10_000, t)
  p.saveNow() // login
  assert.deepEqual(writes, ['s0'])
  for (let i = 1; i <= 170; i++) { cur = jar(`s${i}`); p.rotated(cur) }
  assert.equal(writes.length, 1, 'no write per rotation')
  assert.equal(t.count(), 1, 'one pending trailing write')
  t.run()
  assert.deepEqual(writes, ['s0', 's170'], 'the trailing write persists the LATEST jar')
  // The durable token rotates → immediate, and it supersedes a pending debounce.
  cur = jar('s171'); p.rotated(cur)
  assert.equal(t.count(), 1)
  cur = jar('s172', 'R2'); p.rotated(cur)
  assert.deepEqual(writes, ['s0', 's170', 's172'])
  assert.equal(t.count(), 0, 'the pending session write was folded into the durable one')
})

test('CookiePersister: flush() writes a pending change synchronously (quit); no-op when clean', () => {
  const t = fakeTimers()
  let cur = jar('s0')
  let n = 0
  const p = new CookiePersister(() => { n++; return cur }, 10_000, t)
  p.saveNow()
  p.flush()
  assert.equal(n, 1, 'nothing pending → no write')
  cur = jar('s1'); p.rotated(cur)
  assert.equal(p.pending, true)
  p.flush()
  assert.equal(n, 2)
  assert.equal(p.pending, false)
  t.run()
  assert.equal(n, 2, 'the cancelled timer never writes again')
})

test('CookiePersister: sign-out clears a pending write so the deleted file is never re-created', () => {
  const t = fakeTimers()
  let authed = true
  let n = 0
  const p = new CookiePersister(() => (authed ? (n++, jar('s')) : null), 10_000, t)
  p.saveNow()
  p.rotated(jar('s2'))
  assert.equal(p.pending, true)
  // logout(): clear, then unlink the file.
  authed = false
  p.clear()
  t.run()
  p.flush()
  assert.equal(n, 1, 'no write after sign-out')
  // Next sign-in: the first rotation compares against nothing saved → durable → now.
  authed = true
  p.rotated(jar('s3'))
  assert.equal(n, 2)
})

test('CookiePersister: a refused write (signed out mid-way) keeps the durable baseline unset', () => {
  const t = fakeTimers()
  let ok = false
  let n = 0
  const p = new CookiePersister(() => { n++; return ok ? jar('a') : null }, 10_000, t)
  p.saveNow()
  ok = true
  p.rotated(jar('b'))
  assert.equal(n, 2, 'nothing was persisted yet, so the remember cookie still counts as unsaved → immediate')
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
