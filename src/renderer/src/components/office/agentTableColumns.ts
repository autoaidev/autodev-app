/**
 * Column widths of the office agents table. Pure (no imports), so the node tests load it.
 *
 * Every column wants the width of its content (measured by useColumnWidths). When all
 * of them fit, each gets that, and spare width is shared out between the columns that
 * hold text — never given to an empty Current task. When they don't fit, long text gives
 * way first, down to the width at which it still reads on two lines; the name is the last
 * to shrink, and past that the table scrolls sideways in its own box.
 *
 * What the user sets by hand is kept as a wish, per column: a width, or 'fit' (always as
 * wide as its content). It is applied to whatever window and roster there is now and never
 * rewritten by a small window. A hand-set column takes its room from the long texts or
 * makes the table scroll, never from the name. Until the window or the content changes,
 * the columns left of it also `hold` the width they had, so the edge stays where it was
 * dropped.
 */
export type ColumnKey = 'name' | 'role' | 'provider' | 'status' | 'folder' | 'task'
export const COLUMNS: readonly ColumnKey[] = ['name', 'role', 'provider', 'status', 'folder', 'task']
export const COLUMN_LABEL: Record<ColumnKey, string> = { name: 'Name', role: 'Role', provider: 'Provider', status: 'Status', folder: 'Folder', task: 'Current task' }

export interface ColumnWishes {
  set: Partial<Record<ColumnKey, number | 'fit'>>
}
export const NO_WISHES: ColumnWishes = { set: {} }

/** Narrowest / widest a column can be made by hand. */
export const MIN_WIDTH: Record<ColumnKey, number> = { name: 96, role: 64, provider: 72, status: 84, folder: 80, task: 88 }
export const MAX_WIDTH = 900
/** Widest a column gets by itself; longer text wraps instead of pushing the rest away. */
const AUTO_MAX: Record<ColumnKey, number> = { name: 380, role: 300, provider: 200, status: 190, folder: 360, task: 460 }
/** How narrow it may get by itself when there isn't room for everything. */
const SOFT_MIN: Record<ColumnKey, number> = { name: 150, role: 104, provider: 96, status: 112, folder: 132, task: 150 }
/** Of the name column: the avatar, the pin and the padding around the text. */
const NAME_EXTRA = 80
/** Order of giving way; the name has its own, last step. */
const GIVE_WAY: readonly ColumnKey[] = ['task', 'role', 'folder', 'status', 'provider']

const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n))
export const clampWidth = (key: ColumnKey, n: number): number => Math.round(clamp(n, MIN_WIDTH[key], MAX_WIDTH))

export interface LayoutInput {
  /** Width of each column's content on one line, padding included. */
  natural: Record<ColumnKey, number>
  /** Width of the box the table sits in. */
  avail: number
  /** Width of the columns that can't be resized: the checkbox, and the buttons. */
  fixed: number
  /** Of `fixed`: the buttons, which stay in view while the rest scrolls. */
  pinned: number
  wishes: ColumnWishes
  /** Widths to keep exactly, of columns the user didn't set (see resizeColumn). */
  hold?: Partial<Record<ColumnKey, number>>
  /** Nobody has a task: the column is only its heading. */
  taskEmpty: boolean
}

export interface Layout {
  width: Record<ColumnKey, number>
  /** The whole table. Wider than `avail` = it scrolls sideways. */
  total: number
  /** Width left over once every column has enough (the buttons' column takes it). */
  spare: number
}

const roundDown = (n: number): number => Math.floor(n + 0.001)

/** Widest a hand-set column may be in this box: the name and the buttons stay in view while
 *  the rest scrolls, so the name must leave something of it to see. */
export function widest(key: ColumnKey, avail: number, pinned: number): number {
  return key === 'name' ? Math.min(MAX_WIDTH, Math.max(MIN_WIDTH.name, avail - pinned - 120)) : MAX_WIDTH
}

export function layoutColumns(i: LayoutInput): Layout {
  const width = {} as Record<ColumnKey, number>
  const auto = new Set<ColumnKey>()
  for (const k of COLUMNS) {
    const own = Math.ceil(i.natural[k])
    const wish = i.wishes.set[k]
    if (wish === 'fit') width[k] = clampWidth(k, own)
    else if (wish !== undefined) width[k] = clampWidth(k, wish)
    else { width[k] = Math.max(MIN_WIDTH[k], Math.min(AUTO_MAX[k], own)); auto.add(k) }
    const hold = i.hold?.[k]
    if (wish !== undefined) width[k] = Math.min(width[k], widest(k, i.avail, i.pinned))
    else if (hold !== undefined) { width[k] = clampWidth(k, hold); auto.delete(k) }
  }
  // The name keeps what it would have without any hand-set column.
  const name = auto.has('name') && hasWishes(i.wishes) ? Math.min(width.name, layoutColumns({ ...i, wishes: NO_WISHES, hold: undefined }).width.name) : 0
  const sum = (): number => COLUMNS.reduce((n, k) => n + width[k], i.fixed)

  let room = i.avail - sum()
  if (room < 0) {
    // Shrink what isn't set by hand, each towards two lines of text.
    const give = (keys: readonly ColumnKey[], least: (k: ColumnKey) => number): void => {
      const can = keys.filter((k) => auto.has(k)).map((k) => ({ k, by: Math.max(0, width[k] - least(k)) }))
      const all = can.reduce((n, c) => n + c.by, 0)
      if (!all || room >= 0) return
      const part = Math.min(1, -room / all)
      for (const c of can) width[c.k] -= part === 1 ? c.by : Math.ceil(c.by * part)
      room = i.avail - sum()
    }
    const twoLines = (k: ColumnKey): number => Math.min(width[k], Math.max(SOFT_MIN[k], Math.ceil(width[k] * 0.55)))
    const wanted = { ...width }
    const shrink = (): void => {
      give(GIVE_WAY, twoLines)
      give(GIVE_WAY, (k) => Math.min(width[k], SOFT_MIN[k]))
    }
    shrink()
    if (room < 0 && auto.has('name')) {
      // The name goes on two lines, all the way: the others get what that frees.
      Object.assign(width, wanted)
      width.name = Math.min(width.name, Math.max(name, SOFT_MIN.name, Math.ceil((width.name - NAME_EXTRA) * 0.6) + NAME_EXTRA))
      room = i.avail - sum()
      shrink()
    }
    if (room < 0) {
      // It scrolls then, so there is no point in cutting text as well. The name and the
      // buttons stay in view meanwhile and must leave something of the rest to see.
      for (const k of GIVE_WAY) { width[k] = wanted[k]; if (auto.has(k)) width[k] = twoLines(k) }
      width.name = Math.min(width.name, widest('name', i.avail, i.pinned))
      room = i.avail - sum()
    }
  } else {
    // Spare width, in proportion, to the columns the user hasn't touched.
    const grow = COLUMNS.filter((k) => auto.has(k) && !(k === 'task' && i.taskEmpty))
    const base = grow.reduce((n, k) => n + width[k], 0)
    if (room > 0 && base) {
      const spare = room
      for (const k of grow) { const more = roundDown(spare * width[k] / base); width[k] += more; room -= more }
    }
  }
  return { width, total: Math.max(i.avail, sum()), spare: Math.max(0, room) }
}

/** `key` was given `to` while the columns were `now` wide: the new wishes, and what the
 *  columns left of it hold so that its edge doesn't move. */
export function resizeColumn(w: ColumnWishes, key: ColumnKey, to: number | 'fit', now: Record<ColumnKey, number>): { wishes: ColumnWishes; hold: Partial<Record<ColumnKey, number>> } {
  const set = { ...w.set, [key]: to === 'fit' ? 'fit' as const : clampWidth(key, to) }
  const hold: Partial<Record<ColumnKey, number>> = {}
  // (Up to the last hand-set column: the ones after it take up what changes.)
  const last = Math.max(...COLUMNS.map((k, n) => (set[k] === undefined ? -1 : n)))
  COLUMNS.slice(0, last).forEach((k) => { if (set[k] === undefined) hold[k] = Math.round(now[k]) })
  return { wishes: { set }, hold }
}

export const hasWishes = (w: ColumnWishes): boolean => Object.keys(w.set).length > 0

/** Stored wishes → known columns and sane numbers only; anything else is dropped. */
export function parseWishes(text: string | null | undefined): ColumnWishes {
  const out: ColumnWishes = { set: {} }
  let v: unknown
  try { v = JSON.parse(text ?? '') } catch { return out }
  const set = v && typeof v === 'object' ? (v as { set?: unknown }).set : undefined
  if (!set || typeof set !== 'object') return out
  for (const k of COLUMNS) {
    const s = Object.prototype.hasOwnProperty.call(set, k) ? (set as Record<string, unknown>)[k] : undefined
    if (s === 'fit') out.set[k] = 'fit'
    else if (typeof s === 'number' && Number.isFinite(s) && s > 0) out.set[k] = clampWidth(k, s)
  }
  return out
}
