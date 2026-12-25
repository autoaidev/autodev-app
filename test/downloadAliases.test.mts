// Stable AutoAIDev-desktop-latest.* aliases (scripts/download-aliases.mjs).
// Regression: the DEV /download dir never got these (only PROD + the mirror did),
// so the dev office answered the download buttons with its SPA index.html.
import { testDir } from './_bundle.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
// plain .mjs build script (tests are run by node's type-stripping, not typechecked)
import { ALIAS_MAP, REQUIRED_ALIASES, devDownloadUrl, isServedDownload, newestVersioned, refreshAliases } from '../scripts/download-aliases.mjs'

const tmp = (): string => testDir('dl-aliases-')
const put = (dir: string, name: string, bytes: number): void => fs.writeFileSync(path.join(dir, name), Buffer.alloc(bytes, 1))

test('newestVersioned picks the highest semver, not the lexically last', () => {
  const files = ['AutoDev-0.3.9-x86_64.AppImage', 'AutoDev-0.3.133-x86_64.AppImage', 'AutoDev-0.3.132-x86_64.AppImage', 'AutoDev-0.3.133-amd64.deb']
  assert.equal(newestVersioned(files, 'x86_64.AppImage'), 'AutoDev-0.3.133-x86_64.AppImage')
  assert.equal(newestVersioned(files, 'setup.exe'), null)
  // setup.exe must not match the .blockmap
  assert.equal(newestVersioned(['AutoDev-1.0.0-setup.exe.blockmap'], 'setup.exe'), null)
})

test('refreshAliases creates every alias from the newest build, then is idempotent', () => {
  const dir = tmp()
  put(dir, 'AutoDev-0.3.132-x86_64.AppImage', 10)
  put(dir, 'AutoDev-0.3.133-x86_64.AppImage', 20)
  put(dir, 'AutoDev-0.3.133-amd64.deb', 30)
  put(dir, 'AutoDev-0.3.133-setup.exe', 40)
  put(dir, 'AutoDev-0.3.133-portable.exe', 50)
  const r1 = refreshAliases(dir)
  assert.deepEqual(r1.updated.sort(), ['AutoAIDev-desktop-latest-portable.exe', 'AutoAIDev-desktop-latest-setup.exe', 'AutoAIDev-desktop-latest.AppImage', 'AutoAIDev-desktop-latest.deb'])
  assert.equal(fs.statSync(path.join(dir, 'AutoAIDev-desktop-latest.AppImage')).size, 20)
  assert.ok(fs.statSync(path.join(dir, 'AutoAIDev-desktop-latest.AppImage')).mode & 0o100, 'AppImage alias executable')
  for (const a of REQUIRED_ALIASES) { assert.ok(fs.existsSync(path.join(dir, a)), a) }
  assert.ok(!fs.readdirSync(dir).some((f) => f.includes('.tmp-')), 'no temp files left')
  const r2 = refreshAliases(dir)
  assert.equal(r2.updated.length, 0)
  assert.equal(r2.current.length, 4)
  // a new release repoints the alias
  put(dir, 'AutoDev-0.3.134-x86_64.AppImage', 25)
  assert.deepEqual(refreshAliases(dir).updated, ['AutoAIDev-desktop-latest.AppImage'])
  assert.equal(fs.statSync(path.join(dir, 'AutoAIDev-desktop-latest.AppImage')).size, 25)
})

test('refreshAliases never clobbers an alias whose type has no build in the dir', () => {
  const dir = tmp()
  put(dir, 'AutoDev-0.3.133-x86_64.AppImage', 20)
  put(dir, 'AutoAIDev-desktop-latest-setup.exe', 7) // carried over from an older Windows build
  const r = refreshAliases(dir)
  assert.ok(r.skipped.includes('AutoAIDev-desktop-latest-setup.exe'))
  assert.equal(fs.statSync(path.join(dir, 'AutoAIDev-desktop-latest-setup.exe')).size, 7)
  assert.equal(ALIAS_MAP.length, 6)
})

test('isServedDownload rejects the SPA fallback (200 text/html)', () => {
  assert.equal(isServedDownload('200', 'text/html; charset=utf-8'), false)
  assert.equal(isServedDownload('200', 'application/x-msdos-program'), true)
  assert.equal(isServedDownload('200', ''), true)
  assert.equal(isServedDownload('404', 'application/octet-stream'), false)
})

test('devDownloadUrl reads APP_URL from the pixel-office .env (no hardcoded host)', () => {
  const dir = tmp()
  const saved = process.env.AUTODEV_DEV_URL
  delete process.env.AUTODEV_DEV_URL
  try {
    assert.equal(devDownloadUrl(dir), null)
    fs.writeFileSync(path.join(dir, '.env'), 'APP_NAME=x\nAPP_URL="https://dev.example.test/"\n')
    assert.equal(devDownloadUrl(dir), 'https://dev.example.test/download')
    process.env.AUTODEV_DEV_URL = 'https://override.example.test/dl/'
    assert.equal(devDownloadUrl(dir), 'https://override.example.test/dl')
  } finally {
    if (saved === undefined) delete process.env.AUTODEV_DEV_URL; else process.env.AUTODEV_DEV_URL = saved
  }
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
