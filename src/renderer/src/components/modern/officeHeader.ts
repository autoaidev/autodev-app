/**
 * When the Modern office header runs out of room it stays on one line: the
 * title ellipsizes, and the secondary actions move into the header's ··· menu.
 * The view switch and Connect stay inline.
 *
 * Room is the content width (window minus the sidebar the skin actually paints).
 */
export const OFFICE_HEADER_ROOM = 900

/** Sidebar width at this window size. Matches modern.css (272 / 248 / 56 rail). */
export function modernSideWidth(windowWidth: number, rail: boolean): number {
  if (rail) return 56
  if (windowWidth <= 1279) return 248
  return 272
}

/**
 * The other-account note ("Jordan's office · runs under that account on this
 * computer") and "Run it here anyway" need about this much more room. Without it
 * a 1180-1440 window pushed ··· off the screen and squeezed the title to nothing.
 */
export const OTHER_ACCOUNT_ROOM = 460

/** Below this the "2/3 live" count gives its room to the title (the sidebar row and the title tooltip still have it). */
export const OFFICE_HEADER_TIGHT = 640

export function officeContentWidth(windowWidth: number, rail: boolean): number {
  return windowWidth - modernSideWidth(windowWidth, rail)
}

export function collapseOfficeHeader(windowWidth: number, rail: boolean, otherAccount = false): boolean {
  return officeContentWidth(windowWidth, rail) < OFFICE_HEADER_ROOM + (otherAccount ? OTHER_ACCOUNT_ROOM : 0)
}

export function tightOfficeHeader(windowWidth: number, rail: boolean): boolean {
  return officeContentWidth(windowWidth, rail) < OFFICE_HEADER_TIGHT
}
