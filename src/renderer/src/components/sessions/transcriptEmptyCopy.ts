/**
 * What the transcript area says when it has no messages to show. Pure
 * (test/transcriptEmptyCopy.test.mts).
 *
 * It used to say "(empty transcript)" in every case: while the session was still
 * loading, when reading it failed, and for a session whose row in the list said
 * "48 msgs". Only the last of the four cases below is an empty session.
 */
export function transcriptEmptyCopy(o: { loading: boolean; failed: boolean; expected: number }): string {
  if (o.loading) return 'Loading this session…'
  if (o.failed || o.expected > 0) {
    return 'This session could not be read just now. Select it again to retry.'
  }
  return 'No messages in this session yet.'
}
