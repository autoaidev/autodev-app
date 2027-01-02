// Offline tests for the npx launcher.
//
// The launcher downloads a 126 MB binary and executes it, so the checks that
// matter are: does it refuse a file that fails its checksum, and do the version
// and hash it is pinned to actually match the artifact we publish? A drifted
// version silently builds a 404 URL; a drifted hash bricks every install.
//
// Run: node test/launcher.test.mjs
import assert from 'node:assert';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import net from 'node:net';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'autodev-app.js');
const PKG = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
const SRC = fs.readFileSync(BIN, 'utf8');
const PINNED = /const SHA256 = '([a-f0-9]{64})'/.exec(SRC)?.[1];

// The tests that start the launcher need the platform it supports. Anywhere
// else it refuses before downloading (checked below), so the root `npm test`
// on macOS or Windows skips them instead of failing.
const ONLY_LINUX_X64 = (process.platform !== 'linux' || process.arch !== 'x64')
  && `the launcher runs only on linux-x64, not ${process.platform}-${process.arch}`;

// Every temp dir this file creates, removed in after() and again on exit.
const made = [];
function scratch(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
}
function removeMade() {
  for (const d of made) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* already gone */ }
  }
}
after(() => removeMade());
process.on('exit', () => removeMade());

// MUST be async. spawnSync blocks this process's event loop, so an in-process
// test server can never answer the child and both sides hang until the timeout.
function run(env) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN], { env: { ...process.env, ...env } });
    let stderr = '';
    c.stderr.on('data', (d) => { stderr += d; });
    c.stdout.on('data', () => {});
    c.on('exit', (status) => resolve({ status, stderr }));
  });
}

// A port nothing is listening on. Port 1 does NOT work: fetch rejects it as a
// "bad port" without ever connecting, so we'd never see a connection error.
async function closedPort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

const PUBLIC_DOWNLOAD_BASE = 'https://app.pixeloffice.org/download';

test('the default download base is the public update feed', () => {
  const { resolveDownloadBase, DEFAULT_DOWNLOAD_BASE } = createRequire(import.meta.url)(BIN);
  assert.strictEqual(DEFAULT_DOWNLOAD_BASE, PUBLIC_DOWNLOAD_BASE);
  assert.strictEqual(resolveDownloadBase({}), PUBLIC_DOWNLOAD_BASE);
  assert.strictEqual(resolveDownloadBase({ AUTODEV_APP_DOWNLOAD_BASE: '' }), PUBLIC_DOWNLOAD_BASE);
  const readme = fs.readFileSync(path.join(HERE, '..', 'README.md'), 'utf8');
  assert.match(readme, new RegExp(PUBLIC_DOWNLOAD_BASE.replace(/[.]/g, '\\.')));
  assert.strictEqual(PKG.homepage, 'https://app.pixeloffice.org');
  // Everything the package ships names only the public host. An allowlist, so
  // any other host (a development or staging one) fails here without this
  // file having to name it.
  const publicHost = new URL(PUBLIC_DOWNLOAD_BASE).host;
  const shipped = { 'bin/autodev-app.js': SRC, 'README.md': readme, 'package.json': JSON.stringify(PKG) };
  for (const [file, text] of Object.entries(shipped)) {
    for (const [url] of text.matchAll(/https?:\/\/[^\s'"`)<>\]]+/g)) {
      assert.strictEqual(new URL(url).host, publicHost, `${file} links to ${url}, not the public host`);
    }
  }
  // A versioned file name in the README must be the current release (old ones
  // are pruned from the host and 404).
  for (const [name, version] of readme.matchAll(/AutoDev-(\d+\.\d+\.\d+)-/g)) {
    assert.strictEqual(version, PKG.version, `README names ${name}, which is not the current release`);
  }
  const feed = fs.readFileSync(path.join(HERE, '..', '..', 'electron-builder.yml'), 'utf8');
  assert.match(
    feed,
    new RegExp(`url:\\s*${PUBLIC_DOWNLOAD_BASE.replace(/[.]/g, '\\.')}\\s*$`, 'm'),
    'the launcher default must stay the electron-builder update feed'
  );
});

test('AUTODEV_APP_DOWNLOAD_BASE overrides the download base', () => {
  const { resolveDownloadBase } = createRequire(import.meta.url)(BIN);
  assert.strictEqual(
    resolveDownloadBase({ AUTODEV_APP_DOWNLOAD_BASE: 'https://example.test/releases/' }),
    'https://example.test/releases'
  );
  assert.strictEqual(
    resolveDownloadBase({ AUTODEV_APP_DOWNLOAD_BASE: 'http://127.0.0.1:9/download///' }),
    'http://127.0.0.1:9/download'
  );
});

test('the pinned version matches the app it downloads', () => {
  // ASSET is built from this version. Drift => a 404 on every first run.
  const app = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'package.json'), 'utf8'));
  assert.strictEqual(
    PKG.version, app.version,
    'npm/package.json version must track the desktop app version — the download URL is built from it'
  );
});

test('the pinned sha256 matches the published artifact', (t) => {
  const sums = path.join(HERE, '..', '..', '..', 'pixel-office', 'public', 'download', 'SHA256SUMS');
  if (!fs.existsSync(sums)) return t.skip('SHA256SUMS not present in this checkout');
  const want = new Map(
    fs.readFileSync(sums, 'utf8').trim().split('\n')
      .map((l) => l.trim().split(/\s+/)).map(([h, f]) => [f, h])
  );
  const asset = `AutoDev-${PKG.version}-x86_64.AppImage`;
  assert.ok(want.has(asset), `${asset} must exist in SHA256SUMS`);
  assert.strictEqual(PINNED, want.get(asset), `pinned SHA256 must equal the published ${asset}`);
});

test('a file that fails the checksum is refused, not executed', { skip: ONLY_LINUX_X64 }, async () => {
  // Serve something that is NOT the app. The launcher must notice and abort.
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-length': '9' });
    res.end('not-a-app');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  // Trailing slash: the override must be stripped, and this host — not the
  // public default — is the one the launcher actually fetches.
  const base = `${origin}/`;
  const cache = scratch('autodev-launcher-');
  try {
    const r = await run({ AUTODEV_APP_DOWNLOAD_BASE: base, XDG_CACHE_HOME: cache });
    assert.strictEqual(r.status, 1, 'must exit non-zero on a checksum mismatch');
    assert.match(r.stderr, /checksum mismatch/i, 'must say why it refused');
    assert.ok(
      r.stderr.includes(`from ${origin}/AutoDev-${PKG.version}-x86_64.AppImage`),
      'the env override, with its trailing slash removed, is the fetched URL'
    );
    assert.ok(
      !fs.existsSync(path.join(cache, 'autodev-app', PKG.version, `AutoDev-${PKG.version}-x86_64.AppImage`)),
      'the rejected file must not be left behind where a later run could execute it'
    );
  } finally {
    server.close();
    fs.rmSync(cache, { recursive: true, force: true });
  }
});

test('an unreachable host explains itself instead of saying "fetch failed"', { skip: ONLY_LINUX_X64 }, async () => {
  const cache = scratch('autodev-launcher-');
  try {
    const port = await closedPort();
    const override = `http://127.0.0.1:${port}/mirror/`;
    const r = await run({ AUTODEV_APP_DOWNLOAD_BASE: override, XDG_CACHE_HOME: cache });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /could not reach/i, 'must name the failure');
    assert.ok(r.stderr.includes('http://127.0.0.1:' + port + '/mirror'), 'the failure names the override host');
    assert.match(r.stderr, /ECONNREFUSED/, 'must surface the underlying cause, not just "fetch failed"');
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }
});

test('ELECTRON_RUN_AS_NODE is stripped from the child environment', () => {
  // Verified empirically: with this set, Electron runs as plain Node and the app
  // exits 0 with no window and no error. Claude Code and some Electron-hosted
  // terminals export it, so a user in one would see "nothing happened".
  // Behaviour, not a source-text match: cleanEnv() removes the variable.
  const { cleanEnv } = createRequire(import.meta.url)(BIN);
  const env = cleanEnv({ ...process.env, ELECTRON_RUN_AS_NODE: '1', KEEP: '1' });
  assert.ok(!Object.prototype.hasOwnProperty.call(env, 'ELECTRON_RUN_AS_NODE'), 'cleanEnv removes ELECTRON_RUN_AS_NODE');
  assert.strictEqual(env.KEEP, '1', 'other variables survive');
  assert.ok(
    !/env: \{ \.\.\.process\.env, ELECTRON_RUN_AS_NODE: undefined \}/.test(SRC),
    'assigning undefined into an env object is not a reliable delete'
  );
});

test('sha256File matches the known sha256 of abc', () => {
  const { sha256File } = createRequire(import.meta.url)(BIN);
  const dir = scratch('autodev-sha-');
  const file = path.join(dir, 'abc.txt');
  fs.writeFileSync(file, 'abc');
  assert.strictEqual(sha256File(file), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('a cached AppImage with the wrong sha256 is not executed', { skip: ONLY_LINUX_X64 }, async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-length': '4' });
    res.end('nope');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cache = scratch('autodev-launcher-');
  const marker = path.join(cache, 'ran');
  try {
    const dir = path.join(cache, 'autodev-app', PKG.version);
    const root = path.join(dir, 'squashfs-root');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(dir, `AutoDev-${PKG.version}-x86_64.AppImage`), 'tampered');
    fs.writeFileSync(path.join(root, 'AppRun'), `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    const r = await run({ AUTODEV_APP_DOWNLOAD_BASE: base, XDG_CACHE_HOME: cache });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /checksum mismatch/i);
    assert.ok(!fs.existsSync(marker), 'a cached extract must not run when its AppImage fails verification');
  } finally {
    server.close();
    fs.rmSync(cache, { recursive: true, force: true });
  }
});

test('a cached extract is unpacked again instead of reused', () => {
  assert.match(SRC, /a cached extract is not reused/);
  assert.match(SRC, /mkdtempSync\(path\.join\(CACHE, 'unpack-'\)\)/);
  assert.doesNotMatch(SRC, /if \(!fs\.existsSync\(APPRUN\)\)/);
});

test('sandboxPlan adds --no-sandbox only when the caller asks, and warns', () => {
  const { sandboxPlan } = createRequire(import.meta.url)(BIN);
  const quiet = sandboxPlan({ argv: [], envFlag: '', restricted: true, suid: false, debUrl: 'https://example.test/a.deb' });
  assert.deepStrictEqual(quiet.args, []);
  assert.match(quiet.warnings.join('\n'), /sandbox stays on/i);
  const asked = sandboxPlan({ argv: ['--no-sandbox'], restricted: true, suid: false, debUrl: 'x' });
  assert.deepStrictEqual(asked.args, ['--no-sandbox']);
  assert.match(asked.warnings.join('\n'), /warning/i);
  const fromEnv = sandboxPlan({ argv: [], envFlag: '1', restricted: false, suid: true, debUrl: 'x' });
  assert.deepStrictEqual(fromEnv.args, ['--no-sandbox']);
});

test('non-linux/x64 is refused with a clear message, not a broken download', () => {
  assert.match(SRC, /process\.platform !== 'linux' \|\| process\.arch !== 'x64'/);
  assert.strictEqual(PKG.os?.[0], 'linux', 'package os field must gate installs too');
  assert.strictEqual(PKG.cpu?.[0], 'x64');
});

test('a second launch keeps the unpacked tree a live launcher still runs from', () => {
  const { inUseByOther } = createRequire(import.meta.url)(BIN);
  const live = scratch('unpack-live-');
  fs.writeFileSync(path.join(live, 'owner.pid'), String(process.ppid));
  assert.strictEqual(inUseByOther(live), true, 'a live owner pid keeps its tree');
  const own = scratch('unpack-own-');
  fs.writeFileSync(path.join(own, 'owner.pid'), String(process.pid));
  assert.strictEqual(inUseByOther(own), false, 'our own tree is ours to replace');
  const stale = scratch('unpack-stale-');
  fs.writeFileSync(path.join(stale, 'owner.pid'), '2147483646');
  assert.strictEqual(inUseByOther(stale), false, 'a dead owner leaves a stale tree');
  assert.strictEqual(inUseByOther(scratch('unpack-none-')), false, 'no marker = stale');
});
