// Restart keeps a grok agent's warm leader so the new loop reattaches fast. When
// that backend is stuck, every turn fails at once and keeping it makes Restart a
// no-op. These cover the "last turn failed" signal, the manager check that uses
// it, and the renderer's Restart / "Restart with fresh backend" wiring.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { lastTurnFailed } from '../src/main/hookActivity.ts'
import { importBundled, testDir } from './_bundle.mts'

const lines = (...evs: unknown[]): string => evs.map((e) => JSON.stringify(e)).join('\n') + '\n'

test('lastTurnFailed: newest turn ended in StopFailure → true', () => {
  assert.equal(lastTurnFailed(lines({ hook_event_name: 'UserPromptSubmit' }, { hook_event_name: 'StopFailure' })), true)
  assert.equal(lastTurnFailed(lines({ event_type: 'stop_failure' })), true)
  // Several instant failures in a row: the stuck-backend shape.
  assert.equal(lastTurnFailed(lines({ hook_event_name: 'StopFailure' }, { hook_event_name: 'UserPromptSubmit' }, { hook_event_name: 'StopFailure' })), true)
})

test('lastTurnFailed: heartbeats and polls after the failure do not hide it', () => {
  const tail = lines(
    { hook_event_name: 'StopFailure' },
    { hook_event_name: 'SessionStatus' },
    { hook_event_name: 'PreToolUse', tool_name: 'mcp__office__wait_for_events' },
    { hook_event_name: 'UserPromptSubmit' }
  )
  assert.equal(lastTurnFailed(tail), true)
})

test('lastTurnFailed: a clean turn after an old failure → false (healthy)', () => {
  assert.equal(lastTurnFailed(lines({ hook_event_name: 'StopFailure' }, { hook_event_name: 'Stop' })), false)
  assert.equal(lastTurnFailed(lines({ hook_event_name: 'StopFailure' }, { event_type: 'loop_complete' })), false)
  assert.equal(lastTurnFailed(lines({ hook_event_name: 'SessionEnd' })), false)
})

test('lastTurnFailed: sign-in pause / rate limit are not a backend failure', () => {
  assert.equal(lastTurnFailed(lines({ hook_event_name: 'StopFailure' }, { hook_event_name: 'reauth_required' })), false)
  assert.equal(lastTurnFailed(lines({ hook_event_name: 'StopFailure' }, { event_type: 'rate_limit' })), false)
})

test('lastTurnFailed: empty, garbage, or no turn boundary → false', () => {
  assert.equal(lastTurnFailed(''), false)
  assert.equal(lastTurnFailed('not json\n{broken'), false)
  assert.equal(lastTurnFailed(lines({ hook_event_name: 'PreToolUse', tool_name: 'Edit' })), false)
  // A partial line at the start of a tail read is skipped, not fatal.
  assert.equal(lastTurnFailed('ailure"}\n' + lines({ hook_event_name: 'StopFailure' })), true)
})

function workspace(provider: string, hooks?: string): string {
  const dir = testDir('fresh-backend-')
  mkdirSync(join(dir, '.autodev'))
  writeFileSync(join(dir, '.autodev', 'settings.json'), JSON.stringify({ provider }))
  if (hooks !== undefined) writeFileSync(join(dir, '.autodev', 'hooks-events.jsonl'), hooks)
  return dir
}

test('AgentManager.needsFreshBackend: only a grok workspace whose last turn failed', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager()
  const failed = lines({ hook_event_name: 'UserPromptSubmit' }, { hook_event_name: 'StopFailure' })
  const healthy = lines({ hook_event_name: 'UserPromptSubmit' }, { hook_event_name: 'Stop' })
  assert.equal(m.needsFreshBackend(workspace('grok-acp', failed)), true)
  assert.equal(m.needsFreshBackend(workspace('grok-acp', healthy)), false)
  assert.equal(m.needsFreshBackend(workspace('grok-acp')), false, 'no hooks file yet')
  assert.equal(m.needsFreshBackend(workspace('claude', failed)), false, 'no grok leader to drop')
  assert.equal(m.needsFreshBackend(join(testDir('fresh-backend-'), 'missing')), false)
})

test('AgentManager.needsFreshBackend: reads only the tail of a large hooks file', async () => {
  const { AgentManager } = await importBundled('src/main/agentManager.ts')
  const m = new AgentManager()
  const filler = lines(...Array.from({ length: 3000 }, () => ({ hook_event_name: 'SessionStatus', note: 'x'.repeat(40) })))
  assert.ok(filler.length > 64 * 1024)
  assert.equal(m.needsFreshBackend(workspace('grok', lines({ hook_event_name: 'Stop' }) + filler + lines({ hook_event_name: 'StopFailure' }))), true)
  assert.equal(m.needsFreshBackend(workspace('grok', lines({ hook_event_name: 'StopFailure' }) + filler + lines({ hook_event_name: 'Stop' }))), false)
})

test('renderer restart: keeps the leader by default, drops it for "fresh backend"', async () => {
  const calls: Array<[string, unknown]> = []
  const g = globalThis as any
  const prevWindow = g.window
  g.window = {
    api: {
      stopAgent: async (p: string, keep?: boolean) => { calls.push([p, keep]) },
      startAgent: async () => undefined,
      listAgents: async () => []
    },
    addEventListener() {}, removeEventListener() {}
  }
  try {
    const { actions } = await importBundled('src/renderer/src/services/agentStore.ts')
    await actions.restart('/w/a')
    await actions.restart('/w/b', { freshBackend: true })
    assert.deepEqual(calls, [['/w/a', true], ['/w/b', false]])
  } finally {
    g.window = prevWindow
  }
})
