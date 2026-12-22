/**
 * What the office said about a steer (`201 {delivered, queued, taskId, reach, messageId}`).
 * - `queued`: no live loop took it, so it became a TASK the character reads later.
 *   Never "busy": a busy live loop still gets `delivered`.
 * - `reach`: how the character can be reached right now (loop / wake / check /
 *   offline) — why it was queued, in the office's own terms.
 * - `messageId`: the ⚡ feed row. The office stamps its `deliveredAt` once the CLI
 *   confirms it; until then the message is only SENT.
 */
export interface SteerAnswer {
  ok: true
  queued?: boolean
  reach?: 'loop' | 'wake' | 'check' | 'offline'
  messageId?: string
}
export function steerAnswerOf(data: any): SteerAnswer {
  const out: SteerAnswer = { ok: true }
  if (data?.queued === true) out.queued = true
  const reach = data?.reach
  if (reach === 'loop' || reach === 'wake' || reach === 'check' || reach === 'offline') out.reach = reach
  if (data?.messageId != null && String(data.messageId)) out.messageId = String(data.messageId)
  return out
}
