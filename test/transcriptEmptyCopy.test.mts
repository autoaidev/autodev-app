/**
 * The transcript area with no messages: loading, failed and empty are three
 * different things. It used to say "(empty transcript)" for all of them.
 * Run: `npm test`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { transcriptEmptyCopy } from '../src/renderer/src/components/sessions/transcriptEmptyCopy.ts'

test('while the messages are being read it says so', () => {
  assert.equal(transcriptEmptyCopy({ loading: true, failed: false, expected: 48 }), 'Loading this session…')
  // Loading wins: a failure from an earlier open is stale by then.
  assert.equal(transcriptEmptyCopy({ loading: true, failed: true, expected: 0 }), 'Loading this session…')
})

test('a failed read is not called an empty session', () => {
  const t = transcriptEmptyCopy({ loading: false, failed: true, expected: 0 })
  assert.match(t, /could not be read/)
  assert.match(t, /retry/)
})

test('a session the list counts 48 messages for is not called empty either', () => {
  assert.match(transcriptEmptyCopy({ loading: false, failed: false, expected: 48 }), /could not be read/)
})

test('a session with no messages says that, in words', () => {
  const t = transcriptEmptyCopy({ loading: false, failed: false, expected: 0 })
  assert.equal(t, 'No messages in this session yet.')
  assert.doesNotMatch(t, /[()]/)
})
