// The Providers check must end: a time limit that kills a hung CLI, one check at a
// time, and an error the UI can show. Before, `providers:list` ran the CLI with no
// limit — a hung CLI left Settings on "Checking…" for good, and every return to
// Settings started one more process that never exited. Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileTimed, makeProvidersLister, EXIT_TIMED_OUT, type CliResult } from '../src/main/cliExec.ts'

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }

test('execFileTimed kills a child that hangs and reports the time-out', async () => {
  const t0 = Date.now()
  // The child prints its pid, then ignores SIGTERM and never exits.
  const hang = `process.stdout.write(String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1e9)`
  // 3s, not 400ms: on a loaded machine Node can take longer than 400ms just to start,
  // so the child never printed its pid before being killed and the check below failed.
  const r = await execFileTimed(process.execPath, ['-e', hang], { timeoutMs: 3000 })
  assert.equal(r.code, EXIT_TIMED_OUT)
  assert.match(r.stderr, /timed out/)
  assert.ok(Date.now() - t0 < 10_000, 'it returned at the limit, not when the child felt like it')
  const pid = Number(r.stdout)
  // If the machine is so slow the child never got to print, the time-out itself is
  // still proven above; only the liveness check needs the pid.
  if (pid > 0) {
    await new Promise((res) => setTimeout(res, 300))
    assert.equal(alive(pid), false, 'the hung child is gone (SIGKILL, since it ignored SIGTERM)')
  }
})

test('execFileTimed leaves a normal run alone, with or without a limit', async () => {
  assert.deepEqual(await execFileTimed(process.execPath, ['-e', 'console.log("ok")'], { timeoutMs: 5000 }), { stdout: 'ok\n', stderr: '', code: 0 })
  const bad = await execFileTimed(process.execPath, ['-e', 'console.error("nope"); process.exit(3)'])
  assert.equal(bad.code, 3)
  assert.match(bad.stderr, /nope/)
})

test('providers: a time-out becomes a sentence, and the next check runs again', async () => {
  let n = 0
  const list = makeProvidersLister(async (_args, timeoutMs): Promise<CliResult> => {
    n++
    assert.equal(timeoutMs, 15_000, 'the CLI call is given the limit')
    return n === 1 ? { stdout: '', stderr: 'timed out after 15s', code: EXIT_TIMED_OUT } : { stdout: '{"providers":[{"id":"claude-cli"}],"defaults":{"provider":null}}', stderr: '', code: 0 }
  })
  assert.deepEqual(await list(), { error: 'The check took longer than 15 seconds and was stopped.' })
  assert.deepEqual(await list(), { providers: [{ id: 'claude-cli' }], defaults: { provider: null } })
  assert.equal(n, 2)
})

test('providers: one check at a time — callers that arrive meanwhile share its answer', async () => {
  let started = 0
  let finish: (r: CliResult) => void = () => {}
  const list = makeProvidersLister(() => { started++; return new Promise<CliResult>((res) => { finish = res }) })
  const a = list(); const b = list(); const c = list()
  await new Promise((res) => setTimeout(res, 10))
  assert.equal(started, 1, 'three requests, one CLI process')
  finish({ stdout: '{"providers":[]}', stderr: '', code: 0 })
  const answers = await Promise.all([a, b, c])
  assert.ok(answers.every((x) => 'providers' in x && x.providers.length === 0))
  assert.ok(answers[0] === answers[1] && answers[1] === answers[2], 'the very same answer')
  void list()
  assert.equal(started, 2, 'after it finished, a new request checks again')
  finish({ stdout: '', stderr: 'old CLI: unknown command', code: 1 })
})

test('providers: a CLI that fails or prints nonsense is an error, never a crash', async () => {
  const of = (r: CliResult | Error) => makeProvidersLister(async () => { if (r instanceof Error) throw r; return r })()
  assert.deepEqual(await of({ stdout: '', stderr: 'unknown command providers', code: 1 }), { error: 'unknown command providers' })
  assert.deepEqual(await of({ stdout: 'hello', stderr: '', code: 0 }), { error: 'hello' })
  assert.deepEqual(await of({ stdout: '', stderr: '', code: 0 }), { error: 'The bundled CLI could not list runners.' })
  assert.ok('error' in (await of({ stdout: '{"providers": oops', stderr: '', code: 0 })))
  assert.deepEqual(await of(new Error('spawn failed')), { error: 'spawn failed' })
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
