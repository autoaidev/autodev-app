// Bearer material must not ride on the CLI command line. The spec goes into a
// 0600 temp file named only by a random id; the child reads that path from the
// environment. Error text that would reach the renderer is scrubbed.
import { execFile as execFileCb } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'

const TOKEN = 'agt_memorykey1'
const CLI = '/usr/local/lib/node_modules/autodev-cli/bin/autodev.js'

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

test('secret add writes the bearer through the CLI saver and not on argv', { skip: !existsSync(CLI) }, async () => {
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
