// scripts/distribute.mjs has no machine paths in the repo. The mirror port and the
// two release directories come from env, else the private "release mirror" block
// of CREDENTIALS.md, and a missing directory stops the run before any copy.
import { testDir } from './_bundle.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = pathToFileURL(path.join(ROOT, 'scripts', 'distribute.mjs')).href

function settings(env: Record<string, string>): { missing: string[] } {
  const clean: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('AUTODEV_MIRROR_') && k !== 'AUTODEV_PROD_DOWNLOAD_DIR') clean[k] = v
  }
  const out = execFileSync(process.execPath, ['--input-type=module', '-e',
    `const m = await import(${JSON.stringify(SCRIPT)}); process.stdout.write(JSON.stringify({ missing: m.missingReleaseSettings() }))`],
  { env: { ...clean, ...env }, encoding: 'utf8' })
  return JSON.parse(out)
}

test('release directories come from env or the private credentials block, never a default', () => {
  const dir = testDir('distribute-settings')
  const none = path.join(dir, 'none.md')
  const empty = settings({ AUTODEV_CREDENTIALS: none })
  assert.equal(empty.missing.length, 2)
  assert.match(empty.missing.join(' '), /AUTODEV_PROD_DOWNLOAD_DIR/)
  assert.match(empty.missing.join(' '), /AUTODEV_MIRROR_RELEASES/)

  const creds = path.join(dir, 'CREDENTIALS.md')
  fs.writeFileSync(creds, [
    'example.org (release mirror):',
    '  SSH host: mirror.example.org',
    '  SSH port: 2222',
    '  SSH password: not-used-here',
    '  SSH user: releaser',
    '  Releases dir: ~/releases',
    '  PROD download dir: /srv/download',
    '',
    'Other block:',
    '  Releases dir: /wrong',
  ].join('\n'))
  assert.deepEqual(settings({ AUTODEV_CREDENTIALS: creds }).missing, [])
  assert.deepEqual(settings({ AUTODEV_CREDENTIALS: none, AUTODEV_PROD_DOWNLOAD_DIR: '/srv/d', AUTODEV_MIRROR_RELEASES: '~/r' }).missing, [])
})

test('the script keeps no machine paths or a non-standard port in the repo', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'distribute.mjs'), 'utf8')
  assert.doesNotMatch(src, /\/home\/[a-z]/)
  assert.doesNotMatch(src, /public_html/)
  assert.match(src, /AUTODEV_MIRROR_PORT \|\| mirrorField\('SSH port'\) \|\| '22'/)
  const publish = fs.readFileSync(path.join(ROOT, 'scripts', 'publish.mjs'), 'utf8')
  assert.ok(publish.indexOf('missingReleaseSettings') < publish.indexOf('function sha256'), 'publish --distribute checks the settings before it builds')
})
