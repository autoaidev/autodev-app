/**
 * sendOutcome — what the two message composers (the Chat tab and the office stream)
 * say after a send. ONE wording for both, and only what the app can know.
 *
 * The office answers a steer with `{delivered, queued, reach, messageId}`:
 *  - a live loop took it            → SENT. Not "delivered": the agent has it only
 *    once its CLI confirms, and the office then stamps the message's `deliveredAt`
 *    (the same Sent → Delivered steps Pixel Office shows).
 *  - `queued`                       → no live loop took it, so it was SAVED AS A TASK.
 *    That is never "busy" (a busy live loop still takes it); `reach` says why.
 *  - an error                       → NOT SENT, in plain words (no URL, no status code).
 *
 * Pure and import-free so node --test can lock the wording (test/sendOutcome.test.mts).
 */

export type SteerReach = 'loop' | 'wake' | 'check' | 'offline'
export type SteerResult =
  | { ok: true; queued?: boolean; reach?: SteerReach; messageId?: string }
  | { error: string }

export type SendTone = 'sent' | 'delivered' | 'saved' | 'err'
export interface SendNote {
  tone: SendTone
  text: string
  /** The feed row to watch for the receiver's confirmation (tone 'sent' only). */
  messageId?: string
}

/** Why a queued message waits, from the office's `reach` (its own queuedNote, shortened). */
export function savedAsTaskText(name: string, reach?: SteerReach): string {
  switch (reach) {
    case 'loop':
      return `Saved as a task — ${name} is online and picks it up from its queue.`
    case 'wake':
      return `Saved as a task — ${name}’s session is listening and will be woken to read it.`
    case 'check':
      return `Saved as a task — ${name} has not seen it yet; it reads it when its session next checks the office.`
    default:
      return `Saved as a task — ${name} isn’t running right now; it picks this up when it starts.`
  }
}

/**
 * A send failure in plain words. Never the raw text: it carries routes and status
 * codes ("POST /api/agents/21/steer → 403").
 */
export function plainSendError(raw: unknown): string {
  const s = String(raw ?? '')
  const code = Number((s.match(/(?:→|->|\bstatus\b|\bHTTP\b)\s*:?\s*(\d{3})\b/i) ?? s.match(/\b([45]\d{2})\b/))?.[1] ?? 0)
  // Signed out while this send was in flight. Not a dead session, and not a
  // reason to reload the office list — say what happened to this message.
  if (/signed out while this was sending/i.test(s)) return 'Signed out while this was sending.'
  if (/not connected to a pixel-office|unauthenticated|session expired|\bexpired\b/i.test(s) || code === 401 || code === 419) {
    return 'Your Pixel Office sign-in has ended. Sign in again, then send it.'
  }
  if (code === 403) return 'You can’t message this agent (read-only access).'
  if (code === 404) return 'This agent is no longer in the office.'
  if (code === 422) return 'Pixel Office did not accept this message.'
  if (code === 429) return 'Too many messages at once. Wait a moment, then send it again.'
  if (code >= 500 && code <= 599) return 'Pixel Office had a problem. Try again in a moment.'
  if (/fetch failed|network|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|timed? ?out|socket|check the office url|could not reach|unreachable/i.test(s)) {
    return 'Couldn’t reach Pixel Office. Check your connection.'
  }
  if (/empty/i.test(s)) return 'There is nothing to send yet.'
  if (/not .*’s|reopen the character/i.test(s)) return 'This conversation belongs to another character. Open the character again.'
  return 'Something went wrong on the way to Pixel Office.'
}

/** The line under/above the composer for one send result. */
export function sendNoteFor(result: SteerResult, name: string): SendNote {
  if ('error' in result) {
    return { tone: 'err', text: `Not sent. ${plainSendError(result.error)} Your message is still in the box.` }
  }
  if (result.queued) return { tone: 'saved', text: savedAsTaskText(name, result.reach) }
  return { tone: 'sent', text: `↗ Sent to ${name}`, ...(result.messageId ? { messageId: result.messageId } : {}) }
}

/** The same note once the office reports the receiver's confirmation for it. */
export function deliveredNote(name: string): SendNote {
  return { tone: 'delivered', text: `✓ Delivered to ${name}` }
}

/**
 * True when the feed says the receiver confirmed the message a 'sent' note is about.
 * Feed ids are `m-<messageId>`.
 */
export function isConfirmed(note: SendNote | null, rows: readonly { id: string; deliveredAt?: number }[]): boolean {
  if (!note || note.tone !== 'sent' || !note.messageId) return false
  const id = `m-${note.messageId}`
  return rows.some((r) => r.id === id && !!r.deliveredAt)
}

/** CSS colour token of a note. */
export function sendToneColor(tone: SendTone): string {
  return tone === 'err' ? 'var(--st-error-bright)' : tone === 'delivered' ? 'var(--st-good-ink)' : 'var(--tx-3)'
}

/** How long a note stays: an error until the next edit; "sent" long enough to see the confirmation. */
export function sendNoteTtlMs(tone: SendTone): number | null {
  return tone === 'err' ? null : tone === 'sent' ? 30_000 : tone === 'saved' ? 12_000 : 6_000
}
