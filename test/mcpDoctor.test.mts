// The app's MCP setup check: it runs the CLI's `mcp doctor --json` through the
// bundled CLI in a child (never in-process), with a timeout, keeps the answer a
// minute per folder, re-asks after a repair, and treats a CLI without the command
// as "unavailable" (the passive note then shows nothing). The view model words it.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'

const m = await importBundled<typeof import('../src/main/mcpDoctor.ts')>('src/main/mcpDoctor.ts')
const v = await import('../src/renderer/src/components/mcp/mcpDoctorView.ts')

const dir = mkdtempSync(join(tmpdir(), 'autodev-app-mcpdoctor-'))
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

// The report shape of autodev-cli's DoctorReport (only what the app reads).
const REPORT = {
  api: 1, status: 'error',
  entries: [
    { name: 'pixel-office-alice', status: 'error', findings: [
      { status: 'error', reason: 'npx’s copy of autodev-cli in ~/.npm/_npx/4c43ed8e94d9d30f is incomplete …', fix: 'Run the repair', command: 'autodev mcp doctor --repair "/x"', repairable: true },
      { status: 'error', reason: 'It runs autodev-cli 1.6.0, but its arguments need 1.9.2 or newer (--no-worker)' }
    ] },
    { name: 'memory', status: 'ok', findings: [] }
  ],
  findings: [{ status: 'warn', reason: 'An older autodev-cli 1.6.0 is on PATH', command: 'sudo npm i -g autodev-cli@latest' }]
}

type Call = { cmd: string; args: string[]; opts: Record<string, unknown> }
function fakeExec(answers: Array<{ stdout?: string; stderr?: string; err?: unknown }>, calls: Call[]) {
  return ((cmd: string, args: string[], opts: Record<string, unknown>, cb: (e: unknown, out: string, err: string) => void) => {
    calls.push({ cmd, args, opts })
    const a = answers.shift() ?? { stdout: JSON.stringify({ ...REPORT, status: 'ok', entries: [], findings: [] }) }
    setImmediate(() => cb(a.err ?? null, a.stdout ?? '', a.stderr ?? ''))
  }) as never
}
const deps = (exec: unknown, now = () => 1000) => ({ cliJs: () => '/b/autodev.js', runner: () => ({ cmd: '/usr/bin/node', baseEnv: { PATH: '/usr/bin', AUTODEV_ATTACHED: '1', HOME: '/h' } }), execFile: exec as never, now })

test('summarize: problems from entries + machine findings, errors first, repairable flagged', () => {
  const s = m.summarizeDoctorReport(REPORT, 5)
  assert.equal(s.ok, true)
  if (!s.ok) return
  assert.equal(s.status, 'error')
  assert.equal(s.checked, 2)
  assert.equal(s.repairable, true)
  assert.deepEqual(s.problems.map((p) => [p.status, p.server ?? '']), [['error', 'pixel-office-alice'], ['error', 'pixel-office-alice'], ['warn', '']])
  assert.equal(s.problems[0].command, 'autodev mcp doctor --repair "/x"')
  assert.deepEqual(m.summarizeDoctorReport({ error: 'not a folder: /x' }), { ok: false, error: 'not a folder: /x' })
  assert.equal(m.summarizeDoctorReport({ status: 'weird' }).ok, false)
})

test('runs the bundled CLI in a child: quick check by default, AUTODEV_* dropped, timeout set', async () => {
  const calls: Call[] = []
  const s = await m.runMcpDoctor(dir, { force: true }, deps(fakeExec([{ stdout: JSON.stringify(REPORT), err: Object.assign(new Error('exit 1'), { code: 1 }) }], calls)))
  assert.equal(s.ok && s.status, 'error', 'exit code 1 still carries the report')
  assert.equal(calls.length, 1)
  const c = calls[0]
  assert.equal(c.cmd, '/usr/bin/node')
  assert.deepEqual(c.args, ['/b/autodev.js', 'mcp', 'doctor', '--json', '--timeout', '30', '--no-start-probe', dir])
  assert.equal((c.opts.env as Record<string, string>).AUTODEV_ATTACHED, undefined)
  assert.equal((c.opts.env as Record<string, string>).HOME, '/h')
  assert.ok(Number(c.opts.timeout) > 0 && Number(c.opts.timeout) <= 120_000)
  assert.equal(c.opts.windowsHide, true)
})

test('answer kept a minute per folder; full and quick are separate; repair re-asks and clears', async () => {
  const calls: Call[] = []
  let t = 10_000
  const d = deps(fakeExec([], calls), () => t)
  await m.runMcpDoctor(dir, { force: true }, d)
  await m.runMcpDoctor(dir, {}, d)
  assert.equal(calls.length, 1, 'cached')
  await m.runMcpDoctor(dir, { full: true }, d)
  assert.equal(calls.length, 2, 'full check is its own')
  assert.ok(!calls[1].args.includes('--no-start-probe'))
  t += m.DOCTOR_CACHE_MS + 1
  await m.runMcpDoctor(dir, {}, d)
  assert.equal(calls.length, 3, 'expired')
  await m.runMcpDoctor(dir, { repair: true }, d)
  assert.ok(calls[3].args.includes('--repair'))
  await m.runMcpDoctor(dir, { full: true }, d)
  assert.equal(calls.length, 5, 'a repair drops the other cached answer too')
  m.forgetMcpDoctor(dir)
  await m.runMcpDoctor(dir, {}, d)
  assert.equal(calls.length, 6, 'forget (office entry rewritten) drops it')
})

test('a CLI without the doctor is "unavailable"; failures are scrubbed and not cached', async () => {
  const calls: Call[] = []
  const old = await m.runMcpDoctor(dir, { force: true }, deps(fakeExec([{ stderr: "error: unknown command 'doctor'\n", err: Object.assign(new Error('x'), { code: 1 }) }], calls)))
  assert.deepEqual(old.ok === false && old.unavailable, true)
  const bad = await m.runMcpDoctor(dir, { force: true }, deps(fakeExec([{ stderr: 'boom with agt_abcdefghijklmnop key\n', err: Object.assign(new Error('x'), { code: 1 }) }], calls)))
  assert.equal(bad.ok, false)
  assert.ok(!bad.ok && !bad.error.includes('agt_abcdefghijklmnop'))
  await m.runMcpDoctor(dir, {}, deps(fakeExec([], calls)))
  assert.equal(calls.length, 3, 'the failure was not cached')
  const slow = await m.runMcpDoctor(dir, { force: true }, deps(fakeExec([{ err: Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }) }], calls)))
  assert.deepEqual(slow, { ok: false, error: 'The MCP check took too long and was stopped.' })
  assert.deepEqual(await m.runMcpDoctor('relative/dir', {}, deps(fakeExec([], calls))), { ok: false, error: 'No folder to check.' })
  assert.deepEqual(await m.runMcpDoctor(join(dir, 'missing'), {}, deps(fakeExec([], calls))), { ok: false, error: 'That folder doesn’t exist.' })
  const none = await m.runMcpDoctor(dir, { force: true }, { ...deps(fakeExec([], calls)), cliJs: () => null })
  assert.equal(none.ok === false && none.unavailable, true)
})

test('view: passive note is silent when fine or unavailable; problems + Repair otherwise', () => {
  const s = m.summarizeDoctorReport(REPORT, 1)
  const view = v.doctorView(s, { quiet: true })
  assert.ok(view)
  assert.equal(view.tone, 'error')
  assert.equal(view.canRepair, true)
  assert.equal(view.headline, '“pixel-office-alice” won’t start. Repair fixes it.')
  assert.deepEqual(v.codeSpans('run `npm rm -g x` now'), ['run ', 'npm rm -g x', ' now'])
  assert.deepEqual(v.codeSpans('odd ` tick'), ['odd ` tick'])
  assert.equal(view.items.length, 3)
  assert.equal(v.doctorView({ ok: true, status: 'ok', problems: [], repairable: false, checked: 3, checkedAt: 1 }, { quiet: true }), null)
  assert.equal(v.doctorView({ ok: false, unavailable: true, error: 'x' }, { quiet: true }), null)
  assert.match(v.doctorView({ ok: true, status: 'ok', problems: [], repairable: false, checked: 3, checkedAt: 1 }, { quiet: false })!.headline, /will start \(3 checked\)/)
  assert.match(v.doctorView({ ok: false, unavailable: true, error: 'x' }, { quiet: false })!.headline, /update AutoDev/)
  const warnOnly = v.doctorView({ ok: true, status: 'warn', problems: [{ status: 'warn', reason: 'slow' }], repairable: false, checked: 1, checkedAt: 1 }, { quiet: true })
  assert.equal(warnOnly?.tone, 'warn')
  assert.match(v.repairedNote({ ok: true, status: 'warn', problems: [], repairable: false, checked: 1, checkedAt: 1, repaired: 1 }), /Deleted 1 broken copy of AutoDev/)
  assert.match(v.repairedNote({ ok: true, status: 'ok', problems: [], repairable: false, checked: 1, checkedAt: 1, repaired: 2 }), /Deleted 2 broken copies of AutoDev/)
})
