// grokTrace — the app's half of "grok session traces are off by default":
// the Settings toggle reads/writes ~/.autodev/config.json `grokTraceUpload` (the CLI
// flag, one source of truth) and Operate PTYs get GROK_TELEMETRY_TRACE_UPLOAD=false
// unless the user opted in or exported the variable themselves.
// Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { testDir } from './_bundle.mts'
import { getGrokTraceUpload, setGrokTraceUpload, grokTraceEnv } from '../src/main/grokTrace.ts'

test('toggle round-trips through config.json and keeps the other keys (0600)', () => {
  const file = path.join(testDir('grok-trace-'), '.autodev', 'config.json')
  assert.equal(getGrokTraceUpload(file), false, 'no file → off')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ token: 'pat_x', defaultProvider: 'grok-acp' }))
  assert.equal(setGrokTraceUpload(true, file), true)
  const o = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(o.grokTraceUpload, true); assert.equal(o.token, 'pat_x'); assert.equal(o.defaultProvider, 'grok-acp')
  assert.equal(getGrokTraceUpload(file), true)
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(setGrokTraceUpload(false, file), true)
  assert.equal(getGrokTraceUpload(file), false)
})

test('never clobbers an unparseable config.json', () => {
  const file = path.join(testDir('grok-trace-'), 'config.json')
  fs.writeFileSync(file, '{ broken')
  assert.equal(setGrokTraceUpload(true, file), false)
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken')
})

test('grokTraceEnv: off by default; opt-in; the user\'s own variable wins', () => {
  assert.deepEqual(grokTraceEnv({}, false), { GROK_TELEMETRY_TRACE_UPLOAD: 'false', AUTODEV_GROK_TRACE_INJECTED: '1' })
  assert.deepEqual(grokTraceEnv({}, true), {})
  assert.deepEqual(grokTraceEnv({ AUTODEV_GROK_TRACE_UPLOAD: 'on' }, false), {})
  assert.deepEqual(grokTraceEnv({ AUTODEV_GROK_TRACE_UPLOAD: 'off' }, true), { GROK_TELEMETRY_TRACE_UPLOAD: 'false', AUTODEV_GROK_TRACE_INJECTED: '1' })
  assert.deepEqual(grokTraceEnv({ GROK_TELEMETRY_TRACE_UPLOAD: 'true' }, false), {}, 'user value left alone')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
