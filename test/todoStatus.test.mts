/**
 * todoStatus — the in-process TODO.md checklist that replaced spawning
 * `autodev status <path> --all` every 4 s. Includes a PARITY check against the
 * real bundled CLI's output, parsed the way the renderer used to parse it.
 * Run: `npm test`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { todoStatusItems, readTodoStatus, resolveTodoFile, todoFileFrom } from '../src/main/todoStatus.ts'

const SAMPLE = [
  '# TODO',
  '',
  '## Tasks',
  '- [x] 2026-12-01  [task-2026-12-01-a3f9c2] Ship the login page',
  '- [x] Write docs',
  '- [~] [0123456789abcdef] Refactor the API client',
  '- [ ] [123e4567-e89b-12d3-a456-426614174000] Add rate limiting',
  ...Array.from({ length: 12 }, (_, i) => `- [ ] Pending task ${i + 1}`),
  '* [X] Starred bullet (the CLI only accepts - bullets)',
  '- [X] Capital X done',
  'not a task line',
  '  - [ ]   indented pending   ',
  ''
].join('\n')

test('order + text match `status --all`: active, first 10 todo, then done with date', () => {
  const items = todoStatusItems(SAMPLE)
  assert.deepEqual(items[0], { state: 'active', text: 'Refactor the API client' })
  const pending = items.filter((i) => i.state === 'pending')
  assert.equal(pending.length, 10, 'CLI lists only the first 10 todo items')
  assert.equal(pending[0].text, 'Add rate limiting', 'UUID id prefix stripped')
  const done = items.filter((i) => i.state === 'done')
  assert.deepEqual(done.map((d) => d.text), ['Ship the login page (2026-12-01)', 'Write docs', 'Capital X done'])
})

test('empty / task-less content → no items', () => {
  assert.deepEqual(todoStatusItems(''), [])
  assert.deepEqual(todoStatusItems('# TODO\n\nnothing here\n'), [])
})

test('todoPath in .autodev/settings.json is honoured; missing file → []', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'todostatus-'))
  try {
    assert.deepEqual(await readTodoStatus(ws), [])
    mkdirSync(join(ws, '.autodev'))
    writeFileSync(join(ws, '.autodev', 'settings.json'), JSON.stringify({ todoPath: 'plans/TASKS.md' }))
    assert.equal(await resolveTodoFile(ws), resolve(ws, 'plans/TASKS.md'))
    mkdirSync(join(ws, 'plans'))
    writeFileSync(join(ws, 'plans', 'TASKS.md'), '- [ ] one\n')
    assert.deepEqual(await readTodoStatus(ws), [{ state: 'pending', text: 'one' }])
    // memoised read returns the same array while the file is unchanged
    assert.equal(await readTodoStatus(ws), await readTodoStatus(ws))
  } finally { rmSync(ws, { recursive: true, force: true }) }
})

// ── parity with the real CLI (skipped when the bundled CLI isn't installed) ──
const CLI = resolve('node_modules/autodev-cli/bin/autodev.js')
/** The renderer's old parser of the CLI's stdout (useAgentTasks.parseTodo), plus
 *  stripping the logger's `[hh:mm:ss]` line prefix — which the old parser did NOT
 *  do, so it never matched a single item (the checklist was always empty). */
function parseCliOutput(raw: string): Array<{ state: string; text: string }> {
  const out: Array<{ state: string; text: string }> = []
  for (const line0 of raw.replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
    const line = line0.replace(/^\[[^\]]*\d{1,2}:\d{2}:\d{2}[^\]]*\] ?/, '')
    const m = line.match(/^\s*(?:[-*]\s*)?\[([ xX~])\]\s+(.*\S)\s*$/)
    if (!m) continue
    const flag = m[1].toLowerCase()
    out.push({ state: flag === 'x' ? 'done' : flag === '~' ? 'active' : 'pending', text: m[2] })
  }
  return out
}

test('parity: same items as parsing `autodev status <ws> --all`', { skip: !existsSync(CLI) }, () => {
  const ws = mkdtempSync(join(tmpdir(), 'todoparity-'))
  try {
    writeFileSync(join(ws, 'TODO.md'), SAMPLE)
    const env = { ...process.env, HOME: ws, NO_COLOR: '1' }
    delete (env as Record<string, string | undefined>).ELECTRON_RUN_AS_NODE
    const stdout = execFileSync(process.execPath, [CLI, 'status', ws, '--all'], { env, encoding: 'utf8', timeout: 30_000 })
    assert.deepEqual(todoStatusItems(SAMPLE), parseCliOutput(stdout))
  } finally { rmSync(ws, { recursive: true, force: true }) }
})

test('REGRESSION (round 4 item 1): an attached folder\'s queue is .autodev/TODO.md — the user\'s own TODO.md is never where tasks go', () => {
  const ws = '/home/u/code'
  assert.equal(todoFileFrom(ws, JSON.stringify({ attachedFolder: true, todoPath: '.autodev/TODO.md' }), false), '/home/u/code/.autodev/TODO.md')
  assert.equal(todoFileFrom(ws, JSON.stringify({ attachedFolder: true }), false), '/home/u/code/.autodev/TODO.md')
  assert.equal(todoFileFrom(ws, null, true), '/home/u/code/.autodev/TODO.md', 'settings missing but known attached')
  assert.equal(todoFileFrom(ws, '{broken', false), '/home/u/code/TODO.md')
  assert.equal(todoFileFrom(ws, JSON.stringify({ provider: 'x' }), false), '/home/u/code/TODO.md')
  assert.equal(todoFileFrom(ws, JSON.stringify({ todoPath: 'tasks/Q.md' }), false), '/home/u/code/tasks/Q.md')
})

test('REGRESSION (round 5 item 6): the checklist reads the same queue as the counts (attached → .autodev/TODO.md, even with no settings file)', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-att-'))
  fs.writeFileSync(path.join(ws, 'TODO.md'), '- [ ] user item\n')
  fs.mkdirSync(path.join(ws, '.autodev'))
  fs.writeFileSync(path.join(ws, '.autodev', 'TODO.md'), '- [ ] character task\n')
  const items = await readTodoStatus(ws, true)
  assert.deepEqual(items.map((i) => i.text), ['character task'])
  assert.deepEqual((await readTodoStatus(ws)).map((i) => i.text), ['user item'])
  fs.rmSync(ws, { recursive: true, force: true })
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
