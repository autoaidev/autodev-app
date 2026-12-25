/**
 * The Activity tab's empty state. The bug this pins: an agent that had finished its
 * whole list (2/2 done) was shown "No tasks yet — Add a first task".
 * Run: `npm test`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { activityEmptyCopy } from '../src/renderer/src/components/agent/activityEmptyCopy.ts'

test('a running agent is waiting for output', () => {
  const c = activityEmptyCopy({ running: true, remaining: 3, total: 4 })
  assert.equal(c.title, 'Waiting for output…')
  // Running wins over every task count.
  assert.equal(activityEmptyCopy({ running: true, remaining: 0, total: 0 }).title, 'Waiting for output…')
})

test('a stopped agent with open tasks is told to press Start', () => {
  const c = activityEmptyCopy({ running: false, remaining: 2, total: 5 })
  assert.equal(c.title, 'This agent is stopped')
  assert.match(c.body, /Press Start/)
})

test('a stopped agent that finished its list is not told it has no tasks', () => {
  const c = activityEmptyCopy({ running: false, remaining: 0, total: 2 })
  assert.equal(c.title, 'All tasks done')
  assert.equal(c.addLabel, 'Add another task')
  assert.doesNotMatch(c.title + c.body + c.addLabel, /first task|No tasks yet/)
})

test('an agent with no task list at all is asked for a first task', () => {
  const c = activityEmptyCopy({ running: false, remaining: 0, total: 0 })
  assert.equal(c.title, 'No tasks yet')
  assert.equal(c.addLabel, 'Add a first task')
})
