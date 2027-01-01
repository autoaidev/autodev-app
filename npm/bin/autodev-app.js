#!/usr/bin/env node
'use strict';

/**
 * `npx autodev-app` — fetch and run the AutoDev desktop app.
 *
 * Why this package ships a launcher instead of the app itself:
 *
 *   The app depends on node-pty, a NATIVE module. electron-builder rebuilds it
 *   against Electron's ABI when it produces the release artifact. An npm-installed
 *   copy would be compiled for the host Node's ABI instead and abort on load, so
 *   "just publish the sources" produces a package that installs cleanly and then
 *   never runs. The release artifact already has that solved — so we fetch it.
 *
 * The AppImage is unpacked on every launch rather than run directly: AppImages
 * need libfuse2, which Ubuntu has not shipped by default since 22.04. The
 * unpacked tree is a writable cache, so a previous squashfs-root is deleted
 * first. The AppImage hash does not cover those files — a replaced AppRun next
 * to a good image must not run.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const APP_VERSION = require('../package.json').version;
const ASSET = `AutoDev-${APP_VERSION}-x86_64.AppImage`;

// sha256 of ASSET, pinned at publish time. The download is verified against this
// before anything is executed — a truncated or tampered file must never run.
const SHA256 = '240191a41f7a250e16d9761ea05780c00930a64cb6f2578d8d8085221eed76ab';

// Public download host: the same generic update feed the desktop app publishes
// to (electron-builder `publish.url`). A self-hosted copy overrides it with
// AUTODEV_APP_DOWNLOAD_BASE. Trailing slashes are stripped so the asset path
// is never `//`.
const DEFAULT_DOWNLOAD_BASE = 'https://app.pixeloffice.org/download';

function resolveDownloadBase(env = process.env) {
  return String(env.AUTODEV_APP_DOWNLOAD_BASE || DEFAULT_DOWNLOAD_BASE).replace(/\/+$/, '');
}

const BASE = resolveDownloadBase();

const CACHE = path.join(
  process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'autodev-app',
  APP_VERSION
);

const say = (m) => process.stderr.write(`${m}\n`);
const die = (m) => { say(`\nautodev-app: ${m}`); process.exit(1); };

/**
 * VERIFIED THE HARD WAY: with ELECTRON_RUN_AS_NODE set, Electron runs as plain
 * Node — the app exits 0 immediately with no window and no error. Some
 * Electron-hosted terminals and agent runtimes export it, so a user inside one
 * would just see "nothing happened". Strip it from anything we launch.
 *
 * APPIMAGE / APPDIR / ARGV0 describe the AppImage a parent process runs from (a
 * terminal inside another AppImage — even inside AutoDev's own). The extracted
 * copy we start is not that AppImage: inheriting them would point its AppRun and
 * its updater at someone else's file (the updater would replace it).
 *
 * (Assigning `undefined` into an env object is NOT reliable — delete the key.)
 */
function cleanEnv(base = process.env) {
  const env = { ...base };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'APPIMAGE', 'APPDIR', 'ARGV0']) delete env[k];
  return env;
}

function checkPlatform() {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    die(
      `no build for ${process.platform}-${process.arch} yet — only linux-x64.\n` +
      `See ${BASE.replace(/\/download$/, '')} for other options.`
    );
  }
}

async function download(dest) {
  const url = `${BASE}/${ASSET}`;
  say(`autodev-app ${APP_VERSION} — first run, fetching the app (~150 MB)`);
  say(`  from ${url}`);

  let res;
  try {
    res = await fetch(url, { redirect: 'follow' });
  } catch (err) {
    // Node's fetch collapses DNS/TLS/connection failures into "fetch failed".
    // Surface the cause, or the user gets two useless words.
    const cause = err && err.cause ? ` (${err.cause.code || err.cause.message})` : '';
    die(`could not reach ${BASE}${cause}\n  ${err.message}\n  Check your connection, then retry.`);
  }
  if (!res.ok) die(`download failed — HTTP ${res.status} ${res.statusText}\n  ${url}`);

  const total = Number(res.headers.get('content-length')) || 0;
  const tmp = `${dest}.part`;
  const out = fs.createWriteStream(tmp);
  const hash = crypto.createHash('sha256');
  let got = 0;
  let lastPct = -1;

  for await (const chunk of res.body) {
    hash.update(chunk);
    got += chunk.length;
    if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
    if (total && process.stderr.isTTY) {
      const pct = Math.floor((got / total) * 100);
      if (pct !== lastPct) {
        lastPct = pct;
        process.stderr.write(`\r  ${pct}%  ${(got / 1e6).toFixed(0)}/${(total / 1e6).toFixed(0)} MB`);
      }
    }
  }
  await new Promise((r, j) => { out.end(); out.on('finish', r); out.on('error', j); });
  if (process.stderr.isTTY && total) process.stderr.write('\n');

  const got256 = hash.digest('hex');
  if (got256 !== SHA256) {
    fs.unlinkSync(tmp);
    die(`checksum mismatch — refusing to run this file.\n  expected ${SHA256}\n  got      ${got256}`);
  }
  fs.renameSync(tmp, dest);
  say('  checksum ok');
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

/**
 * Hash a cached AppImage. A mismatch deletes it and returns false — the caller
 * must not run an extract that came from those bytes. The image is kept after a
 * match so the next launch can check it again.
 */
function imageMatches(appimage) {
  let got;
  try {
    got = sha256File(appimage);
  } catch (err) {
    say(`autodev-app: could not read ${appimage} (${err.message})`);
    return false;
  }
  if (got === SHA256) return true;
  say(`autodev-app: cached AppImage checksum mismatch — refusing to run it.\n  expected ${SHA256}\n  got      ${got}`);
  try { fs.unlinkSync(appimage); } catch { /* a later download overwrites */ }
  return false;
}

function extract(appimage) {
  say('  unpacking…');
  fs.chmodSync(appimage, 0o755);
  // Fresh directory. `--appimage-extract` writes ./squashfs-root in cwd, and a
  // fixed path would let a pre-existing AppRun survive next to a good hash.
  const parent = fs.mkdtempSync(path.join(CACHE, 'unpack-'));
  // Mark who runs from this tree: a second launch (single-instance relay, a
  // second terminal) must not delete the files a running app still loads
  // (resources/autodev-cli, node-pty, the binary used as Node).
  try { fs.writeFileSync(path.join(parent, OWNER_FILE), String(process.pid)); } catch { /* treated as stale */ }
  const root = path.join(parent, 'squashfs-root');
  const appRun = path.join(root, 'AppRun');
  const r = spawnSync(appimage, ['--appimage-extract'], {
    cwd: parent,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: cleanEnv(),
  });
  if (r.status !== 0 || !fs.existsSync(appRun)) {
    try { fs.rmSync(parent, { recursive: true, force: true }); } catch { /* already gone */ }
    die(`could not unpack the app.\n  ${String(r.stderr || '').trim().split('\n').slice(0, 3).join('\n  ')}`);
  }
  // Keep the AppImage. The next launch hashes it and unpacks again.
  return { root, appRun };
}

/**
 * `--no-sandbox` is never added on its own. Pass it on the command line, or set
 * AUTODEV_APP_NO_SANDBOX=1|true|yes. Either way the launcher warns. A kernel that
 * blocks unprivileged user namespaces only gets a hint — the sandbox stays on.
 *
 * Pure: tests pass the kernel/suid facts in. `main` is what reads /proc.
 */
function sandboxPlan({ argv, envFlag, restricted, suid, debUrl }) {
  const fromArgv = Array.isArray(argv) && argv.includes('--no-sandbox');
  const fromEnv = /^(1|true|yes)$/i.test(String(envFlag ?? '').trim());
  if (fromArgv || fromEnv) {
    return {
      args: ['--no-sandbox'],
      warnings: ['warning: starting with --no-sandbox because it was requested. The renderer is less isolated.'],
    };
  }
  if (restricted && !suid) {
    return {
      args: [],
      warnings: [
        'note: this kernel restricts unprivileged user namespaces, so the app may fail to start.',
        '      The sandbox stays on. Re-run with --no-sandbox (or AUTODEV_APP_NO_SANDBOX=1) to turn it off,',
        `      or install the sandboxed .deb: ${debUrl}`,
      ],
    };
  }
  return { args: [], warnings: [] };
}

const OWNER_FILE = 'owner.pid';

/** True when another live launcher runs the app out of `dir`. */
function inUseByOther(dir) {
  let pid;
  try { pid = Number(fs.readFileSync(path.join(dir, OWNER_FILE), 'utf8').trim()); } catch { return false; }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return !!(err && err.code === 'EPERM'); }
}

function dropExtract() {
  let names = [];
  try { names = fs.readdirSync(CACHE); } catch { return false; }
  let removed = false;
  for (const name of names) {
    // Legacy fixed extract, and every unpack-* directory no live launcher owns.
    if (name !== 'squashfs-root' && !name.startsWith('unpack-')) continue;
    if (name.startsWith('unpack-') && inUseByOther(path.join(CACHE, name))) continue;
    try { fs.rmSync(path.join(CACHE, name), { recursive: true, force: true }); removed = true; } catch { /* already gone */ }
  }
  return removed;
}

async function main() {
  checkPlatform();
  fs.mkdirSync(CACHE, { recursive: true });
  const appimage = path.join(CACHE, ASSET);

  let verified = fs.existsSync(appimage) && imageMatches(appimage);
  if (!verified) {
    // An extract with no matching archive cannot be checked. Do not run it.
    if (dropExtract()) say('autodev-app: removing a cached extract that has no verified AppImage.');
    await download(appimage);
    verified = fs.existsSync(appimage) && imageMatches(appimage);
    if (!verified) die('checksum mismatch — refusing to run this file.');
  }

  // Always unpack from the image we just verified. Reusing squashfs-root/AppRun
  // skipped this, so a replaced AppRun ran beside a hash-matching AppImage.
  say('autodev-app: unpacking the verified AppImage (a cached extract is not reused).');
  dropExtract();
  const unpacked = extract(appimage);
  say(`  installed to ${unpacked.root}`);

  // Check again immediately before spawn. Never start an unverified extract.
  if (!fs.existsSync(appimage) || !imageMatches(appimage)) {
    dropExtract();
    die('refusing to run an AppImage that failed verification.');
  }

  let restricted = false;
  try {
    restricted = fs.readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1';
  } catch { /* file absent → no restriction */ }
  let suid = false;
  try { suid = (fs.statSync(path.join(unpacked.root, 'chrome-sandbox')).mode & 0o4000) !== 0; } catch { /* ignore */ }
  const userArgs = process.argv.slice(2);
  const plan = sandboxPlan({
    argv: userArgs,
    envFlag: process.env.AUTODEV_APP_NO_SANDBOX,
    restricted,
    suid,
    debUrl: `${BASE}/AutoDev-${APP_VERSION}-amd64.deb`,
  });
  for (const w of plan.warnings) say(w.startsWith(' ') ? w : `  ${w}`);
  const args = userArgs.concat(plan.args.filter((a) => !userArgs.includes(a)));

  const child = spawn(unpacked.appRun, args, { stdio: 'inherit', env: cleanEnv() });
  child.on('error', (err) => die(`could not start the app: ${err.message}`));
  child.on('exit', (code, signal) => {
    // This launch's tree is single-use; the next launch unpacks the verified image again.
    try { fs.rmSync(path.dirname(unpacked.root), { recursive: true, force: true }); } catch { /* next launch cleans it */ }
    process.exit(signal ? 1 : code ?? 0);
  });
}

module.exports = { cleanEnv, sandboxPlan, sha256File, inUseByOther, resolveDownloadBase, DEFAULT_DOWNLOAD_BASE };

if (require.main === module) {
  main().catch((err) => die(err && err.stack ? err.stack : String(err)));
}
