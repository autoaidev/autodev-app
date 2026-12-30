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

export function collapseOfficeHeader(windowWidth: number, rail: boolean): boolean {
  return windowWidth - modernSideWidth(windowWidth, rail) < OFFICE_HEADER_ROOM
}
