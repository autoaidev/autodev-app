/**
 * Round-3 agent-state speed fixes: TODO.md count memo, agent:updated forwarder
 * (dedupe + hidden coalescing + flush on show), lock-file watch noise, and the
 * renderer's lastOutput watch set. Run: `npm test`.
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, utimesSync, statSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { todoCountsFromText, TodoCountsCache, RACY_MS } from '../src/main/todoCounts.ts'
import { AgentUpdateForwarder, isWatchNoise } from '../src/main/agentUpdateForwarder.ts'
import { OutputWatch } from '../src/renderer/src/services/outputWatch.ts'

const dir = mkdtempSync(join(tmpdir(), 'r3state-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))

/** The pre-memo AgentManager._readTodoCounts body, verbatim. */
function oldCounts(t: string) {
  const pending = (t.match(/^- \[ \]/gm) || []).length
  const inProgress = (t.match(/^- \[~\]/gm) || []).length
  const done = (t.match(/^- \[x\]/gim) || []).length
  const cur = (t.match(/^- \[~\] (.+)$/m) || [])[1] ?? (t.match(/^- \[ \] (.+)$/m) || [])[1]
  const currentTask = cur ? cur.trim().replace(/\s+/g, ' ').slice(0, 140) : undefined
  return { total: pending + inProgress + done, remaining: pending + inProgress, done, currentTask }
}

test('todoCountsFromText is identical to the old parser', () => {
  const bodies = [
    '',
    '# TODO\n',
    '- [ ] a\n- [x] b\n- [X] c\n- [~] doing   it\n',
    '- [ ] first pending\n- [ ] second\n',
    '  - [ ] indented (not counted)\n- [x] done\n',
    '- [~] ' + 'long '.repeat(80) + '\n',
    '- [ ] crlf\r\n- [x] y\r\n',
    Array.from({ length: 5000 }, (_, i) => `- [${i % 3 === 0 ? 'x' : i % 3 === 1 ? ' ' : '~'}] task ${i}`).join('\n')
  ]
  for (const b of bodies) assert.deepEqual(todoCountsFromText(b), oldCounts(b))
})

test('TodoCountsCache: unchanged file is not re-read; size / mtime / replace invalidate', () => {
  const f = join(dir, 'TODO.md')
  writeFileSync(f, '- [ ] one\n- [x] two\n')
  // Reads happen well past the files' stamps (the racy window is tested below).
  const c = new TodoCountsCache(() => Date.now() + 10_000)
  assert.deepEqual(c.get(f), oldCounts('- [ ] one\n- [x] two\n'))
  assert.equal(c.reads, 1)
  c.get(f); c.get(f)
  assert.equal(c.reads, 1, 'memo hit costs no read')

  // size change
  writeFileSync(f, '- [ ] one\n- [x] two\n- [ ] three\n')
  assert.equal(c.get(f).total, 3)
  assert.equal(c.reads, 2)

  // same size, different content, mtime moved
  writeFileSync(f, '- [x] one\n- [x] two\n- [x] three\n')
  const t = statSync(f).mtime
  utimesSync(f, t, new Date(t.getTime() + 5000))
  assert.deepEqual(c.get(f), oldCounts('- [x] one\n- [x] two\n- [x] three\n'))
  assert.equal(c.reads, 3)

  // atomic replace with identical size AND mtime → new inode still misses
  const st = statSync(f)
  const tmp = f + '.tmp'
  writeFileSync(tmp, '- [~] one\n- [x] two\n- [x] three\n')
  utimesSync(tmp, st.atime, st.mtime)
  renameSync(tmp, f)
  assert.equal(c.get(f).remaining, 1)
  assert.equal(c.reads, 4)

  // the returned object is a copy — mutating it can't poison the cache
  const r = c.get(f); r.total = 999
  assert.equal(c.get(f).total, 3)

  // vanished file → zero counts (old shape) and forgotten
  unlinkSync(f)
  assert.deepEqual(c.get(f), { total: 0, remaining: 0, done: 0 })
  assert.equal(c.size, 0)
})

test('TodoCountsCache: racy-git rule — a snapshot taken within RACY_MS of the mtime is re-read until it ages', () => {
  const f = join(dir, 'TODO-racy.md')
  writeFileSync(f, '- [ ] one\n- [ ] two\n')
  const st = statSync(f)
  const stamp = Math.max(st.mtimeMs, st.ctimeMs)
  let now = stamp + 300
  const c = new TodoCountsCache(() => now)
  assert.equal(c.get(f).done, 0)
  assert.equal(c.reads, 1)
  // The stat is unchanged — exactly what a same-size edit inside one timestamp tick
  // looks like — but the snapshot was racily clean, so it must not be trusted.
  now = stamp + 900
  assert.equal(c.get(f).done, 0)
  assert.equal(c.reads, 2, 'racily-clean snapshot is not trusted: re-read')
  now = stamp + RACY_MS + 50
  c.get(f)
  assert.equal(c.reads, 3, 'first read past the racy window re-snapshots as trusted')
  c.get(f); c.get(f)
  assert.equal(c.reads, 3, 'trusted snapshot: memo hits')
})

test('TodoCountsCache: same size + restored mtime (- [ ] → - [x]) still misses via ctime', () => {
  const f = join(dir, 'TODO-ctime.md')
  writeFileSync(f, '- [ ] one\n')
  const sec = Math.floor(Date.now() / 1000) - 60 // a whole second: restorable exactly
  utimesSync(f, sec, sec)
  const t0 = statSync(f)
  const c = new TodoCountsCache(() => Date.now() + 10_000)
  assert.equal(c.get(f).done, 0)
  // ctime is stamped from a coarse kernel tick: two writes inside one tick share it
  // (that case is the racy rule's — see above). Step past the tick so ctime moves.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30)
  writeFileSync(f, '- [x] one\n')
  utimesSync(f, sec, sec) // mtime restored; ctime moves
  const t1 = statSync(f)
  assert.equal(t1.size, t0.size); assert.equal(t1.mtimeMs, t0.mtimeMs)
  assert.notEqual(t1.ctimeMs, t0.ctimeMs)
  assert.equal(c.get(f).done, 1, 'ctime change invalidates')
})

test('isWatchNoise: lock heartbeats + their atomic tmp files only', () => {
  for (const n of ['hook-forwarder.lock', 'ws-presence.lock', 'mcp-operate.lock', 'root.lock.1234.ab12cd34.tmp'])
    assert.equal(isWatchNoise(n), true, n)
  for (const n of ['settings.json', 'hooks-events.jsonl', 'output', 'grok-tui', 'stopped', 'churn.tmp', 'settings.json.123.tmp', 'lockfile.json', null, undefined])
    assert.equal(isWatchNoise(n as string), false, String(n))
})

function mkForwarder() {
  const sent: any[] = []
  const timers = new Map<number, () => void>()
  let id = 0
  const f = new AgentUpdateForwarder({
    send: (s) => sent.push(s),
    coalesceMs: 2000,
    setTimer: (fn) => { const k = ++id; timers.set(k, fn); return k },
    clearTimer: (k) => { timers.delete(k as number) }
  })
  const fire = () => { const fns = Array.from(timers.values()); timers.clear(); fns.forEach((fn) => fn()) }
  return { f, sent, timers, fire }
}

test('forwarder: drops a byte-identical state, sends any change', () => {
  const { f, sent } = mkForwarder()
  f.push({ path: '/a', activity: 'working', tasks: { total: 1 } })
  f.push({ path: '/a', activity: 'working', tasks: { total: 1 } })
  f.push({ path: '/b', activity: 'working', tasks: { total: 1 } }) // other path is independent
  f.push({ path: '/a', activity: 'idle', tasks: { total: 1 } })
  f.push({ path: '/a', activity: 'working', tasks: { total: 1 } }) // back again → still a change vs last sent
  assert.deepEqual(sent.map((s) => `${s.path}:${s.activity}`), ['/a:working', '/b:working', '/a:idle', '/a:working'])
  assert.equal(f.stats.deduped, 1)
})

test('forwarder: CLI 1.6.0 root-lock states (exit 75 stop, restart-wait) are never deduped', () => {
  const { f, sent, fire } = mkForwarder()
  const base = { path: '/a', running: true, activity: 'working', tasks: { total: 1, remaining: 1, done: 0 } }
  f.push(base)
  // The loop refused to start: the ONLY delta is exitCode / error / activity / running.
  const busy = { ...base, running: false, activity: 'stopped', exitCode: 75,
    error: 'Already running in this workspace — another autodev loop or harness owns it (.autodev/harness.lock). Stop that one first, then Start.' }
  f.push(busy)
  f.push({ ...busy }) // repeat → deduped
  // Restart waited for the old child, then the new loop came up: back to running.
  f.push({ ...base, exitCode: undefined, error: undefined })
  assert.deepEqual(sent.map((s) => `${s.activity}:${s.exitCode ?? '-'}`), ['working:-', 'stopped:75', 'working:-'])
  // Hidden (minimised during the restart): the trailing send still carries the newest state.
  f.setHidden(true)
  f.push(busy); f.push({ ...base, pid: 42 })
  fire()
  assert.equal(sent.at(-1).pid, 42)
  assert.equal(sent.at(-1).activity, 'working')
})

test('forwarder: an out-of-band delivery that differs invalidates the dedupe entry', () => {
  const { f, sent } = mkForwarder()
  f.push({ path: '/a', activity: 'working' })
  // agents:list poll saw the time-decayed 'idle' → renderer now holds 'idle'
  f.noteDelivered({ path: '/a', activity: 'idle' })
  f.push({ path: '/a', activity: 'working' })
  assert.equal(sent.length, 2, 'working must be re-sent after the renderer saw idle')
  // an identical list row keeps the entry → dedupe still effective
  f.noteDelivered({ path: '/a', activity: 'working' })
  f.push({ path: '/a', activity: 'working' })
  assert.equal(sent.length, 2)
})

test('forwarder: hidden → one trailing send per path per window; show flushes now', () => {
  const { f, sent, timers, fire } = mkForwarder()
  f.setHidden(true)
  for (let i = 0; i < 10; i++) f.push({ path: '/a', n: i })
  f.push({ path: '/b', n: 0 })
  assert.equal(sent.length, 0, 'nothing sent synchronously while hidden')
  assert.equal(timers.size, 2, 'one timer per path')
  fire()
  assert.deepEqual(sent.map((s) => `${s.path}:${s.n}`), ['/a:9', '/b:0'], 'newest state wins')
  // next window
  f.push({ path: '/a', n: 10 }); f.push({ path: '/a', n: 11 })
  assert.equal(sent.length, 2)
  f.setHidden(false) // show/restore/focus → flush immediately, timers cancelled
  assert.deepEqual(sent.map((s) => s.n), [9, 0, 11])
  assert.equal(timers.size, 0)
  // visible again → immediate sends
  f.push({ path: '/a', n: 12 })
  assert.equal(sent.at(-1).n, 12)
  // a coalesced state equal to the last sent is still deduped at send time
  f.setHidden(true); f.push({ path: '/a', n: 12 }); fire()
  assert.equal(sent.length, 4)
})

test('forwarder: a fresher out-of-band state replaces a pending coalesced one', () => {
  const { f, sent, fire } = mkForwarder()
  f.setHidden(true)
  f.push({ path: '/a', activity: 'working' }) // queued at t0
  f.noteDelivered({ path: '/a', activity: 'idle' }) // agents:list read at t1 > t0
  fire()
  assert.deepEqual(sent.map((s) => s.activity), ['idle'], 'never regress to the older queued state')
})

test('forwarder: prune forgets removed paths (cache + pending)', () => {
  const { f, sent, timers } = mkForwarder()
  f.push({ path: '/a', v: 1 }); f.push({ path: '/b', v: 1 })
  f.setHidden(true); f.push({ path: '/b', v: 2 })
  f.prune(['/a'])
  assert.equal(timers.size, 0, "removed path's pending send is cancelled")
  f.setHidden(false)
  assert.equal(sent.length, 2)
  // /b re-added with the same state as before removal → sent (cache was cleared)
  f.push({ path: '/b', v: 1 })
  assert.equal(sent.length, 3)
  f.push({ path: '/a', v: 1 })
  assert.equal(sent.length, 3, '/a kept its entry')
})

test('forwarder with real timers: hidden coalescing fires after the window', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const sent: any[] = []
    const f = new AgentUpdateForwarder({ send: (s) => sent.push(s), coalesceMs: 2000 })
    f.setHidden(true)
    f.push({ path: '/a', n: 1 }); f.push({ path: '/a', n: 2 })
    mock.timers.tick(1999); assert.equal(sent.length, 0)
    mock.timers.tick(1); assert.deepEqual(sent.map((s) => s.n), [2])
  } finally { mock.timers.reset() }
})

function mkWatch() {
  const calls: string[][] = []
  const snaps: any[] = []
  const queue: Array<() => void> = []
  let reply: (paths: string[]) => any = (paths) => Object.fromEntries(paths.map((p) => [p, 'out:' + p]))
  const w = new OutputWatch({
    invoke: (paths) => { calls.push(paths); return Promise.resolve(reply(paths)) },
    onSnapshot: (s) => snaps.push(s),
    schedule: (fn) => queue.push(fn)
  })
  const tick = async () => { while (queue.length) queue.shift()!(); await new Promise((r) => setImmediate(r)) }
  const runQueued = () => { while (queue.length) queue.shift()!() }
  return { w, calls, snaps, tick, runQueued, setReply: (fn: typeof reply) => { reply = fn } }
}

test('outputWatch: acquire/release mirror the set; reply seeds watched paths', async () => {
  const { w, calls, snaps, tick } = mkWatch()
  const relA = w.acquire('/a')
  await tick()
  assert.deepEqual(calls, [['/a']])
  assert.deepEqual(snaps, [{ '/a': 'out:/a' }])
  const relA2 = w.acquire('/a') // second reader of the same path: no IPC
  await tick()
  assert.equal(calls.length, 1)
  relA(); await tick()
  assert.equal(calls.length, 1, 'still one reader left')
  assert.equal(w.has('/a'), true)
  relA2(); relA2() // double release is a no-op
  await tick()
  assert.deepEqual(calls.at(-1), [])
  assert.equal(w.has('/a'), false)
})

test('outputWatch: StrictMode mount→unmount→mount within a tick costs no IPC', async () => {
  const { w, calls, tick } = mkWatch()
  w.acquire('/a'); await tick()
  const n = calls.length
  const r = w.acquire('/b'); r(); w.acquire('/b')
  await tick()
  assert.equal(calls.length, n + 1, 'one sync for the net change')
  assert.deepEqual(calls.at(-1), ['/a', '/b'])
  // unchanged set → nothing; force (store restart) → resend
  w.request(); await tick(); assert.equal(calls.length, n + 1)
  w.request(true); await tick(); assert.equal(calls.length, n + 2)
})

test('outputWatch: a path released before the reply lands is not seeded', async () => {
  const { w, calls, snaps, tick, runQueued } = mkWatch()
  const ra = w.acquire('/a')
  w.acquire('/b')
  runQueued() // invoke(['/a','/b']) is now in flight
  assert.deepEqual(calls.at(-1), ['/a', '/b'])
  ra() // released before the reply resolves
  await tick()
  assert.deepEqual(snaps[0], { '/b': 'out:/b' })
  for (const s of snaps) assert.equal('/a' in s, false)
})

test('main window: each visibility event registers updateScanBackground exactly once (no duplicate listeners)', () => {
  const src = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  const direct = src.match(/mainWindow\.on\((['"])(show|hide|minimize|restore)\1/g) ?? []
  assert.deepEqual(direct, [], 'no per-event listener next to the loop')
  const loops = src.match(/for \(const ev of \['show', 'hide', 'minimize', 'restore'\] as const\) mainWindow\.on\(ev as any, \(\) => updateScanBackground\(\)\)/g) ?? []
  assert.equal(loops.length, 1)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
