// The app's MCP setup check: it runs the CLI's `mcp doctor --json` through the
// bundled CLI in a child (never in-process); the passive check reads files only;
// the app owns the timeout and kills the CLI's whole tree (also on quit); the
// answer is kept until a rewrite or an explicit re-check; runs for one folder never
// overlap; a CLI without the command is "unavailable". The view model words it.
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
type Answer = { stdout?: string; stderr?: string; err?: unknown; hang?: boolean; delay?: number }
let nextPid = 4000
function fakeExec(answers: Answer[], calls: Call[]) {
  return ((cmd: string, args: string[], opts: Record<string, unknown>, cb: (e: unknown, out: string, err: string) => void) => {
    calls.push({ cmd, args, opts })
    const a = answers.shift() ?? { stdout: JSON.stringify({ ...REPORT, status: 'ok', entries: [], findings: [] }) }
    const child = { pid: nextPid++, killed: false, kill() { this.killed = true } }
    if (!a.hang) setTimeout(() => cb(a.err ?? null, a.stdout ?? '', a.stderr ?? ''), a.delay ?? 0)
    return child
  }) as never
}
const killed: Array<number | undefined> = []
const deps = (exec: unknown, extra: Record<string, unknown> = {}) => ({
  cliJs: () => '/b/autodev.js', runner: () => ({ cmd: '/usr/bin/node', baseEnv: { PATH: '/usr/bin', AUTODEV_ATTACHED: '1', HOME: '/h' } }),
  execFile: exec as never, now: () => 1000, killTree: (pid: number | undefined) => { killed.push(pid) }, ...extra
})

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

test('passive check: bundled CLI in a child, files only (--no-version-probe), AUTODEV_* dropped, no execFile timeout', async () => {
  const calls: Call[] = []
  const s = await m.runMcpDoctor(dir, { force: true }, deps(fakeExec([{ stdout: JSON.stringify(REPORT), err: Object.assign(new Error('exit 1'), { code: 1 }) }], calls)))
  assert.equal(s.ok && s.status, 'error', 'exit code 1 still carries the report')
  assert.equal(calls.length, 1)
  const c = calls[0]
  assert.equal(c.cmd, '/usr/bin/node')
  assert.deepEqual(c.args, ['/b/autodev.js', 'mcp', 'doctor', '--json', '--no-version-probe', '--deadline', '60', dir])
  assert.equal((c.opts.env as Record<string, string>).AUTODEV_ATTACHED, undefined)
  assert.equal((c.opts.env as Record<string, string>).HOME, '/h')
  assert.equal(c.opts.timeout, undefined, 'the app owns the timeout (execFile would SIGTERM the CLI alone)')
  assert.equal(c.opts.windowsHide, true)
  const full = await m.runMcpDoctor(dir, { full: true, force: true }, deps(fakeExec([], calls)))
  assert.equal(full.ok, true)
  assert.deepEqual(calls[1].args, ['/b/autodev.js', 'mcp', 'doctor', '--json', '--timeout', '30', '--deadline', '120', dir], 'the explicit check runs AutoDev\'s CLI, never third-party servers')
  assert.ok(!calls[1].args.includes('--probe-third-party'))
})

test('timeout and quit kill the CLI\'s whole tree with killTree', async () => {
  const calls: Call[] = []
  killed.length = 0
  const s = await m.runMcpDoctor(dir, { force: true }, deps(fakeExec([{ hang: true }], calls), { timeoutMs: 30 }))
  assert.deepEqual(s, { ok: false, error: 'The MCP check took too long and was stopped.' })
  assert.equal(killed.length, 1)
  assert.equal(typeof killed[0], 'number')
  // In flight at quit → reaped.
  const pending = m.runMcpDoctor(dir, { force: true, full: true }, deps(fakeExec([{ hang: true }], calls), { timeoutMs: 60_000 }))
  await new Promise((r) => setTimeout(r, 20))
  m.reapMcpDoctors()
  assert.equal(killed.length, 2)
  assert.deepEqual(await pending, { ok: false, error: 'The MCP check was stopped.' })
})

test('answer kept until forgotten, forced or 30 min old; full and quick separate; runs for a folder never overlap', async () => {
  const calls: Call[] = []
  const d = deps(fakeExec([], calls))
  await m.runMcpDoctor(dir, { force: true }, d)
  await m.runMcpDoctor(dir, {}, d)
  await m.runMcpDoctor(dir, {}, d)
  assert.equal(calls.length, 1, 'no re-run on mount: kept until forgotten')
  await m.runMcpDoctor(dir, { full: true }, d)
  assert.equal(calls.length, 2, 'full check is its own')
  await m.runMcpDoctor(dir, { repair: true }, d)
  assert.ok(calls[2].args.includes('--repair'))
  await m.runMcpDoctor(dir, { full: true }, d)
  assert.equal(calls.length, 4, 'a repair drops the other cached answer too')
  m.forgetMcpDoctor(dir)
  await m.runMcpDoctor(dir, {}, d)
  assert.equal(calls.length, 5, 'forget (office entry rewritten) drops it')
  // Kept for DOCTOR_TTL_MS, then asked again the next time the folder is shown.
  let t = 1000
  const timed = { ...d, now: () => t }
  await m.runMcpDoctor(dir, { force: true }, timed)
  t += m.DOCTOR_TTL_MS - 1
  await m.runMcpDoctor(dir, {}, timed)
  assert.equal(calls.length, 6, 'within the TTL: cached')
  t += 2
  await m.runMcpDoctor(dir, {}, timed)
  assert.equal(calls.length, 7, 'past the TTL: asked again')
  // A Repair clicked while a check is still running waits for it.
  const slowCalls: Call[] = []
  const order: string[] = []
  const slow = deps(fakeExec([{ delay: 60, stdout: JSON.stringify(REPORT) }, { stdout: JSON.stringify({ ...REPORT, status: 'ok', repaired: [] }) }], slowCalls))
  const a = m.runMcpDoctor(dir, { force: true }, slow).then(() => order.push('check'))
  const b = m.runMcpDoctor(dir, { repair: true }, slow).then(() => order.push('repair'))
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(slowCalls.length, 1, 'the repair has not started yet')
  await Promise.all([a, b])
  assert.deepEqual(order, ['check', 'repair'])
  assert.equal(slowCalls.length, 2)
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

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
