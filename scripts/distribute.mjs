#!/usr/bin/env node
// Distribute an already-staged desktop-app release to the PROD /download dir and
// the autoaidev.com release MIRROR, then verify both serve the expected version.
//
// WHY THIS EXISTS: scripts/publish.mjs builds + stages artifacts into the DEV
// download dir, re-pins the launcher sha and prunes DEV — then just PRINTED the
// manual "Next" steps for getting that build to prod + the mirror (an rsync/ssh
// sequence + a remote alias refresh + two prunes). Doing that by hand is
// error-prone (a forgotten alias refresh once served the PREVIOUS build to fresh
// installs, 0.3.82 → 0.3.83). This codifies that exact flow as one idempotent,
// re-runnable command.
//
// It is SAFE TO RE-RUN for an already-distributed version: rsync re-syncs
// harmlessly, the alias refresh only copies when the newest versioned file
// differs, and the prunes keep the newest-N versions. Re-running the current
// version is a no-op/update, not a destructive action.
//
// Usage:
//   node scripts/distribute.mjs           # distribute the app's current version
//   npm run distribute                    # same
//   SSHPASS=… node scripts/distribute.mjs # supply the mirror password via env
//
// It does NOT build, bump versions, npm-publish or git-commit — it only moves the
// already-staged artifacts outward and verifies the result.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pruneDownloads } from './prune-downloads.mjs';
import { REQUIRED_ALIASES, devDownloadUrl, isServedDownload, refreshAliases } from './download-aliases.mjs';
import { FEED_FILES, feedsLast } from './feed-files.mjs';
import { planFeedRelease, verifyFeedRelease } from './release-versions.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── Paths / hosts (env-overridable; no machine-specific paths) ───────────────
const KEEP_RELEASES = 2;

// DEV download dir publish.mjs stages into — the source of this distribution.
const DEV_DOWNLOAD_DIR = process.env.AUTODEV_DOWNLOAD_DIR
  || path.resolve(ROOT, '..', 'pixel-office', 'public', 'download');

// repo-root-sibling CREDENTIALS.md (autodev-app's sibling in the GitHub dir).
const CREDENTIALS_FILE = process.env.AUTODEV_CREDENTIALS
  || path.resolve(ROOT, '..', 'CREDENTIALS.md');

/** Lines of the "release mirror" block in CREDENTIALS.md; [] when unreadable. */
function mirrorBlock() {
  let text;
  try {
    text = fs.readFileSync(CREDENTIALS_FILE, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  let inBlock = false;
  for (const line of text.split(/\r?\n/)) {
    if (/release mirror/i.test(line)) { inBlock = true; continue; }
    if (!inBlock) continue;
    // Stop at the next block header so we never bleed into another section.
    if (/^\S.*:\s*$/.test(line) && !/SSH /.test(line)) break;
    out.push(line);
  }
  return out;
}

/** `<label>: value` from the release mirror block, or '' (never printed for secrets). */
function mirrorField(label) {
  const re = new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*(.+?)\\s*$`, 'i');
  for (const line of mirrorBlock()) {
    const m = re.exec(line);
    if (m) return m[1];
  }
  return '';
}

/** Settings distribute() cannot run without. Empty list = ready. */
export function missingReleaseSettings() {
  const missing = [];
  if (!PROD_DOWNLOAD_DIR) missing.push('AUTODEV_PROD_DOWNLOAD_DIR (or "PROD download dir:" in the release mirror block)');
  if (!REMOTE_RELEASES) missing.push('AUTODEV_MIRROR_RELEASES (or "Releases dir:" in the release mirror block)');
  return missing;
}

// Release settings that depend on the machine: env first, then the private
// "release mirror" block of the CREDENTIALS.md sibling (never in this repo),
// then a generic default. Block lines: `SSH host:`, `SSH port:`, `SSH user:`,
// `Releases dir:` (mirror) and `PROD download dir:` (local rsync target).
// The two directories have no default: distribute stops before copying
// anything when either is missing.
const PROD_DOWNLOAD_DIR = process.env.AUTODEV_PROD_DOWNLOAD_DIR || mirrorField('PROD download dir') || '';
const HOST = process.env.AUTODEV_MIRROR_HOST || mirrorField('SSH host') || 'autoaidev.com';
const PORT = process.env.AUTODEV_MIRROR_PORT || mirrorField('SSH port') || '22';
const USER = process.env.AUTODEV_MIRROR_USER || mirrorField('SSH user') || 'autoaidev';
const REMOTE_RELEASES = process.env.AUTODEV_MIRROR_RELEASES || mirrorField('Releases dir') || '';
// Remote helper that repoints the stable AutoAIDev-desktop-latest.* aliases to
// the newest versioned files (lives on the release server; repo:
// autoaidev.com/scripts/refresh-latest-aliases.sh).
const REMOTE_ALIAS_REFRESH = process.env.AUTODEV_MIRROR_ALIAS_REFRESH || '~/refresh-latest-aliases.sh';


// Public URLs to verify after distribution.
const PROD_URL = process.env.AUTODEV_PROD_URL || 'https://app.pixeloffice.org/download';
const MIRROR_URL = process.env.AUTODEV_MIRROR_URL || 'https://autoaidev.com/releases';

// The three auto-update feeds that travel with the artifacts. They are always
// sent in a second pass, after the files they name (scripts/feed-files.mjs).
const YML_FEEDS = FEED_FILES;

// Stable AutoAIDev-desktop-latest.* download-button aliases: the logic lives in
// scripts/download-aliases.mjs (shared with publish.mjs, which reconciles the DEV
// dir it stages into). PROD is reconciled below; the mirror runs its own
// refresh-latest-aliases.sh with the same names.

// DEV public /download URL — from pixel-office's own .env APP_URL (or
// $AUTODEV_DEV_URL). Verified when resolvable; never hardcoded.
const DEV_URL = devDownloadUrl(path.resolve(ROOT, '..', 'pixel-office'));

const appPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = appPkg.version;
const APPIMAGE = `AutoDev-${VERSION}-x86_64.AppImage`; // canonical name, HEAD-checked

const say = (m) => process.stdout.write(`${m}\n`);
const die = (m) => { process.stderr.write(`\ndistribute: ${m}\n`); process.exit(1); };

// ── Credentials: $SSHPASS, else the `SSH password:` line following the
//    `release mirror` marker in CREDENTIALS.md. NEVER printed; NEVER hardcoded.
//    (JS equivalent of the awk one-liner used for the release mirror elsewhere.)
function mirrorPassword() {
  if (process.env.SSHPASS) return process.env.SSHPASS;
  let text;
  try {
    text = fs.readFileSync(CREDENTIALS_FILE, 'utf8');
  } catch {
    die(`no mirror password: $SSHPASS unset and can't read ${CREDENTIALS_FILE}`);
  }
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  for (const line of lines) {
    if (/release mirror/i.test(line)) { inBlock = true; continue; }
    if (inBlock) {
      const m = /SSH password:\s*(.+?)\s*$/.exec(line);
      if (m) return m[1];
      // Stop at the next block header so we never bleed into another section.
      if (/^\S.*:\s*$/.test(line) && !/SSH /.test(line)) break;
    }
  }
  die(`no mirror password: no "SSH password:" under the "release mirror" block in ${CREDENTIALS_FILE} and $SSHPASS unset`);
}

function commandExists(cmd) {
  try {
    execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

// Files to distribute. Linux and Windows names come from their own feeds (or from
// AutoDev-<package version>- when a feed has not been written yet). Mac dmg/zip
// names come from latest-mac.yml — never from the Linux version prefix. Feeds
// whose versions disagree throw before any file list is uploaded.
function filesToDistribute() {
  let plan;
  try {
    plan = planFeedRelease({ fs, dir: DEV_DOWNLOAD_DIR, packageVersion: VERSION, root: ROOT });
  } catch (err) {
    die(err.message);
  }
  const names = new Set();
  for (const release of plan.releases) {
    for (const name of release.fileNames) names.add(name);
  }
  if (!names.has(APPIMAGE)) {
    die(`DEV dir ${DEV_DOWNLOAD_DIR} has no ${APPIMAGE} — current version is ${VERSION}; stage it first (scripts/publish.mjs)`);
  }
  const feeds = YML_FEEDS.filter((f) => fs.existsSync(path.join(DEV_DOWNLOAD_DIR, f)));
  if (feeds.length === 0) die(`DEV dir ${DEV_DOWNLOAD_DIR} has none of ${YML_FEEDS.join(', ')} — nothing to distribute`);
  for (const feed of feeds) names.add(feed);
  return [...names].map((f) => path.join(DEV_DOWNLOAD_DIR, f));
}

// ── 1. PROD /download (local rsync, no SSH) ───────────────────────────────────
function distributeProd(files) {
  say(`\n• PROD → ${PROD_DOWNLOAD_DIR}`);
  fs.mkdirSync(PROD_DOWNLOAD_DIR, { recursive: true });
  // Installers + blockmaps first, the latest*.yml feeds last: a client must never
  // read a feed that names a file that isn't there yet. (rsync writes each file to
  // a temp name and renames it, so every file appears whole.)
  for (const batch of feedsLast(files)) {
    if (batch.length) execFileSync('rsync', ['-a', '--itemize-changes', ...batch, `${PROD_DOWNLOAD_DIR}/`], { stdio: 'inherit' });
  }
  say(`• pruning PROD (keep newest ${KEEP_RELEASES}, mac zips preserved)`);
  pruneDownloads(PROD_DOWNLOAD_DIR, KEEP_RELEASES, say, { preserveMacZips: true });
  // Reconcile the stable AutoAIDev-desktop-latest.* aliases so the self-host
  // download buttons resolve on app.pixeloffice.org/download (not just the mirror).
  refreshAliases(PROD_DOWNLOAD_DIR, say);
}

// ── 2. autoaidev mirror (SSH) ─────────────────────────────────────────────────
function distributeMirror(files, pw) {
  const env = { ...process.env, SSHPASS: pw };
  const sshOpt = `ssh -p ${PORT} -o StrictHostKeyChecking=no -o ConnectTimeout=20`;
  say(`\n• MIRROR → ${USER}@${HOST}:${REMOTE_RELEASES} (port ${PORT})`);

  // rsync the current version's artifacts up, then the feeds (same rule as PROD).
  for (const batch of feedsLast(files)) {
    if (!batch.length) continue;
    execFileSync('sshpass', ['-e', 'rsync', '-az', '--itemize-changes', '-e', sshOpt,
      ...batch, `${USER}@${HOST}:${REMOTE_RELEASES}/`], { stdio: 'inherit', env });
  }

  // Repoint the stable aliases to the newest versioned files.
  say(`• refreshing stable aliases (${REMOTE_ALIAS_REFRESH} ${REMOTE_RELEASES})`);
  execFileSync('sshpass', ['-e', 'ssh', '-p', PORT, '-o', 'StrictHostKeyChecking=no',
    '-o', 'ConnectTimeout=20', `${USER}@${HOST}`,
    `${REMOTE_ALIAS_REFRESH} ${REMOTE_RELEASES}`], { stdio: 'inherit', env });

  // Prune the mirror to newest-N AutoDev-<ver>-* versions. Never touches *.vsix
  // or the AutoAIDev-desktop-latest.* aliases (they don't match AutoDev-<ver>-),
  // and keeps the *-mac.zip / *-mac.dmg of the newest mac version so the mac
  // feed and the manual disk image can't be pruned out from under it.
  say(`• pruning MIRROR (keep newest ${KEEP_RELEASES}, mac zips and dmgs preserved)`);
  const remotePrune = [
    `cd ${REMOTE_RELEASES} || { echo "distribute(mirror): no releases dir ${REMOTE_RELEASES}" >&2; exit 1; }`,
    `versions=$(ls -1 2>/dev/null | sed -nE 's/^AutoDev-([0-9]+\\.[0-9]+\\.[0-9]+)-.*/\\1/p' | sort -V -u)`,
    `keep=$(printf '%s\\n' "$versions" | tail -${KEEP_RELEASES})`,
    `macv=$(ls -1 2>/dev/null | sed -nE 's/^AutoDev-([0-9]+\\.[0-9]+\\.[0-9]+)-.*-mac\\.(zip|dmg)$/\\1/p' | sort -V -u | tail -1)`,
    `for v in $versions; do`,
    `  printf '%s\\n' "$keep" | grep -qx "$v" && continue`,
    `  for f in AutoDev-$v-*; do`,
    `    [ -e "$f" ] || continue`,
    `    case "$f" in *-mac.zip|*-mac.zip.blockmap|*-mac.dmg) [ "$v" = "$macv" ] && { echo "  (keep mac) $f"; continue; };; esac`,
    `    rm -f "$f" && echo "  deleted $f"`,
    `  done`,
    `done`,
    `echo "• mirror kept version(s): $(printf '%s ' $keep)"`,
  ].join('\n');
  execFileSync('sshpass', ['-e', 'ssh', '-p', PORT, '-o', 'StrictHostKeyChecking=no',
    '-o', 'ConnectTimeout=20', `${USER}@${HOST}`, remotePrune], { stdio: 'inherit', env });
}

// ── 3. Verify both endpoints serve the expected version ───────────────────────
function curlText(url) {
  try {
    return execFileSync('curl', ['-fsS', '--max-time', '30', url], { encoding: 'utf8' });
  } catch { return null; }
}
function curlStatus(url) {
  return curlHead(url).status;
}
// HEAD → { status, type }. A missing file on a pixel-office host is answered by
// the SPA fallback with 200 text/html, so callers that verify a DOWNLOAD must
// check the type too (isServedDownload), not just the status.
function curlHead(url) {
  try {
    const out = execFileSync('curl', ['-sS', '-o', '/dev/null', '-w', '%{http_code} %{content_type}',
      '--max-time', '30', '-I', url], { encoding: 'utf8' }).trim();
    const [status, ...rest] = out.split(' ');
    return { status, type: rest.join(' ') };
  } catch { return { status: '000', type: '' }; }
}
function aliasCheck(label, base, alias) {
  const h = curlHead(`${base}/${alias}`);
  return [`${label} ${alias} → HTTP ${h.status} ${h.type || ''}`.trimEnd(), isServedDownload(h.status, h.type)];
}
function ymlVersion(text) {
  const m = text && /^version:\s*([^\s]+)/m.exec(text);
  return m ? m[1] : null;
}

function verify() {
  say(`\n• verifying both endpoints report ${VERSION}`);
  const checks = [];

  const prodYml = ymlVersion(curlText(`${PROD_URL}/latest.yml`));
  checks.push([`prod   latest.yml        = ${prodYml ?? '(unreachable)'}`, prodYml === VERSION]);

  const mirrorYml = ymlVersion(curlText(`${MIRROR_URL}/latest-linux.yml`));
  checks.push([`mirror latest-linux.yml  = ${mirrorYml ?? '(unreachable)'}`, mirrorYml === VERSION]);

  const prodHead = curlStatus(`${PROD_URL}/${APPIMAGE}`);
  checks.push([`prod   ${APPIMAGE} → HTTP ${prodHead}`, prodHead === '200']);

  // Stable aliases the self-host download buttons actually link to. The Linux
  // pair always exists for a Linux release; the Windows/mac aliases are only
  // asserted when a build of that type exists in PROD (else the alias is a
  // carried-over copy or legitimately absent — don't fail the release on it).
  for (const alias of REQUIRED_ALIASES) {
    checks.push(aliasCheck('prod  ', PROD_URL, alias));
  }
  // DEV (the office this repo stages into) serves the same stable aliases.
  if (DEV_URL) {
    for (const alias of REQUIRED_ALIASES) {
      checks.push(aliasCheck('dev   ', DEV_URL, alias));
    }
  } else {
    say('  (skip) dev URL unknown — no APP_URL in ../pixel-office/.env and $AUTODEV_DEV_URL unset');
  }

  const mirrorHead = curlStatus(`${MIRROR_URL}/${APPIMAGE}`);
  checks.push([`mirror ${APPIMAGE} → HTTP ${mirrorHead}`, mirrorHead === '200']);

  say('');
  let ok = true;
  for (const [label, pass] of checks) {
    say(`  ${pass ? '✓' : '✗'} ${label}`);
    if (!pass) ok = false;
  }
  return ok;
}

// ── Orchestrate ───────────────────────────────────────────────────────────────
export function distribute() {
  say(`distribute v${VERSION}`);

  const missing = missingReleaseSettings();
  if (missing.length) die(`missing release settings: ${missing.join('; ')}`);
  // package.json, the feeds' artifact versions, and the git tag — before rsync.
  try {
    verifyFeedRelease({
      fs,
      child_process: { execFileSync },
      root: ROOT,
      dir: DEV_DOWNLOAD_DIR,
      packageVersion: VERSION,
    });
  } catch (err) {
    die(err.message);
  }
  if (!commandExists('sshpass')) {
    die(`'sshpass' not found — install it (apt-get install sshpass); needed for the mirror.`);
  }
  if (!commandExists('rsync')) die(`'rsync' not found — install it (apt-get install rsync).`);

  const files = filesToDistribute();
  say(`• distributing ${files.length} file(s) for v${VERSION} from ${DEV_DOWNLOAD_DIR}`);
  for (const f of files) say(`    ${path.basename(f)}`);

  // Resolve the mirror password up front so we fail early (never hang) if the
  // mirror can't be reached — rather than doing PROD and then dying on SSH.
  const pw = mirrorPassword();

  distributeProd(files);
  distributeMirror(files, pw);

  const ok = verify();
  if (ok) {
    say(`\n✓ distributed v${VERSION} — dev + prod + mirror serve ${VERSION}`);
  } else {
    die(`verification FAILED — prod and/or mirror do not report ${VERSION} (see ✗ above)`);
  }
}

// CLI entry
if (import.meta.url === `file://${process.argv[1]}`) {
  distribute();
}
