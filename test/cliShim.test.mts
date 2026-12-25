// cliShim — ~/.autodev/bin/autodev must work whether or not the app runs: it runs a
// stable versioned copy of the bundled CLI (~/.autodev/cli/<ver>), never anything in
// an AppImage mount, and its npx fallback is pinned to at least the bundled version.
// Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { testDir } from './_bundle.mts'
import {
  cliShimText, ensureStableCli, pruneStableClis, satisfiesEngines, shimRunners, isEphemeralPath, refreshCliShim, cmpVersion,
  nodeMeetsCliMinimum, chooseCliNode, findEnginesNode, CLI_NODE_TOO_OLD, MIN_CLI_NODE
} from '../src/main/cliShim.ts'

const MOUNT = '/tmp/.mount_AutoDeXy12/resources/autodev-cli/bin/autodev.js'

function fakeCli(dir: string, version: string): string {
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'node_modules', 'dep'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'autodev-cli', version, engines: { node: '>=18' } }))
  fs.writeFileSync(path.join(dir, 'bin', 'autodev.js'), `console.log(${JSON.stringify(version)})\n`)
  fs.writeFileSync(path.join(dir, 'node_modules', 'dep', 'index.js'), '')
  return path.join(dir, 'bin', 'autodev.js')
}

test('shim text: versioned stable path, no AppImage mount, pinned npx fallback', () => {
  const cli = '/home/u/.autodev/cli/1.10.5/bin/autodev.js'
  const sh = cliShimText({
    cliJs: cli, minVersion: '1.10.5', win: false,
    runners: [{ node: '/usr/bin/node', electronRunAsNode: false }, { node: '/home/u/Apps/AutoDev.AppImage', electronRunAsNode: true }, { node: '/tmp/.mount_X/autodev', electronRunAsNode: true }]
  })
  assert.ok(sh.startsWith('#!/bin/sh\n'))
  assert.ok(sh.includes(`CLI='${cli}'`))
  assert.ok(sh.includes(`exec env NODE_NO_WARNINGS=1 '/usr/bin/node' "$CLI" "$@"`))
  assert.ok(sh.includes(`exec env ELECTRON_RUN_AS_NODE=1 NODE_NO_WARNINGS=1 '/home/u/Apps/AutoDev.AppImage' "$CLI" "$@"`))
  assert.ok(sh.indexOf('/usr/bin/node') < sh.indexOf('AutoDev.AppImage'), 'system node first')
  assert.ok(!sh.includes('.mount_'))
  assert.ok(sh.includes(`exec npx -y 'autodev-cli@>=1.10.5' "$@"`))
  // npx is not unconditional: an older Node on PATH must not start the CLI.
  assert.ok(sh.includes('if node_ok node; then exec npx'))
  assert.ok(sh.includes(CLI_NODE_TOO_OLD))
  assert.ok(sh.trimEnd().endsWith('exit 1'))
  // A CLI inside a mount is never referenced: the shim is the pinned npx alone.
  const only = cliShimText({ cliJs: MOUNT, minVersion: '1.10.5', win: false, runners: [{ node: '/usr/bin/node', electronRunAsNode: false }] })
  assert.ok(!only.includes('.mount_') && only.includes(`'autodev-cli@>=1.10.5'`))
})

test('shim text: Windows .cmd tries runners in order, quotes the pinned npx spec', () => {
  const cmd = cliShimText({
    cliJs: 'C:\\Users\\u\\.autodev\\cli\\1.10.5\\bin\\autodev.js', minVersion: '1.10.5', win: true,
    runners: [{ node: 'C:\\Program Files\\nodejs\\node.exe', electronRunAsNode: false }, { node: 'C:\\Users\\u\\AppData\\Local\\Programs\\AutoDev\\AutoDev.exe', electronRunAsNode: true }]
  })
  assert.ok(cmd.includes('\r\n') && !/[^\r]\n/.test(cmd))
  assert.ok(cmd.includes('set "AUTODEV_CLI_JS=C:\\Users\\u\\.autodev\\cli\\1.10.5\\bin\\autodev.js"'))
  assert.ok(cmd.includes('if exist "C:\\Program Files\\nodejs\\node.exe" goto run0'))
  assert.ok(/:run1\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"C:\\Users\\u\\AppData\\Local\\Programs\\AutoDev\\AutoDev.exe" "%AUTODEV_CLI_JS%" %\*/.test(cmd))
  assert.ok(!/:run0\r\nset "ELECTRON_RUN_AS_NODE/.test(cmd))
  assert.ok(cmd.includes('call npx -y "autodev-cli@>=1.10.5" %*'))
})

test('runners: system node, then the stable app binary; never a mount or a portable temp exe', () => {
  assert.deepEqual(shimRunners({ systemNode: '/usr/bin/node', platform: 'linux', execPath: '/tmp/.mount_A/autodev', appImage: '/home/u/AutoDev.AppImage' }), [
    { node: '/usr/bin/node', electronRunAsNode: false }, { node: '/home/u/AutoDev.AppImage', electronRunAsNode: true }])
  assert.deepEqual(shimRunners({ systemNode: null, platform: 'linux', execPath: '/tmp/.mount_A/autodev' }), [])
  assert.deepEqual(shimRunners({ systemNode: null, platform: 'linux', execPath: '/opt/AutoDev/autodev' }), [{ node: '/opt/AutoDev/autodev', electronRunAsNode: true }])
  assert.deepEqual(shimRunners({ systemNode: null, platform: 'win32', execPath: 'C:\\A\\AutoDev.exe' }), [{ node: 'C:\\A\\AutoDev.exe', electronRunAsNode: true }])
  assert.deepEqual(shimRunners({ systemNode: null, platform: 'win32', execPath: 'C:\\T\\x\\AutoDev.exe', portable: true }), [])
  assert.deepEqual(shimRunners({ systemNode: null, platform: 'darwin', execPath: '/Applications/AutoDev.app/Contents/MacOS/AutoDev' }).length, 1)
  assert.ok(isEphemeralPath('/tmp/.mount_AutoDeXy12') && isEphemeralPath(MOUNT) && !isEphemeralPath('/home/u/.mountains/x'))
})

test('engines: simple ranges', () => {
  assert.ok(satisfiesEngines('v22.23.5', '>=18'))
  assert.ok(!satisfiesEngines('v16.20.0', '>=18'))
  assert.ok(satisfiesEngines('v20.1.0', '^20 || >=22'))
  assert.ok(!satisfiesEngines('v21.0.0', '^20 || >=22'))
  assert.ok(satisfiesEngines('v24.0.0', '>=18 <25') && !satisfiesEngines('v25.0.0', '>=18 <25'))
  assert.ok(satisfiesEngines('v8.0.0', undefined))
  assert.ok(!satisfiesEngines('garbage', '>=18') && !satisfiesEngines('v22.0.0', 'nonsense'))
  assert.ok(cmpVersion('1.10.5', '1.9.9') > 0)
})

test('stable copy: copied once per version, atomically, newest two kept', async () => {
  const base = testDir('clishim-')
  const root = path.join(base, 'home', '.autodev', 'cli')
  for (const v of ['1.9.0', '1.10.1']) fakeCli(path.join(root, v), v)
  fs.mkdirSync(path.join(root, '.tmp-old'))
  fs.utimesSync(path.join(root, '.tmp-old'), new Date(Date.now() - 7_200_000), new Date(Date.now() - 7_200_000))
  fs.mkdirSync(path.join(root, '.tmp-fresh'))
  const src = path.join(base, 'mount', 'autodev-cli')
  fakeCli(src, '1.10.5')
  const js = await ensureStableCli(src, root)
  assert.equal(js, path.join(root, '1.10.5', 'bin', 'autodev.js'))
  assert.ok(fs.existsSync(path.join(root, '1.10.5', 'node_modules', 'dep', 'index.js')))
  assert.deepEqual(fs.readdirSync(root).sort(), ['.tmp-fresh', '1.10.1', '1.10.5'])
  // Present already → not copied again.
  const mark = path.join(root, '1.10.5', 'marker')
  fs.writeFileSync(mark, '')
  await ensureStableCli(src, root)
  assert.ok(fs.existsSync(mark))
  // An older bundled CLI (downgrade) is still kept, even though not among the newest two.
  fakeCli(path.join(root, '1.11.0'), '1.11.0')
  fakeCli(path.join(root, '1.12.0'), '1.12.0')
  await ensureStableCli(src, root)
  assert.deepEqual(fs.readdirSync(root).filter((n) => !n.startsWith('.')).sort(), ['1.10.5', '1.11.0', '1.12.0'])
  assert.deepEqual(await pruneStableClis(root, 2), ['1.10.5'])
  assert.equal(await ensureStableCli(path.join(base, 'nope'), root), null)
})

test('refresh: writes a runnable shim at the stable copy (real node), no mount path', async () => {
  const base = testDir('clishim-run-')
  const home = path.join(base, 'home')
  const src = path.join(base, '.mount_AutoDeQQ', 'resources', 'autodev-cli')
  const cliJs = fakeCli(src, '1.10.5')
  const r = await refreshCliShim({ cliJs, copy: true, platform: 'linux', execPath: path.join(base, '.mount_AutoDeQQ', 'autodev'), home, env: { PATH: path.dirname(process.execPath) } })
  assert.equal(r.shim, path.join(home, '.autodev', 'bin', 'autodev'))
  assert.equal(r.cliJs, path.join(home, '.autodev', 'cli', '1.10.5', 'bin', 'autodev.js'))
  const text = fs.readFileSync(r.shim, 'utf8')
  assert.ok(!text.includes('.mount_'), text)
  assert.ok(text.includes(`'autodev-cli@>=1.10.5'`))
  if (process.platform !== 'win32') {
    assert.equal(execFileSync(r.shim, [], { encoding: 'utf8' }).trim(), '1.10.5')
    // The bundled source vanishing (AppImage quit) does not matter.
    fs.rmSync(src, { recursive: true, force: true })
    assert.equal(execFileSync(r.shim, [], { encoding: 'utf8' }).trim(), '1.10.5')
  }
})

test('node floor is 22.12: 22.11 is too old, 22.12 and newer (including Electron’s 24) pass', () => {
  assert.equal(MIN_CLI_NODE, '22.12.0')
  assert.ok(nodeMeetsCliMinimum('v22.12.0'))
  assert.ok(nodeMeetsCliMinimum('v22.12.1'))
  assert.ok(nodeMeetsCliMinimum('22.12'))
  assert.ok(nodeMeetsCliMinimum('v23.0.0'))
  assert.ok(nodeMeetsCliMinimum('v24.11.1'))
  assert.ok(!nodeMeetsCliMinimum('v22.11.9'))
  assert.ok(!nodeMeetsCliMinimum('v22.0.0'))
  assert.ok(!nodeMeetsCliMinimum('v22.11'))
  assert.ok(!nodeMeetsCliMinimum('v20.19.0'))
  assert.ok(!nodeMeetsCliMinimum('v18.20.4'))
  assert.ok(!nodeMeetsCliMinimum('garbage'))
  assert.ok(!nodeMeetsCliMinimum(''))
})

test('an older system node is not selected even when engines say >=18; Electron is the fallback; otherwise a clear message', async () => {
  const base = testDir('clinode-')
  const writeNode = (version: string): string => {
    const dir = path.join(base, version.replace(/\W/g, ''))
    fs.mkdirSync(dir, { recursive: true })
    const bin = path.join(dir, 'node')
    fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--version" ] || [ "$1" = "-v" ]; then echo ${version}; exit 0; fi\necho ERR_REQUIRE_ESM >&2\nexit 1\n`)
    fs.chmodSync(bin, 0o755)
    return bin
  }
  const old = writeNode('v22.11.0')
  const ok = writeNode('v22.12.0')
  assert.equal(await findEnginesNode('>=18', [old, ok]), ok)
  assert.equal(await findEnginesNode('>=22', [old]), null, '22.11 meets >=22 and still must not run the CLI')
  assert.equal(await findEnginesNode(undefined, [old]), null)
  assert.equal(await findEnginesNode('>=18', [ok]), ok)

  const app = path.join(base, 'AutoDev')
  fs.writeFileSync(app, '')
  assert.deepEqual(chooseCliNode({ systemNode: ok, electronPath: app, electronExists: true }), { cmd: ok, electron: false })
  assert.deepEqual(chooseCliNode({ systemNode: null, electronPath: app, electronExists: true }), { cmd: app, electron: true })
  const missing = chooseCliNode({ systemNode: null, electronPath: path.join(base, 'gone'), electronExists: false })
  assert.ok('error' in missing)
  assert.match(missing.error, /22\.12/)
  assert.equal(missing.error, CLI_NODE_TOO_OLD)
  assert.ok(!missing.error.includes('ERR_REQUIRE_ESM'), 'the message is for a person, not a stack trace')

  // No qualified runner → the shim says why and does not exec the CLI.
  const sh = cliShimText({ cliJs: '/opt/autodev-cli/bin/autodev.js', minVersion: '1.10.23', win: false, runners: [] })
  assert.ok(sh.includes(CLI_NODE_TOO_OLD))
  assert.ok(!sh.includes('exec env'))
  assert.ok(sh.includes('if node_ok node; then exec npx'))
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
