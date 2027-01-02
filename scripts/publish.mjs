#!/usr/bin/env node
// Publish the desktop app: build → stage artifacts under the office's /download →
// re-pin the launcher's sha256 → sync versions → write SHA256SUMS.
//
// WHY THIS EXISTS: the release version and the AppImage sha256 are referenced in
// several places (the launcher pins the sha; the launcher and the connect card
// build download URLs from the version). Those were hand-maintained and the
// artifacts were hand-copied with a rename, so any `npm run dist` silently drifted
// them — the launcher would then 404 or reject its own build. This regenerates all
// of it from one fresh build, so the pins can never lag the artifact.
//
// Usage:
//   node scripts/publish.mjs              # build Linux + Windows, then stage + re-pin
//   node scripts/publish.mjs --skip-build # stage + re-pin from the existing dist/
//   node scripts/publish.mjs --skip-win   # Linux-only build (explicit; see WINDOWS note)
//   node scripts/publish.mjs --distribute # also push to PROD + the autoaidev mirror
//   node scripts/publish.mjs --mac-artifacts [dir]
//       # no Linux/Windows build: stage dmg, *-mac.zip, and latest-mac.yml from
//       # dir (the downloaded macOS CI artifacts; default dist/). Does not re-pin
//       # the AppImage launcher.
//   AUTODEV_DOWNLOAD_DIR=/path node scripts/publish.mjs   # override download dir
//   AUTODEV_DIST_DIR=/path     # override dist/ (tests, or a directory of CI artifacts)
//
// WINDOWS: `npm run dist` builds Linux only (electron-builder defaults to the host
// platform). The Windows target is a separate docker/wine cross-build
// (scripts/build-win.sh). This used to be a MANUAL extra step, and forgetting it
// silently shipped Linux-only releases — so the Windows alias drifted versions
// behind (0.3.118 while Linux was 0.3.120). We now build Windows on EVERY release
// by default; a Linux-only release must be opted into explicitly with --skip-win.
// Requires docker + the electronuserland/builder:wine image on the build host.
//
// It does NOT git-commit or `npm publish` — it prints exactly what to run next, so
// a human stays in the loop for the two irreversible steps.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pruneDownloads } from './prune-downloads.mjs';
import { refreshAliases } from './download-aliases.mjs';
import { copyAtomic, isFeedFile } from './feed-files.mjs';
import {
  artifactVersion,
  assertPlatformsAgree,
  feedFileNames,
  platformRelease,
  verifyBeforeUpload,
} from './release-versions.mjs';

// How many past release versions to retain in a /download dir. Older versioned
// AutoDev-* binaries are pruned after staging so the dir can't balloon (it hit
// 18 GB × 47 versions before this existed). latest*.yml + *.vsix are never touched.
const KEEP_RELEASES = 2;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skipBuild = process.argv.includes('--skip-build');
const skipWin = process.argv.includes('--skip-win');
const runDistribute = process.argv.includes('--distribute');
const macArtifacts = process.argv.includes('--mac-artifacts');

const say = (m) => process.stdout.write(`${m}\n`);
const die = (m) => { process.stderr.write(`\npublish: ${m}\n`); process.exit(1); };

const appPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = appPkg.version;

// Canonical names the launcher (npm/bin/autodev-app.js) and the connect card
// (pixel-office AgentConnectCommands.vue) both construct from the version. These
// MUST stay in lockstep with those two — the test suite asserts it.
//
// NAME COHERENCE: electron-builder now BUILDS artifacts with exactly these names
// (see artifactName in electron-builder.yml), so the emitted latest*.yml points
// at the served filenames and auto-update never 404s. Staging is a plain COPY —
// no rename — which keeps the yml's `path:`/`url:` valid against the served files.
const CANON = {
  appimage: `AutoDev-${VERSION}-x86_64.AppImage`,
  deb: `AutoDev-${VERSION}-amd64.deb`,
  winSetup: `AutoDev-${VERSION}-setup.exe`,
  winPortable: `AutoDev-${VERSION}-portable.exe`,
};

const downloadDir = process.env.AUTODEV_DOWNLOAD_DIR
  || path.resolve(ROOT, '..', 'pixel-office', 'public', 'download');
// `--mac-artifacts <dir>` names the downloaded CI artifacts. Without a dir it
// reads AUTODEV_DIST_DIR or dist/.
const macDirArg = (() => {
  const i = process.argv.indexOf('--mac-artifacts');
  const next = i >= 0 ? process.argv[i + 1] : undefined;
  return next && !next.startsWith('--') ? next : null;
})();
const distDir = macDirArg
  ? path.resolve(macDirArg)
  : process.env.AUTODEV_DIST_DIR
    ? path.resolve(process.env.AUTODEV_DIST_DIR)
    : path.join(ROOT, 'dist');

if (macArtifacts && runDistribute) {
  die('--mac-artifacts only stages mac files; it cannot --distribute (that path needs the Linux AppImage)');
}

// --distribute needs two machine-specific directories. Check them before the
// build, not after it (scripts/distribute.mjs reads env, then CREDENTIALS.md).
if (runDistribute) {
  const { missingReleaseSettings } = await import('./distribute.mjs');
  const missing = missingReleaseSettings();
  if (missing.length) die(`--distribute is missing release settings: ${missing.join('; ')}`);
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// Find exactly one dist artifact by extension — electron-builder's own names
// (AutoDev-<v>.AppImage, autodev-app_<v>_amd64.deb) differ from the canonical
// download names, so match on suffix rather than hard-coding either spelling.
function findDist(suffix) {
  if (!fs.existsSync(distDir)) die(`no dist/ — run a build first (omit --skip-build)`);
  const hits = fs.readdirSync(distDir).filter((f) => f.endsWith(suffix));
  if (hits.length === 0) die(`no ${suffix} in dist/ — did the build produce one?`);
  if (hits.length > 1) die(`ambiguous ${suffix} in dist/: ${hits.join(', ')} — clean dist/ and rebuild`);
  return path.join(distDir, hits[0]);
}

// A built artifact that already carries AutoDev-<version>- keeps THAT name.
// Only a legacy file with no version in its name (stub.AppImage, an old
// electron-builder spelling) is staged under the package.json canonical name.
// Mac dmg/zip names never take this fallback — they come from the mac build.
function publishedName(srcBase, canonName) {
  return artifactVersion(srcBase) ? srcBase : canonName;
}

// ── 1. Build ────────────────────────────────────────────────────────────────
if (macArtifacts) {
  say('• --mac-artifacts: staging mac dmg, zip, and latest-mac.yml from dist/ (no Linux/Windows build)');
} else if (skipBuild) {
  say('• skipping build (--skip-build); staging the existing dist/');
} else {
  say('• building Linux (npm run dist)…');
  execFileSync('npm', ['run', 'dist'], { cwd: ROOT, stdio: 'inherit' });
  // ALWAYS build Windows too (unless explicitly opted out). npm run dist above
  // already produced out/, so build-win.sh just runs electron-builder --win in
  // the docker/wine image against it — no redundant rebuild. A failure here
  // ABORTS the release rather than silently shipping Linux-only (the exact drift
  // this guards against); use --skip-win to make a Linux-only release deliberate.
  if (skipWin) {
    say('• --skip-win: SKIPPING the Windows build — this will be a Linux-only release');
  } else {
    say('• building Windows (scripts/build-win.sh — docker/wine cross-build)…');
    execFileSync('bash', ['scripts/build-win.sh'], { cwd: ROOT, stdio: 'inherit' });
  }
}

// ── 2. Versions, then stage (built name == served name) ───────────────────────
// Each platform's file names come from that platform's own artifacts and feed.
// Linux's version is not copied onto mac dmg/zip names or into latest-mac.yml.
// Platforms staged together must be one version. The git tag is checked before
// any upload (--distribute), not against itself and not after the upload.
if (!fs.existsSync(distDir)) die('no dist/ — run a build first (omit --skip-build)');
const distEntries = fs.readdirSync(distDir);
const readDistFeed = (name) => (
  distEntries.includes(name) ? fs.readFileSync(path.join(distDir, name), 'utf8') : ''
);
let macRelease = { platform: 'mac', version: null, fileNames: [] };
let linuxRelease = { platform: 'linux', version: null, fileNames: [] };
let winRelease = { platform: 'win', version: null, fileNames: [] };
try {
  // --mac-artifacts publishes only the mac build. A dist/ that also holds a
  // Linux or Windows feed must not be read as a second platform, and must not
  // lend its version to the mac file names.
  macRelease = platformRelease({ platform: 'mac', dirEntries: distEntries, feedText: readDistFeed('latest-mac.yml') });
  if (!macArtifacts) {
    linuxRelease = platformRelease({ platform: 'linux', dirEntries: distEntries, feedText: readDistFeed('latest-linux.yml') });
    winRelease = platformRelease({ platform: 'win', dirEntries: distEntries, feedText: readDistFeed('latest.yml') });
  }
} catch (err) {
  die(err.message);
}
if (!macArtifacts) {
  const publishing = [{ platform: 'linux', version: linuxRelease.version || VERSION }];
  if (winRelease.version) publishing.push({ platform: 'win', version: winRelease.version });
  if (macRelease.version) publishing.push({ platform: 'mac', version: macRelease.version });
  try {
    assertPlatformsAgree(publishing);
  } catch (err) {
    die(err.message);
  }
}
if (runDistribute) {
  try {
    verifyBeforeUpload({
      fs,
      child_process: { execFileSync },
      root: ROOT,
      dir: distDir,
      packageVersion: VERSION,
    });
  } catch (err) {
    die(err.message);
  }
}

// Every copy is temp + rename (a client mid-download never reads a half-written
// file), and the latest*.yml feeds go LAST, after every file they point at.
fs.mkdirSync(downloadDir, { recursive: true });

let appimageSha = null;
let debSha = null;
let appimageName = null;
let debName = null;
if (!macArtifacts) {
  const appimageSrc = findDist('.AppImage');
  const debSrc = findDist('.deb');
  appimageName = publishedName(path.basename(appimageSrc), CANON.appimage);
  debName = publishedName(path.basename(debSrc), CANON.deb);
  const appimageDst = path.join(downloadDir, appimageName);
  const debDst = path.join(downloadDir, debName);
  copyAtomic(appimageSrc, appimageDst);
  copyAtomic(debSrc, debDst);
  say(`• staged ${path.basename(appimageSrc)} → ${appimageName}`);
  say(`• staged ${path.basename(debSrc)} → ${debName}`);
  appimageSha = sha256(appimageDst);
  debSha = sha256(debDst);
}

// Windows artifacts only exist if a `dist:win` build has run into the same dist/.
// Copy what's there; log what's missing (a Linux-only publish is still valid).
const dist = distDir;
function copyIfExists(fileName, label) {
  const src = path.join(dist, fileName);
  if (!fs.existsSync(src)) { say(`• (skip) no ${label} in dist/ (${fileName})`); return null; }
  const dst = path.join(downloadDir, fileName);
  copyAtomic(src, dst);
  say(`• staged ${fileName}`);
  return dst;
}
const winSetupName = winRelease.fileNames.find((name) => name.endsWith('-setup.exe')) || CANON.winSetup;
const winPortableName = winRelease.fileNames.find((name) => name.endsWith('-portable.exe')) || CANON.winPortable;
const winSetupDst = macArtifacts ? null : copyIfExists(winSetupName, 'Windows setup.exe');
const winPortableDst = macArtifacts ? null : copyIfExists(winPortableName, 'Windows portable.exe');

// Copy every blockmap (so electron-updater can resolve deltas), then the update
// feeds. These sit NEXT TO the artifacts they reference; their `path:`/`url:` are
// the canonical names above (built == served), so no rewriting is needed.
// latest-mac.yml + the mac zips are staged here too so the mac auto-update feed
// is complete without a manual copy step (they used to be hand-staged each release).
// The feeds are copied in a second pass: a yml must never point at a file that is
// not there yet.
const distFiles = distEntries;
const stagedMac = [];
if (macArtifacts) {
  const zips = distFiles.filter((fileName) => fileName.endsWith('-mac.zip'));
  if (zips.length === 0) die('no *-mac.zip in dist/ — build dmg + zip on macOS first (scripts/build-mac.sh)');
  if (!distFiles.includes('latest-mac.yml')) die('no latest-mac.yml in dist/');
  const missing = feedFileNames(fs.readFileSync(path.join(dist, 'latest-mac.yml'), 'utf8'))
    .filter((fileName) => !distFiles.includes(fileName));
  if (missing.length) die(`latest-mac.yml points at files that are not in dist/: ${missing.join(', ')}`);
}
for (const f of distFiles) {
  // Names come from the mac build's own artifacts/feed (macRelease), never from
  // the Linux package version. A mac file at a different version is not staged.
  const macBin = (f.endsWith('-mac.zip') || f.endsWith('-mac.dmg')) && macRelease.fileNames.includes(f);
  const macBlock = f.endsWith('.blockmap') && f.includes('-mac.') && macRelease.fileNames.includes(f);
  // Linux/Windows publish still ships every blockmap. --mac-artifacts ships only
  // mac binaries and the blockmaps that belong to them, so a dist/ that also
  // holds latest.yml cannot drag Linux installers into a mac-only stage.
  if (macArtifacts ? !(macBin || macBlock) : !(f.endsWith('.blockmap') || macBin)) continue;
  copyAtomic(path.join(dist, f), path.join(downloadDir, f));
  say(`• staged ${f}`);
  if (macBin) stagedMac.push(f);
}
// `name` is only the filter callback's parameter. The loop body must use `f`.
// Reading `name` here threw ReferenceError on --mac-artifacts whenever dist/
// contained a latest*.yml (the callback binding does not escape the filter).
for (const f of distFiles.filter((name) => isFeedFile(name))) {
  if (macArtifacts && f !== 'latest-mac.yml') continue;
  copyAtomic(path.join(dist, f), path.join(downloadDir, f));
  say(`• staged ${f} (feed, last)`);
}

// Prune old versioned binaries so the download dir keeps only the newest N
// releases (current + one prior for rollback). Runs AFTER all current-version
// files are staged, so it never removes what we just wrote.
pruneDownloads(downloadDir, KEEP_RELEASES, say, { preserveMacZips: true });
// Repoint the stable AutoAIDev-desktop-latest.* aliases in THIS (dev) dir too —
// without them the dev office's SPA fallback answers the download buttons with
// its index.html. PROD + the mirror get theirs in distribute.mjs.
refreshAliases(downloadDir, say);

// ── 3. Re-pin the launcher's sha256 (it fetches + verifies the AppImage) ──────
// --mac-artifacts has no AppImage, so it must not touch the launcher pin.
if (!macArtifacts) {
  const launcherPath = path.join(ROOT, 'npm', 'bin', 'autodev-app.js');
  let launcher = fs.readFileSync(launcherPath, 'utf8');
  const pinRe = /const SHA256 = '([a-f0-9]{64})';/;
  const curPin = pinRe.exec(launcher)?.[1];
  if (!curPin) die(`could not find the SHA256 pin in ${launcherPath}`);
  if (curPin === appimageSha) {
    say(`• launcher pin already current (${appimageSha.slice(0, 12)}…)`);
  } else {
    launcher = launcher.replace(pinRe, `const SHA256 = '${appimageSha}';`);
    fs.writeFileSync(launcherPath, launcher);
    say(`• re-pinned launcher sha256 ${curPin.slice(0, 12)}… → ${appimageSha.slice(0, 12)}…`);
  }
}

// ── 4. Keep the launcher package version in lockstep with the app ─────────────
if (!macArtifacts) {
  const npmPkgPath = path.join(ROOT, 'npm', 'package.json');
  const npmPkg = JSON.parse(fs.readFileSync(npmPkgPath, 'utf8'));
  if (npmPkg.version !== VERSION) {
    const was = npmPkg.version;
    npmPkg.version = VERSION;
    fs.writeFileSync(npmPkgPath, JSON.stringify(npmPkg, null, 2) + '\n');
    say(`• synced npm/package.json version ${was} → ${VERSION}`);
  }
}

// ── 5. SHA256SUMS (every staged artifact) ─────────────────────────────────────
// Hash only files still on disk. pruneDownloads may drop an older mac dmg
// (unless preserveMacZips kept it); hashing a removed path threw ENOENT and
// left the download dir without SHA256SUMS.
const sumEntries = [];
const addSum = (fileName) => {
  const filePath = path.join(downloadDir, fileName);
  if (!fs.existsSync(filePath)) {
    say(`• (skip) ${fileName} is not in the download dir (pruned) — not listing it in SHA256SUMS`);
    return;
  }
  sumEntries.push(`${sha256(filePath)}  ${fileName}`);
};
if (!macArtifacts) {
  addSum(appimageName);
  addSum(debName);
  if (winSetupDst) addSum(winSetupName);
  if (winPortableDst) addSum(winPortableName);
}
for (const fileName of stagedMac) addSum(fileName);
// Merge so a Linux publish does not erase mac lines from --mac-artifacts, and
// a mac-only stage does not erase Linux and Windows lines.
const sumsPath = path.join(downloadDir, 'SHA256SUMS');
const drop = new Set(sumEntries.map((line) => line.slice(64).trim()));
const kept = fs.existsSync(sumsPath)
  ? fs.readFileSync(sumsPath, 'utf8').split('\n').filter((line) => {
    if (!line.trim()) return false;
    return !drop.has(line.slice(64).trim());
  })
  : [];
fs.writeFileSync(sumsPath, [...kept, ...sumEntries].join('\n') + '\n');
say('• wrote SHA256SUMS');

// ── 6. Warn if the connect card's version lags (it lives in the other repo) ───
const cardPath = path.resolve(ROOT, '..', 'pixel-office', 'resources', 'js', 'components', 'AgentConnectCommands.vue');
if (fs.existsSync(cardPath)) {
  const card = fs.readFileSync(cardPath, 'utf8');
  const cardVer = /const APP_VERSION = '([^']+)'/.exec(card)?.[1];
  if (cardVer && cardVer !== VERSION) {
    say(`\n⚠ connect card APP_VERSION is ${cardVer}, app is ${VERSION}.`);
    say(`  Bump it in ${path.relative(process.cwd(), cardPath)} and rebuild pixel-office assets.`);
  }
}

// ── Done: leave the irreversible steps to a human ─────────────────────────────
say(`\n✓ staged v${VERSION}`);
if (macArtifacts) {
  say(`    mac files  ${stagedMac.join(', ') || '(none)'}`);
  say(`\nNext: unsigned mac builds do not auto-update — install the dmg by hand.`);
  say(`  Auto-update needs a Developer ID-signed build. See README macOS section.`);
} else {
  say(`    AppImage  ${appimageSha}`);
  say(`    deb       ${debSha}`);
  say(`\nNext (review, then run):`);
  say(`  (autodev-app)  npm test && git add npm dist/*.yml && git commit`);
  say(`  (npm publish)  cd npm && npm publish --access public`);
  say(`  (pixel-office) git add public/download && git commit   # if /download is tracked`);
  say(`  (prod + mirror) npm run distribute   (or re-run this with --distribute):`);
  say(`                  rsync v${VERSION} → the prod /download dir + the autoaidev`);
  say(`                  release mirror, refresh the stable download-button aliases`);
  say(`                  (${'~/refresh-latest-aliases.sh'}), prune both to keep-${KEEP_RELEASES}, then verify`);
  say(`                  prod + mirror both serve ${VERSION}. See scripts/distribute.mjs.`);
}

// ── 7. Optionally push the staged build outward (--distribute) ────────────────
if (runDistribute) {
  // The build dir was checked before staging. Check it again in case the
  // process is re-entered, then distribute() checks the download dir
  // (package.json, each feed's own file names, and the git tag) before rsync.
  try {
    verifyBeforeUpload({
      fs,
      child_process: { execFileSync },
      root: ROOT,
      dir: distDir,
      packageVersion: VERSION,
    });
  } catch (err) {
    die(err.message);
  }
  say(`\n• --distribute: pushing v${VERSION} to PROD + the autoaidev mirror…`);
  const { distribute } = await import('./distribute.mjs');
  distribute();
}
