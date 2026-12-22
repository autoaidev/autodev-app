/**
 * Pure helpers for the Modern skin's conversation (unit-tested in
 * test/skins.test.mts): where a centred time separator goes, and what it says.
 *
 * Classic prints a time on every bubble. Modern prints one per GROUP of messages:
 * before the first message, and again whenever more than `gapMs` passed since the
 * previous one or the day changed.
 */
export interface Timed {
  id: string
  at?: string | number
}

const ms = (at: string | number | undefined): number => {
  if (at == null || at === '') return NaN
  const t = new Date(at).getTime()
  return Number.isFinite(t) ? t : NaN
}

const sameDay = (a: number, b: number): boolean => {
  const x = new Date(a)
  const y = new Date(b)
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate()
}

/** Ids of the messages that start a new time group. Messages with no usable
 *  timestamp never start one and do not move the clock. */
export function groupStarts(messages: readonly Timed[], gapMs = 10 * 60_000): Set<string> {
  const out = new Set<string>()
  let prev = NaN
  for (const m of messages) {
    const t = ms(m.at)
    if (Number.isNaN(t)) continue
    if (Number.isNaN(prev) || t - prev > gapMs || !sameDay(prev, t)) out.add(m.id)
    prev = t
  }
  return out
}

/** "10:02 AM" today, "Yesterday 10:02 AM", otherwise "Dec 18, 10:02 AM". */
export function groupLabel(at: string | number | undefined, now: number, hourMinute: (d: Date) => string): string {
  const t = ms(at)
  if (Number.isNaN(t)) return ''
  const d = new Date(t)
  const time = hourMinute(d)
  if (sameDay(t, now)) return time
  const y = new Date(now)
  y.setDate(y.getDate() - 1)
  if (sameDay(t, y.getTime())) return `Yesterday ${time}`
  const day = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) })
  return `${day}, ${time}`
}

/**
 * Could this message need folding? Only a cheap PRE-FILTER: the real decision is
 * measured in the pane (ChatTab's Foldable shows "Show more" only when the laid-out
 * text is actually cut off). This just keeps ordinary short bubbles free of any
 * measuring: under 300 characters and under 7 lines can never exceed the fold height.
 */
export function mayNeedFold(text: string | null | undefined, minChars = 300, minLines = 7): boolean {
  if (!text) return false
  if (text.length >= minChars) return true
  let lines = 1
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10 && ++lines >= minLines) return true
  return false
}
