// Feeds last (scripts/feed-files.mjs): latest*.yml must reach a download dir only
// after the installers + blockmaps they name, or a client checking in between gets
// a 404. It used to hold only because "AutoDev-*" sorts before "latest*".
import { testDir } from './_bundle.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
// plain .mjs build script (tests are run by node's type-stripping, not typechecked)
import { FEED_FILES, copyAtomic, feedsLast, isFeedFile } from '../scripts/feed-files.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('feedsLast: every latest*.yml goes in the last batch, blockmaps and installers before it', () => {
  const files = [
    '/d/latest.yml', '/d/AutoDev-0.3.3-x86_64.AppImage', '/d/latest-linux.yml',
    '/d/AutoDev-0.3.3-setup.exe', '/d/AutoDev-0.3.3-setup.exe.blockmap', '/d/latest-mac.yml', '/d/autodev-0.3.3-lowercase.deb'
  ]
  const [payload, feeds] = feedsLast(files)
  assert.deepEqual(feeds.map((f: string) => path.basename(f)).sort(), [...FEED_FILES].sort())
  assert.ok(payload.includes('/d/AutoDev-0.3.3-setup.exe.blockmap'))
  assert.ok(payload.includes('/d/autodev-0.3.3-lowercase.deb'), 'order no longer depends on the name sorting before "latest"')
  assert.equal(payload.length + feeds.length, files.length)
  assert.equal(isFeedFile('latest.yml.blockmap'), false)
})

test('copyAtomic: replaces the file whole, leaves no temp file, an open reader keeps the old bytes', () => {
  const dir = testDir('feed-files-')
  const src = path.join(dir, 'new.yml')
  const dst = path.join(dir, 'latest.yml')
  fs.writeFileSync(src, 'version: 0.3.3\n')
  fs.writeFileSync(dst, 'version: 0.3.2\n')
  const fd = fs.openSync(dst, 'r')
  copyAtomic(src, dst)
  assert.equal(fs.readFileSync(dst, 'utf8'), 'version: 0.3.3\n')
  assert.equal(fs.readFileSync(fd, 'utf8'), 'version: 0.3.2\n', 'a reader mid-download is not handed a mix')
  fs.closeSync(fd)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['latest.yml', 'new.yml'])
})

test('publish.mjs + distribute.mjs send the feeds in a separate, final pass', () => {
  const publish = fs.readFileSync(path.join(ROOT, 'scripts', 'publish.mjs'), 'utf8')
  const blockmaps = publish.indexOf("f.endsWith('.blockmap')")
  const feeds = publish.indexOf('isFeedFile(name)')
  assert.ok(blockmaps > 0 && feeds > blockmaps, 'publish.mjs copies the ymls after the blockmaps')
  assert.ok(!/copyFileSync\(/.test(publish), 'publish.mjs stages through copyAtomic only')

  const distribute = fs.readFileSync(path.join(ROOT, 'scripts', 'distribute.mjs'), 'utf8')
  assert.equal((distribute.match(/for \(const batch of feedsLast\(files\)\)/g) || []).length, 2, 'PROD and the mirror both go feeds-last')
  assert.ok(!/\.\.\.files,/.test(distribute), 'no single rsync carries the feeds together with the installers')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
