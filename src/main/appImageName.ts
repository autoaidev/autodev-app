/**
 * Keep a versioned AppImage name working after an update.
 *
 * electron-updater replaces the running AppImage in place only when its file name
 * has no version in it (AutoAIDev-desktop-latest.AppImage). For a versioned name
 * (AutoDev-0.3.164-x86_64.AppImage) it writes the new file under the NEW versioned
 * name, deletes the old file and emits 'appimage-filename-updated'
 * (AppImageUpdater.doInstall). A launcher, .desktop entry or script pinned to the
 * old path then points at nothing.
 *
 * keepAppImageName() runs on that event, before the new AppImage starts:
 *   - symlinks in the same folder that pointed at the old file are repointed at the
 *     new one (so after several updates the original name still resolves in one hop);
 *   - if none did, the old name itself becomes a symlink to the new file.
 * The AppImage runtime sets $APPIMAGE to the real file (not the link), so the next
 * update moves the real file again and repoints that one link: the folder keeps
 * one real file plus, at most, the one original name.
 *
 * Pure Node (no electron): unit-tested in test/autoUpdate.test.mts.
 */
import { lstatSync, readdirSync, readlinkSync, renameSync, symlinkSync, unlinkSync } from 'fs'
import { basename, dirname, join, resolve } from 'path'

/** Point `link` at `target` (relative), replacing what is there in one rename. */
function relink(link: string, target: string): void {
  const tmp = join(dirname(link), `.${basename(link)}.relink-${process.pid}`)
  try { unlinkSync(tmp) } catch { /* not there */ }
  symlinkSync(target, tmp)
  renameSync(tmp, link)
}

export function keepAppImageName(oldPath: string, newPath: string, log: (m: string) => void = () => {}): string[] {
  const changed: string[] = []
  if (!oldPath || !newPath) return changed
  const from = resolve(oldPath)
  const to = resolve(newPath)
  const dir = dirname(from)
  if (from === to || dirname(to) !== dir) return changed
  const target = basename(to)
  try {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      try {
        if (!lstatSync(p).isSymbolicLink()) continue
        if (resolve(dir, readlinkSync(p)) !== from) continue
        relink(p, target)
        changed.push(p)
      } catch { /* unreadable entry: leave it */ }
    }
    if (changed.length === 0) {
      let taken = false
      try { lstatSync(from); taken = true } catch { /* the old name is free */ }
      if (!taken) {
        symlinkSync(target, from)
        changed.push(from)
      }
    }
  } catch (e) {
    log(`could not keep the old AppImage name ${basename(from)}: ${(e as Error)?.message || e}`)
  }
  if (changed.length) log(`${changed.map((p) => basename(p)).join(', ')} → ${target}`)
  return changed
}
