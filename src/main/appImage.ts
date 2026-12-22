/**
 * AppImage helpers for the updater (autoUpdate.ts). Pure Node, no electron:
 * unit-tested in test/autoUpdate.test.mts.
 *
 * runningFromAppImage — is THIS process the AppImage that $APPIMAGE names?
 *   $APPIMAGE / $APPDIR are inherited by every child process. A non-AppImage copy
 *   (linux-unpacked, the npm launcher's extracted run) started from a terminal
 *   inside another AppImage sees the OTHER AppImage's $APPIMAGE, and electron-
 *   updater's AppImageUpdater would then delete and replace that file. Only trust
 *   it when our own executable lives inside the mounted $APPDIR.
 *
 * keepAppImageName — keep a versioned AppImage name working after an update.
 *   electron-updater replaces the running AppImage in place only when its file name
 *   has no version in it (AutoAIDev-desktop-latest.AppImage). For a versioned name
 *   (AutoDev-0.3.164-x86_64.AppImage) it writes the new file under the NEW versioned
 *   name, deletes the old file and emits 'appimage-filename-updated'
 *   (AppImageUpdater.doInstall). A launcher, .desktop entry or script pinned to the
 *   old path then points at nothing. On that event (before the new AppImage starts):
 *     - links WE made earlier (recorded with their target in `stateFile`, and still
 *       pointing where we left them) that point at the old file are repointed at
 *       the new one, so the original name keeps resolving in one hop;
 *     - otherwise, or while any other link in that folder still refers to the old
 *       name, the old name itself becomes a link to the new file.
 *   Links the user made are only ever read, never changed. The AppImage runtime
 *   sets $APPIMAGE to the real file (not a link), so the next update moves the real
 *   file again: the folder keeps one real file plus the names something refers to.
 */
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path'

const real = (p: string): string => { try { return realpathSync(p) } catch { return resolve(p) } }

/** True when $APPIMAGE is set and this executable runs from inside the mounted $APPDIR. */
export function runningFromAppImage(env: NodeJS.ProcessEnv = process.env, execPath: string = process.execPath): boolean {
  const appImage = env['APPIMAGE']
  const appDir = env['APPDIR']
  if (!appImage || !appDir || !execPath) return false
  const rel = relative(real(appDir), real(execPath))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

type LinkState = Record<string, string> // link path → the target we set

function readState(file: string | undefined): LinkState {
  if (!file) return {}
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { links?: unknown }
    const out: LinkState = {}
    if (j && typeof j.links === 'object' && j.links) {
      for (const [k, v] of Object.entries(j.links as Record<string, unknown>)) if (typeof v === 'string') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}
function writeState(file: string | undefined, state: LinkState): void {
  if (!file) return
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify({ links: state }, null, 2))
  renameSync(tmp, file)
}
const linkTarget = (p: string): string | null => {
  try { return lstatSync(p).isSymbolicLink() ? readlinkSync(p) : null } catch { return null }
}

/** Point `link` at `target` (relative), replacing our old link in one rename. */
function relink(link: string, target: string): void {
  const tmp = join(dirname(link), `.${basename(link)}.relink-${process.pid}`)
  try { unlinkSync(tmp) } catch { /* not there */ }
  symlinkSync(target, tmp)
  renameSync(tmp, link)
}

export function keepAppImageName(
  oldPath: string,
  newPath: string,
  opts: { stateFile?: string; log?: (m: string) => void } = {}
): string[] {
  const log = opts.log ?? (() => {})
  const changed: string[] = []
  if (!oldPath || !newPath) return changed
  const from = resolve(oldPath)
  const to = resolve(newPath)
  const dir = dirname(from)
  if (from === to || dirname(to) !== dir) return changed
  const target = basename(to)
  const state = readState(opts.stateFile)
  try {
    // Our links: still pointing exactly where we left them. Anything else is the user's.
    let oursRepointed = 0
    for (const [link, setTo] of Object.entries(state)) {
      const now = linkTarget(link)
      if (now !== setTo) { delete state[link]; continue } // removed or changed by the user: not ours any more
      if (dirname(link) !== dir || resolve(dir, now) !== from) continue
      relink(link, target)
      state[link] = target
      changed.push(link)
      oursRepointed++
    }
    // Does anything else in the folder still refer to the old name? (read only)
    let othersReferToOld = false
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (p in state) continue
      const t = linkTarget(p)
      if (t !== null && resolve(dir, t) === from) { othersReferToOld = true; break }
    }
    if (oursRepointed === 0 || othersReferToOld) {
      if (linkTarget(from) === null) {
        let taken = false
        try { lstatSync(from); taken = true } catch { /* the old name is free */ }
        if (!taken) {
          symlinkSync(target, from)
          state[from] = target
          changed.push(from)
        }
      }
    }
    writeState(opts.stateFile, state)
  } catch (e) {
    log(`could not keep the old AppImage name ${basename(from)}: ${(e as Error)?.message || e}`)
  }
  if (changed.length) log(`${changed.map((p) => basename(p)).join(', ')} → ${target}`)
  return changed
}
