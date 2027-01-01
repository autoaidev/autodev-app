/**
 * Classic Office, Team view: how the columns to the right of the office list share
 * the width. The conversation is what the user came for, so it keeps a readable
 * minimum and the two side columns give way first:
 *
 *   1. the Events rail narrows (never below its own minimum, never wider than the
 *      width the user dragged it to),
 *   2. then the character list drops its wide margin,
 *   3. then the character list shows avatars only.
 *
 * Before this the list (280) and the rail (320) were fixed, so at the default
 * 1180px window the conversation was under 300px wide and at the 900px minimum it
 * was about 20px — the messages could not be read.
 */
export const CHAT_LIST_W = 280
export const CHAT_LIST_NARROW_W = 208
export const CHAT_LIST_ICON_W = 56
export const EVENTS_MIN_W = 220
/** The narrowest the conversation is allowed to get while a side column can still give. */
export const CONVERSATION_MIN_W = 400
/** A draggable divider between two panes. */
export const SPLITTER_W = 6

export interface TeamLayout {
  /** Width of the character list; 0 when the view has no list (Cards, Table). */
  listW: number
  /** The character list shows avatars only. */
  compactList: boolean
  /** Width of the Events rail; 0 when it is off. */
  eventsW: number
}

/**
 * @param available   width of the office detail pane (window minus the office list)
 * @param eventsPref  the Events rail width the user chose
 * @param eventsOn    the Events rail is shown
 * @param hasList     the view has a character list (Chat mode)
 */
export function teamLayout(available: number, eventsPref: number, eventsOn: boolean, hasList: boolean): TeamLayout {
  const room = Math.max(0, available - (eventsOn ? SPLITTER_W : 0))
  const eventsFor = (listW: number): number =>
    eventsOn ? Math.round(Math.min(eventsPref, Math.max(EVENTS_MIN_W, room - listW - CONVERSATION_MIN_W))) : 0
  const fits = (listW: number): boolean => room - listW - eventsFor(listW) >= CONVERSATION_MIN_W

  if (!hasList) return { listW: 0, compactList: false, eventsW: eventsFor(0) }
  for (const listW of [CHAT_LIST_W, CHAT_LIST_NARROW_W]) {
    if (fits(listW)) return { listW, compactList: false, eventsW: eventsFor(listW) }
  }
  return { listW: CHAT_LIST_ICON_W, compactList: true, eventsW: eventsFor(CHAT_LIST_ICON_W) }
}
