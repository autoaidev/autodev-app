// Hook commands a third-party tool will run must name a real Node binary.
// The app's Electron executable is never that binary: Claude would open the
// window on every tool event. Agent shells must not inherit ELECTRON_RUN_AS_NODE.
// Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PtyManager, type PtyFactory } from '../src/main/ptyManager.ts'
import { cliShimText } from '../src/main/cliShim.ts'
import {
  HOOK_NODE_ENV,
  HOOK_REPAIR_UNAVAILABLE_NOTICE,
  NO_NODE_HOOK_NOTICE,
  SKIP_HOOKS_ENV,
  agentShellEnv,
  buildHookCommand,
  cliChildEnv,
  findUnsafeHookCommands,
  hookCommandIsUnsafe,
  hookNodeForCliRunner,
  hookSpawnOverlay,
  mcpBridgeLaunch,
  mcpCommandNode,
  mergeSpawnEnv,
  resolveExternalNode,
  scrubUnsafeHookText
} from '../src/main/hookRuntime.ts'
import {
  HOOKS_DOCTOR_MIN_VERSION,
  auditHookWorkspaces,
  bundledCliVersionFromEntry,
  cliOutputMarksInstallDone,
  decideHooksDoctorMode,
  probeHooksDoctorSupport,
  repairHooksAfterCliInstall,
  resetHooksDoctorSupportCache,
  scrubFreshUnsafeHooks,
  whenInstallOutput
} from '../src/main/hookDoctor.ts'
import { testDir } from './_bundle.mts'
import { installTempCleanup } from './tmp.mts'

installTempCleanup()

const LINUX_APP = '/usr/lib/autodev/autodev'
const LINUX_NODE = '/usr/local/bin/node'
const MAC_APP = '/Applications/AutoDev.app/Contents/MacOS/AutoDev'
const MAC_NODE = '/opt/homebrew/bin/node'
const WIN_APP = 'C:\\Users\\u\\AppData\\Local\\Programs\\AutoDev\\AutoDev.exe'
const WIN_NODE = 'C:\\Program Files\\nodejs\\node.exe'
const SCRIPT = '/work/proj/.autodev/scripts/hook-append.mjs'
const WIN_SCRIPT = 'C:\\work\\proj\\.autodev\\scripts\\hook-append.mjs'

function existsMap(paths: string[]): (p: string) => boolean {
  const have = new Set(paths)
  return (p) => have.has(p)
}

test('hook command on Linux names node, not the app binary', () => {
  const built = buildHookCommand({ platform: 'linux', execPath: LINUX_APP, node: LINUX_NODE, script: SCRIPT, args: ['--event', 'PreToolUse'] })
  assert.equal(built.skipped, false)
  assert.equal(built.command, `"${LINUX_NODE}" "${SCRIPT}" "--event" "PreToolUse"`)
  assert.ok(!built.command!.includes(LINUX_APP))
  assert.equal(hookCommandIsUnsafe(built.command!, LINUX_APP, 'linux'), false)
})

test('hook command on macOS names the Homebrew node, not the app bundle', () => {
  const built = buildHookCommand({ platform: 'darwin', execPath: MAC_APP, node: MAC_NODE, script: SCRIPT })
  assert.equal(built.skipped, false)
  assert.equal(built.command, `"${MAC_NODE}" "${SCRIPT}"`)
  assert.ok(!built.command!.includes('AutoDev.app'))
})

test('hook command on Windows names node.exe and never the app exe', () => {
  const built = buildHookCommand({ platform: 'win32', execPath: WIN_APP, node: WIN_NODE, script: WIN_SCRIPT })
  assert.equal(built.skipped, false)
  assert.equal(built.command, '"C:/Program Files/nodejs/node.exe" "C:/work/proj/.autodev/scripts/hook-append.mjs"')
  assert.ok(!built.command!.toLowerCase().includes('autodev.exe'))
  assert.equal(hookCommandIsUnsafe(built.command!, WIN_APP, 'win32'), false)
})

test('no node skips the hook on Linux and Windows instead of writing the app path', () => {
  for (const platform of ['linux', 'win32'] as const) {
    const app = platform === 'win32' ? WIN_APP : LINUX_APP
    const script = platform === 'win32' ? WIN_SCRIPT : SCRIPT
    const built = buildHookCommand({ platform, execPath: app, node: null, script })
    assert.equal(built.command, null)
    assert.equal(built.skipped, true)
    assert.equal(built.notice, NO_NODE_HOOK_NOTICE)
    assert.ok(!String(built.command).includes('autodev'))
  }
  const posed = buildHookCommand({ platform: 'linux', execPath: LINUX_APP, node: LINUX_APP, script: SCRIPT })
  assert.equal(posed.command, null)
  assert.equal(posed.skipped, true)
  const bare = buildHookCommand({ platform: 'win32', execPath: WIN_APP, node: 'node', script: WIN_SCRIPT })
  assert.equal(bare.command, null, 'a bare name is not a runtime a third party can execute')
})

test('resolveExternalNode prefers a bundled node, then PATH, and never the app', () => {
  const bundled = '/opt/autodev/resources/node'
  const found = resolveExternalNode({
    platform: 'linux',
    execPath: LINUX_APP,
    bundledNode: bundled,
    env: { PATH: '/usr/bin', [HOOK_NODE_ENV]: LINUX_APP, AUTODEV_NODE: LINUX_APP },
    exists: existsMap([bundled, '/usr/bin/node', LINUX_APP])
  })
  assert.equal(found, bundled)

  const fromPath = resolveExternalNode({
    platform: 'darwin',
    execPath: MAC_APP,
    env: { PATH: '/usr/bin', AUTODEV_NODE: MAC_APP },
    home: '/Users/u',
    exists: existsMap(['/usr/bin/node', MAC_APP, '/opt/homebrew/bin/node'])
  })
  assert.equal(fromPath, '/usr/bin/node')

  const win = resolveExternalNode({
    platform: 'win32',
    execPath: WIN_APP,
    env: { Path: 'C:\\Windows\\System32', AUTODEV_NODE: WIN_APP, ProgramFiles: 'C:\\Program Files' },
    exists: existsMap([WIN_NODE, WIN_APP])
  })
  assert.equal(win, WIN_NODE)

  const none = resolveExternalNode({
    platform: 'linux',
    execPath: LINUX_APP,
    env: { PATH: '/empty', AUTODEV_NODE: LINUX_APP },
    exists: existsMap([LINUX_APP])
  })
  assert.equal(none, null)
})

test('the CLI runner node wins over an older node; Electron keeps the older node for hooks only', () => {
  assert.equal(hookNodeForCliRunner({
    platform: 'linux', execPath: LINUX_APP, runnerCmd: '/usr/local/bin/node', runnerIsElectron: false, externalNode: '/usr/bin/node'
  }), '/usr/local/bin/node')
  assert.equal(hookNodeForCliRunner({
    platform: 'linux', execPath: LINUX_APP, runnerCmd: LINUX_APP, runnerIsElectron: true, externalNode: '/usr/bin/node'
  }), '/usr/bin/node')
  assert.equal(hookNodeForCliRunner({
    platform: 'win32', execPath: WIN_APP, runnerCmd: WIN_APP, runnerIsElectron: true, externalNode: WIN_APP
  }), null)
})

test('cli child env sets the electron flag only for that runtime and never inherits it', () => {
  const inherited = { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', AUTODEV_NODE: LINUX_APP, HOME: '/home/u' }
  const system = cliChildEnv(inherited, { electronRuntime: false, externalNode: LINUX_NODE, execPath: LINUX_APP, platform: 'linux' })
  assert.equal(system.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(system[HOOK_NODE_ENV], LINUX_NODE)
  assert.equal(system.AUTODEV_NODE, LINUX_NODE, 'a pin that is the app binary is replaced')
  assert.ok(String(system.PATH).startsWith('/usr/local/bin:'))
  assert.equal(system[SKIP_HOOKS_ENV], undefined)
  assert.equal(inherited.ELECTRON_RUN_AS_NODE, '1', 'input env is not mutated')

  const forced = cliChildEnv({ PATH: '/usr/bin' }, { electronRuntime: true, externalNode: LINUX_NODE, execPath: LINUX_APP, platform: 'linux' })
  assert.equal(forced.ELECTRON_RUN_AS_NODE, '1')

  const again = cliChildEnv({ PATH: '/usr/local/bin:/usr/bin' }, { electronRuntime: true, externalNode: LINUX_NODE, execPath: LINUX_APP, platform: 'linux' })
  assert.equal(again.PATH, '/usr/local/bin:/usr/bin')

  const skipped = cliChildEnv({ PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' }, { electronRuntime: true, externalNode: null, execPath: LINUX_APP, platform: 'linux' })
  assert.equal(skipped.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(skipped[SKIP_HOOKS_ENV], '1')
  assert.equal(skipped[HOOK_NODE_ENV], undefined)

  const win = cliChildEnv(
    { Path: 'C:\\Windows', PATH: 'C:\\Windows', AUTODEV_NODE: '' },
    { electronRuntime: true, externalNode: WIN_NODE, execPath: WIN_APP, platform: 'win32' }
  )
  assert.ok(String(win.PATH).startsWith('C:\\Program Files\\nodejs;'))
  assert.equal(win.Path, win.PATH)
  assert.equal(win[HOOK_NODE_ENV], WIN_NODE)
})

test('agent shells drop ELECTRON_RUN_AS_NODE; a CLI overlay may put it back', () => {
  const base = { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', HOME: '/home/u' }
  const shell = agentShellEnv(base)
  assert.equal(shell.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(shell.HOME, '/home/u')
  assert.equal(base.ELECTRON_RUN_AS_NODE, '1')

  const restored = mergeSpawnEnv(base, { env: { ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1' }, unset: ['ELECTRON_RUN_AS_NODE'] })
  assert.equal(restored.ELECTRON_RUN_AS_NODE, '1')
  const dropped = mergeSpawnEnv(base, { env: { NODE_NO_WARNINGS: '1' }, unset: ['ELECTRON_RUN_AS_NODE'] })
  assert.equal(dropped.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(dropped.NODE_NO_WARNINGS, '1')
})

test('PTY spawn env strips an inherited flag and keeps a hook node on PATH', () => {
  const prev = process.env.ELECTRON_RUN_AS_NODE
  process.env.ELECTRON_RUN_AS_NODE = '1'
  const seen: Array<NodeJS.ProcessEnv | undefined> = []
  const factory: PtyFactory = (_file, _args, opts) => {
    seen.push(opts.env)
    return { pid: 1, write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }
  }
  try {
    const mgr = new PtyManager()
    mgr._setPtyFactoryForTests(factory)
    const shell = mgr.spawn('term', { cwd: os.tmpdir(), command: '' })
    assert.equal('ok' in shell && shell.ok, true)
    assert.equal(seen[0]?.ELECTRON_RUN_AS_NODE, undefined)

    const overlay = hookSpawnOverlay(
      { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' },
      { externalNode: LINUX_NODE, execPath: LINUX_APP, platform: 'linux' }
    )
    assert.equal(overlay.ELECTRON_RUN_AS_NODE, undefined)
    assert.equal(overlay[HOOK_NODE_ENV], LINUX_NODE)
    assert.ok(String(overlay.PATH).includes('/usr/local/bin'))
    const loop = mgr.spawn('loop', {
      cwd: '/work/proj',
      launch: { file: LINUX_APP, args: ['cli.js', 'start', '/work/proj', '-p', 'grok-acp'], env: { ELECTRON_RUN_AS_NODE: '1' }, unset: [] }
    }, overlay)
    assert.equal('ok' in loop && loop.ok, true)
    assert.equal(seen[1]?.ELECTRON_RUN_AS_NODE, '1')
    assert.equal(seen[1]?.[HOOK_NODE_ENV], LINUX_NODE)
    assert.ok(String(seen[1]?.PATH).includes('/usr/local/bin'))
  } finally {
    if (prev === undefined) delete process.env.ELECTRON_RUN_AS_NODE
    else process.env.ELECTRON_RUN_AS_NODE = prev
  }
})

test('MCP bridge uses node when one exists, and never a bare app exe on Windows', () => {
  const cli = '/opt/autodev/autodev-cli/bin/autodev.js'
  const withNode = mcpBridgeLaunch({ platform: 'linux', execPath: LINUX_APP, node: LINUX_NODE, cliJs: cli, cliArgs: ['mcp-operate'] })
  assert.equal(withNode.command, LINUX_NODE)
  assert.deepEqual(withNode.args, [cli, 'mcp-operate'])
  assert.equal(withNode.env.ELECTRON_RUN_AS_NODE, undefined)

  const posix = mcpBridgeLaunch({ platform: 'darwin', execPath: MAC_APP, node: null, cliJs: cli, cliArgs: ['mcp-operate'] })
  assert.equal(posix.command, MAC_APP)
  assert.equal(posix.env.ELECTRON_RUN_AS_NODE, '1')

  const win = mcpBridgeLaunch({ platform: 'win32', execPath: WIN_APP, node: null, cliJs: 'C:\\cli\\autodev.js', cliArgs: ['mcp-operate', '--key', 'k'] })
  // No `cmd /c set "…"&&` line: the client would quote it as \"…\" and cmd.exe
  // would never set the flag. The entry's env sets it on the child instead.
  assert.equal(win.command, WIN_APP)
  assert.deepEqual(win.args, ['C:\\cli\\autodev.js', 'mcp-operate', '--key', 'k'])
  assert.equal(win.env.ELECTRON_RUN_AS_NODE, '1')

  assert.equal(mcpCommandNode({
    platform: 'linux', execPath: LINUX_APP, runnerCmd: LINUX_NODE, electronRuntime: false, hookNode: '/usr/bin/node'
  }), LINUX_NODE)
  assert.equal(mcpCommandNode({
    platform: 'win32', execPath: WIN_APP, runnerCmd: WIN_APP, electronRuntime: true, hookNode: WIN_NODE
  }), null, 'an older hook node must not be asked to load the CLI')
})

test('unsafe hook commands include the app exe and VS Code; a node command is safe', () => {
  const appLine = '"C:/Program Files/AutoDev/AutoDev.exe" "C:/work/.autodev/scripts/hook-append.mjs"'
  const codeLine = 'ELECTRON_RUN_AS_NODE=1 /usr/share/code/code /work/.autodev/scripts/hook-append.mjs'
  const safe = '"C:/Program Files/nodejs/node.exe" "C:/work/.autodev/scripts/hook-append.mjs"'
  assert.equal(hookCommandIsUnsafe(appLine, WIN_APP, 'win32'), true)
  assert.equal(hookCommandIsUnsafe(codeLine, LINUX_APP, 'linux'), true)
  assert.equal(hookCommandIsUnsafe(safe, WIN_APP, 'win32'), false)
  const wrapped = 'set "ELECTRON_RUN_AS_NODE=1"&& "C:/Users/u/AppData/Local/Programs/AutoDev/AutoDev.exe" "C:/work/.autodev/scripts/hook-append.mjs"'
  assert.equal(hookCommandIsUnsafe(wrapped, WIN_APP, 'win32'), true)
})

test('scrub removes only the unsafe AutoDev hook and keeps the user hook', () => {
  const text = `{
  // user note
  "other": true,
  "hooks": {
    "PreToolUse": [
      {
        "__autodev_hooks__": true,
        "matcher": "",
        "hooks": [{ "type": "command", "command": "ELECTRON_RUN_AS_NODE=1 /usr/share/code/code /work/.autodev/scripts/hook-append.mjs" }]
      },
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo user-hook" }] }
    ]
  }
}
`
  const found = findUnsafeHookCommands(text, LINUX_APP, 'linux')
  assert.equal(found.length, 1)
  assert.match(found[0].command, /code/)
  const next = scrubUnsafeHookText(text, LINUX_APP, 'linux')
  assert.ok(!('error' in next))
  if ('error' in next) return
  assert.equal(next.removed, 1)
  assert.match(next.text, /echo user-hook/)
  assert.match(next.text, /user note/)
  assert.doesNotMatch(next.text, /share\/code\/code/)
  const bad = scrubUnsafeHookText('{', LINUX_APP, 'linux')
  assert.ok('error' in bad)
})

test('fresh scrub leaves hooks that were already unsafe', () => {
  const dir = testDir('hooks-keep-')
  const file = path.join(dir, '.claude', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const body = JSON.stringify({
    hooks: { PreToolUse: [{ __autodev_hooks__: true, hooks: [{ type: 'command', command: `ELECTRON_RUN_AS_NODE=1 ${LINUX_APP} ${SCRIPT}` }] }] }
  })
  fs.writeFileSync(file, body)
  assert.equal(scrubFreshUnsafeHooks(dir, 1, LINUX_APP, 'linux'), 0)
  assert.equal(fs.readFileSync(file, 'utf8'), body)
})

test('an old CLI version is report-only; a new one fixes only a bad entry', async () => {
  const old = '1.10.29'
  const neu = HOOKS_DOCTOR_MIN_VERSION
  assert.equal(decideHooksDoctorMode({ versionText: `${old}\n--fix   rewrite hook commands\n`, bundledVersion: neu }), 'report', 'help text that mentions --fix is ignored')
  assert.equal(decideHooksDoctorMode({ versionText: `autodev-cli ${old}`, bundledVersion: '9.9.9' }), 'report', '--version wins over the build-time copy')
  assert.equal(decideHooksDoctorMode({ versionText: '', bundledVersion: neu }), 'fix', 'build-time version is the fallback')
  assert.equal(decideHooksDoctorMode({ versionText: old, doctorJson: { command: 'hooks doctor', fix: true } }), 'fix', 'a JSON probe can grant --fix')
  assert.equal(decideHooksDoctorMode({ versionText: neu, doctorJson: { supportsFix: false } }), 'report', 'a JSON probe can refuse --fix')
  // A doctor REPORT printed as JSON says "fix": false for "this run did not fix".
  // That is not a capability answer and must not switch repair off.
  assert.equal(decideHooksDoctorMode({ versionText: neu, doctorJson: { fix: false, workspaces: [] } }), 'fix', 'a report-shaped fix:false is not a capability')
  assert.equal(decideHooksDoctorMode({ versionText: 'not a version', doctorJson: null, bundledVersion: null }), 'report')

  const dir = testDir('hooks-audit-')
  const clean = testDir('hooks-audit-clean-')
  const userOnly = testDir('hooks-audit-user-')
  const file = path.join(dir, '.github', 'copilot', 'settings.json')
  const userFile = path.join(userOnly, '.claude', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.mkdirSync(path.dirname(userFile), { recursive: true })
  const badBody = JSON.stringify({
    hooks: {
      sessionStart: [
        { type: 'command', bash: `ELECTRON_RUN_AS_NODE=1 ${LINUX_APP} ${SCRIPT}`, powershell: '"C:/Program Files/nodejs/node.exe" script' },
        { type: 'command', bash: 'echo user-hook' }
      ]
    }
  })
  const userBody = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo stay' }] }] }, note: 'mine' })
  fs.writeFileSync(file, badBody)
  fs.writeFileSync(userFile, userBody)

  let fixes = 0
  const reported = await auditHookWorkspaces({
    dirs: [dir, clean, userOnly],
    execPath: LINUX_APP,
    platform: 'linux',
    versionText: old,
    bundledVersion: neu,
    fix: async () => { fixes += 1; return { code: 0, stdout: '', stderr: '' } },
    notify: () => undefined
  })
  assert.equal(fixes, 0)
  assert.equal(reported.mode, 'report')
  assert.deepEqual(reported.reported, [dir])
  assert.deepEqual(reported.fixed, [])
  assert.equal(reported.notice, HOOK_REPAIR_UNAVAILABLE_NOTICE)
  assert.equal(fs.readFileSync(file, 'utf8'), badBody, 'report-only does not rewrite')
  assert.equal(fs.readFileSync(userFile, 'utf8'), userBody, 'a user hook is not a bad entry')

  const calls: string[] = []
  const fixed = await auditHookWorkspaces({
    dirs: [dir, clean, userOnly],
    execPath: LINUX_APP,
    platform: 'linux',
    versionText: `v${neu}`,
    fix: async (d) => { calls.push(d); return { code: 0, stdout: 'repaired', stderr: '' } },
    notify: () => { throw new Error('no notice after a successful fix') }
  })
  assert.deepEqual(calls, [dir], 'only the folder with a bad AutoDev entry is fixed')
  assert.equal(fixed.mode, 'fix')
  assert.deepEqual(fixed.fixed, [dir])
  assert.equal(fixed.notice, null)
  assert.equal(fs.readFileSync(file, 'utf8'), badBody, 'the app does not edit the file; the doctor does')
  assert.equal(fs.readFileSync(userFile, 'utf8'), userBody)

  // A clean workspace does not cost a CLI process at startup.
  const idle: string[] = []
  await auditHookWorkspaces({
    dirs: [clean, userOnly],
    execPath: LINUX_APP,
    platform: 'linux',
    mode: 'fix',
    fix: async (d) => { idle.push(d); return { code: 0, stdout: '', stderr: '' } },
    notify: () => undefined
  })
  assert.deepEqual(idle, [])

  let second = false
  const fell = await auditHookWorkspaces({
    dirs: [dir, clean],
    execPath: LINUX_APP,
    platform: 'linux',
    mode: 'fix',
    fix: async () => {
      if (second) throw new Error('must stop after an unknown command')
      second = true
      return { code: 1, stdout: '', stderr: 'error: unknown command doctor' }
    },
    notify: (m) => { assert.equal(m, HOOK_REPAIR_UNAVAILABLE_NOTICE) }
  })
  assert.equal(fell.mode, 'report')
  assert.deepEqual(fell.reported, [dir])
  assert.deepEqual(fell.fixed, [])
})

test('the doctor runs after the CLI install step, not on a timer', async () => {
  const dir = testDir('hooks-after-install-')
  const file = path.join(dir, '.claude', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const body = JSON.stringify({
    hooks: {
      PreToolUse: [
        { __autodev_hooks__: true, hooks: [{ type: 'command', command: `ELECTRON_RUN_AS_NODE=1 ${LINUX_APP} ${SCRIPT}` }] },
        { hooks: [{ type: 'command', command: 'echo stay' }] }
      ]
    }
  })
  let release: (text: string) => void = () => undefined
  const installed = whenInstallOutput((onChunk, onExit) => {
    release = (text) => { onChunk(text); if (text === 'exit') onExit() }
    return () => undefined
  })
  let fixes = 0
  let notices = 0
  const pending = repairHooksAfterCliInstall({
    dir,
    execPath: LINUX_APP,
    platform: 'linux',
    before: 0,
    installed,
    mode: async () => 'fix',
    fix: async (d) => { fixes += 1; assert.equal(d, dir); return { code: 0, stdout: '', stderr: '' } },
    notify: () => { notices += 1 }
  })
  fs.writeFileSync(file, body)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(fixes, 0, 'nothing runs before the CLI says install finished')
  assert.equal(fs.readFileSync(file, 'utf8'), body)
  assert.equal(cliOutputMarksInstallDone('still starting'), false)
  release('No TODO.md found — created a starter scaffold at /tmp/TODO.md\n')
  await pending
  assert.equal(fixes, 1)
  assert.equal(notices, 0)
  assert.match(fs.readFileSync(file, 'utf8'), /echo stay/, 'user hook bytes stay put')

  const oldDir = testDir('hooks-after-install-old-')
  const oldFile = path.join(oldDir, '.claude', 'settings.json')
  fs.mkdirSync(path.dirname(oldFile), { recursive: true })
  fs.writeFileSync(oldFile, body)
  let oldFixes = 0
  let oldNotices = 0
  await repairHooksAfterCliInstall({
    dir: oldDir,
    execPath: LINUX_APP,
    platform: 'linux',
    before: 0,
    installed: Promise.resolve(),
    mode: async () => decideHooksDoctorMode({ versionText: '1.10.29', doctorJson: null }),
    fix: async () => { oldFixes += 1; return { code: 0, stdout: '', stderr: '' } },
    notify: () => { oldNotices += 1 }
  })
  assert.equal(oldFixes, 0)
  assert.equal(oldNotices, 1)
  assert.equal(fs.readFileSync(oldFile, 'utf8'), body)
})

test('hooks doctor --json is probed only when the version might know it', async () => {
  resetHooksDoctorSupportCache()
  const calls: string[][] = []
  const old = await probeHooksDoctorSupport(async (args) => {
    calls.push(args)
    return { code: 0, stdout: '1.10.29\n', stderr: '' }
  }, '1.10.29')
  assert.equal(old, 'report')
  assert.deepEqual(calls, [['--version']], 'an older CLI is not asked for a command it does not have')

  calls.length = 0
  const pre = await probeHooksDoctorSupport(async (args) => {
    calls.push(args)
    if (args[0] === '--version') return { code: 0, stdout: `${HOOKS_DOCTOR_MIN_VERSION}-beta.1\n`, stderr: '' }
    return { code: 0, stdout: '{"supportsFix":true}\n', stderr: '' }
  }, null)
  assert.equal(pre, 'fix', 'a prerelease of the doctor release is still probed')
  assert.deepEqual(calls[1], ['hooks', 'doctor', '--json'])

  calls.length = 0
  const neu = await probeHooksDoctorSupport(async (args) => {
    calls.push(args)
    if (args[0] === '--version') return { code: 0, stdout: `${HOOKS_DOCTOR_MIN_VERSION}\n`, stderr: '' }
    return { code: 0, stdout: '{"supportsFix":true}\n', stderr: '' }
  }, null)
  assert.equal(neu, 'fix')
  assert.deepEqual(calls[0], ['--version'])
  assert.deepEqual(calls[1], ['hooks', 'doctor', '--json'])

  const cliRoot = testDir('hooks-cli-ver-')
  fs.mkdirSync(path.join(cliRoot, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(cliRoot, 'package.json'), JSON.stringify({ name: 'autodev-cli', version: HOOKS_DOCTOR_MIN_VERSION }))
  assert.equal(bundledCliVersionFromEntry(path.join(cliRoot, 'bin', 'autodev.js')), HOOKS_DOCTOR_MIN_VERSION)
  assert.equal(bundledCliVersionFromEntry(null), null)
})

test('the stable launcher names a hook node only on the electron branch', () => {
  const plain = cliShimText({
    cliJs: '/opt/cli.js', win: false,
    runners: [{ node: '/usr/bin/node', electronRunAsNode: false }, { node: LINUX_APP, electronRunAsNode: true }]
  })
  assert.ok(plain.includes(`exec env ELECTRON_RUN_AS_NODE=1 NODE_NO_WARNINGS=1 '${LINUX_APP}' "$CLI" "$@"`))
  assert.ok(!plain.includes('AUTODEV_HOOK_NODE'))

  const named = cliShimText({
    cliJs: '/opt/cli.js', win: false, hookNode: LINUX_NODE,
    runners: [{ node: '/usr/bin/node', electronRunAsNode: false }, { node: LINUX_APP, electronRunAsNode: true }]
  })
  assert.ok(named.includes(`export AUTODEV_HOOK_NODE='${LINUX_NODE}'`))
  assert.ok(named.includes(`export PATH='/usr/local/bin':"$PATH"`))
  assert.ok(named.indexOf("'/usr/bin/node'") < named.indexOf('AUTODEV_HOOK_NODE'))

  const skipped = cliShimText({
    cliJs: '/opt/cli.js', win: true, hookNode: null,
    runners: [{ node: WIN_APP, electronRunAsNode: true }]
  })
  assert.match(skipped, /set "AUTODEV_SKIP_HOOKS=1"\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"C:\\Users\\u\\AppData\\Local\\Programs\\AutoDev\\AutoDev.exe"/)

  const winNode = cliShimText({
    cliJs: 'C:\\cli.js', win: true, hookNode: WIN_NODE,
    runners: [{ node: 'C:\\Program Files\\nodejs\\node.exe', electronRunAsNode: false }, { node: WIN_APP, electronRunAsNode: true }]
  })
  assert.match(winNode, /:run1\r\nset "AUTODEV_HOOK_NODE=C:\\Program Files\\nodejs\\node.exe"\r\nset "PATH=C:\\Program Files\\nodejs;%PATH%"/)
  assert.ok(!/:run0[\s\S]*AUTODEV_HOOK_NODE/.test(winNode.slice(0, winNode.indexOf(':run1'))))
})

test('the app wires hook env into the CLI child, the PTY, and startup repair', () => {
  const read = (rel: string): string => fs.readFileSync(new URL(rel, import.meta.url), 'utf8')
  const cli = read('../src/main/cli.ts')
  assert.match(cli, /hookNodeForCliRunner/)
  assert.match(cli, /agentShellEnv\(process\.env\)/)
  assert.match(cli, /cliChildEnv/)
  const pty = read('../src/main/ptyManager.ts')
  assert.match(pty, /mergeSpawnEnv/)
  const index = read('../src/main/index.ts')
  assert.match(index, /hookSpawnOverlay/)
  assert.match(index, /repairHooksAfterCliInstall/)
  assert.match(index, /auditHookWorkspaces/)
  assert.match(index, /probeHooksDoctorSupport/)
  assert.doesNotMatch(index, /scheduleFreshHookScrub/)
  assert.doesNotMatch(index, /\['hooks', '--help'\]/)
  const doctor = read('../src/main/hookDoctor.ts')
  assert.doesNotMatch(doctor, /scheduleFreshHookScrub/)
  assert.doesNotMatch(doctor, /--help/)
  const manager = read('../src/main/agentManager.ts')
  assert.match(manager, /whenInstallOutput/)
  assert.doesNotMatch(manager, /scheduleFreshHookScrub/)
  const office = read('../src/main/pixelOffice.ts')
  assert.match(office, /mcpCommandNode/)
  assert.match(office, /mcpBridgeLaunch/)
})
