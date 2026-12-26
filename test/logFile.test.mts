/**
 * logFile — the on-disk copy of main-process console output behind
 * Settings → "Open logs folder". Run: `npm test`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { installFileLog, redactSecrets, fileLogInfo, flushFileLog, closeFileLog } from '../src/main/logFile.ts'

test('redactSecrets masks token shapes and labelled secrets, keeps ordinary text', () => {
  assert.equal(redactSecrets('key agt_abcdEFGH1234 ok'), 'key [redacted] ok')
  assert.equal(redactSecrets('Authorization: Bearer abc.def-ghi_jkl123'), 'Authorization: Bearer [redacted]')
  assert.equal(redactSecrets('{"password":"hunter2hunter2"}'), '{"password":"[redacted]"}')
  assert.equal(redactSecrets('login ok peter@example.com cookies: 3'), 'login ok peter@example.com cookies: 3')
})

test('redactSecrets removes a private key that spans lines', () => {
  const body = 'MIIEowIBAAKCAQEA0123456789abcdef'
  const pem = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`
  const out = redactSecrets(pem)
  assert.doesNotMatch(out, new RegExp(body))
  assert.match(out, /\[redacted private key\]/)
})

test('installFileLog tees console output into main.log (rotating an oversized old log)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'logfile-'))
  try {
    writeFileSync(join(dir, 'main.log'), 'x'.repeat(2048))
    const orig = console.log
    const seen: unknown[][] = []
    console.log = (...a: unknown[]) => { seen.push(a) }
    try {
      const info = installFileLog(dir, { maxBytes: 1024 })
      assert.deepEqual(info, { dir, file: join(dir, 'main.log') })
      assert.equal(fileLogInfo()?.dir, dir)
      assert.ok(existsSync(join(dir, 'main.old.log')), 'oversized log rotated')
      console.log('[pixel-office]', 'hello', 42, 'token=supersecretvalue')
      assert.equal(seen.length, 1, 'still forwarded to the original console')
      await flushFileLog()
      const text = readFileSync(join(dir, 'main.log'), 'utf8')
      assert.match(text, /\[log\] \[pixel-office\] hello 42 token=\[redacted\]/)
      for (let i = 0; i < 50; i++) console.log('y'.repeat(100))
      await flushFileLog()
      assert.ok(readFileSync(join(dir, 'main.log'), 'utf8').length < 1400, 'session cap stops growth')
    } finally {
      await closeFileLog()
      console.log = orig
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
