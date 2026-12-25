// providerTelemetry — terminals the app opens get the same telemetry-off env as the CLI's
// agents, unless the user opted in or exported a variable. Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { testDir, importBundled } from './_bundle.mts'

const home = testDir('prov-telemetry-')
process.env.HOME = process.env.USERPROFILE = home
const T = await importBundled('src/main/providerTelemetry.ts')
const CLAUDE = ['DISABLE_ERROR_REPORTING', 'DISABLE_FEEDBACK_COMMAND', 'CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY']

test('off by default for claude, opencode and grok; a config flag turns one back on', () => {
  const e = T.providerTelemetryEnv({})
  for (const k of [...CLAUDE, 'OPENCODE_DISABLE_SHARE']) assert.equal(e[k], '1', k)
  assert.equal(e.GROK_TELEMETRY_TRACE_UPLOAD, 'false')
  // Any of these would limit or block Claude's Remote Control.
  for (const k of ['DISABLE_TELEMETRY', 'DO_NOT_TRACK', 'DISABLE_GROWTHBOOK', 'CLAUDE_CODE_DISABLE_FEATURE_FLAGS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']) assert.ok(!(k in e), k)
  assert.equal(e.AUTODEV_CLAUDE_TELEMETRY_INJECTED, CLAUDE.join(','))
  fs.mkdirSync(path.join(home, '.autodev'))
  fs.writeFileSync(path.join(home, '.autodev', 'config.json'), '{"claudeTelemetry":true}')
  const on = T.providerTelemetryEnv({})
  for (const k of CLAUDE) assert.equal(on[k], undefined, k)
  assert.equal(on.OPENCODE_DISABLE_SHARE, '1')
})
test("the user's own variables (also empty) are left alone; the env override works", () => {
  const e = T.telemetryOffEnv('claude', { DISABLE_FEEDBACK_COMMAND: '' }, false)
  assert.ok(!('DISABLE_FEEDBACK_COMMAND' in e)); assert.equal(e.DISABLE_ERROR_REPORTING, '1')
  assert.deepEqual(T.telemetryOffEnv('opencode', { OPENCODE_DISABLE_SHARE: '0' }, false), {})
  assert.deepEqual(T.telemetryOffEnv('claude', { AUTODEV_CLAUDE_TELEMETRY: 'on' }, false), {})
  assert.equal(T.telemetryOffEnv('claude', { AUTODEV_CLAUDE_TELEMETRY: 'off' }, true).DISABLE_ERROR_REPORTING, '1')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
