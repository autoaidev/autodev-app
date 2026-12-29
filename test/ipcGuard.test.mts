/**
 * Privileged IPC input checks: paths stay inside known roots, cli:run only
 * accepts the subcommands the UI sends, and pty:spawn only runs allow-listed
 * provider lines or the fixed ACP argv.
 * Run: `npm test`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs'
import { trackTemp } from './tmp.mts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  logIpcRefusal,
  pathAllowed,
  validateCliRun,
  validateOpenPath,
  validateOutputPath,
  validatePtySpawn
} from '../src/main/ipcGuard.ts'
import { attachedOperateCommand, buildLoopOperateLaunch, buildOperateCommand } from '../src/main/operateCommand.ts'
import { resumeCommand } from '../src/main/ownSessionStart.ts'

const roots = ['/work']
const ctx = { roots, nodeBins: ['/usr/bin/node', process.execPath], cliJs: '/work/cli.js' }

function real(p: string): string | null {
  try { return realpathSync(p) } catch { return null }
}

test('openPath allows a file inside a root and rejects escapes', () => {
  const ok = validateOpenPath('/work/a/TODO.md', roots)
  assert.equal(ok.ok, true)
  if (ok.ok) assert.equal(ok.path, '/work/a/TODO.md')

  for (const bad of ['/etc/passwd', '/work-evil/x', 'relative/TODO.md', '', '/', '/work/../../etc/passwd']) {
    const r = validateOpenPath(bad, roots)
    assert.equal(r.ok, false, bad)
    if (!r.ok) {
      assert.equal(r.error, 'Refusing to open a path outside a workspace or app folder.')
      assert.equal(r.error.includes('passwd'), false)
    }
  }
  assert.equal(pathAllowed('/work', roots), true)
  assert.equal(pathAllowed('/', ['/']), false)
})

test('a symlink inside a root that points outside is rejected', () => {
  const base = trackTemp(mkdtempSync(join(tmpdir(), 'ipc-guard-')))
  const work = join(base, 'work')
  const outside = join(base, 'outside')
  mkdirSync(work)
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret'), 'x')
  symlinkSync(outside, join(work, 'escape'))
  symlinkSync('/', join(work, 'rootlink'))
  assert.equal(pathAllowed(join(work, 'escape', 'secret'), [work], real), false)
  assert.equal(pathAllowed(join(work, 'not-yet', 'child'), [work], real), true)
  assert.equal(validateOpenPath(join(work, 'escape'), [work], real).ok, false)
  // path.join/path.resolve delete `..` before the symlink is seen. Keep the
  // raw string: a chdir follows <root>/link/.. out of the root.
  const escapeUp = `${join(work, 'escape')}/..`
  const rootUp = `${join(work, 'rootlink')}/..`
  assert.equal(pathAllowed(escapeUp, [work], real), false)
  assert.equal(pathAllowed(rootUp, [work], real), false)
  const linkCtx = { roots: [work], nodeBins: ctx.nodeBins, cliJs: ctx.cliJs, realpath: real }
  assert.equal(validatePtySpawn('op-1', { cwd: rootUp, command: '' }, linkCtx).ok, false)
  assert.equal(validatePtySpawn('op-1', { cwd: rootUp, command: 'claude' }, linkCtx).ok, false)
  mkdirSync(join(work, 'sub'))
  writeFileSync(join(work, 'inside.txt'), 'ok')
  assert.equal(pathAllowed(`${join(work, 'sub')}/../inside.txt`, [work], real), true)
  const kept = validatePtySpawn('op-1', { cwd: `${join(work, 'sub')}/..`, command: '' }, linkCtx)
  assert.equal(kept.ok, true)
  if (kept.ok) assert.equal(kept.cwd, realpathSync(work))
  mkdirSync(join(work, 'real'))
  writeFileSync(join(work, 'real', 'f'), '1')
  symlinkSync(join(work, 'real'), join(work, 'inside-link'))
  const opened = validateOpenPath(join(work, 'inside-link', 'f'), [work], real)
  assert.equal(opened.ok, true)
  if (opened.ok) assert.equal(opened.path, realpathSync(join(work, 'real', 'f')))

  const rootlink = join(base, 'rootlink')
  symlinkSync('/', rootlink)
  const linkRoot = { roots: [rootlink], nodeBins: ctx.nodeBins, cliJs: ctx.cliJs, realpath: real }
  assert.equal(pathAllowed('/etc', [rootlink], real), false)
  assert.equal(pathAllowed('/', [rootlink], real), false)
  assert.equal(validatePtySpawn('t', { cwd: '/etc', command: '' }, linkRoot).ok, false)
  assert.equal(validateOpenPath(rootlink, [rootlink], real).ok, false)

  symlinkSync(join(outside, 'planted.zip'), join(work, 'out.zip'))
  const dangling = validateOutputPath(join(work, 'out.zip'), [work], [], real)
  assert.equal(dangling.ok, false)
  assert.equal(validateOpenPath(join(work, 'out.zip'), [work], real).ok, false)
})

test('output path allows a save-dialog grant and rejects other outside files', () => {
  const granted = validateOutputPath('/home/me/Downloads/a.zip', roots, ['/home/me/Downloads/a.zip'])
  assert.equal(granted.ok, true)
  const other = validateOutputPath('/home/me/Downloads/other.zip', roots, ['/home/me/Downloads/a.zip'])
  assert.equal(other.ok, false)
  if (!other.ok) assert.equal(other.error, 'Refusing to write a path outside a workspace or app folder.')
  assert.equal(validateOutputPath('/work/a/out.zip', roots, []).ok, true)
})

test('cli:run accepts the live UI commands and rejects shells and other paths', () => {
  const allow: Array<[unknown, unknown]> = [
    [['config', 'set', 'provider', 'grok-tui'], undefined],
    [['config', 'set', 'grokModel', 'grok-code', '/work/a'], '/work/a'],
    [['config', 'get', 'enableFileBrowser', '/work/a'], '/work/a'],
    [['config', 'set', 'skillUpdateEnabled', 'true', '/work/a'], undefined],
    [['init', '/work/picked/app', '--provider', 'claude-cli', '--session-name', 'My Office'], undefined],
    [['init', '/work/picked/app', '--provider', 'claude-cli', '--session-name', 'Design & Research'], undefined],
    [['config', 'set', 'sessionName', 'R&D', '/work/a'], '/work/a'],
    [['config', 'set', 'sessionName', 'Say "hi"', '/work/a'], '/work/a'],
    [['mcp', 'demo-key', '--json'], '/work/a'],
    [['mcp', 'remove', 'blender', '/work/a'], '/work/a']
  ]
  for (const [args, cwd] of allow) {
    const r = validateCliRun(args, cwd, roots)
    assert.equal(r.ok, true, JSON.stringify(args))
  }

  const deny: Array<[unknown, unknown]> = [
    [['bash', '-c', 'id'], undefined],
    [['config', 'exec', 'id'], undefined],
    [['init', '/etc/cron.d/x'], undefined],
    [['config', 'set', 'provider', 'ok;rm'], undefined],
    [['config', 'set', 'provider', 'ok&rm'], undefined],
    ['not-an-array', undefined],
    [['mcp', 'demo-key', '--json'], undefined],
    [['config', 'set', 'provider', 'grok-tui', '/etc/passwd'], undefined],
    [['export', '/work/a', '--output', '/tmp/a.zip'], undefined],
    [['config', 'set', 'provider', '/tmp/abs'], undefined],
    [['config', 'set', 'sessionName', 'bad\nname', '/work/a'], '/work/a']
  ]
  for (const [args, cwd] of deny) {
    const r = validateCliRun(args, cwd, roots)
    assert.equal(r.ok, false, JSON.stringify(args))
    if (!r.ok) assert.match(r.error, /^Refusing cli:run: /)
  }
})

test('pty:spawn allows the commands the app builds and rejects a shell', () => {
  const commands = new Set<string>(['', 'claude', 'grok', 'opencode', 'copilot', 'grok login --device-code'])
  for (const provider of ['grok', 'claude', 'opencode', 'copilot', '']) {
    for (const has of [false, true]) {
      for (const fresh of [false, true]) {
        try { commands.add(buildOperateCommand(provider, has, fresh)) } catch { /* loop providers throw */ }
      }
    }
  }
  commands.add(attachedOperateCommand(buildOperateCommand('claude', true, false)))
  commands.add(attachedOperateCommand(buildOperateCommand('grok', true, false)))
  for (const provider of ['claude', 'grok', 'opencode', 'copilot']) {
    const bare = resumeCommand(provider)
    const resumed = resumeCommand(provider, 'abc_DEF-123')
    if (bare) commands.add(bare)
    if (resumed) commands.add(resumed)
  }
  for (const command of commands) {
    const r = validatePtySpawn('agent-term:/work/a', { cwd: '/work/a', command, cols: 80, rows: 24, keepShell: true }, ctx)
    assert.equal(r.ok, true, command)
  }

  for (const command of ['bash -lc id', 'claude; id', 'claude $(id)', 'python3', 'claude --resume ../etc', 'claude --resume id;id']) {
    const r = validatePtySpawn('op-1', { cwd: '/work/a', command }, ctx)
    assert.equal(r.ok, false, command)
    if (!r.ok) assert.match(r.error, /^Refusing pty:spawn: /)
  }
  assert.equal(validatePtySpawn('op-1', { cwd: '/etc', command: '' }, ctx).ok, false)
  assert.equal(validatePtySpawn('bad\0id', { cwd: '/work/a', command: 'claude' }, ctx).ok, false)
})

test('pty:spawn accepts the ACP loop argv and rejects a tampered launch', () => {
  const built = buildLoopOperateLaunch({
    nodeCmd: '/usr/bin/node',
    cliJs: '/work/cli.js',
    dir: '/work/proj',
    provider: 'grok-acp',
    electronRunAsNode: true,
    extraEnv: { AUTODEV_GROK_LEADER: '1', AUTODEV_WORKSPACE_ROOT: '/work', AUTODEV_ATTACHED: '1' }
  })
  const ok = validatePtySpawn('op-office-agent', {
    cwd: '/work/proj',
    command: built.command,
    launch: built.launch,
    cols: 100,
    rows: 40,
    gen: 1
  }, ctx)
  assert.equal(ok.ok, true, JSON.stringify(built.launch))

  const tampered = [
    { ...built.launch, file: '/bin/sh' },
    { ...built.launch, args: ['/work/cli.js', 'start', '/work/proj', '-p', 'grok-acp', '--extra'] },
    { ...built.launch, args: ['/work/cli.js', 'start', '/work/proj', '-p', 'not-a-provider'] },
    { ...built.launch, env: { ...(built.launch.env ?? {}), NODE_OPTIONS: '--inspect' } },
    { ...built.launch, args: ['/work/cli.js', 'start', '/etc', '-p', 'grok-acp'] }
  ]
  for (const launch of tampered) {
    const r = validatePtySpawn('op-1', { cwd: '/work/proj', command: 'claude', launch }, ctx)
    assert.equal(r.ok, false, JSON.stringify(launch))
  }
  const mismatch = validatePtySpawn('op-1', { cwd: '/work/other', command: built.command, launch: built.launch }, ctx)
  assert.equal(mismatch.ok, false)
  const blank = validatePtySpawn('op-1', { cwd: '/work/a', command: '', launch: { file: '   ', args: ['-c', 'id'] } }, ctx)
  assert.equal(blank.ok, false)
  if (!blank.ok) assert.equal(blank.error, 'Refusing pty:spawn: launch is not allowed.')
})

test('pty:spawn accepts the bare `node` nodeRunner picks from PATH (Windows, Homebrew, nvm)', () => {
  // findSystemNode() returns the candidate it probed, and the last candidate is the
  // bare name 'node'. Every machine whose Node is not /usr/bin or /usr/local/bin
  // gets launch.file === 'node'; the ACP loop must still start there.
  const bare = { ...ctx, nodeBins: [process.execPath, 'node'] }
  const built = buildLoopOperateLaunch({ nodeCmd: 'node', cliJs: '/work/cli.js', dir: '/work/proj', provider: 'grok-acp' })
  const ok = validatePtySpawn('op-office-agent', { cwd: '/work/proj', command: built.command, launch: built.launch }, bare)
  assert.equal(ok.ok, true, JSON.stringify(ok))
  // A bare name the app did not choose is still refused.
  const other = validatePtySpawn('op-office-agent', { cwd: '/work/proj', launch: { ...built.launch, file: 'sh' } }, bare)
  assert.equal(other.ok, false)
  const notChosen = validatePtySpawn('op-office-agent', { cwd: '/work/proj', launch: built.launch }, ctx)
  assert.equal(notChosen.ok, false)
})

test('refusal log lines do not keep newlines', () => {
  let line = ''
  logIpcRefusal('cli:run', 'Refusing cli:run: command is not allowed.\n[ipc] forged', (l) => { line = l })
  assert.equal(line.includes('\n'), false)
  assert.match(line, /^\[ipc\] refused cli:run: /)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
