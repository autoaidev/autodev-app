/**
 * A write that was sent under a sign-in which ended before the response arrived
 * (logout or account switch). This is not a dead session: the new sign-in, if
 * any, is fine, and the renderer must show this sentence instead of treating it
 * as "session expired" and reloading the office list.
 */
export const SIGNED_OUT_MID_SEND = 'Signed out while this was sending.'
