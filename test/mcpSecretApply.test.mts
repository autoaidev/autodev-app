// Bearer material must not ride on the CLI command line. The spec goes into a
// 0600 temp file named only by a random id; the child reads that path from the
// environment. Error text that would reach the renderer is scrubbed.
import { execFile as execFileCb } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'

const TOKEN = 'agt_memorykey1'
// The CLI this checkout installs (devDependencies pin), not a global install.
function resolveCli(): string {
  try {
    return createRequire(join(process.cwd(), 'package.json')).resolve('autodev-cli/cli')
  } catch {
    return ''
  }
}
const CLI = resolveCli()

const secret = await importBundled<typeof import('../src/main/mcpSecretApply.ts')>('src/main/mcpSecretApply.ts')
const bearer = await importBundled<typeof import('../src/main/mcpBearerFiles.ts')>('src/main/mcpBearerFiles.ts')
const { collectSecrets, runSecretMcpAdd, scrubSecrets, serverCarriesSecrets, MCP_ADD_OFF_ARGV_JS } = secret
const { MCP_BEARER_FILES, bearerIgnorePatterns, bearerIgnorePlan, patternCovers } = bearer

test('scrub removes bearer material from renderer error text', () => {
  const raw = `Command failed: node cli.js mcp add syntheticmem /tmp --header=Authorization=Bearer ${TOKEN}\nboom ${TOKEN}`
  const out = scrubSecrets(raw, collectSecrets({ headers: { Authorization: `Bearer ${TOKEN}` } }))
  assert.equal(out.includes(TOKEN), false)
  assert.equal(out.includes('Bearer ' + TOKEN.slice(0, 4)), false)
  assert.match(out, /--header=\[redacted\]/)
  assert.equal(scrubSecrets(`pat_fromoauth1 and agt_memorykey2`, []).includes('pat_fromoauth1'), false)
  assert.equal(scrubSecrets(`pat_fromoauth1 and agt_memorykey2`, []).includes('agt_memorykey2'), false)
})

test('header and env values take the off-argv path; a plain stdio command does not', () => {
  assert.equal(serverCarriesSecrets({ command: 'npx', args: ['-y', 'pkg'] }), false)
  assert.equal(serverCarriesSecrets({ url: 'https://example.com/mcp', headers: { Authorization: `Bearer ${TOKEN}` } }), true)
  assert.equal(serverCarriesSecrets({ command: 'npx', env: { API_KEY: 'agt_memorykey9' } }), true)
  assert.equal(MCP_ADD_OFF_ARGV_JS.includes(TOKEN), false)
  assert.equal(MCP_ADD_OFF_ARGV_JS.includes('--header'), false)
})

test('a failed secret add deletes the 0600 spec and does not return the bearer', async () => {
  const workspace = join(tmpdir(), `mcp-secret-fail-${Date.now()}`)
  mkdirSync(workspace, { recursive: true })
  let specFile = ''
  try {
    const r = await runSecretMcpAdd({
      cliJs: CLI,
      workspace,
      name: 'syntheticmem',
      server: { type: 'http', url: 'http://127.0.0.1/api/mcp', headers: { Authorization: `Bearer ${TOKEN}` } },
      cmd: process.execPath,
      beforeSpawn: (info) => {
        specFile = info.specFile
        const mode = statSync(specFile).mode & 0o777
        assert.equal(mode, 0o600)
        const argv = [process.execPath, ...info.args].join('\n')
        const envBlob = JSON.stringify(info.env)
        assert.equal(argv.includes(TOKEN), false)
        assert.equal(envBlob.includes(TOKEN), false)
        assert.equal(readFileSync(specFile, 'utf8').includes(TOKEN), true)
      },
      execFileImpl: (_cmd, _args, _opts, cb) => {
        cb(Object.assign(new Error(`Command failed: --header=Authorization=Bearer ${TOKEN}`), { code: 1 }), '', `stderr ${TOKEN}`)
      }
    })
    assert.equal(r.ok, false)
    if (!r.ok) assert.equal(r.error.includes(TOKEN), false)
    assert.equal(specFile.length > 0, true)
    assert.equal(existsSync(specFile), false)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('bearer ignore patterns come from the CLI list and cover every propagated file', () => {
  const plan = bearerIgnorePlan(existsSync(CLI) ? CLI : null)
  assert.equal(plan.fromCli, true)
  const cli = createRequire(join(process.cwd(), 'package.json'))('autodev-cli/core/projectGitignore') as { PROJECT_GITIGNORE_ENTRIES: string[] }
  for (const pattern of plan.patterns) {
    assert.equal(cli.PROJECT_GITIGNORE_ENTRIES.includes(pattern), true, pattern)
  }
  for (const file of MCP_BEARER_FILES) {
    assert.equal(plan.patterns.some((p) => patternCovers(p, file)), true, file)
  }
  const fallback = bearerIgnorePatterns(null)
  for (const file of MCP_BEARER_FILES) {
    assert.equal(fallback.some((p) => patternCovers(p, file)), true, file)
  }
})

test('mcpApply does not place header or env values on the CLI command line', () => {
  const src = readFileSync(new URL('../src/main/agentManager.ts', import.meta.url), 'utf8')
  const fn = src.slice(src.indexOf('async mcpApply'), src.indexOf('async exportTrace'))
  assert.equal(fn.includes('--header'), false)
  assert.equal(fn.includes('--env='), false)
  assert.equal(fn.includes('applyMcpAddOffArgv'), true)
  assert.equal(fn.includes('scrubSecrets'), true)
})

test('the installed CLI resolves (the real secret-add test below must not be skipped)', () => {
  assert.equal(CLI.length > 0 && existsSync(CLI), true, 'node_modules/autodev-cli/out/cli.js — run npm install')
})

test('secret add writes the bearer through the CLI saver and not on argv', { skip: !CLI || !existsSync(CLI) }, async () => {
  const workspace = join(tmpdir(), `mcp-secret-ok-${Date.now()}`)
  const home = join(workspace, 'home')
  mkdirSync(home, { recursive: true })
  let specFile = ''
  try {
    const r = await runSecretMcpAdd({
      cliJs: CLI,
      workspace,
      name: 'syntheticmem',
      server: { type: 'http', url: 'http://127.0.0.1:9/api/mcp', headers: { Authorization: `Bearer ${TOKEN}` } },
      cmd: process.execPath,
      baseEnv: { ...process.env, HOME: home, USERPROFILE: home },
      beforeSpawn: (info) => {
        specFile = info.specFile
        const argv = info.args.join('\n')
        assert.equal(argv.includes(TOKEN), false)
        assert.equal(JSON.stringify(info.env).includes(TOKEN), false)
        assert.equal((statSync(info.specFile).mode & 0o777), 0o600)
      },
      execFileImpl: (cmd, args, opts, cb) => {
        execFileCb(cmd, args as string[], opts, (err, stdout, stderr) => cb(err, stdout, stderr))
      }
    })
    assert.equal(r.ok, true, !r.ok ? r.error : '')
    assert.equal(existsSync(specFile), false)
    for (const rel of MCP_BEARER_FILES) {
      const text = readFileSync(join(workspace, rel), 'utf8')
      assert.equal(text.includes(TOKEN), true, rel)
      assert.equal((statSync(join(workspace, rel)).mode & 0o777), 0o600, rel)
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

/** A minimal fake CLI package: bin/autodev.js, plus out/mcpSecrets.js behind the export when `withExport`. */
function fakeCli(dir: string, withExport: boolean): string {
  mkdirSync(join(dir, 'bin'), { recursive: true })
  mkdirSync(join(dir, 'out', 'core'), { recursive: true })
  mkdirSync(join(dir, 'out', 'commands'), { recursive: true })
  writeFileSync(join(dir, 'bin', 'autodev.js'), '')
  const exportsMap: Record<string, string> = { './package.json': './package.json', './*': './out/*.js' }
  if (withExport) exportsMap['./mcp-secrets'] = './out/mcpSecrets.js'
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'autodev-cli', version: '0.0.0', exports: exportsMap }))
  const mark = (via: string): string =>
    `require('fs').writeFileSync(require('path').join(ws, 'via.txt'), ${JSON.stringify(via)} + ':' + JSON.stringify(server))`
  writeFileSync(join(dir, 'out', 'mcpSecrets.js'),
    `exports.MCP_SECRETS_API = 1\nexports.addProjectMcpServerFromSpec = function (spec) { const ws = spec.workspace, server = spec.server; if (spec.name === 'memory') { throw new Error('"memory" is a built-in MCP server') } ${mark('export')} }\n`)
  writeFileSync(join(dir, 'out', 'core', 'projectMcp.js'),
    `let store = {}\nexports.loadProjectUserMcp = function () { return store }\nexports.saveProjectUserMcp = function (ws, u) { store = u; const server = u[Object.keys(u)[0]]; ${mark('deep')} }\n`)
  writeFileSync(join(dir, 'out', 'configManager.js'), 'exports.ConfigManager = { syncProjectMcpServers: function () {} }\n')
  writeFileSync(join(dir, 'out', 'commands', 'mcp.js'), 'exports.builtinAddRefusal = function () { return undefined }\n')
  return join(dir, 'bin', 'autodev.js')
}

async function addVia(cliJs: string, workspace: string, name = 'syntheticmem', onWarning?: (m: string) => void) {
  return runSecretMcpAdd({
    cliJs,
    workspace,
    name,
    onWarning: onWarning ?? (() => {}),
    server: { type: 'http', url: 'http://127.0.0.1:9/api/mcp', headers: { Authorization: `Bearer ${TOKEN}` } },
    cmd: process.execPath,
    execFileImpl: (cmd, args, opts, cb) => {
      execFileCb(cmd, args as string[], opts, (err, stdout, stderr) => cb(err, stdout, stderr))
    }
  })
}

test('the child prefers the CLI export autodev-cli/mcp-secrets and falls back to the deep modules without it', async () => {
  const root = join(tmpdir(), `mcp-secret-export-${process.pid}-${Date.now()}`)
  try {
    const withExport = fakeCli(join(root, 'new-cli'), true)
    const ws1 = join(root, 'ws1'); mkdirSync(ws1, { recursive: true })
    const r1 = await addVia(withExport, ws1)
    assert.equal(r1.ok, true, !r1.ok ? r1.error : '')
    assert.match(readFileSync(join(ws1, 'via.txt'), 'utf8'), /^export:/)
    const refused = await addVia(withExport, ws1, 'memory')
    assert.equal(refused.ok, false)
    if (!refused.ok) assert.match(refused.error, /built-in/)

    const legacy = fakeCli(join(root, 'old-cli'), false)
    const ws2 = join(root, 'ws2'); mkdirSync(ws2, { recursive: true })
    const r2 = await addVia(legacy, ws2)
    assert.equal(r2.ok, true, !r2.ok ? r2.error : '')
    assert.match(readFileSync(join(ws2, 'via.txt'), 'utf8'), /^deep:/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a symlinked CLI still takes the export; an export that fails to load warns, then falls back', async () => {
  const root = join(tmpdir(), `mcp-secret-symlink-${process.pid}-${Date.now()}`)
  try {
    fakeCli(join(root, 'real-cli'), true)
    symlinkSync(join(root, 'real-cli'), join(root, 'linked-cli'), 'dir')
    const ws1 = join(root, 'ws1'); mkdirSync(ws1, { recursive: true })
    const r1 = await addVia(join(root, 'linked-cli', 'bin', 'autodev.js'), ws1)
    assert.equal(r1.ok, true, !r1.ok ? r1.error : '')
    assert.match(readFileSync(join(ws1, 'via.txt'), 'utf8'), /^export:/, 'symlinked CLI not rejected')

    fakeCli(join(root, 'broken-cli'), true)
    writeFileSync(join(root, 'broken-cli', 'out', 'mcpSecrets.js'), "throw new Error('boom ' + 'agt_' + 'leakcheck1')\n")
    const ws2 = join(root, 'ws2'); mkdirSync(ws2, { recursive: true })
    const warnings: string[] = []
    const r2 = await addVia(join(root, 'broken-cli', 'bin', 'autodev.js'), ws2, 'syntheticmem', (m) => warnings.push(m))
    assert.equal(r2.ok, true, !r2.ok ? r2.error : '')
    assert.match(readFileSync(join(ws2, 'via.txt'), 'utf8'), /^deep:/)
    assert.equal(warnings.length, 1, warnings.join('\n'))
    assert.match(warnings[0], /mcp-secrets failed to load \(boom/)
    assert.equal(warnings[0].includes('agt_leakcheck1'), false, 'warning scrubbed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
