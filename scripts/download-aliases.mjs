// Stable "latest" download-button aliases for a local /download dir.
//
// The self-host pages and the pixel-office connect card link to STABLE names
// (AutoAIDev-desktop-latest.*) so their markup never changes per release. Each
// alias is a plain COPY of the newest versioned AutoDev-<ver>-* artifact of its
// type (a standalone file the versioned prune never touches — the prune regex
// only matches AutoDev-<ver>-).
//
// A /download dir without these files does NOT 404: pixel-office's SPA fallback
// answers the missing path with index.html (HTTP 200, text/html), so a download
// button silently saves an HTML page. That is what the DEV host served, because
// only PROD (distribute.mjs) and the autoaidev mirror (its remote
// refresh-latest-aliases.sh, which uses the same names) ever reconciled them.
// publish.mjs now runs refreshAliases() on the DEV dir it stages into, and
// distribute.mjs on PROD — one implementation for every local dir.

import fs from 'node:fs';
import path from 'node:path';

// versioned-name suffix → stable alias name (matches refresh-latest-aliases.sh).
export const ALIAS_MAP = [
  ['x86_64.AppImage',  'AutoAIDev-desktop-latest.AppImage'],
  ['amd64.deb',        'AutoAIDev-desktop-latest.deb'],
  ['setup.exe',        'AutoAIDev-desktop-latest-setup.exe'],
  ['portable.exe',     'AutoAIDev-desktop-latest-portable.exe'],
  ['arm64-mac.zip',    'AutoAIDev-desktop-latest-arm64-mac.zip'],
  ['x64-mac.zip',      'AutoAIDev-desktop-latest-x64-mac.zip'],
  // Manual mac install (unsigned builds cannot auto-update). Apple Silicon is the default.
  ['arm64-mac.dmg',    'AutoAIDev-desktop-latest.dmg'],
  ['x64-mac.dmg',      'AutoAIDev-desktop-latest-x64.dmg'],
];

// The aliases every Linux release must serve (asserted by the verifiers).
export const REQUIRED_ALIASES = ['AutoAIDev-desktop-latest.AppImage', 'AutoAIDev-desktop-latest.deb'];

// Highest-semver versioned file ending in `suffix` (e.g. 'x86_64.AppImage'),
// among `AutoDev-<ver>-*` files. Returns null when none match.
export function newestVersioned(files, suffix) {
  const re = new RegExp(`^AutoDev-(\\d+)\\.(\\d+)\\.(\\d+)-.*${suffix.replace(/[.]/g, '\\$&')}$`);
  let best = null, bestV = [-1, -1, -1];
  for (const f of files) {
    const m = re.exec(f);
    if (!m) continue;
    const v = [+m[1], +m[2], +m[3]];
    if (v[0] > bestV[0] || (v[0] === bestV[0] && (v[1] > bestV[1] || (v[1] === bestV[1] && v[2] > bestV[2])))) {
      best = f; bestV = v;
    }
  }
  return best;
}

// Reconcile the stable aliases in a local /download dir against its newest
// versioned artifacts. Idempotent: copies only when the alias is missing or a
// different size than its source; leaves an alias untouched when no versioned
// source of that type is present (so a Linux-only release never clobbers an
// existing Windows/mac alias). Copies to a temp name then renames, so a client
// mid-download never reads a half-written alias.
export function refreshAliases(dir, log = () => {}) {
  log(`\n• refreshing stable download-button aliases in ${dir}`);
  const files = fs.readdirSync(dir);
  const result = { updated: [], current: [], skipped: [] };
  for (const [suffix, alias] of ALIAS_MAP) {
    const newest = newestVersioned(files, suffix);
    const dst = path.join(dir, alias);
    if (!newest) {
      log(`  (skip) no versioned *${suffix} — leaving ${alias} ${fs.existsSync(dst) ? 'as-is' : 'absent'}`);
      result.skipped.push(alias);
      continue;
    }
    const src = path.join(dir, newest);
    if (fs.existsSync(dst) && fs.statSync(dst).size === fs.statSync(src).size) {
      log(`  current  ${alias}  ==  ${newest}`);
      result.current.push(alias);
      continue;
    }
    const tmp = `${dst}.tmp-${process.pid}`;
    try {
      fs.copyFileSync(src, tmp);
      if (alias.endsWith('.AppImage')) fs.chmodSync(tmp, 0o755);
      fs.renameSync(tmp, dst);
    } finally {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    }
    log(`  updated  ${alias}  <-  ${newest}`);
    result.updated.push(alias);
  }
  return result;
}

// A download URL is only "served" when it is a 200 that is NOT the SPA's HTML
// fallback (which also answers 200). `headers` = raw `curl -I` output.
export function isServedDownload(status, contentType) {
  return status === '200' && !/text\/html/i.test(contentType || '');
}

// The public origin of the DEV pixel-office, read from its own .env APP_URL
// (existing config — never hardcoded). Returns `<APP_URL>/download` or null.
export function devDownloadUrl(pixelOfficeDir) {
  if (process.env.AUTODEV_DEV_URL) return process.env.AUTODEV_DEV_URL.replace(/\/+$/, '');
  try {
    const env = fs.readFileSync(path.join(pixelOfficeDir, '.env'), 'utf8');
    const m = /^APP_URL=["']?([^"'\s]+)["']?\s*$/m.exec(env);
    return m ? `${m[1].replace(/\/+$/, '')}/download` : null;
  } catch { return null; }
}
