/**
 * Workspace-root + disk-usage helpers shared by Settings (Workspace folder), the
 * Office view (spawn target line), Make-app (folder prefill) and the disk-usage
 * buttons. Pure formatting — the data comes from window.api (preload contract,
 * "Workspace root" block in src/preload/index.ts).
 */
// Types derived from the preload bridge (window.api) — the web project can't import
// src/preload/index.ts directly (composite tsconfig), but Window['api'] is typed.
type Api = Window['api']
type Res<K extends keyof Api> = Api[K] extends (...a: never[]) => Promise<infer R> ? R : never
export type WorkspaceRootInfo = Res<'workspaceRootInfo'>
export type DiskSpace = NonNullable<WorkspaceRootInfo['space']>
export type WorkspaceRootCheck = Res<'workspaceCheckRoot'>
export type WorkspaceRootCheckOk = Extract<WorkspaceRootCheck, { ok: true }>
export type WorkspaceSetRootResult = Res<'workspaceSetRoot'>
export type WorkspaceMoveProgress = Parameters<Parameters<Api['onWorkspaceMoveProgress']>[0]>[0]
export type DiskUsageResult = Exclude<Res<'diskUsage'>, { error: string }>
export type DiskUsageEntry = DiskUsageResult['top'][number]
export type OfficeTarget = Res<'workspaceOfficeTarget'>

const GB = 1024 * 1024 * 1024
/** Below this much free space the drive reads as "getting full" (amber). */
export const LOW_SPACE_BYTES = 10 * GB
/** Below this much free space the drive reads as "almost full" (red). */
export const CRITICAL_SPACE_BYTES = 2 * GB

/** Human bytes: "0 B", "812 B", "4.2 KB", "210 MB", "1.4 GB", "2.1 TB".
 *  One decimal under 10 of a unit, none above — compact but never misleading. */
export function formatBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n < 0) return '—'
  if (n < 1024) return `${Math.round(n)} B`
  const units = ['KB', 'MB', 'GB', 'TB', 'PB']
  let v = n / 1024
  let u = 0
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++ }
  const s = v < 10 ? v.toFixed(1).replace(/\.0$/, '') : String(Math.round(v))
  return `${s} ${units[u]}`
}

/** "12,345" — grouped integer for file counts. */
export function formatCount(n: number): string {
  try { return Math.round(n).toLocaleString() } catch { return String(Math.round(n)) }
}

export type SpaceLevel = 'ok' | 'low' | 'critical' | 'unknown'

/** How worried to be about a drive's free space. */
export function spaceLevel(space: DiskSpace | null | undefined): SpaceLevel {
  if (!space || !Number.isFinite(space.free) || space.free < 0) return 'unknown'
  if (space.free < CRITICAL_SPACE_BYTES) return 'critical'
  if (space.free < LOW_SPACE_BYTES) return 'low'
  return 'ok'
}

/** Text colour token for a space level (calm grey when fine). */
export function spaceColor(level: SpaceLevel): string {
  if (level === 'critical') return 'var(--st-error-bright)'
  if (level === 'low') return 'var(--st-warn-ink)'
  return 'var(--tx-dim)'
}

/** "182 GB free of 476 GB" / "182 GB free" / '' when unknown. */
export function formatSpace(space: DiskSpace | null | undefined): string {
  if (!space || !Number.isFinite(space.free) || space.free < 0) return ''
  const total = Number.isFinite(space.total) && space.total > 0 ? ` of ${formatBytes(space.total)}` : ''
  return `${formatBytes(space.free)} free${total}`
}

/** A plain-English warning for a low/critical drive, '' when fine/unknown. */
export function spaceWarning(space: DiskSpace | null | undefined): string {
  const level = spaceLevel(space)
  if (level === 'critical') return 'This drive is almost full — agents may fail to install packages or save files.'
  if (level === 'low') return 'This drive is getting full — big projects (node_modules, builds) can fill it quickly.'
  return ''
}

/** True for errors caused by the workspace folder itself (drive missing, folder
 *  not usable) — callers add a "Change in Settings" link next to them. */
export function isWorkspaceFolderError(msg: string | null | undefined): boolean {
  return !!msg && /workspace folder|already contains other files|drive connected/i.test(msg)
}

const IS_WINDOWS = typeof navigator !== 'undefined' &&
  (/^win/i.test(navigator.platform || '') || /windows/i.test(navigator.userAgent || ''))

/** Example paths in messages from the main process are Windows-style ("D:\\AutoDev");
 *  on macOS/Linux show a home-folder example instead so the hint makes sense. */
export function localizeHint<T extends string | undefined | null>(s: T): T {
  if (!s || IS_WINDOWS) return s
  return s.replace(/\b[A-Z]:\\AutoDev\b/g, '~/AutoDev') as T
}

/** Strip trailing path separators (either style) for display / comparison. */
export function trimSep(p: string): string {
  return p.replace(/[\\/]+$/, '') || p
}

/** Loose same-path check (trailing separators + Windows case-insensitivity). */
export function samePath(a: string, b: string): boolean {
  const na = trimSep(a.trim()).replace(/\\/g, '/')
  const nb = trimSep(b.trim()).replace(/\\/g, '/')
  if (na === nb) return true
  // Drive-letter paths are case-insensitive on Windows.
  return /^[a-z]:\//i.test(na) && na.toLowerCase() === nb.toLowerCase()
}

/** An old→new workspace path pair from a workspace-folder move. */
export type PathRemap = { from: string; to: string }

/**
 * Where `p` lives after a move: exact match first, then the longest `from` that is a
 * parent folder (so a cwd inside a moved workspace follows it). undefined = unmoved.
 */
export function remapPath(p: string | undefined | null, map: readonly PathRemap[]): string | undefined {
  if (!p || !map.length) return undefined
  const norm = (x: string): string => trimSep(x.trim()).replace(/\\/g, '/')
  const np = norm(p)
  const ci = /^[a-z]:\//i.test(np)
  const eq = (a: string, b: string): boolean => (ci ? a.toLowerCase() === b.toLowerCase() : a === b)
  for (const m of map) if (eq(norm(m.from), np)) return m.to
  let best: PathRemap | undefined
  let bestLen = -1
  for (const m of map) {
    const f = norm(m.from)
    const head = np.slice(0, f.length)
    if (np.length > f.length && np[f.length] === '/' && eq(head, f) && f.length > bestLen) { best = m; bestLen = f.length }
  }
  if (!best) return undefined
  const rest = p.trim().slice(bestLen + 1) // keep the original separators of the tail
  return joinPath(best.to, rest)
}

/** Join a dir and a child name with the dir's own separator style. */
export function joinPath(dir: string, child: string): string {
  const d = trimSep(dir)
  const sep = d.includes('\\') && !d.includes('/') ? '\\' : '/'
  return `${d}${sep}${child}`
}

/** "just now" / "3 min ago" / "2 h ago" for a cached measurement. */
export function agoShort(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (s < 45) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  return `${Math.round(m / 60)} h ago`
}

/**
 * Tiny pub/sub so any screen can ask Settings to bring a section into view
 * (e.g. Office → "Change in Settings" lands on the Workspace folder row). Settings
 * is a keep-alive layer, so it both consumes a pending request on mount AND listens
 * for later ones.
 */
export type SettingsTarget = 'workspace-folder' | 'cloud-agents'
let pendingSettingsTarget: SettingsTarget | null = null
const settingsListeners = new Set<(t: SettingsTarget) => void>()
export function requestSettingsFocus(t: SettingsTarget): void {
  pendingSettingsTarget = t
  for (const fn of settingsListeners) fn(t)
}
/** Consume a pending focus, only when it is `expect` (so one section cannot steal another's). */
export function takeSettingsFocus(expect?: SettingsTarget): SettingsTarget | null {
  const t = pendingSettingsTarget
  if (!t || (expect && t !== expect)) return null
  pendingSettingsTarget = null
  return t
}
export function onSettingsFocus(fn: (t: SettingsTarget) => void): () => void {
  settingsListeners.add(fn)
  return () => { settingsListeners.delete(fn) }
}
