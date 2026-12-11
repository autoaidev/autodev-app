/**
 * Shared date formatters. `Date#toLocaleString()` / `toLocaleTimeString(locale,
 * opts)` build a fresh Intl.DateTimeFormat on EVERY call — measurable when done
 * per row of a 300-row events list or per chat bubble (speed audit 2026-12-11:
 * `absLabel` was the top app function at idle). One instance each, created lazily.
 */
let dateTime: Intl.DateTimeFormat | null = null
let hourMinute: Intl.DateTimeFormat | null = null

/** Local date + time — the same fields `toLocaleString()` prints by default. */
export function formatDateTime(d: Date): string {
  dateTime ??= new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric'
  })
  return dateTime.format(d)
}

/** Local HH:MM (2-digit), as `toLocaleTimeString([], { hour, minute: '2-digit' })`. */
export function formatHourMinute(d: Date): string {
  hourMinute ??= new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
  return hourMinute.format(d)
}
