// macOS self-update needs a Developer ID signature: Squirrel.Mac refuses to apply
// an update to an unsigned or ad-hoc signed app. Such a copy is put in notify
// mode: the new version is offered once, and Download opens its disk image.
import { spawnSync } from 'child_process'
import { resolve } from 'path'

/** True when `codesign -dv` output names a Developer ID Application authority. */
export function developerIdSigned(codesignOutput: string): boolean {
  return /^Authority=Developer ID Application:/m.test(codesignOutput)
}

/** The .app bundle that holds `execPath` (…/AutoDev.app/Contents/MacOS/AutoDev). */
export function macBundleOf(execPath: string): string {
  return resolve(execPath, '..', '..', '..')
}

/** Disk image of `version` for this Mac, named as electron-builder.yml `mac.artifactName` builds it. */
export function macDmgUrl(base: string | null, version: string, arch: string): string | null {
  if (!base) return null
  const a = arch === 'arm64' ? 'arm64' : 'x64'
  return `${base}/AutoDev-${encodeURIComponent(version)}-${a}-mac.dmg`
}

/** Can this running Mac app apply an update itself? Any failure counts as no. */
export function macCanSelfUpdate(execPath: string, run: (bundle: string) => string = codesignDetails): boolean {
  try {
    return developerIdSigned(run(macBundleOf(execPath)))
  } catch {
    return false
  }
}

function codesignDetails(bundle: string): string {
  // codesign -dv writes its details to stderr.
  const r = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=2', bundle], { encoding: 'utf8', timeout: 5000 })
  if (r.error) throw r.error
  return `${r.stdout ?? ''}\n${r.stderr ?? ''}`
}
