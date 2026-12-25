// Stale AutoDev temp prune — only our prefixes, our uid, older than 24h,
// not in use, and never through a symlink.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, utimesSync, existsSync, lstatSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  APP_TEMP_PREFIXES, STALE_MS, formatBytes, freedLabel, pruneLogLine, isOwnedTempName,
  updaterCacheDir, cacheRootAllowed, measureTempSpace, pruneStaleTemps, parseFreedBytes,
  runCliCleanup, pathInUse, startupTempPrune, measureForSettings, cleanupForSettings
} from '../src/main/tempPrune.ts'

const HOUR = 60 * 60 * 1000
const NOW = Date.now()
const OLD = new Date(NOW - 48 * HOUR)
const made: string[] = []
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'temp-prune-'))
  made.push(d)
  return d
}
process.on('exit', () => { for (const d of made) rmSync(d, { recursive: true, force: true }) })

function touch(p: string, when: Date): void {
  utimesSync(p, when, when)
}

test('byte labels match the Settings copy (Freed 1.2 GB)', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(1.2 * 1024 ** 3), '1.2 GB')
  assert.equal(freedLabel(1.2 * 1024 ** 3), 'Freed 1.2 GB')
  assert.equal(pruneLogLine(2, 1.2 * 1024 ** 3), '[temp-prune] removed 2 item(s), 1.2 GB')
  assert.equal(parseFreedBytes('removed leftovers, freed 1.2 GB\n'), Math.round(1.2 * 1024 ** 3))
  assert.equal(parseFreedBytes('{"freedBytes": 50}'), 50)
})

test('owned-name check rejects generic and foreign prefixes', () => {
  assert.equal(isOwnedTempName('autodev-remote-task-Abc123'), true)
  assert.equal(isOwnedTempName('grok-trust-app-ZzYyXx'), true)
  assert.equal(isOwnedTempName('durable-steer'), true)
  assert.equal(isOwnedTempName('durable-steer-Abc123'), true)
  assert.equal(isOwnedTempName('autodev-exclude-123-456'), true)
  assert.equal(isOwnedTempName('autodev-mcp-spec-' + 'ab'.repeat(16)), true)
  assert.equal(isOwnedTempName('mcp-secret-fail-1710000000000'), true)
  assert.equal(isOwnedTempName('hosted-docs'), false)
  assert.equal(isOwnedTempName('hosted-abcdef'), false)
  assert.equal(isOwnedTempName('logfile-1234567890'), false)
  assert.equal(isOwnedTempName('diskusage-report1'), false)
  assert.equal(isOwnedTempName('mcp-unrelated-Abc123'), false)
  assert.equal(isOwnedTempName('other-random'), false)
  assert.equal(isOwnedTempName('notes-Abc123'), false)
  assert.equal(isOwnedTempName('folder-session-Abcdef'), true)
  assert.ok(APP_TEMP_PREFIXES.includes('autodev-remote-task-'))
})

test('updater cache path is the app cache, not the home directory', () => {
  const home = '/home/u'
  assert.equal(updaterCacheDir({ platform: 'linux', env: {}, home }), '/home/u/.cache/autodev-app-updater')
  assert.equal(updaterCacheDir({ platform: 'linux', env: { XDG_CACHE_HOME: '/x/cache' }, home }), '/x/cache/autodev-app-updater')
  assert.equal(updaterCacheDir({ platform: 'darwin', env: {}, home }), '/home/u/Library/Caches/autodev-app-updater')
  assert.equal(cacheRootAllowed('/home/u/.cache/autodev-app-updater', home), true)
  assert.equal(cacheRootAllowed('/home/u/.cache/npm', home), false)
  assert.equal(cacheRootAllowed(home, home), false)
  assert.equal(cacheRootAllowed('/tmp', home), false)
  assert.equal(cacheRootAllowed('/', home), false)
})

test('pathInUse matches the folder, a file inside it, and nothing else', () => {
  assert.equal(pathInUse('/tmp/autodev-remote-task-Abc123', ['/tmp/autodev-remote-task-Abc123']), true)
  assert.equal(pathInUse('/tmp/autodev-remote-task-Abc123', ['/tmp/autodev-remote-task-Abc123/task.md']), true)
  assert.equal(pathInUse('/tmp/autodev-remote-task-Abc123', ['/tmp/autodev-remote-task-Abc123-other']), false)
  assert.equal(pathInUse('/tmp/autodev-remote-task-Abc123', ['/tmp']), false)
})

function linuxProc(root: string, pid: string, cwd: string, fds: Record<string, string> = {}): void {
  const dir = join(root, pid)
  mkdirSync(join(dir, 'fd'), { recursive: true })
  symlinkSync(cwd, join(dir, 'cwd'))
  for (const [fd, target] of Object.entries(fds)) symlinkSync(target, join(dir, 'fd', fd))
}

test('prune deletes a stale owned temp dir and keeps everything else', async () => {
  const root = scratch()
  const tmp = join(root, 'tmp')
  const precious = join(root, 'precious')
  mkdirSync(tmp)
  mkdirSync(precious)
  writeFileSync(join(precious, 'keep.txt'), 'do not delete')

  const stale = join(tmp, 'autodev-remote-task-Abc123')
  mkdirSync(stale)
  writeFileSync(join(stale, 'task.md'), 'x'.repeat(100))
  touch(stale, OLD)
  touch(join(stale, 'task.md'), OLD)

  const fresh = join(tmp, 'autodev-remote-task-Fresh1')
  mkdirSync(fresh)
  writeFileSync(join(fresh, 'task.md'), 'y')

  const busy = join(tmp, 'grok-trust-app-Busy11')
  mkdirSync(busy)
  writeFileSync(join(busy, 'a.txt'), 'z')
  touch(busy, OLD)
  touch(join(busy, 'a.txt'), OLD)

  const openFile = join(tmp, 'folder-session-OpenFd1')
  mkdirSync(openFile)
  const held = join(openFile, 'held.txt')
  writeFileSync(held, 'held')
  touch(openFile, OLD)
  touch(held, OLD)

  const foreign = join(tmp, 'notes-Abc123')
  mkdirSync(foreign)
  touch(foreign, OLD)

  const generic = join(tmp, 'hosted-docs')
  mkdirSync(generic)
  touch(generic, OLD)

  const link = join(tmp, 'autodev-remote-task-Link99')
  symlinkSync(precious, link)
  touch(link, OLD)

  const otherUid = join(tmp, 'logoutpending-Other1')
  mkdirSync(otherUid)
  writeFileSync(join(otherUid, 'a'), 'u')
  touch(otherUid, OLD)

  const recentInside = join(tmp, 'remote-run-args-OldDir1')
  mkdirSync(recentInside)
  const recentFile = join(recentInside, 'new.txt')
  writeFileSync(recentFile, 'new')
  touch(recentInside, OLD)

  const proc = join(root, 'proc')
  linuxProc(proc, '10', busy, { '4': held })

  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const common = { tmpRoot: tmp, now: NOW, uid, platform: 'linux' as const, procRoot: proc, home: root, cacheRoots: [] as string[] }

  const before = await measureTempSpace(common)
  assert.ok(before.tempBytes >= 100, 'stale task file is counted')
  assert.equal(existsSync(join(precious, 'keep.txt')), true)

  const r = await pruneStaleTemps(common)
  assert.equal(existsSync(stale), false, 'stale remote-task dir removed')
  assert.equal(existsSync(fresh), true, 'fresh dir kept')
  assert.equal(existsSync(busy), true, 'cwd of a live process kept')
  assert.equal(existsSync(openFile), true, 'dir with an open file kept')
  assert.equal(existsSync(foreign), true, 'foreign prefix kept')
  assert.equal(existsSync(generic), true, 'generic hosted-docs kept')
  assert.equal(lstatSync(link).isSymbolicLink(), true, 'symlink kept')
  assert.equal(existsSync(join(precious, 'keep.txt')), true, 'symlink target kept')
  assert.equal(existsSync(recentInside), true, 'old dir with a new file kept')
  assert.ok(r.removed >= 1)
  assert.ok(r.bytes >= 100)
  assert.ok(r.skippedInUse >= 2)
  assert.equal(r.procUnreadable, false)

  // Other uid: same tree, claim we are a different user. Nothing of ours goes.
  const kept = join(tmp, 'logoutpending-Still1')
  mkdirSync(kept)
  writeFileSync(join(kept, 'a'), 'abc')
  touch(kept, OLD)
  touch(join(kept, 'a'), OLD)
  const other = await pruneStaleTemps({ ...common, uid: uid + 1 })
  assert.equal(existsSync(kept), true)
  assert.equal(other.removed, 0)
})

test('linux with an unreadable /proc deletes nothing; other OS uses age only', async () => {
  const root = scratch()
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  const stale = join(tmp, 'autodev-remote-task-AgeOnly')
  mkdirSync(stale)
  writeFileSync(join(stale, 't'), '12345')
  touch(stale, OLD)
  touch(join(stale, 't'), OLD)
  const proc = join(root, 'proc')
  linuxProc(proc, '3', stale)

  const blocked = await pruneStaleTemps({ tmpRoot: tmp, now: NOW, uid: null, platform: 'linux', procRoot: join(root, 'missing-proc'), home: root, cacheRoots: [] })
  assert.equal(blocked.procUnreadable, true)
  assert.equal(blocked.removed, 0)
  assert.equal(existsSync(stale), true)

  const darwin = await pruneStaleTemps({ tmpRoot: tmp, now: NOW, uid: null, platform: 'darwin', procRoot: proc, home: root, cacheRoots: [] })
  assert.equal(darwin.procUnreadable, false)
  assert.equal(existsSync(stale), false, 'macOS does not consult /proc')
  assert.ok(darwin.bytes >= 5)
})

test('updater cache: stale files go, fresh files and symlink targets stay', async () => {
  const root = scratch()
  const home = join(root, 'home', 'u')
  const cache = join(home, '.cache', 'autodev-app-updater')
  const precious = join(root, 'precious.bin')
  mkdirSync(cache, { recursive: true })
  writeFileSync(precious, 'installer')
  const oldFile = join(cache, 'pending', 'AutoDev-old.AppImage')
  mkdirSync(join(cache, 'pending'), { recursive: true })
  writeFileSync(oldFile, 'old-bytes')
  touch(oldFile, OLD)
  touch(join(cache, 'pending'), OLD)
  const freshFile = join(cache, 'pending', 'AutoDev-new.AppImage')
  writeFileSync(freshFile, 'new')
  const link = join(cache, 'linked')
  symlinkSync(precious, link)

  const opts = {
    tmpRoot: join(root, 'tmp'),
    now: NOW,
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    platform: 'darwin' as const,
    home,
    cacheRoots: [cache]
  }
  mkdirSync(opts.tmpRoot)
  const measured = await measureTempSpace(opts)
  assert.ok(measured.cacheBytes >= 'old-bytes'.length)

  const r = await pruneStaleTemps(opts)
  assert.equal(existsSync(oldFile), false)
  assert.equal(existsSync(freshFile), true)
  assert.equal(existsSync(cache), true, 'cache root stays')
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  assert.equal(existsSync(precious), true)
  assert.ok(r.removed >= 1)
})

test('startup logs one line and does not call the CLI; settings skip a CLI with no cleanup', async () => {
  const root = scratch()
  const tmp = join(root, 'tmp')
  mkdirSync(tmp)
  const stale = join(tmp, 'autodev-launcher-Abcdef')
  mkdirSync(stale)
  writeFileSync(join(stale, 'a'), 'hello')
  touch(stale, OLD)
  touch(join(stale, 'a'), OLD)
  const lines: string[] = []
  let calls = 0
  await startupTempPrune({
    tmpRoot: tmp, now: NOW, platform: 'darwin', uid: null, home: root,
    cacheRoots: [],
    log: (l) => lines.push(l),
    runCli: async () => { calls++; return { stdout: '', stderr: '', code: 0 } }
  })
  assert.equal(calls, 0, 'startup does not invoke the CLI')
  assert.equal(lines.length, 1)
  assert.match(lines[0], /\[temp-prune\] removed 1 item\(s\),/)
  assert.equal(existsSync(stale), false)

  const home = join(root, 'h')
  mkdirSync(join(home, '.cache'), { recursive: true })
  const space = await measureForSettings({ tmpRoot: tmp, home, env: { XDG_CACHE_HOME: join(home, '.cache') }, platform: 'linux', uid: null, now: NOW })
  assert.equal(typeof space.bytes, 'number')

  const skipped = await cleanupForSettings({
    tmpRoot: tmp, now: NOW, platform: 'darwin', uid: null, home,
    env: { XDG_CACHE_HOME: join(home, '.cache') },
    runCli: async (args) => {
      calls++
      if (args[0] === 'help') return { stdout: 'usage: autodev\n  start\n  mcp\n', stderr: '', code: 0 }
      return { stdout: '', stderr: 'unknown command', code: 1 }
    }
  })
  assert.equal(skipped.cli, 'skipped')
  assert.equal(skipped.label, 'Freed 0 B')

  const ran = await cleanupForSettings({
    tmpRoot: tmp, now: NOW, platform: 'darwin', uid: null, home,
    env: { XDG_CACHE_HOME: join(home, '.cache') },
    runCli: async (args) => {
      if (args[0] === 'help') return { stdout: 'commands:\n  cleanup   remove CLI temp\n', stderr: '', code: 0 }
      if (args[0] === 'cleanup') return { stdout: 'freed 2 KB\n', stderr: '', code: 0 }
      return { stdout: '', stderr: 'no', code: 1 }
    }
  })
  assert.equal(ran.cli, 'ran')
  assert.equal(ran.bytes, 2 * 1024)
  assert.equal(ran.label, 'Freed 2 KB')
})

test('a symlink temp root does not hide an in-use folder from /proc', async () => {
  const root = scratch()
  const real = join(root, 'real-tmp')
  mkdirSync(real)
  const link = join(root, 'link-tmp')
  symlinkSync(real, link)
  const busy = join(real, 'autodev-remote-task-BusyFd1')
  mkdirSync(busy)
  const held = join(busy, 'held.txt')
  writeFileSync(held, 'held')
  touch(busy, OLD)
  touch(held, OLD)
  const proc = join(root, 'proc')
  linuxProc(proc, '9', busy, { '3': held })
  const r = await pruneStaleTemps({
    tmpRoot: link, now: NOW, uid: null, platform: 'linux', procRoot: proc, home: root, cacheRoots: []
  })
  assert.equal(existsSync(busy), true, 'open file under a symlinked temp root is kept')
  assert.ok(r.skippedInUse >= 1)
  assert.equal(r.removed, 0)
})

test('a CLI that reprints top-level help for cleanup is skipped', async () => {
  const help = 'usage: autodev\n  start\n  mcp\n'
  const r = await runCliCleanup(async () => ({ stdout: help, stderr: '', code: 0 }))
  assert.deepEqual(r, { status: 'skipped', bytes: 0 })
})

test('a missing CLI is skipped, not thrown', async () => {
  const r = await runCliCleanup(async () => { throw new Error('spawn ENOENT') })
  assert.deepEqual(r, { status: 'skipped', bytes: 0 })
  const unknown = await runCliCleanup(async (args) => {
    if (args[0] === 'help') return { stdout: '', stderr: 'autodev CLI not found', code: 1 }
    return { stdout: '', stderr: 'unknown command: cleanup', code: 1 }
  })
  assert.equal(unknown.status, 'skipped')
  assert.ok(STALE_MS === 24 * 60 * 60 * 1000)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
