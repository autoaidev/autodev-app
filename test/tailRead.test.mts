/**
 * tailRead — the bounded agent-output snapshot that replaced a whole-file read on
 * every agent state refresh. Run: `npm test`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readTail, latestOutputSnapshot, TAIL_WINDOW, OUTPUT_KEEP_CHARS } from '../src/main/tailRead.ts'

const dir = mkdtempSync(join(tmpdir(), 'tailread-'))
const file = (name: string, body: string | Buffer): string => { const p = join(dir, name); writeFileSync(p, body); return p }
test.after(() => rmSync(dir, { recursive: true, force: true }))

/** What the OLD implementation returned (whole file, strip ANSI, keep last 4000). */
function oldSnapshot(body: string): string {
  const clean = body.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
  return clean.length > 4000 ? '…' + clean.slice(-4000) : clean
}

test('small file: identical to the old whole-file snapshot (no ellipsis)', () => {
  const body = 'hello \x1b[32mgreen\x1b[0m world\nline 2\n'
  assert.equal(latestOutputSnapshot(file('small.txt', body)), oldSnapshot(body))
  assert.equal(latestOutputSnapshot(file('small.txt', body)), 'hello green world\nline 2\n')
})

test('empty file → empty snapshot', () => {
  assert.equal(latestOutputSnapshot(file('empty.txt', '')), '')
})

test('4 MB file: same result as the old read, but only the tail window is read', () => {
  const line = (i: number): string => `\x1b[36m[${i}]\x1b[0m tool call output line number ${i} with some text\n`
  let body = ''
  for (let i = 0; body.length < 4 * 1024 * 1024; i++) body += line(i)
  const p = file('big.txt', body)
  const snap = latestOutputSnapshot(p)
  assert.equal(snap, oldSnapshot(body))
  assert.equal(snap.length, OUTPUT_KEEP_CHARS + 1)
  assert.ok(snap.startsWith('…'))
  const t = readTail(p)
  assert.equal(t.truncated, true)
  assert.ok(Buffer.byteLength(t.text) <= TAIL_WINDOW)
})

test('a multi-byte character cut by the window never renders as U+FFFD', () => {
  // 'é' is 2 bytes; make the window boundary land inside one.
  const body = 'x' + 'é'.repeat(TAIL_WINDOW)
  const t = readTail(file('utf8.txt', body), TAIL_WINDOW - 1)
  assert.ok(!t.text.includes('�'))
  assert.ok(/^é+$/.test(t.text))
})

test('escape-code-heavy tail widens the window until it has enough clean text', () => {
  // ~20 KB of pure escape codes at the end, with real text before it.
  const text = 'a'.repeat(6000)
  const noise = '\x1b[0m'.repeat(5000)
  const body = text + noise
  const snap = latestOutputSnapshot(file('noisy.txt', body))
  assert.equal(snap, oldSnapshot(body))
})

test('missing file throws (caller degrades to undefined)', () => {
  assert.throws(() => readTail(join(dir, 'nope.txt')))
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
