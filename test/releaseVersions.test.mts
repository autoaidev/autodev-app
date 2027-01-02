// Release file names come from each platform's own build, and publish refuses to
// upload until package.json, those artifact versions, and the git tag agree.
// No network and no uploads: fs and child_process are mocks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertPlatformsAgree,
  assertReleaseVersions,
  fileNamesFromFeed,
  platformRelease,
  verifyBeforeUpload,
  verifyFeedRelease,
} from '../scripts/release-versions.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LINUX = '0.3.189'
const MAC = '0.3.170'

function memoryFs(files: Record<string, string>) {
  return {
    existsSync(filePath: string) {
      if (Object.prototype.hasOwnProperty.call(files, path.basename(filePath))) return true
      // The helpers also ask whether the directory itself exists. A path with no
      // extension is that directory, not a missing artifact.
      return path.extname(filePath) === ''
    },
    readdirSync() {
      return Object.keys(files)
    },
    readFileSync(filePath: string) {
      const base = path.basename(filePath)
      if (!Object.prototype.hasOwnProperty.call(files, base)) {
        const err = new Error(`ENOENT ${filePath}`) as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      }
      return files[base]
    },
  }
}

function gitMock(tag: string | null) {
  const calls: string[][] = []
  return {
    calls,
    execFileSync(cmd: string, args: string[]) {
      calls.push([cmd, ...args])
      if (cmd !== 'git') throw new Error(`refusing to run ${cmd}`)
      if (tag == null) {
        const err = new Error('fatal: no names found') as NodeJS.ErrnoException & { status?: number }
        err.status = 128
        throw err
      }
      return `${tag}\n`
    },
  }
}

const macFeed = [
  `version: ${MAC}`,
  'files:',
  `  - url: AutoDev-${MAC}-arm64-mac.zip`,
  `  - url: AutoDev-${MAC}-arm64-mac.dmg`,
  `path: AutoDev-${MAC}-arm64-mac.zip`,
  '',
].join('\n')

const linuxFeed = [
  `version: ${LINUX}`,
  'files:',
  `  - url: AutoDev-${LINUX}-x86_64.AppImage`,
  `path: AutoDev-${LINUX}-x86_64.AppImage`,
  '',
].join('\n')

test('mac dmg/zip names come from the mac feed, not the linux version sitting beside them', () => {
  const borrowed = `AutoDev-${LINUX}-arm64-mac.zip`
  const files: Record<string, string> = {
    'latest-linux.yml': linuxFeed,
    'latest-mac.yml': macFeed,
    [`AutoDev-${LINUX}-x86_64.AppImage`]: 'linux',
    [borrowed]: 'named like the linux build',
    [`AutoDev-${MAC}-arm64-mac.zip`]: 'mac-zip',
    [`AutoDev-${MAC}-arm64-mac.dmg`]: 'mac-dmg',
    [`AutoDev-${MAC}-arm64-mac.zip.blockmap`]: 'block',
  }
  const fsMock = memoryFs(files)
  const entries = fsMock.readdirSync()
  const mac = fileNamesFromFeed({
    platform: 'mac',
    feedText: fsMock.readFileSync(path.join('/download', 'latest-mac.yml')),
    dirEntries: entries,
  })
  assert.equal(mac.version, MAC)
  assert.ok(mac.fileNames.includes(`AutoDev-${MAC}-arm64-mac.zip`))
  assert.ok(mac.fileNames.includes(`AutoDev-${MAC}-arm64-mac.dmg`))
  assert.ok(mac.fileNames.includes(`AutoDev-${MAC}-arm64-mac.zip.blockmap`))
  assert.ok(!mac.fileNames.includes(borrowed))
  assert.ok(!mac.fileNames.some((name) => name.includes(LINUX)))
})

test('a mac feed that lists linux-version file names is rejected', () => {
  assert.throws(() => fileNamesFromFeed({
    platform: 'mac',
    feedText: `version: ${MAC}\npath: AutoDev-${LINUX}-arm64-mac.dmg\n`,
    dirEntries: [`AutoDev-${MAC}-arm64-mac.dmg`, `AutoDev-${LINUX}-arm64-mac.dmg`],
  }), /borrowed from another build/)

  assert.throws(() => platformRelease({
    platform: 'mac',
    dirEntries: [`AutoDev-${MAC}-arm64-mac.zip`, `AutoDev-${MAC}-arm64-mac.dmg`],
    feedText: `version: ${LINUX}\npath: AutoDev-${LINUX}-arm64-mac.zip\n`,
  }), /does not match the built mac artifacts \(0\.3\.170\)/)
})

test('a mac feed with no version line cannot publish mixed file names', () => {
  const git = gitMock(`v${LINUX}`)
  assert.throws(() => verifyFeedRelease({
    fs: memoryFs({
      'latest-linux.yml': linuxFeed,
      'latest-mac.yml': [
        `path: AutoDev-${LINUX}-arm64-mac.zip`,
        `  - url: AutoDev-${MAC}-arm64-mac.dmg`,
        '',
      ].join('\n'),
      [`AutoDev-${LINUX}-x86_64.AppImage`]: 'linux',
      [`AutoDev-${LINUX}-arm64-mac.zip`]: 'zip',
      [`AutoDev-${MAC}-arm64-mac.dmg`]: 'dmg',
    }),
    child_process: git,
    root: '/src',
    dir: '/download',
    packageVersion: LINUX,
  }), /borrowed from another build/)
  assert.deepEqual(git.calls, [])

  assert.throws(() => fileNamesFromFeed({
    platform: 'mac',
    feedText: `version: v${MAC}\npath: AutoDev-${LINUX}-arm64-mac.zip # staged from linux\n`,
    dirEntries: [`AutoDev-${LINUX}-arm64-mac.zip`],
  }), /borrowed from another build/)

  assert.throws(() => fileNamesFromFeed({
    platform: 'mac',
    feedText: `version: 1.2.3\npath: https://downloads.example.com/files/AutoDev-9.9.9-arm64-mac.zip\n  - url: AutoDev-1.2.3-arm64-mac.zip\n`,
    dirEntries: ['AutoDev-1.2.3-arm64-mac.zip'],
  }), /borrowed from another build/)
})

test('platforms being published must be the same version', () => {
  assert.throws(() => assertPlatformsAgree([
    { platform: 'linux', version: LINUX },
    { platform: 'mac', version: MAC },
  ]), /platform versions differ: linux 0\.3\.189, mac 0\.3\.170/)

  assert.doesNotThrow(() => assertPlatformsAgree([
    { platform: 'linux', version: MAC },
    { platform: 'win', version: MAC },
    { platform: 'mac', version: MAC },
  ]))
})

test('version check accepts package.json, artifact versions, and a v-prefixed git tag', () => {
  assert.doesNotThrow(() => assertReleaseVersions({
    packageVersion: '1.2.3',
    artifactVersions: ['1.2.3', '1.2.3'],
    gitTag: 'v1.2.3',
  }))
  assert.throws(() => assertReleaseVersions({
    packageVersion: '1.2.3',
    artifactVersions: ['1.2.3'],
    gitTag: 'v9.9.9',
  }), /git tag v9\.9\.9 does not match package\.json 1\.2\.3/)
  assert.throws(() => assertReleaseVersions({
    packageVersion: '1.2.3',
    artifactVersions: ['9.9.9'],
    gitTag: 'v1.2.3',
  }), /built artifact version 9\.9\.9 does not match package\.json 1\.2\.3/)
  assert.throws(() => assertReleaseVersions({
    packageVersion: '1.2.3',
    artifactVersions: ['1.2.3'],
    gitTag: '',
  }), /no git tag pointing at HEAD/)
})

test('verifyBeforeUpload reads the build via fs and the tag via child_process, and does not upload', () => {
  const git = gitMock('v1.2.3')
  const fsMock = memoryFs({
    'latest-linux.yml': 'version: 1.2.3\npath: AutoDev-1.2.3-x86_64.AppImage\n',
    'latest-mac.yml': 'version: 1.2.3\npath: AutoDev-1.2.3-arm64-mac.zip\n',
    'AutoDev-1.2.3-x86_64.AppImage': 'linux',
    'AutoDev-1.2.3-arm64-mac.zip': 'mac',
    'AutoDev-1.2.3-arm64-mac.dmg': 'dmg',
  })
  const releases = verifyBeforeUpload({
    fs: fsMock,
    child_process: git,
    root: '/src',
    dir: '/dist',
    packageVersion: '1.2.3',
  })
  assert.deepEqual(releases.map((release: { platform: string }) => release.platform), ['linux', 'mac'])
  assert.deepEqual(git.calls[0], ['git', 'describe', '--tags', '--exact-match', 'HEAD'])
  assert.ok(releases.find((release: { platform: string, fileNames: string[] }) => release.platform === 'mac')
    .fileNames.includes('AutoDev-1.2.3-arm64-mac.dmg'))
})

test('verifyBeforeUpload fails before upload when the tag, package, or mac feed disagree', () => {
  const git = gitMock('v1.2.3')
  const fsMock = memoryFs({
    'latest-linux.yml': linuxFeed,
    'latest-mac.yml': macFeed,
    [`AutoDev-${LINUX}-x86_64.AppImage`]: 'linux',
    [`AutoDev-${MAC}-arm64-mac.zip`]: 'mac',
  })
  assert.throws(() => verifyBeforeUpload({
    fs: fsMock,
    child_process: git,
    root: '/src',
    dir: '/dist',
    packageVersion: LINUX,
  }), /platform versions differ: linux 0\.3\.189, mac 0\.3\.170/)
  assert.deepEqual(git.calls, [], 'disagreement is raised before any command, including upload')

  const tagOnly = gitMock('v9.9.9')
  const same = memoryFs({
    'latest-linux.yml': 'version: 1.2.3\npath: AutoDev-1.2.3-x86_64.AppImage\n',
    'AutoDev-1.2.3-x86_64.AppImage': 'linux',
  })
  assert.throws(() => verifyBeforeUpload({
    fs: same,
    child_process: tagOnly,
    root: '/src',
    dir: '/dist',
    packageVersion: '1.2.3',
  }), /version check failed: git tag v9\.9\.9 does not match package\.json 1\.2\.3/)
  assert.equal(tagOnly.calls.length, 1)
  assert.ok(!tagOnly.calls.some((call) => call[0] !== 'git'))
})

test('verifyFeedRelease takes mac names from latest-mac.yml and refuses a mismatched upload', () => {
  const git = gitMock(`v${MAC}`)
  const fsMock = memoryFs({
    'latest-mac.yml': macFeed,
    'latest-linux.yml': [
      `version: ${MAC}`,
      `path: AutoDev-${MAC}-x86_64.AppImage`,
      '',
    ].join('\n'),
    [`AutoDev-${MAC}-x86_64.AppImage`]: 'linux',
    [`AutoDev-${MAC}-arm64-mac.zip`]: 'zip',
    [`AutoDev-${MAC}-arm64-mac.dmg`]: 'dmg',
    [`AutoDev-${LINUX}-arm64-mac.zip`]: 'borrowed',
    [`AutoDev-${LINUX}-x86_64.AppImage`]: 'older-linux',
  })
  const plan = verifyFeedRelease({
    fs: fsMock,
    child_process: git,
    root: '/src',
    dir: '/download',
    packageVersion: MAC,
  })
  const mac = plan.releases.find((release: { platform: string }) => release.platform === 'mac')
  assert.equal(mac.version, MAC)
  assert.ok(mac.fileNames.includes(`AutoDev-${MAC}-arm64-mac.dmg`))
  assert.ok(!mac.fileNames.some((name: string) => name.includes(LINUX)))

  assert.throws(() => verifyFeedRelease({
    fs: memoryFs({
      'latest-linux.yml': linuxFeed,
      'latest-mac.yml': macFeed,
      [`AutoDev-${LINUX}-x86_64.AppImage`]: 'linux',
      [`AutoDev-${MAC}-arm64-mac.zip`]: 'mac',
    }),
    child_process: gitMock(`v${LINUX}`),
    root: '/src',
    dir: '/download',
    packageVersion: LINUX,
  }), /platform versions differ/)
})

test('publish --skip-build refuses a dist whose mac version is not the linux version', () => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-dist-'))
  const download = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-dl-'))
  const launcher = path.join(ROOT, 'npm', 'bin', 'autodev-app.js')
  const npmPkg = path.join(ROOT, 'npm', 'package.json')
  const launcherBefore = fs.readFileSync(launcher)
  const npmBefore = fs.readFileSync(npmPkg)
  try {
    fs.writeFileSync(path.join(dist, `AutoDev-${LINUX}-x86_64.AppImage`), 'linux')
    fs.writeFileSync(path.join(dist, `AutoDev-${LINUX}-amd64.deb`), 'deb')
    fs.writeFileSync(path.join(dist, `AutoDev-${MAC}-arm64-mac.zip`), 'zip')
    fs.writeFileSync(path.join(dist, `AutoDev-${MAC}-arm64-mac.dmg`), 'dmg')
    fs.writeFileSync(path.join(dist, 'latest-mac.yml'), macFeed)
    fs.writeFileSync(path.join(dist, 'latest-linux.yml'), linuxFeed)
    const result = spawnSync(process.execPath, ['scripts/publish.mjs', '--skip-build'], {
      cwd: ROOT,
      env: { ...process.env, AUTODEV_DIST_DIR: dist, AUTODEV_DOWNLOAD_DIR: download },
      encoding: 'utf8',
    })
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stderr, /platform versions differ: linux 0\.3\.189, mac 0\.3\.170/)
    assert.equal(fs.existsSync(path.join(download, `AutoDev-${LINUX}-arm64-mac.zip`)), false)
    assert.equal(fs.existsSync(path.join(download, `AutoDev-${LINUX}-arm64-mac.dmg`)), false)
    assert.equal(fs.existsSync(path.join(download, `AutoDev-${MAC}-arm64-mac.dmg`)), false)
    assert.equal(fs.readFileSync(launcher).equals(launcherBefore), true)
    assert.equal(fs.readFileSync(npmPkg).equals(npmBefore), true)
  } finally {
    fs.writeFileSync(launcher, launcherBefore)
    fs.writeFileSync(npmPkg, npmBefore)
    fs.rmSync(dist, { recursive: true, force: true })
    fs.rmSync(download, { recursive: true, force: true })
  }
})

test('write-mac-feed rewrites a feed that does not list the zips or names another version', () => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-feed-'))
  const zip = `AutoDev-${LINUX}-arm64-mac.zip`
  try {
    fs.writeFileSync(path.join(dist, zip), 'zip-bytes')
    fs.writeFileSync(path.join(dist, 'latest-mac.yml'), [
      'version: 9.9.9',
      'files:',
      `  - url: ${zip}.blockmap`,
      `path: ${zip}.blockmap`,
      '',
    ].join('\n'))
    const result = spawnSync(process.execPath, ['scripts/write-mac-feed.mjs', dist], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    const yml = fs.readFileSync(path.join(dist, 'latest-mac.yml'), 'utf8')
    assert.match(yml, new RegExp(`^version: ${LINUX}`, 'm'))
    assert.match(yml, new RegExp(`url: ${zip.replace(/[.]/g, '\\.')}`))
    assert.doesNotMatch(yml, /9\.9\.9/)
    assert.doesNotMatch(yml, /\.blockmap/)

    fs.writeFileSync(path.join(dist, 'latest-mac.yml'), [
      'version: 9.9.9',
      'files:',
      `  - url: ${zip}`,
      `path: ${zip}`,
      '# keep-me',
      '',
    ].join('\n'))
    const wrongVersion = spawnSync(process.execPath, ['scripts/write-mac-feed.mjs', dist], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    assert.equal(wrongVersion.status, 0, `${wrongVersion.stdout}\n${wrongVersion.stderr}`)
    const rewritten = fs.readFileSync(path.join(dist, 'latest-mac.yml'), 'utf8')
    assert.match(rewritten, new RegExp(`^version: ${LINUX}`, 'm'))
    assert.doesNotMatch(rewritten, /9\.9\.9/)
    assert.doesNotMatch(rewritten, /keep-me/)
  } finally {
    fs.rmSync(dist, { recursive: true, force: true })
  }
})

test('the version check runs before upload, and the README deb link uses the public download page', () => {
  const publish = fs.readFileSync(path.join(ROOT, 'scripts', 'publish.mjs'), 'utf8')
  // distribute.mjs is imported once early for missingReleaseSettings, then again
  // to upload. The version check must sit before that second, uploading import.
  const uploadAt = publish.lastIndexOf("await import('./distribute.mjs')")
  const checkAt = publish.lastIndexOf('verifyBeforeUpload')
  assert.ok(checkAt > 0 && uploadAt > checkAt, 'publish checks versions before distribute()')
  const stagingAt = publish.indexOf('fs.mkdirSync(downloadDir')
  const firstCheck = publish.indexOf('verifyBeforeUpload')
  assert.ok(firstCheck > 0 && firstCheck < stagingAt, 'a failing check does not stage files')

  const distribute = fs.readFileSync(path.join(ROOT, 'scripts', 'distribute.mjs'), 'utf8')
  const body = distribute.slice(distribute.indexOf('export function distribute'))
  assert.ok(body.indexOf('verifyFeedRelease') < body.indexOf('distributeProd'), 'distribute checks versions before rsync')
  assert.equal((distribute.match(/\.\.\.files,/g) || []).length, 0)

  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
  assert.doesNotMatch(readme, /pixeloffice\.org\/download\/AutoDev-0\.1\.0/)
  assert.match(readme, /https:\/\/autoaidev\.com\/releases\/AutoAIDev-desktop-latest\.deb/)
})
