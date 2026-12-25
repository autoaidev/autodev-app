// Auto-update feed files (latest*.yml) must reach a download dir LAST.
//
// electron-updater reads latest.yml / latest-linux.yml first and then downloads the
// installer + blockmap that yml names. If a new yml lands before its files, a client
// that checks in that window gets a 404 (or an old blockmap) and the update fails.
// Before this, the ymls only happened to go last because "AutoDev-*" sorts before
// "latest*" (readdir and rsync both sort by name), which nothing guaranteed.
// Used by publish.mjs (DEV dir) and distribute.mjs (PROD + the mirror).

import fs from 'node:fs';
import path from 'node:path';

export const FEED_FILES = ['latest.yml', 'latest-linux.yml', 'latest-mac.yml'];

export const isFeedFile = (file) => FEED_FILES.includes(path.basename(file));

/** Split into [payload, feeds]: send every payload file first, then the feeds. */
export function feedsLast(files) {
  return [files.filter((f) => !isFeedFile(f)), files.filter((f) => isFeedFile(f))];
}

/** Copy through a temp name in the target dir + rename, so nobody reads a half-written file. */
export function copyAtomic(src, dst) {
  const tmp = path.join(path.dirname(dst), `.${path.basename(dst)}.tmp-${process.pid}`);
  try {
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dst);
  } finally {
    // rename takes the temp name away; if it's still here the copy failed.
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}
