// Per-platform release file names and the pre-upload version check.
//
// Mac, Linux, and Windows builds each carry their own version: in the artifact
// file name electron-builder wrote (AutoDev-<version>-…) and in that platform's
// update feed (latest-mac.yml / latest-linux.yml / latest.yml). File names for a
// platform come from THAT build. They are never rebuilt by substituting another
// platform's version (the Linux package version used to be stamped onto mac
// dmg/zip names and into latest-mac.yml).
//
// Before anything is uploaded, package.json, every platform being published, and
// the git tag on HEAD must be the same version. A mismatch throws; callers turn
// that into a non-zero exit before rsync or any other upload.

import path from 'node:path';

const FEED_BY_PLATFORM = {
  linux: 'latest-linux.yml',
  win: 'latest.yml',
  mac: 'latest-mac.yml',
};

export function artifactVersion(fileName) {
  const base = path.basename(String(fileName));
  const match = /^AutoDev-(\d+\.\d+\.\d+)-/.exec(base);
  return match ? match[1] : null;
}

/** `version:` of an electron-builder latest*.yml, or null when it is absent. A leading `v` is accepted (`v1.2.3` is `1.2.3`). */
export function feedVersion(text) {
  const match = /^version:\s*['"]?v?(\d+\.\d+\.\d+)['"]?\s*(?:#.*)?$/m.exec(String(text || ''));
  return match ? match[1] : null;
}

function feedRefs(text) {
  const refs = [];
  for (const line of String(text || '').split('\n')) {
    const match = /^\s*(?:-\s*)?(?:url|path):\s*['"]?([^'"\s#]+)['"]?\s*(?:#.*)?$/.exec(line);
    if (!match) continue;
    const raw = match[1];
    const absolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
    const base = absolute ? path.posix.basename(raw.split('?')[0]) : raw;
    refs.push({ raw, absolute, base });
  }
  return refs;
}

/**
 * Installer file names a latest*.yml feed tells clients to download (`url:` / `path:`).
 * Absolute URLs are not local files, so they are omitted here. Their basenames are
 * still checked by `feedNameVersions`.
 */
export function feedFileNames(text) {
  const names = [];
  for (const ref of feedRefs(text)) {
    if (!ref.absolute) names.push(ref.base);
  }
  return names;
}

/** Versions embedded in every `url:` / `path:`, including absolute URLs. */
function feedNameVersions(text) {
  const versions = new Set();
  for (const ref of feedRefs(text)) {
    const embedded = artifactVersion(ref.base);
    if (embedded) versions.add(embedded);
  }
  return [...versions];
}

/**
 * The feed's `version:` and every version embedded in its file names must be one
 * version. A missing `version:` does not make those names unchecked.
 */
function resolveFeedVersion(platform, feedText) {
  const version = feedVersion(feedText);
  const embedded = feedNameVersions(feedText);
  if (embedded.length > 1) {
    throw new Error(`${platform} feed file names disagree on version: ${embedded.join(', ')} — those names were borrowed from another build`);
  }
  const namedVersion = embedded[0] ?? null;
  if (version && namedVersion && version !== namedVersion) {
    throw new Error(`${platform} feed version ${version} does not match its file names (AutoDev-${namedVersion}-…) — those names were borrowed from another build`);
  }
  const names = feedFileNames(feedText).filter((name) => !name.endsWith('.yml'));
  if (!version && !namedVersion && names.length) {
    throw new Error(`${platform} feed lists files but has no x.y.z version`);
  }
  return version || namedVersion || null;
}

export function isMacArtifact(fileName) {
  const name = path.basename(String(fileName));
  return /-mac\.zip$/.test(name)
    || /-mac\.dmg$/.test(name)
    || /-mac\.zip\.blockmap$/.test(name)
    || /-mac\.dmg\.blockmap$/.test(name);
}

export function isWinArtifact(fileName) {
  const name = path.basename(String(fileName));
  if (isMacArtifact(name)) return false;
  return /-setup\.exe(\.blockmap)?$/.test(name) || /-portable\.exe(\.blockmap)?$/.test(name);
}

export function isLinuxArtifact(fileName) {
  const name = path.basename(String(fileName));
  if (isMacArtifact(name) || isWinArtifact(name)) return false;
  return name.endsWith('.AppImage')
    || name.endsWith('.deb')
    || name.endsWith('.AppImage.blockmap')
    || name.endsWith('.deb.blockmap');
}

function isPlatformArtifact(platform, fileName) {
  if (platform === 'mac') return isMacArtifact(fileName);
  if (platform === 'win') return isWinArtifact(fileName);
  if (platform === 'linux') return isLinuxArtifact(fileName);
  throw new Error(`unknown platform ${platform}`);
}

function pushUnique(list, name) {
  if (name && !list.includes(name)) list.push(name);
}

/**
 * File names for one platform from its own feed.
 * Historical artifacts of a different version in the same directory are ignored.
 * A feed whose `url:`/`path:` use a different version than its `version:` line throws
 * instead of publishing those borrowed names.
 */
export function fileNamesFromFeed({ platform, feedText, dirEntries }) {
  const named = feedFileNames(feedText).filter((name) => !name.endsWith('.yml'));
  const version = resolveFeedVersion(platform, feedText);
  if (!version && named.length === 0) return { platform, version: null, fileNames: [] };
  const fileNames = [];
  for (const name of named) pushUnique(fileNames, name);
  if (version) {
    for (const entry of dirEntries) {
      if (artifactVersion(entry) === version && isPlatformArtifact(platform, entry)) pushUnique(fileNames, entry);
      // Blockmaps sit beside the installer the feed names and are not always listed.
      if (named.includes(entry.replace(/\.blockmap$/, '')) && entry.endsWith('.blockmap') && isPlatformArtifact(platform, entry)) {
        pushUnique(fileNames, entry);
      }
    }
    for (const name of named) {
      const block = `${name}.blockmap`;
      if (dirEntries.includes(block)) pushUnique(fileNames, block);
    }
  }
  return { platform, version, fileNames };
}

/**
 * One build directory (electron-builder `dist/`, or a downloaded CI artifact).
 * The version and the dmg/zip/exe names come from that platform's own artifacts
 * and, when present, its own feed. A second version in the same build is an error.
 */
export function platformRelease({ platform, dirEntries, feedText }) {
  const versioned = dirEntries.filter((name) => isPlatformArtifact(platform, name) && artifactVersion(name));
  const versions = [...new Set(versioned.map((name) => artifactVersion(name)))];
  if (versions.length > 1) {
    throw new Error(`${platform} artifacts disagree on version: ${versions.join(', ')}`);
  }
  const builtVersion = versions[0] ?? null;
  const text = feedText || '';
  const listedVersion = resolveFeedVersion(platform, text);
  const listedNames = feedFileNames(text);
  if (builtVersion && listedVersion && builtVersion !== listedVersion) {
    throw new Error(`${platform} feed version ${listedVersion} does not match the built ${platform} artifacts (${builtVersion})`);
  }
  const version = builtVersion || listedVersion || null;
  const fileNames = [];
  if (version) {
    for (const name of versioned) {
      if (artifactVersion(name) === version) pushUnique(fileNames, name);
    }
  }
  for (const name of listedNames) pushUnique(fileNames, name);
  for (const name of [...fileNames]) {
    const block = `${name}.blockmap`;
    if (dirEntries.includes(block) && isPlatformArtifact(platform, block)) pushUnique(fileNames, block);
  }
  return { platform, version, fileNames };
}

/** Throw when the platforms actually being published are not one version. */
export function assertPlatformsAgree(releases) {
  const present = (releases || []).filter((release) => release && release.version);
  const versions = [...new Set(present.map((release) => release.version))];
  if (versions.length > 1) {
    const detail = present.map((release) => `${release.platform} ${release.version}`).join(', ');
    throw new Error(`platform versions differ: ${detail}`);
  }
}

/** `v1.2.3` and `1.2.3` are the same release; anything else is not a version tag. */
export function versionFromGitTag(tag) {
  const match = /^v?(\d+\.\d+\.\d+)$/.exec(String(tag || '').trim());
  return match ? match[1] : null;
}

/**
 * package.json, the built artifacts, and the git tag must be one version.
 * `gitTag` is the raw `git describe --tags --exact-match` output (`v1.2.3`),
 * not the package version repeated back to itself.
 */
export function assertReleaseVersions({ packageVersion, artifactVersions, gitTag }) {
  const errors = [];
  const artifacts = [...new Set((artifactVersions || []).filter(Boolean))];
  if (!packageVersion) errors.push('package.json has no version');
  if (artifacts.length === 0) errors.push('no built artifact version');
  for (const version of artifacts) {
    if (version !== packageVersion) {
      errors.push(`built artifact version ${version} does not match package.json ${packageVersion}`);
    }
  }
  const tagVersion = versionFromGitTag(gitTag);
  if (!String(gitTag || '').trim()) {
    errors.push(`no git tag pointing at HEAD; expected v${packageVersion || '?'}`);
  } else if (!tagVersion) {
    errors.push(`git tag ${String(gitTag).trim()} is not a version tag; expected v${packageVersion || '?'}`);
  } else if (tagVersion !== packageVersion) {
    errors.push(`git tag ${String(gitTag).trim()} does not match package.json ${packageVersion}`);
  }
  if (errors.length) throw new Error(`version check failed: ${errors.join('; ')}`);
}

function readFeed(fs, dir, entries, feedName) {
  if (!entries.includes(feedName)) return '';
  return fs.readFileSync(path.join(dir, feedName), 'utf8');
}

function readGitTag(childProcess, root) {
  try {
    return String(childProcess.execFileSync('git', ['describe', '--tags', '--exact-match', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })).trim();
  } catch {
    return '';
  }
}

/**
 * Build directory (one generation per platform): artifact names + feeds + git tag.
 * Reads only through the given `fs` and `child_process` (tests pass mocks).
 * Throws before the caller uploads.
 */
export function verifyBeforeUpload({ fs, child_process: childProcess, root, dir, packageVersion }) {
  const pkgVersion = packageVersion
    ?? JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const entries = fs.readdirSync(dir);
  const releases = [];
  for (const platform of ['linux', 'win', 'mac']) {
    const feedName = FEED_BY_PLATFORM[platform];
    const feedText = readFeed(fs, dir, entries, feedName);
    const release = platformRelease({ platform, dirEntries: entries, feedText });
    if (release.version) releases.push(release);
  }
  assertPlatformsAgree(releases);
  assertReleaseVersions({
    packageVersion: pkgVersion,
    artifactVersions: releases.map((release) => release.version),
    gitTag: readGitTag(childProcess, root),
  });
  return releases;
}

/**
 * Download directory, which keeps older versions beside the feeds.
 * Each platform's file names come from its own feed. Platforms whose feeds
 * disagree, or which disagree with package.json and the git tag, throw
 * before the caller uploads. Does not invent mac names from the Linux version.
 */
export function verifyFeedRelease({ fs, child_process: childProcess, root, dir, packageVersion }) {
  const plan = planFeedRelease({ fs, dir, packageVersion, root });
  assertReleaseVersions({
    packageVersion: plan.packageVersion,
    artifactVersions: plan.releases.map((release) => release.version),
    gitTag: readGitTag(childProcess, root),
  });
  return plan;
}

export function planFeedRelease({ fs, dir, packageVersion, root }) {
  const pkgVersion = packageVersion
    ?? (root ? JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version : null);
  if (!pkgVersion) throw new Error('package.json has no version');
  if (!fs.existsSync(dir)) {
    throw new Error(`download dir not found: ${dir} — run scripts/publish.mjs first`);
  }
  const entries = fs.readdirSync(dir);
  const releases = [];
  for (const platform of ['linux', 'win', 'mac']) {
    const feedName = FEED_BY_PLATFORM[platform];
    const feedText = readFeed(fs, dir, entries, feedName);
    if (feedText && (feedVersion(feedText) || feedFileNames(feedText).length)) {
      releases.push(fileNamesFromFeed({ platform, feedText, dirEntries: entries }));
      continue;
    }
    // No feed: a Linux/Windows artifact already named with the package version
    // is that platform. Mac names are never synthesized from it.
    if (platform === 'mac') continue;
    const prefixed = entries.filter((name) => name.startsWith(`AutoDev-${pkgVersion}-`) && isPlatformArtifact(platform, name));
    if (prefixed.length) releases.push({ platform, version: pkgVersion, fileNames: prefixed });
  }
  assertPlatformsAgree(releases);
  return { packageVersion: pkgVersion, releases };
}
