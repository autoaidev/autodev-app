// PtyManager: output tail, spawn generation, the 50 ms late chunk, and a respawn
// that must not attach to a process that already exited. The pipe bridge is the
// Windows bundled-Node path (a GUI-subsystem exe has no ConPTY output).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PtyManager, type PtyFactory } from '../src/main/ptyManager.ts'
import { ptyTransport } from '../src/shared/ptyLaunch.ts'
import { installTempCleanup } from './tmp.mts'

installTempCleanup()

interface Fake {
  writes: string[]
  onData: (data: string) => void
  onExit: (e: { exitCode: number | null }) => void
}

function fakes(): { factory: PtyFactory; list: Fake[] } {
  const list: Fake[] = []
  const factory: PtyFactory = () => {
    const fake: Fake = { writes: [], onData: () => undefined, onExit: () => undefined }
    list.push(fake)
    return {
      pid: list.length,
      write(data: string) { fake.writes.push(data) },
      resize() { /* no tty */ },
      kill() { /* tests don't need a signal */ },
      onData(cb) { fake.onData = cb },
      onExit(cb) { fake.onExit = cb }
    }
  }
  return { factory, list }
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

test('ptyTransport uses pipes only for Windows bundled Node', () => {
  const launch = { file: 'AutoDev.exe', args: ['cli.js', 'start', 'd', '-p', 'grok-acp'], env: { ELECTRON_RUN_AS_NODE: '1' } }
  assert.equal(ptyTransport('win32', launch), 'pipes')
  assert.equal(ptyTransport('linux', launch), 'pty')
  assert.equal(ptyTransport('win32', { file: 'node.exe', args: [] }), 'pty')
  assert.equal(ptyTransport('win32', { file: 'AutoDev.exe', args: [], env: {} }), 'pty')
})

test('the exit banner keeps the tail, including a chunk that arrives after exit', async () => {
  const mgr = new PtyManager()
  const { factory, list } = fakes()
  mgr._setPtyFactoryForTests(factory)
  const exits: Array<{ gen: number; detail: string }> = []
  mgr.on('exit', (e: { gen: number; detail: string }) => exits.push(e))
  const started = mgr.spawn('pane', { cwd: '/tmp', command: 'echo' })
  assert.equal('ok' in started && started.ok, true)
  const gen = 'gen' in started ? started.gen : 0
  // One huge line would be cut at the front of the banner (240 chars). The marker
  // sits on its own line so the 12k tail and the late chunk both stay visible.
  list[0].onData('STARTMARKER\n' + 'B'.repeat(20_000) + '\nENDMARKER')
  list[0].onExit({ exitCode: 4 })
  list[0].onData(' LATE')
  await wait(80)
  assert.equal(exits.length, 1)
  assert.equal(exits[0].gen, gen)
  assert.match(exits[0].detail, /ENDMARKER LATE/)
  assert.doesNotMatch(exits[0].detail, /STARTMARKER/)
})

test('a respawn during the tail wait never attaches to the dead process', async () => {
  const mgr = new PtyManager()
  const { factory, list } = fakes()
  mgr._setPtyFactoryForTests(factory)
  const exits: Array<{ gen: number; detail: string }> = []
  mgr.on('exit', (e: { gen: number; detail: string }) => exits.push(e))
  const first = mgr.spawn('same', { cwd: '/tmp', command: 'echo' })
  assert.equal('ok' in first, true)
  const gen1 = 'gen' in first ? first.gen : 0
  list[0].onData('OLD-OUTPUT')
  list[0].onExit({ exitCode: 1 })
  // The dead process is already gone. A new spawn must be a new process.
  const second = mgr.spawn('same', { cwd: '/tmp', command: 'echo' })
  assert.equal('ok' in second, true)
  const gen2 = 'gen' in second ? second.gen : 0
  assert.notEqual(gen2, gen1)
  assert.equal(list.length, 2)
  mgr.write('same', 'to-new')
  assert.deepEqual(list[1].writes, ['to-new'])
  assert.deepEqual(list[0].writes, [])
  await wait(80)
  assert.equal(exits.filter((e) => e.gen === gen1).length, 0, 'the dead generation must not emit exit')
  list[1].onData('FRESH')
  list[1].onExit({ exitCode: 0 })
  await wait(80)
  const ev = exits.find((e) => e.gen === gen2)
  assert.ok(ev)
  assert.match(ev.detail, /FRESH/)
  assert.doesNotMatch(ev.detail, /OLD-OUTPUT/)
})

test('respawn with the same caller gen does not adopt the dead exit', async () => {
  const mgr = new PtyManager()
  const { factory, list } = fakes()
  mgr._setPtyFactoryForTests(factory)
  const exits: Array<{ gen: number; detail: string; exitCode: number | null }> = []
  mgr.on('exit', (e: { gen: number; detail: string; exitCode: number | null }) => exits.push(e))
  const first = mgr.spawn('same', { cwd: '/tmp', command: 'echo', gen: 7 })
  assert.equal('gen' in first && first.gen, 7)
  list[0].onData('OLD-OUTPUT')
  list[0].onExit({ exitCode: 9 })
  const second = mgr.spawn('same', { cwd: '/tmp', command: 'echo', gen: 7 })
  assert.equal('ok' in second, true)
  const gen2 = 'gen' in second ? second.gen : 0
  assert.notEqual(gen2, 7)
  list[0].onData('LATE-OLD')
  mgr.write('same', 'to-new')
  assert.deepEqual(list[1].writes, ['to-new'])
  list[1].onData('FRESH')
  await wait(80)
  assert.equal(exits.filter((e) => e.gen === 7).length, 0)
  assert.equal(exits.length, 0, 'the corpse must not end the new process')
  list[1].onExit({ exitCode: 0 })
  await wait(80)
  const ev = exits.find((e) => e.gen === gen2)
  assert.ok(ev)
  assert.match(ev.detail, /FRESH/)
  assert.doesNotMatch(ev.detail, /OLD-OUTPUT/)
  assert.doesNotMatch(ev.detail, /LATE-OLD/)
})

test('the pipe bridge shows stdout, stderr, and the exit code', async () => {
  const mgr = new PtyManager()
  const exits: Array<{ detail: string; exitCode: number | null; summary: string }> = []
  const chunks: string[] = []
  mgr.on('data', (e: { data: string }) => chunks.push(e.data))
  mgr.on('exit', (e: { detail: string; exitCode: number | null; summary: string }) => exits.push(e))
  const started = mgr.spawn('pipes', {
    cwd: process.cwd(),
    transport: 'pipes',
    launch: {
      file: process.execPath,
      args: ['-e', 'process.stdout.write("hello-pipes\\n"); process.stderr.write("err-pipes\\n"); process.exit(3)']
    }
  })
  assert.equal('error' in started, false, 'error' in started ? started.error : '')
  const deadline = Date.now() + 4000
  while (exits.length === 0 && Date.now() < deadline) await wait(20)
  assert.equal(exits.length, 1)
  assert.equal(exits[0].exitCode, 3)
  assert.match(chunks.join(''), /hello-pipes/)
  assert.match(chunks.join(''), /err-pipes/)
  assert.match(chunks.join(""), /hello-pipes\r\n/, "pipe output is CRLF for xterm")
  assert.match(exits[0].detail, /hello-pipes/)
  assert.match(exits[0].detail, /err-pipes/)
  assert.match(exits[0].summary, /exit 3/)
})
