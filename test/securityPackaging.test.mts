/**
 * Packaging fuses and the npm launcher's sandbox / checksum policy.
 * Run: `npm test`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const yml = readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8')
const launcherPath = fileURLToPath(new URL('../npm/bin/autodev-app.js', import.meta.url))
const launcherSrc = readFileSync(launcherPath, 'utf8')
const { sandboxPlan, sha256File } = createRequire(import.meta.url)(launcherPath) as {
  sandboxPlan: (o: { argv?: string[]; envFlag?: string; restricted?: boolean; suid?: boolean; debUrl?: string }) => { args: string[]; warnings: string[] }
  sha256File: (file: string) => string
}

function fuse(name: string): string | undefined {
  const block = /electronFuses:\n([\s\S]*?)(?:\n\S|$)/.exec(yml)
  assert.ok(block, 'electronFuses block')
  const line = new RegExp(`^\\s*${name}:\\s*(.+)\\s*$`, 'm').exec(block[1])
  return line?.[1].trim()
}

test('electron fuses harden the binary and keep RunAsNode for the bundled CLI', () => {
  assert.equal(fuse('runAsNode'), 'true')
  assert.equal(fuse('enableNodeOptionsEnvironmentVariable'), 'false')
  assert.equal(fuse('enableNodeCliInspectArguments'), 'false')
  assert.equal(fuse('enableEmbeddedAsarIntegrityValidation'), 'true')
  assert.equal(fuse('onlyLoadAppFromAsar'), 'true')
  assert.equal(fuse('enableCookieEncryption'), 'true')
  assert.match(yml, /runAsNode stays ON/)
  assert.match(yml, /no separate Node binary/)
  assert.match(yml, /ELECTRON_RUN_AS_NODE/)
  assert.ok(root.endsWith('/'))
})

test('the launcher hashes a cached AppImage and does not add --no-sandbox by itself', () => {
  assert.match(launcherSrc, /function sha256File/)
  assert.match(launcherSrc, /function imageMatches/)
  assert.match(launcherSrc, /Keep the AppImage/)
  assert.match(launcherSrc, /a cached extract is not reused/)
  assert.doesNotMatch(launcherSrc, /if \(!fs\.existsSync\(APPRUN\)\)/)
  assert.doesNotMatch(launcherSrc, /dead weight once unpacked/)
  const quiet = sandboxPlan({ argv: [], envFlag: '', restricted: true, suid: false, debUrl: 'https://example.test/app.deb' })
  assert.deepEqual(quiet.args, [])
  assert.match(quiet.warnings.join('\n'), /sandbox stays on/i)
  assert.match(quiet.warnings.join('\n'), /--no-sandbox/)

  const flagged = sandboxPlan({ argv: ['--no-sandbox'], envFlag: '', restricted: false, suid: false, debUrl: 'x' })
  assert.deepEqual(flagged.args, ['--no-sandbox'])
  assert.match(flagged.warnings.join('\n'), /warning/i)

  const fromEnv = sandboxPlan({ argv: [], envFlag: 'yes', restricted: false, suid: false, debUrl: 'x' })
  assert.deepEqual(fromEnv.args, ['--no-sandbox'])
  const off = sandboxPlan({ argv: [], envFlag: '0', restricted: false, suid: true, debUrl: 'x' })
  assert.deepEqual(off.args, [])
})

test('sha256File matches a known vector', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sha256-'))
  const file = join(dir, 'abc.txt')
  try {
    writeFileSync(file, 'abc')
    assert.equal(sha256File(file), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
