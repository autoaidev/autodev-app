// The auto-updater reads latest.yml / latest-mac.yml through electron-updater's
// parseUpdateInfo, which is js-yaml's load(). GHSA-2xrw-5p2q-h55j is fixed in
// js-yaml 4.3.3; these samples are the real Windows, macOS, and Linux feeds
// from a published release, so a parser break shows up here before a user update does.
// glob is build tooling only (GHSA-ph72-6qx5-m2gq and the later ignore-filter
// advisories). The floor is 15.0.20, and the named export @electron/asar calls
// must still list files.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const feeds = fileURLToPath(new URL('./fixtures/update-feeds/', import.meta.url))

function atLeast(version: string, major: number, minor: number, patch: number): boolean {
  const [maj, min, pat] = version.split('.').map((n) => Number(n))
  if (maj !== major) return maj > major
  if (min !== minor) return min > minor
  return pat >= patch
}

type FeedFile = { url: string; sha512?: string; size?: number; blockMapSize?: number }
type UpdateInfo = { version: string; path: string; sha512: string; files?: FeedFile[] }
type Sample = { file: string; urls: string[]; blockMapSize?: number }

test('the installed js-yaml is the 4.3.3 fix electron-updater can still call', () => {
  const yaml = require('js-yaml/package.json') as { version: string }
  assert.equal(atLeast(yaml.version, 4, 3, 3), true, yaml.version)
  assert.equal(yaml.version.startsWith('4.'), true, 'updater calls the v4 load() export')
  const { load } = require('js-yaml') as { load: (raw: string) => unknown }
  assert.equal(typeof load, 'function')
  const updater = require('electron-updater/package.json') as { dependencies: Record<string, string> }
  assert.match(updater.dependencies['js-yaml'], /^\^4\./)
})

test('electron-updater itself resolves the patched js-yaml, not a nested copy', () => {
  // The first test reads the hoisted copy. A later lockfile could nest an
  // older js-yaml under electron-updater (AppUpdater and Provider require it)
  // and that test would still pass, so resolve from the updater's own folder.
  const updaterDir = path.dirname(require.resolve('electron-updater/package.json'))
  const pkgPath = require.resolve('js-yaml/package.json', { paths: [updaterDir] })
  const { version } = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version: string }
  assert.equal(atLeast(version, 4, 3, 3), true, `${pkgPath} ${version}`)
})

test('parseUpdateInfo bounds alias fan-out in sequence keys (GHSA-2xrw-5p2q-h55j)', () => {
  // Scaled-down form of the advisory PoC: one 20 KB anchored string repeated
  // 4,000 times inside a flat sequence key. js-yaml 4.3.2 joins it into an
  // 80,004,000-character property name (about 160 MB); 4.3.3 keeps it short.
  const { parseUpdateInfo } = require('electron-updater/out/providers/Provider') as {
    parseUpdateInfo: (raw: string, channelFile: string, channelFileUrl: string) => Record<string, unknown>
  }
  const raw =
    `version: 0.3.184\ns0: &s0 "${'A'.repeat(20000)}"\n` +
    `? [${Array(4000).fill('*s0').join(', ')}]\n: 0\n`
  let longest = 0
  try {
    const info = parseUpdateInfo(raw, 'latest.yml', 'https://example.invalid/download/latest.yml')
    longest = Math.max(...Object.keys(info).map((k) => k.length))
  } catch {
    // Rejecting the document outright is also a safe outcome.
  }
  assert.ok(longest < 100_000, `longest key ${longest} chars`)
})

test('electron-updater parseUpdateInfo reads real latest.yml, latest-mac.yml, and latest-linux.yml', () => {
  const { parseUpdateInfo, getFileList } = require('electron-updater/out/providers/Provider') as {
    parseUpdateInfo: (raw: string, channelFile: string, channelFileUrl: string) => UpdateInfo
    getFileList: (info: UpdateInfo) => FeedFile[]
  }
  const samples: Sample[] = [
    { file: 'latest.yml', urls: ['AutoDev-0.3.184-setup.exe'] },
    {
      file: 'latest-mac.yml',
      urls: [
        'AutoDev-0.3.184-x64-mac.zip',
        'AutoDev-0.3.184-arm64-mac.zip',
        'AutoDev-0.3.184-x64-mac.dmg',
        'AutoDev-0.3.184-arm64-mac.dmg'
      ]
    },
    {
      file: 'latest-linux.yml',
      urls: ['AutoDev-0.3.184-x86_64.AppImage', 'AutoDev-0.3.184-amd64.deb'],
      blockMapSize: 158464
    }
  ]
  for (const sample of samples) {
    const raw = fs.readFileSync(path.join(feeds, sample.file), 'utf8')
    const info = parseUpdateInfo(raw, sample.file, `https://example.invalid/download/${sample.file}`)
    assert.equal(info.version, '0.3.184', sample.file)
    const files = getFileList(info)
    assert.deepEqual(files.map((f) => f.url), sample.urls, sample.file)
    for (const f of files) {
      assert.match(f.sha512 ?? '', /^[A-Za-z0-9+/]+={0,2}$/, `${sample.file} ${f.url}`)
      assert.equal(typeof f.size, 'number', f.url)
      assert.ok((f.size ?? 0) > 0, f.url)
    }
    assert.equal(info.path, files[0].url, sample.file)
    assert.equal(info.sha512, files[0].sha512, sample.file)
    if (sample.blockMapSize != null) assert.equal(files[0].blockMapSize, sample.blockMapSize, sample.file)
  }
})

test('forced glob stays on 15.0.20 and still lists a directory', async () => {
  const pkg = require('glob/package.json') as { version: string }
  assert.equal(atLeast(pkg.version, 15, 0, 20), true, pkg.version)
  const { glob } = await import('glob')
  const hits = await glob('*.yml', { cwd: feeds })
  assert.deepEqual(hits.slice().sort(), ['latest-linux.yml', 'latest-mac.yml', 'latest.yml'])
})
