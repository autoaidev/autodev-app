// Stop and Operate labels for an office character card and its bottom-panel tab.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  agentNeedsStop,
  menuCloseToken,
  operateButtonState,
  stopButtonState,
  tabShowsStop,
  tabStopWhenMissing
} from '../src/renderer/src/components/office/agentControls.ts'

test('Stop shows for a running, starting, failing, or stuck agent', () => {
  assert.equal(agentNeedsStop({ running: true }), true)
  assert.equal(agentNeedsStop({ starting: true }), true)
  assert.equal(agentNeedsStop({ stopping: true }), true)
  assert.equal(agentNeedsStop({ activity: 'working' }), true)
  assert.equal(agentNeedsStop({ activity: 'crashed' }), true)
  assert.equal(agentNeedsStop({ activity: 'stalled' }), true)
  assert.equal(agentNeedsStop({ failed: true }), true)
  assert.equal(agentNeedsStop({ status: 'the run failed' }), true)
  assert.equal(agentNeedsStop({ status: 'agent crashed' }), true)
  assert.equal(agentNeedsStop({ status: 'looks stuck' }), true)
  assert.equal(agentNeedsStop({ status: 'stalled' }), true)
})

test('an idle, stopped, elsewhere, or cloud agent has no Stop unless this app is running it', () => {
  assert.equal(agentNeedsStop({}), false)
  assert.equal(agentNeedsStop({ activity: 'idle' }), false)
  assert.equal(agentNeedsStop({ activity: 'stopped' }), false)
  assert.equal(agentNeedsStop({ activity: 'needs-auth' }), false)
  assert.equal(agentNeedsStop({ status: 'idle' }), false)
  assert.equal(agentNeedsStop({ status: 'Working… · 12s' }), false)
  assert.equal(agentNeedsStop({ elsewhere: true, activity: 'crashed' }), false)
  assert.equal(agentNeedsStop({ cloud: true, activity: 'stalled' }), false)
  assert.equal(agentNeedsStop({ elsewhere: true, running: true }), true)
  assert.equal(agentNeedsStop({ cloud: true, starting: true }), true)
  assert.equal(agentNeedsStop({ elsewhere: true, failed: true }), false)
})

test('Operate is disabled and reads Connecting… while the click is in flight', () => {
  assert.deepEqual(operateButtonState({ connected: false, pending: true }), { label: 'Connecting…', disabled: true })
  assert.deepEqual(operateButtonState({ connected: true, pending: true }), { label: 'Connecting…', disabled: true })
  assert.deepEqual(operateButtonState({ connected: false, pending: false }), { label: 'Connect', disabled: false })
  assert.deepEqual(operateButtonState({ connected: true, pending: false }), { label: 'Operate', disabled: false })
})

test('Stop reads Stopping… and is disabled until the agent has stopped', () => {
  assert.deepEqual(stopButtonState({ pending: true }), { label: 'Stopping…', disabled: true })
  assert.deepEqual(stopButtonState({ pending: false }), { label: 'Stop', disabled: false })
})

test('a missing agent closes the tab; a log-only tab says Close', () => {
  assert.deepEqual(tabStopWhenMissing('log', false), { closeTab: true, verb: 'Close' })
  assert.deepEqual(tabStopWhenMissing('pty', false), { closeTab: true, verb: 'Stop' })
  assert.deepEqual(tabStopWhenMissing('log', true), { closeTab: false, verb: 'Stop' })
  assert.deepEqual(tabStopWhenMissing('pty', true), { closeTab: false, verb: 'Stop' })
  assert.deepEqual(stopButtonState({ pending: false, verb: 'Close' }), { label: 'Close', disabled: false })
  assert.deepEqual(stopButtonState({ pending: true, verb: 'Close' }), { label: 'Closing…', disabled: true })
})

test('a tab shows Stop for a live, failed, or loop pane, never for the user’s own session', () => {
  assert.equal(tabShowsStop('session'), false)
  assert.equal(tabShowsStop('session', { ended: true, failed: true, online: true }), false)
  assert.equal(tabShowsStop('log'), true)
  assert.equal(tabShowsStop('pty'), true)
  assert.equal(tabShowsStop('pty', { ended: true }), false)
  assert.equal(tabShowsStop('pty', { ended: true, failed: false, online: false }), false)
  assert.equal(tabShowsStop('pty', { ended: true, failed: true }), true)
  assert.equal(tabShowsStop('pty', { ended: true, online: true }), true)
  assert.equal(tabShowsStop('other'), false)
})

test('the menu close token follows lifecycle, not a status line that changes every poll', () => {
  const running = menuCloseToken({ running: true })
  assert.equal(running, menuCloseToken({ running: true }))
  assert.notEqual(running, menuCloseToken({ running: true, stopping: true }))
  assert.equal(menuCloseToken({ failed: true }), '0:0:0:1:0')
  assert.equal(menuCloseToken({ stuck: true }), '0:0:0:0:1')
})
