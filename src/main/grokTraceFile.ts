/**
 * grok's `trace --local -o <file>` sometimes writes `<file>.tar.gz` (or, for a
 * `.zip` choice, the name with `.zip` stripped plus `.tar.gz`) instead of the
 * file the user chose. Only a sibling that was not already on disk may be
 * moved onto that file. Anything grok just created beside it is removed, so
 * an ungranted path is not left behind. A file that was already there is
 * left alone — including one that merely shares the stripped `.tar.gz` name.
 */
import { closeSync, constants, lstatSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const NOFOLLOW = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0

function withoutTrailingSep(p: string): string {
  const stripped = p.replace(/[/\\]+$/, '')
  return stripped || p
}

/**
 * Lexical path of the file the user named. `path.resolve` drops `.` and `..`
 * without following a symlink, so `link/.` and `link/foo/..` still name `link`.
 */
function outputLeaf(dest: string): string {
  return resolve(withoutTrailingSep(dest))
}

/**
 * The save dialog named `dest`. Refuse when that path is already a symlink
 * (a trailing slash does not hide it). When it is missing, create a regular
 * file exclusively so the later write does not open a link planted in between.
 */
export function claimTraceOutput(dest: string): { ok: true; created: boolean } | { error: string } {
  const leaf = outputLeaf(dest)
  const refused = { error: 'Refusing to write a path outside a workspace or app folder.' }
  try {
    const st = lstatSync(leaf)
    if (st.isSymbolicLink() || !st.isFile()) return refused
    return { ok: true, created: false }
  } catch { /* not there yet */ }
  try {
    const fd = openSync(leaf, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600)
    closeSync(fd)
    return { ok: true, created: true }
  } catch {
    return refused
  }
}

/**
 * Put the finished trace at `dest`. `rename` replaces a symlink without
 * following it, so a link planted on the granted path is not written through.
 * A cross-device rename copies through an `O_NOFOLLOW` fd instead.
 */
export function installTraceFile(src: string, dest: string): void {
  const leaf = outputLeaf(dest)
  try {
    renameSync(src, leaf)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'EXDEV') throw err
    const data = readFileSync(src)
    let fd: number
    try {
      fd = openSync(leaf, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NOFOLLOW, 0o600)
    } catch (openErr) {
      const openCode = (openErr as NodeJS.ErrnoException).code
      if (openCode !== 'ELOOP' && openCode !== 'EEXIST') throw openErr
      try {
        if (lstatSync(leaf).isSymbolicLink()) rmSync(leaf, { force: true })
      } catch { /* already gone */ }
      fd = openSync(leaf, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600)
    }
    try { writeSync(fd, data) } finally { closeSync(fd) }
    rmSync(src, { force: true })
  }
  const st = lstatSync(leaf)
  if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
    throw new Error('trace output is not a regular file')
  }
}

/** After a tool writes `dest`: a symlink is removed (the link only) and is not success. */
export function committedTraceFile(dest: string): { ok: true } | { error: string } {
  const leaf = outputLeaf(dest)
  const refused = 'Refusing to write a path outside a workspace or app folder.'
  try {
    const st = lstatSync(leaf)
    if (st.isSymbolicLink()) {
      try { rmSync(leaf, { force: true }) } catch { /* link only */ }
      return { error: refused }
    }
    if (!st.isFile() || st.size === 0) return { error: 'Backup export failed' }
  } catch {
    return { error: 'Backup export failed' }
  }
  return { ok: true }
}

export function grokTraceSiblings(out: string): string[] {
  const names = new Set<string>()
  names.add(`${out}.tar.gz`)
  if (!/\.(tar\.gz|tgz)$/i.test(out)) {
    names.add(out.replace(/\.zip$/i, '') + '.tar.gz')
  }
  const dir = dirname(out)
  return [...names].filter((s) => s !== out && dirname(s) === dir)
}

/** Siblings that already exist, so a later export does not treat them as grok's output. */
export function existingGrokTraceSiblings(out: string): Set<string> {
  const found = new Set<string>()
  for (const s of grokTraceSiblings(out)) {
    try { lstatSync(s); found.add(s) } catch { /* not there yet */ }
  }
  return found
}

function nonEmptyFile(p: string): boolean {
  try {
    const st = lstatSync(p)
    return st.isFile() && !st.isSymbolicLink() && st.size > 0
  } catch { return false }
}

/**
 * After grok exits 0: if `out` is missing or empty, move one sibling grok just
 * created onto it. Then delete every sibling grok just created. `out` must be
 * a non-empty regular file. A symlink at `out` is replaced by that move, or
 * removed (the link only) when there is nothing to adopt. A sibling that
 * already existed is neither moved nor deleted.
 */
export function finishGrokTraceFile(out: string, preexisting: ReadonlySet<string>): { ok: true } | { error: string } {
  const siblings = grokTraceSiblings(out)
  if (!nonEmptyFile(out)) {
    const fresh = siblings.find((s) => !preexisting.has(s) && nonEmptyFile(s))
    if (fresh) {
      try { renameSync(fresh, out) } catch { /* verified below */ }
    }
  }
  for (const s of siblings) {
    if (preexisting.has(s) || s === out) continue
    try { lstatSync(s) } catch { continue }
    try { rmSync(s, { force: true }) } catch { /* best effort */ }
  }
  try {
    const st = lstatSync(out)
    if (st.isSymbolicLink()) {
      try { rmSync(out, { force: true }) } catch { /* link only */ }
      return { error: 'grok reported success but the trace file is missing or empty.' }
    }
    if (!st.isFile() || st.size === 0) {
      return { error: 'grok reported success but the trace file is missing or empty.' }
    }
  } catch {
    return { error: 'grok trace file could not be verified.' }
  }
  return { ok: true }
}
