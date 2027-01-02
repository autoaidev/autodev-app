#!/usr/bin/env node
// Ensure dist/latest-mac.yml lists every *-mac.zip in that directory.
//
// electron-builder writes this file when a publish provider is configured.
// `--publish never` still does on current releases, but if it does not, macOS
// auto-update has nothing to read. A feed that already names every zip is left
// untouched so its sha512 and blockMapSize stay exactly as electron-builder emitted them.
//
//   node scripts/write-mac-feed.mjs [distDir]

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactVersion, feedFileNames, feedVersion } from './release-versions.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.resolve(process.argv[2] || path.join(root, 'dist'));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const die = (m) => { process.stderr.write(`write-mac-feed: ${m}\n`); process.exit(1); };

if (!fs.existsSync(dist)) die(`no ${dist}`);
const zips = fs.readdirSync(dist)
  .filter((name) => name.endsWith('-mac.zip') && !name.endsWith('.blockmap'))
  .sort((a, b) => {
    // arm64 first, matching the historical latest-mac.yml `path:` entry.
    const rank = (name) => (name.includes('-arm64-') ? 0 : name.includes('-x64-') ? 1 : 2);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
if (zips.length === 0) die(`no *-mac.zip in ${dist}`);
const versions = new Set(zips.map((name) => {
  const version = artifactVersion(name);
  if (!version) die(`mac zip is not named AutoDev-<version>-<arch>-mac.zip: ${name}`);
  return version;
}));
if (versions.size !== 1) die(`mac zips disagree on version: ${[...versions].join(', ')}`);
// The feed's version and file names are the mac zips' own version, never the
// version string of a Linux build that happens to share this checkout.
const version = [...versions][0];
if (version !== pkg.version) die(`mac zip version ${version} does not match package.json ${pkg.version}`);
const dmgs = fs.readdirSync(dist)
  .filter((name) => name.endsWith('-mac.dmg'))
  .filter((name) => artifactVersion(name) === version)
  .sort((a, b) => {
    const rank = (name) => (name.includes('-arm64-') ? 0 : name.includes('-x64-') ? 1 : 2);
    return rank(a) - rank(b) || a.localeCompare(b);
  });

const feedPath = path.join(dist, 'latest-mac.yml');
const existing = fs.existsSync(feedPath) ? fs.readFileSync(feedPath, 'utf8') : '';
// A zip is listed only when a url/path is that zip. A blockmap name contains the
// zip name as a prefix, and that must not count. The feed's version: must be the
// zip's own version too — a feed that merely mentions the filename is rewritten.
const listed = new Set(feedFileNames(existing));
if (existing && feedVersion(existing) === version && zips.every((name) => listed.has(name))) {
  process.stdout.write(`write-mac-feed: kept ${feedPath} (already lists ${zips.join(', ')})\n`);
  process.exit(0);
}

function sha512(name) {
  return crypto.createHash('sha512').update(fs.readFileSync(path.join(dist, name))).digest('base64');
}

const files = [...zips, ...dmgs].map((name) => {
  const full = path.join(dist, name);
  return { name, sha512: sha512(name), size: fs.statSync(full).size };
});
const primary = files[0];
const lines = [
  `version: ${version}`,
  'files:',
];
for (const file of files) {
  lines.push(`  - url: ${file.name}`);
  lines.push(`    sha512: ${file.sha512}`);
  lines.push(`    size: ${file.size}`);
}
lines.push(`path: ${primary.name}`);
lines.push(`sha512: ${primary.sha512}`);
lines.push(`releaseDate: '${new Date().toISOString()}'`);
lines.push('');
fs.writeFileSync(feedPath, lines.join('\n'));
process.stdout.write(`write-mac-feed: wrote ${feedPath} (${zips.join(', ')})\n`);
