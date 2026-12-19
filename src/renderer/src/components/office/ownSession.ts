/**
 * ownSession — the rules for a character run by the user's OWN agent session, and for
 * which pane the office shows. Import-free, so the node tests load it directly.
 *
 * Anything about an existing session (or where it runs) is said only while one is
 * really detected; in every other case the character looks like any other.
 */

/** Mirrors OfficeAgent.ownSession (main/ownSessionPresence.ts OwnSessionInfo). */
export interface OwnSession {
  folder: string
  /** A session of the user's runs in the folder, outside this app. */
  running: boolean
  /** The character is set up to be run by it. */
  setUp: boolean
  /** A terminal of this app runs it. */
  here?: boolean
  /** Where the outside one runs, when known ("VS Code", "a terminal"). */
  place?: string
  lastMessageAt?: number
}

/** A session to look at instead of starting anything. */
export function existingSession(own: OwnSession | undefined): boolean {
  return !!own && own.running && !own.here
}

/** The main button's label for an existing session (null: the character's normal one). */
export function existingSessionLabel(own: OwnSession | undefined, tabOpen: boolean): string | null {
  if (!existingSession(own)) return null
  return tabOpen ? 'Show existing session' : 'Connect to existing session'
}

/** Characters "Connect all" / "Spawn office" may start: offline, not somebody's own
 *  session (that takes the explicit click on the character itself), and not run by a
 *  cloud VM (☁ cloud — never started here). */
export function bulkStartable(a: { online: boolean; ownSession?: OwnSession; cloud?: boolean }): boolean {
  return !a.online && !a.ownSession && !a.cloud
}

/** Said next to this app's terminal once a second session shows up in the folder. */
export function secondCopyNote(own: OwnSession | undefined): string | null {
  if (!own?.here || !own.running) return null
  return `Another session is open in this folder${own.place ? ` in ${own.place}` : ''}. If it’s the same conversation, use only one of them: messages typed in both can get lost.`
}

/** "just now" / "4m ago" / "3h ago" / "2d ago". */
export function sinceLabel(ts: number | undefined, now = Date.now()): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const s = Math.max(0, Math.floor((now - ts) / 1000))
  if (s < 60) return 'just now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`
}

interface PaneTerm { id: string; kind: string; agentId: string }

/**
 * The open tab that shows `focusedId`, or null when that character has none (then its
 * stream is shown). The active tab wins when it is one of theirs; otherwise a terminal,
 * then their session tab, then a loop log. Never another character's tab.
 */
export function paneFor<T extends PaneTerm>(terms: readonly T[], activeId: string, focusedId: string): T | null {
  const own = terms.filter((t) => t.agentId === focusedId)
  return own.find((t) => t.id === activeId) ?? own.find((t) => t.kind === 'pty') ?? own.find((t) => t.kind === 'session') ?? own[0] ?? null
}

/** The tab to show after closing `id`: the character's other tab, else the next one
 *  along, else the previous; null when it was the last. */
export function tabAfterClose<T extends PaneTerm>(terms: readonly T[], id: string): T | null {
  const i = terms.findIndex((t) => t.id === id)
  if (i < 0) return null
  return terms.find((t) => t.id !== id && t.agentId === terms[i].agentId) ?? terms[i + 1] ?? terms[i - 1] ?? null
}
