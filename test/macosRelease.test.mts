// macOS release: --mac-artifacts must survive a dist/ that already contains
// latest*.yml, and the signed CI path must not export CSC_IDENTITY_AUTO_DISCOVERY=false.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SECRET_KEYS = [
  'CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID', 'CSC_IDENTITY_AUTO_DISCOVERY',
]

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function rm(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true })
}

function signingEnv(extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of SECRET_KEYS) delete env[key]
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

function runSigning(extra: Record<string, string | undefined>) {
  return spawnSync(process.execPath, ['scripts/mac-signing-env.mjs', '--shell'], {
    cwd: ROOT,
    env: signingEnv(extra),
    encoding: 'utf8',
  })
}

test('signed CI unsets CSC_IDENTITY_AUTO_DISCOVERY so electron-builder honours CSC_LINK', () => {
  const signed = runSigning({ CSC_LINK: 'Y2VydA==', CSC_KEY_PASSWORD: 'secret', CSC_IDENTITY_AUTO_DISCOVERY: 'false' })
  assert.equal(signed.status, 0, signed.stderr)
  assert.match(signed.stdout, /export MAC_SIGN_STATUS=signed/)
  assert.match(signed.stdout, /unset CSC_IDENTITY_AUTO_DISCOVERY/)
  assert.doesNotMatch(signed.stdout, /unset CSC_LINK/)
  assert.doesNotMatch(signed.stdout, /export CSC_IDENTITY_AUTO_DISCOVERY=false/)
  assert.doesNotMatch(signed.stdout, /Y2VydA==/, 'secret values are not reprinted')

  const notarized = runSigning({
    CSC_LINK: 'Y2VydA==',
    CSC_KEY_PASSWORD: 'secret',
    APPLE_ID: 'dev@example.com',
    APPLE_APP_SPECIFIC_PASSWORD: 'app-secret',
    APPLE_TEAM_ID: 'TEAMID',
  })
  assert.equal(notarized.status, 0, notarized.stderr)
  assert.match(notarized.stdout, /export MAC_NOTARIZE_STATUS=notarized/)
  assert.match(notarized.stdout, /unset CSC_IDENTITY_AUTO_DISCOVERY/)
})

test('unsigned CI sets CSC_IDENTITY_AUTO_DISCOVERY=false and refuses a partial secret set', () => {
  const unsigned = runSigning({})
  assert.equal(unsigned.status, 0, unsigned.stderr)
  assert.match(unsigned.stdout, /export MAC_SIGN_STATUS=unsigned/)
  assert.match(unsigned.stdout, /export MAC_NOTARIZE_STATUS=skipped/)
  assert.match(unsigned.stdout, /export CSC_IDENTITY_AUTO_DISCOVERY=false/)
  assert.match(unsigned.stdout, /unset CSC_LINK/)
  assert.match(unsigned.stdout, /unset CSC_KEY_PASSWORD/)

  const half = runSigning({ CSC_LINK: 'Y2VydA==' })
  assert.equal(half.status, 1)
  assert.match(half.stderr, /CSC_LINK and CSC_KEY_PASSWORD/)

  const halfApple = runSigning({ APPLE_ID: 'dev@example.com', APPLE_TEAM_ID: 'TEAMID' })
  assert.equal(halfApple.status, 1)
  assert.match(halfApple.stderr, /must all be set/)

  const appleWithoutCert = runSigning({
    APPLE_ID: 'dev@example.com',
    APPLE_APP_SPECIFIC_PASSWORD: 'app-secret',
    APPLE_TEAM_ID: 'TEAMID',
  })
  assert.equal(appleWithoutCert.status, 1)
  assert.match(appleWithoutCert.stderr, /requires a signed app/)
})

test('build-mac.sh clears a stale CSC_IDENTITY_AUTO_DISCOVERY=false when CSC_LINK is set', () => {
  const signed = spawnSync('bash', ['scripts/build-mac.sh'], {
    cwd: ROOT,
    env: signingEnv({ CSC_LINK: 'Y2VydA==', CSC_KEY_PASSWORD: 'secret', CSC_IDENTITY_AUTO_DISCOVERY: 'false' }),
    encoding: 'utf8',
  })
  assert.notEqual(signed.status, 0)
  assert.match(`${signed.stdout}\n${signed.stderr}`, /must run on macOS/)
  assert.doesNotMatch(`${signed.stdout}\n${signed.stderr}`, /ignore CSC_LINK/)

  const unsigned = spawnSync('bash', ['scripts/build-mac.sh'], {
    cwd: ROOT,
    env: signingEnv({}),
    encoding: 'utf8',
  })
  assert.notEqual(unsigned.status, 0)
  assert.match(unsigned.stdout, /UNSIGNED/)
  assert.match(unsigned.stdout, /CSC_IDENTITY_AUTO_DISCOVERY=false/)
  assert.match(`${unsigned.stdout}\n${unsigned.stderr}`, /must run on macOS/)
})

function writeMacDist(dir: string, opts: { zip?: boolean, ymlPointsAt?: string } = {}): void {
  fs.mkdirSync(dir, { recursive: true })
  const zip = opts.ymlPointsAt ?? 'AutoDev-9.9.9-arm64-mac.zip'
  if (opts.zip !== false) {
    fs.writeFileSync(path.join(dir, 'AutoDev-9.9.9-arm64-mac.zip'), 'arm-zip')
    fs.writeFileSync(path.join(dir, 'AutoDev-9.9.9-x64-mac.zip'), 'x64-zip')
    fs.writeFileSync(path.join(dir, 'AutoDev-9.9.9-arm64-mac.dmg'), 'arm-dmg')
    fs.writeFileSync(path.join(dir, 'AutoDev-9.9.9-arm64-mac.zip.blockmap'), 'block')
  }
  fs.writeFileSync(path.join(dir, 'AutoDev-9.9.9-setup.exe.blockmap'), 'win-block')
  fs.writeFileSync(path.join(dir, 'latest.yml'), 'version: 0.0.1\n')
  fs.writeFileSync(path.join(dir, 'latest-linux.yml'), 'version: 0.0.1\n')
  fs.writeFileSync(path.join(dir, 'latest-mac.yml'), [
    'version: 9.9.9',
    'files:',
    `  - url: ${zip}`,
    '    sha512: abc',
    '    size: 7',
    '  - url: AutoDev-9.9.9-x64-mac.zip',
    '    sha512: def',
    '    size: 7',
    `path: ${zip}`,
    'sha512: abc',
    '',
  ].join('\n'))
}

test('--mac-artifacts stages zip, dmg, and latest-mac.yml when dist/ also has other feeds', () => {
  const dist = tempDir('mac-dist-')
  const download = tempDir('mac-dl-')
  const launcher = path.join(ROOT, 'npm', 'bin', 'autodev-app.js')
  const launcherBefore = fs.readFileSync(launcher)
  const npmPkg = path.join(ROOT, 'npm', 'package.json')
  const npmBefore = fs.readFileSync(npmPkg)
  try {
    writeMacDist(dist)
    const oldZip = crypto.createHash('sha256').update('stale').digest('hex')
    const appimage = crypto.createHash('sha256').update('linux').digest('hex')
    fs.writeFileSync(path.join(download, 'SHA256SUMS'), `${appimage}  AutoDev-9.9.9-x86_64.AppImage\n${oldZip}  AutoDev-9.9.9-arm64-mac.zip\n`)
    const result = spawnSync(process.execPath, ['scripts/publish.mjs', '--mac-artifacts'], {
      cwd: ROOT,
      env: { ...process.env, AUTODEV_DIST_DIR: dist, AUTODEV_DOWNLOAD_DIR: download },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /ReferenceError/)
    assert.equal(fs.readFileSync(path.join(download, 'AutoDev-9.9.9-arm64-mac.zip'), 'utf8'), 'arm-zip')
    assert.equal(fs.readFileSync(path.join(download, 'AutoDev-9.9.9-x64-mac.zip'), 'utf8'), 'x64-zip')
    assert.equal(fs.readFileSync(path.join(download, 'AutoDev-9.9.9-arm64-mac.dmg'), 'utf8'), 'arm-dmg')
    assert.equal(fs.readFileSync(path.join(download, 'latest-mac.yml'), 'utf8').includes('AutoDev-9.9.9-arm64-mac.zip'), true)
    assert.equal(fs.existsSync(path.join(download, 'latest.yml')), false, 'linux feed is not published by --mac-artifacts')
    assert.equal(fs.existsSync(path.join(download, 'latest-linux.yml')), false)
    assert.equal(fs.existsSync(path.join(download, 'AutoDev-9.9.9-setup.exe.blockmap')), false)
    assert.equal(fs.existsSync(path.join(download, 'AutoDev-9.9.9-arm64-mac.zip.blockmap')), true)
    const sums = fs.readFileSync(path.join(download, 'SHA256SUMS'), 'utf8')
    assert.match(sums, new RegExp(`${appimage}  AutoDev-9\\.9\\.9-x86_64\\.AppImage`))
    const zipSha = crypto.createHash('sha256').update('arm-zip').digest('hex')
    assert.match(sums, new RegExp(`${zipSha}  AutoDev-9\\.9\\.9-arm64-mac\\.zip`))
    assert.doesNotMatch(sums, new RegExp(`${oldZip}  AutoDev-9\\.9\\.9-arm64-mac\\.zip`))
    assert.equal(fs.readFileSync(launcher).equals(launcherBefore), true)
    assert.equal(fs.readFileSync(npmPkg).equals(npmBefore), true)
  } finally {
    rm(dist)
    rm(download)
  }
})

test('a rejected secret set aborts build-mac.sh before the macOS check', () => {
  const result = spawnSync('bash', ['scripts/build-mac.sh'], {
    cwd: ROOT,
    env: signingEnv({ CSC_LINK: 'only-link' }),
    encoding: 'utf8',
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /CSC_LINK and CSC_KEY_PASSWORD/)
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /must run on macOS/)
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /unbound variable/)
})

test('--mac-artifacts keeps an older dmg when newer Linux builds are already published', () => {
  const dist = tempDir('mac-dist-old-')
  const download = tempDir('mac-dl-old-')
  try {
    fs.mkdirSync(dist, { recursive: true })
    fs.writeFileSync(path.join(dist, 'AutoDev-0.3.170-arm64-mac.zip'), 'old-zip')
    fs.writeFileSync(path.join(dist, 'AutoDev-0.3.170-arm64-mac.dmg'), 'old-dmg')
    fs.writeFileSync(path.join(dist, 'latest-mac.yml'), [
      'version: 0.3.170',
      'files:',
      '  - url: AutoDev-0.3.170-arm64-mac.zip',
      '    sha512: abc',
      '    size: 7',
      'path: AutoDev-0.3.170-arm64-mac.zip',
      'sha512: abc',
      '',
    ].join('\n'))
    fs.writeFileSync(path.join(download, 'AutoDev-0.3.180-x86_64.AppImage'), 'new')
    fs.writeFileSync(path.join(download, 'AutoDev-0.3.179-x86_64.AppImage'), 'prev')
    const result = spawnSync(process.execPath, ['scripts/publish.mjs', '--mac-artifacts'], {
      cwd: ROOT,
      env: { ...process.env, AUTODEV_DIST_DIR: dist, AUTODEV_DOWNLOAD_DIR: download },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.equal(fs.readFileSync(path.join(download, 'AutoDev-0.3.170-arm64-mac.dmg'), 'utf8'), 'old-dmg')
    assert.match(fs.readFileSync(path.join(download, 'SHA256SUMS'), 'utf8'), /AutoDev-0\.3\.170-arm64-mac\.dmg/)
  } finally {
    rm(dist)
    rm(download)
  }
})

test('a Linux restage keeps mac checksum lines it did not rebuild', () => {
  const dist = tempDir('linux-dist-')
  const download = tempDir('linux-dl-')
  const launcher = path.join(ROOT, 'npm', 'bin', 'autodev-app.js')
  const npmPkg = path.join(ROOT, 'npm', 'package.json')
  const launcherBefore = fs.readFileSync(launcher)
  const npmBefore = fs.readFileSync(npmPkg)
  try {
    fs.writeFileSync(path.join(dist, 'stub.AppImage'), 'appimage-bytes')
    fs.writeFileSync(path.join(dist, 'stub.deb'), 'deb-bytes')
    const macLine = `${'ab'.repeat(32)}  AutoDev-0.3.170-arm64-mac.zip`
    fs.writeFileSync(path.join(download, 'SHA256SUMS'), `${macLine}\n`)
    const result = spawnSync(process.execPath, ['scripts/publish.mjs', '--skip-build'], {
      cwd: ROOT,
      env: { ...process.env, AUTODEV_DIST_DIR: dist, AUTODEV_DOWNLOAD_DIR: download },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    const sums = fs.readFileSync(path.join(download, 'SHA256SUMS'), 'utf8')
    assert.match(sums, /AutoDev-0\.3\.170-arm64-mac\.zip/)
    const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
    assert.match(sums, new RegExp(`AutoDev-${version.replace(/[.]/g, '\\.')}-x86_64\\.AppImage`))
  } finally {
    fs.writeFileSync(launcher, launcherBefore)
    fs.writeFileSync(npmPkg, npmBefore)
    rm(dist)
    rm(download)
  }
})

test('--mac-artifacts fails cleanly when the feed names a zip that is not in dist/', () => {
  const dist = tempDir('mac-dist-miss-')
  const download = tempDir('mac-dl-miss-')
  try {
    writeMacDist(dist, { ymlPointsAt: 'AutoDev-9.9.9-missing-mac.zip' })
    const result = spawnSync(process.execPath, ['scripts/publish.mjs', '--mac-artifacts'], {
      cwd: ROOT,
      env: { ...process.env, AUTODEV_DIST_DIR: dist, AUTODEV_DOWNLOAD_DIR: download },
      encoding: 'utf8',
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /not in dist/)
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /ReferenceError/)
    assert.equal(fs.existsSync(path.join(download, 'latest-mac.yml')), false)
  } finally {
    rm(dist)
    rm(download)
  }
})

test('--mac-artifacts with only latest*.yml does not throw and does not distribute', () => {
  const dist = tempDir('mac-dist-yml-')
  const download = tempDir('mac-dl-yml-')
  try {
    writeMacDist(dist, { zip: false })
    const result = spawnSync(process.execPath, ['scripts/publish.mjs', '--mac-artifacts'], {
      cwd: ROOT,
      env: { ...process.env, AUTODEV_DIST_DIR: dist, AUTODEV_DOWNLOAD_DIR: download },
      encoding: 'utf8',
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /no \*-mac\.zip/)
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /ReferenceError/)

    const both = spawnSync(process.execPath, ['scripts/publish.mjs', '--mac-artifacts', '--distribute'], {
      cwd: ROOT,
      env: { ...process.env, AUTODEV_DIST_DIR: dist, AUTODEV_DOWNLOAD_DIR: download },
      encoding: 'utf8',
    })
    assert.equal(both.status, 1)
    assert.match(both.stderr, /cannot --distribute/)
  } finally {
    rm(dist)
    rm(download)
  }
})

test('write-mac-feed.mjs creates latest-mac.yml and does not replace a complete one', () => {
  const dist = tempDir('mac-feed-')
  try {
    const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
    fs.writeFileSync(path.join(dist, `AutoDev-${version}-x64-mac.zip`), 'x64-bytes')
    fs.writeFileSync(path.join(dist, `AutoDev-${version}-arm64-mac.zip`), 'arm-bytes')
    const created = spawnSync(process.execPath, ['scripts/write-mac-feed.mjs', dist], { cwd: ROOT, encoding: 'utf8' })
    assert.equal(created.status, 0, created.stderr)
    const yml = fs.readFileSync(path.join(dist, 'latest-mac.yml'), 'utf8')
    assert.match(yml, new RegExp(`^version: ${version.replace(/[.]/g, '\\.')}`, 'm'))
    assert.ok(yml.indexOf('arm64-mac.zip') < yml.indexOf('x64-mac.zip'))
    const armSha = crypto.createHash('sha512').update('arm-bytes').digest('base64')
    assert.ok(yml.includes(`sha512: ${armSha}`), yml)
    fs.writeFileSync(path.join(dist, 'latest-mac.yml'), `${yml}# keep-me\n`)
    const kept = spawnSync(process.execPath, ['scripts/write-mac-feed.mjs', dist], { cwd: ROOT, encoding: 'utf8' })
    assert.equal(kept.status, 0, kept.stderr)
    assert.match(kept.stdout, /kept/)
    assert.match(fs.readFileSync(path.join(dist, 'latest-mac.yml'), 'utf8'), /# keep-me/)
  } finally {
    rm(dist)
  }
})

test('the macOS workflow wires the release contract', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'macos-release.yml'), 'utf8')
  assert.equal(fs.existsSync(path.join(ROOT, 'ci', 'macos-release.yml')), false)
  assert.match(workflow, /runs-on: macos-latest/)
  assert.doesNotMatch(workflow, /runs-on:\s*macos-13/)
  assert.match(workflow, /workflow_dispatch/)
  assert.match(workflow, /tags:[\s\S]*- "v\*"/)
  assert.match(workflow, /npm ci/)
  assert.match(workflow, /npm run bundle:cli/)
  assert.match(workflow, /npm run build/)
  assert.match(workflow, /build-mac\.sh/)
  assert.match(workflow, /CSC_LINK/)
  assert.match(workflow, /CSC_KEY_PASSWORD/)
  assert.match(workflow, /APPLE_ID/)
  assert.match(workflow, /APPLE_APP_SPECIFIC_PASSWORD/)
  assert.match(workflow, /APPLE_TEAM_ID/)
  assert.match(workflow, /upload-artifact/)
  assert.match(workflow, /gh release upload/)
  assert.match(workflow, /latest-mac\.yml/)
  assert.match(workflow, /\.github\/workflows\/macos-release\.yml/)
  const publish = fs.readFileSync(path.join(ROOT, 'scripts', 'publish.mjs'), 'utf8')
  const feedAt = publish.indexOf('isFeedFile(name)')
  const blockAt = publish.indexOf("f.endsWith('.blockmap')")
  assert.ok(blockAt > 0 && feedAt > blockAt)
  const feedLoop = publish.slice(feedAt, publish.indexOf('feed, last'))
  assert.match(feedLoop, /macArtifacts && f !== 'latest-mac.yml'/)
  assert.doesNotMatch(feedLoop, /macArtifacts && name/)
  const distribute = fs.readFileSync(path.join(ROOT, 'scripts', 'distribute.mjs'), 'utf8')
  assert.match(distribute, /\*-mac\.dmg\)/)
  const prune = fs.readFileSync(path.join(ROOT, 'scripts', 'prune-downloads.mjs'), 'utf8')
  assert.match(prune, /-mac\\\.\(zip\(\\\.blockmap\)\?\|dmg\)\$/)
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
  assert.match(readme, /Squirrel\.Mac/)
  assert.match(readme, /Developer ID/)
  assert.match(readme, /installed by hand|Install the \.dmg|must be installed by hand/)
  assert.match(readme, /\.github\/workflows\/macos-release\.yml/)
})

test('--mac-artifacts <dir> stages from that dir and adds the dmg aliases', () => {
  const dist = tempDir('mac-arg-')
  const download = tempDir('mac-arg-dl-')
  const launcher = path.join(ROOT, 'npm', 'bin', 'autodev-app.js')
  const launcherBefore = fs.readFileSync(launcher)
  try {
    writeMacDist(dist)
    const env: NodeJS.ProcessEnv = { ...process.env, AUTODEV_DOWNLOAD_DIR: download }
    delete env.AUTODEV_DIST_DIR
    const result = spawnSync(process.execPath, ['scripts/publish.mjs', '--mac-artifacts', dist], { cwd: ROOT, env, encoding: 'utf8' })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.equal(fs.readFileSync(path.join(download, 'AutoDev-9.9.9-arm64-mac.dmg'), 'utf8'), 'arm-dmg')
    assert.equal(fs.readFileSync(path.join(download, 'AutoAIDev-desktop-latest.dmg'), 'utf8'), 'arm-dmg')
    assert.equal(fs.readFileSync(launcher).equals(launcherBefore), true)
  } finally {
    rm(dist)
    rm(download)
  }
})

test('pruning keeps mac files of the newest mac version only', async () => {
  const { pruneDownloads } = await import('../scripts/prune-downloads.mjs')
  const dir = tempDir('mac-prune-')
  try {
    const names = [
      'AutoDev-0.3.170-arm64-mac.zip', 'AutoDev-0.3.170-arm64-mac.dmg',
      'AutoDev-0.3.172-arm64-mac.zip', 'AutoDev-0.3.172-arm64-mac.zip.blockmap', 'AutoDev-0.3.172-x64-mac.dmg',
      'AutoDev-0.3.172-x86_64.AppImage', 'AutoDev-0.3.175-x86_64.AppImage', 'AutoDev-0.3.176-x86_64.AppImage'
    ]
    for (const name of names) fs.writeFileSync(path.join(dir, name), name)
    pruneDownloads(dir, 2, () => {}, { preserveMacZips: true })
    assert.deepEqual(fs.readdirSync(dir).sort(), [
      'AutoDev-0.3.172-arm64-mac.zip', 'AutoDev-0.3.172-arm64-mac.zip.blockmap', 'AutoDev-0.3.172-x64-mac.dmg',
      'AutoDev-0.3.175-x86_64.AppImage', 'AutoDev-0.3.176-x86_64.AppImage'
    ])
  } finally {
    rm(dir)
  }
})

test('an unsigned or ad-hoc Mac app is not treated as able to update itself', async () => {
  const { importBundled } = await import('./_bundle.mts')
  const mac = await importBundled('src/main/macUpdate.ts')
  const exec = '/Applications/AutoDev.app/Contents/MacOS/AutoDev'
  assert.equal(mac.macBundleOf(exec), '/Applications/AutoDev.app')
  const signed = 'Executable=x\nAuthority=Developer ID Application: Example (ABCDE12345)\nAuthority=Developer ID Certification Authority\n'
  assert.equal(mac.macCanSelfUpdate(exec, () => signed), true)
  assert.equal(mac.macCanSelfUpdate(exec, () => 'Executable=x\nSignature=adhoc\n'), false)
  assert.equal(mac.macCanSelfUpdate(exec, () => { throw new Error('code object is not signed at all') }), false)
  assert.equal(mac.macDmgUrl('https://example.com/download', '1.2.3', 'arm64'), 'https://example.com/download/AutoDev-1.2.3-arm64-mac.dmg')
  assert.equal(mac.macDmgUrl('https://example.com/download', '1.2.3', 'x64'), 'https://example.com/download/AutoDev-1.2.3-x64-mac.dmg')
  assert.equal(mac.macDmgUrl(null, '1.2.3', 'arm64'), null)
})
