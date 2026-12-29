/**
 * grok trace export may only leave the file the user chose.
 * Run: `npm test`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lstatSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { trackTemp } from './tmp.mts'
import { claimTraceOutput, committedTraceFile, existingGrokTraceSiblings, finishGrokTraceFile, grokTraceSiblings, installTraceFile } from '../src/main/grokTraceFile.ts'

test('grok appending .tar.gz is moved onto the chosen zip and the extra file is removed', () => {
  const base = trackTemp(mkdtempSync(join(tmpdir(), 'grok-trace-')))
  const out = join(base, 'trace.zip')
  const appended = `${out}.tar.gz`
  const stripped = join(base, 'trace.tar.gz')
  writeFileSync(stripped, 'already-there')
  const preexisting = existingGrokTraceSiblings(out)
  assert.equal(preexisting.has(stripped), true)
  assert.equal(preexisting.has(appended), false)
  writeFileSync(appended, 'fresh-archive')
  const done = finishGrokTraceFile(out, preexisting)
  assert.deepEqual(done, { ok: true })
  assert.equal(readFileSync(out, 'utf8'), 'fresh-archive')
  assert.equal(readFileSync(stripped, 'utf8'), 'already-there')
  assert.throws(() => lstatSync(appended))
})

test('a fresh stripped tar.gz is adopted when grok did not append to the zip name', () => {
  const base = trackTemp(mkdtempSync(join(tmpdir(), 'grok-trace-strip-')))
  const out = join(base, 'trace.zip')
  const stripped = join(base, 'trace.tar.gz')
  const preexisting = existingGrokTraceSiblings(out)
  writeFileSync(stripped, 'fresh-stripped')
  const done = finishGrokTraceFile(out, preexisting)
  assert.deepEqual(done, { ok: true })
  assert.equal(readFileSync(out, 'utf8'), 'fresh-stripped')
  assert.throws(() => lstatSync(stripped))
})

test('a preexisting stripped tar.gz is not renamed onto the chosen zip', () => {
  const base = trackTemp(mkdtempSync(join(tmpdir(), 'grok-trace-old-')))
  const out = join(base, 'trace.zip')
  const stripped = join(base, 'trace.tar.gz')
  writeFileSync(stripped, 'already-there')
  const preexisting = existingGrokTraceSiblings(out)
  const done = finishGrokTraceFile(out, preexisting)
  assert.equal('error' in done, true)
  assert.equal(readFileSync(stripped, 'utf8'), 'already-there')
  assert.throws(() => lstatSync(out))
})

test('both predicted siblings are removed when the chosen file was written', () => {
  const base = trackTemp(mkdtempSync(join(tmpdir(), 'grok-trace-both-')))
  const out = join(base, 'trace.zip')
  writeFileSync(out, 'the-trace')
  const preexisting = existingGrokTraceSiblings(out)
  writeFileSync(`${out}.tar.gz`, 'extra-append')
  writeFileSync(join(base, 'trace.tar.gz'), 'extra-stripped')
  const done = finishGrokTraceFile(out, preexisting)
  assert.deepEqual(done, { ok: true })
  assert.equal(readFileSync(out, 'utf8'), 'the-trace')
  assert.throws(() => lstatSync(`${out}.tar.gz`))
  assert.throws(() => lstatSync(join(base, 'trace.tar.gz')))
  assert.deepEqual(grokTraceSiblings(out).sort(), [`${out}.tar.gz`, join(base, 'trace.tar.gz')].sort())
})

test('installing a trace replaces a symlink and does not write its target', () => {
  const base = trackTemp(mkdtempSync(join(tmpdir(), 'grok-trace-install-')))
  const secret = join(base, 'id_rsa')
  const dest = join(base, 'trace.zip')
  const staged = join(base, 'staged.zip')
  writeFileSync(secret, 'ORIGINAL')
  symlinkSync(secret, dest)
  writeFileSync(staged, 'TRACE')
  installTraceFile(staged, dest + '/.')
  assert.equal(readFileSync(secret, 'utf8'), 'ORIGINAL')
  assert.equal(readFileSync(dest, 'utf8'), 'TRACE')
  assert.equal(lstatSync(dest).isSymbolicLink(), false)
  assert.throws(() => lstatSync(staged))
})

test('claiming a trace path refuses a symlink, including one with a trailing slash', () => {
  const base = trackTemp(mkdtempSync(join(tmpdir(), 'grok-trace-claim-')))
  const secret = join(base, 'id_rsa')
  const dest = join(base, 'trace.zip')
  writeFileSync(secret, 'ORIGINAL')
  symlinkSync(secret, dest)
  const refused = claimTraceOutput(dest + '/')
  assert.equal('error' in refused, true)
  const dotted = claimTraceOutput(dest + '/.')
  assert.equal('error' in dotted, true)
  const up = claimTraceOutput(dest + '/foo/..')
  assert.equal('error' in up, true)
  assert.equal(readFileSync(secret, 'utf8'), 'ORIGINAL')
  assert.equal(lstatSync(dest).isSymbolicLink(), true)
  const fresh = join(base, 'new.zip')
  const claimed = claimTraceOutput(fresh)
  assert.equal(claimed.ok, true)
  if (claimed.ok) assert.equal(claimed.created, true)
  assert.equal(lstatSync(fresh).isSymbolicLink(), false)
  assert.equal(lstatSync(fresh).isFile(), true)
})

test('a committed trace that is a symlink is dropped and the target is kept', () => {
  const base = trackTemp(mkdtempSync(join(tmpdir(), 'grok-trace-commit-')))
  const secret = join(base, 'id_rsa')
  const dest = join(base, 'trace.zip')
  writeFileSync(secret, 'ORIGINAL')
  symlinkSync(secret, dest)
  const done = committedTraceFile(dest)
  assert.equal('error' in done, true)
  assert.equal(readFileSync(secret, 'utf8'), 'ORIGINAL')
  assert.throws(() => lstatSync(dest))
})

test('a symlink at the chosen path is not reported as the trace', () => {
  const base = trackTemp(mkdtempSync(join(tmpdir(), 'grok-trace-link-')))
  const out = join(base, 'trace.zip')
  const secret = join(base, 'secret')
  writeFileSync(secret, 'secret-bytes')
  symlinkSync(secret, out)
  const preexisting = existingGrokTraceSiblings(out)
  const done = finishGrokTraceFile(out, preexisting)
  assert.equal('error' in done, true)
  assert.equal(readFileSync(secret, 'utf8'), 'secret-bytes')
  assert.throws(() => lstatSync(out))
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()