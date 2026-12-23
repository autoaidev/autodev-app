/**
 * Words for "this agent belongs to a Pixel Office, but the app has no office session".
 *
 * That one state ('reconnecting' in deriveOfficeLinkStatus) has two causes, and the
 * app used one sentence for both: "Pixel Office disconnected … Reconnect" and a
 * "reconnecting" pill. For someone who chose "Not now" on the sign-in card nothing
 * was ever connected and nothing is reconnecting, so the app looked broken on its
 * first screen. The two causes get their own words here, and every surface (the
 * header note, the Setup row, the Chat tab) reads them from this one place.
 *
 *   signed out  — the user has not signed in (or signed out). A sign-in ATTEMPT that
 *                 failed (wrong password, cancelled browser sign-in) is still this:
 *                 nothing ended, so nothing says "again".
 *   ended       — a session that was signed in stopped working (expired / refused):
 *                 the office store's `sessionEnded`, not its `authError`, which a
 *                 failed attempt sets too.
 */
export interface OfficeLinkWording {
  kind: 'signed-out' | 'ended'
  /** One line under the agent's header. */
  note: string
  /** The link next to it, and the Chat tab's button. */
  action: string
  /** Hover text for that link. */
  actionHint: string
  /** The Setup row's pill. */
  pill: string
  /** Chat tab, when the conversation cannot be shown. */
  chatTitle: string
  chatBody: string
}

export function officeLinkWording(conn: { sessionEnded: boolean }): OfficeLinkWording {
  const ended = conn.sessionEnded === true
  if (!ended) {
    return {
      kind: 'signed-out',
      note: 'Not signed in to Pixel Office — this agent still runs on this computer',
      action: 'Sign in',
      actionHint: 'Sign in to Pixel Office to see this agent’s office conversation and message it',
      pill: 'not signed in',
      chatTitle: 'Sign in to Pixel Office to see this conversation',
      chatBody:
        'This agent is part of a Pixel Office, and its conversation lives there. Sign in to read it and to message the agent. It keeps running on this computer either way.'
    }
  }
  return {
    kind: 'ended',
    note: 'Your Pixel Office sign-in ended — this agent still runs on this computer',
    action: 'Sign in again',
    actionHint: 'Sign in to Pixel Office again to see this agent’s office conversation and message it',
    pill: 'sign in again',
    chatTitle: 'Sign in to Pixel Office again',
    chatBody:
      'Your Pixel Office sign-in ended, so this conversation is paused. Sign in again to read it and to message the agent. It keeps running on this computer.'
  }
}
