// runnerDefaults — the global default runner (provider) + model, app side.
//
// Locks the precedence the app shares with the CLI (autodev-cli core/runnerDefaults):
//   Spawn office: row override > character's own provider > default runner > built-in claude-cli
//   Operate:      character's own provider > default runner > '' (historic claude TUI)
// With NO default set every result equals the pre-setting behaviour. Plus the
// ~/.autodev/config.json mirror: merge-write that keeps the login token +
// workspaceRoot, removes cleared keys (but never at startup), and refuses a corrupt file.
// Run: npm test
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  toAutodevProvider, resolveSpawnProvider, resolveOperateProvider, isProviderId, providerFamily,
  cleanModels, mirrorCliRunnerDefaults, LAUNCHABLE_PROVIDER_IDS
} from '../src/main/runnerDefaults.ts'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-defaults-'))
after(() => fs.rmSync(base, { recursive: true, force: true }))

test('toAutodevProvider keeps explicit variants, maps families, empty → claude-cli (historic)', () => {
  assert.equal(toAutodevProvider('grok-acp'), 'grok-acp')
  assert.equal(toAutodevProvider('GROK-CLI'), 'grok-cli')
  assert.equal(toAutodevProvider('grok'), 'grok-tui')
  assert.equal(toAutodevProvider('claude'), 'claude-cli')
  assert.equal(toAutodevProvider('opencode'), 'opencode-cli')
  assert.equal(toAutodevProvider('copilot'), 'copilot-cli')
  assert.equal(toAutodevProvider(''), 'claude-cli')
  assert.equal(toAutodevProvider(undefined), 'claude-cli')
})

test('spawn provider: override > agent > user default > built-in', () => {
  assert.deepEqual(resolveSpawnProvider({ override: 'opencode-sdk', agent: 'claude', userDefault: 'grok-acp' }), { provider: 'opencode-sdk', source: 'override' })
  assert.deepEqual(resolveSpawnProvider({ agent: 'claude', userDefault: 'grok-acp' }), { provider: 'claude-cli', source: 'agent' })
  assert.deepEqual(resolveSpawnProvider({ agent: 'grok-acp', userDefault: 'claude-tui' }), { provider: 'grok-acp', source: 'agent' })
  assert.deepEqual(resolveSpawnProvider({ agent: '', userDefault: 'grok-acp' }), { provider: 'grok-acp', source: 'user-default' })
  assert.deepEqual(resolveSpawnProvider({ override: '  ', agent: null, userDefault: 'grok-acp' }), { provider: 'grok-acp', source: 'user-default' })
})

test('spawn provider: nothing set → exactly the old toAutodevProvider(override ?? agent ?? "claude")', () => {
  for (const agent of ['', 'grok', 'claude', 'grok-acp', 'opencode-sdk', 'copilot']) {
    for (const override of ['', 'grok-cli']) {
      const old = toAutodevProvider((override || undefined) ?? (agent || 'claude'))
      assert.equal(resolveSpawnProvider({ override, agent, userDefault: '' }).provider, old, `${override}/${agent}`)
    }
  }
})

test('spawn provider: an invalid default (bare family / junk) is ignored', () => {
  assert.deepEqual(resolveSpawnProvider({ userDefault: 'grok' }), { provider: 'claude-cli', source: 'built-in' })
  assert.deepEqual(resolveSpawnProvider({ userDefault: 'nope' }), { provider: 'claude-cli', source: 'built-in' })
})

test('operate provider: own > default > "" (the historic claude TUI)', () => {
  assert.equal(resolveOperateProvider('grok', 'grok-acp'), 'grok')
  assert.equal(resolveOperateProvider('', 'grok-acp'), 'grok-acp')
  assert.equal(resolveOperateProvider(undefined, ''), '')
  assert.equal(resolveOperateProvider('', 'bogus'), '')
})

test('helpers: isProviderId / providerFamily / cleanModels', () => {
  assert.ok(LAUNCHABLE_PROVIDER_IDS.every((id) => isProviderId(id)))
  assert.equal(isProviderId('grok'), false)
  assert.equal(isProviderId('dummy'), false)
  assert.equal(providerFamily('grok-acp'), 'grok')
  assert.deepEqual(cleanModels({ Grok: ' grok-4 ', claude: '', x: 5 as unknown as string }), { grok: 'grok-4' })
})

test('mirror: merge-writes defaults, keeps token + workspaceRoot, 0600', () => {
  const file = path.join(base, 'a', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ token: 'pat_TEST', workspaceRoot: '/w', defaultModel: 'old' }))
  assert.equal(mirrorCliRunnerDefaults({ provider: 'grok-acp', models: { grok: 'grok-4', claude: '' } }, { file }), true)
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(j, { token: 'pat_TEST', workspaceRoot: '/w', defaultProvider: 'grok-acp', defaultModels: { grok: 'grok-4' } })
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

test('mirror: explicit clear removes the keys; startup (keepUnset) never strips', () => {
  const file = path.join(base, 'b', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ token: 'pat_TEST', defaultProvider: 'opencode-cli', defaultModels: { opencode: 'x' } }))
  assert.equal(mirrorCliRunnerDefaults({ provider: '', models: {} }, { file, keepUnset: true }), true)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).defaultProvider, 'opencode-cli')
  assert.equal(mirrorCliRunnerDefaults({ provider: '', models: {} }, { file }), true)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { token: 'pat_TEST' })
})

test('mirror: no file + nothing to write → no file created; corrupt file never rewritten', () => {
  const none = path.join(base, 'c', 'config.json')
  assert.equal(mirrorCliRunnerDefaults({ provider: null, models: null }, { file: none }), true)
  assert.equal(fs.existsSync(none), false)
  const bad = path.join(base, 'bad.json')
  fs.writeFileSync(bad, '{oops')
  assert.equal(mirrorCliRunnerDefaults({ provider: 'grok-acp', models: {} }, { file: bad }), false)
  assert.equal(fs.readFileSync(bad, 'utf8'), '{oops')
})

test('mirror: an invalid provider is not written', () => {
  const file = path.join(base, 'd', 'config.json')
  assert.equal(mirrorCliRunnerDefaults({ provider: 'grok', models: { grok: 'grok-4' } }, { file }), true)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { defaultModels: { grok: 'grok-4' } })
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
