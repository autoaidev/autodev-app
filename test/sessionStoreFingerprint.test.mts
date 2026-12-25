/**
 * The Sessions tab's "skip the CLI spawn when no session store changed" gate.
 * Run: `npm test`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { sessionStoresFingerprint, GatedScan } from '../src/main/sessionStoreFingerprint.ts'

function scratchHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'sessfp-'))
  mkdirSync(join(home, '.claude', 'projects', '-w-a'), { recursive: true })
  writeFileSync(join(home, '.claude', 'projects', '-w-a', 's1.jsonl'), '{"type":"user"}\n')
  writeFileSync(join(home, '.claude', 'history.jsonl'), '')
  mkdirSync(join(home, '.grok', 'sessions'), { recursive: true })
  writeFileSync(join(home, '.grok', 'sessions', 'session_search.sqlite'), 'db')
  mkdirSync(join(home, '.local', 'share', 'opencode'), { recursive: true })
  writeFileSync(join(home, '.local', 'share', 'opencode', 'opencode.db'), 'db')
  mkdirSync(join(home, '.copilot', 'session-state', 'u1'), { recursive: true })
  writeFileSync(join(home, '.copilot', 'session-state', 'u1', 'events.jsonl'), '')
  return home
}
const fp = (home: string): Promise<string | null> => sessionStoresFingerprint({ home, env: {} })
const bump = (p: string, sec: number): void => utimesSync(p, sec, sec)

test('stable when nothing changed; reading a store does not change it', async () => {
  const home = scratchHome()
  try {
    const a = await fp(home)
    readFileSync(join(home, '.claude', 'projects', '-w-a', 's1.jsonl'))
    assert.ok(a)
    assert.equal(await fp(home), a)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('changes when a claude transcript is appended or a new session appears', async () => {
  const home = scratchHome()
  try {
    const a = await fp(home)
    appendFileSync(join(home, '.claude', 'projects', '-w-a', 's1.jsonl'), '{"type":"assistant"}\n')
    const b = await fp(home)
    assert.notEqual(b, a)
    writeFileSync(join(home, '.claude', 'projects', '-w-a', 's2.jsonl'), '')
    assert.notEqual(await fp(home), b)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('ignores agent-* transcripts (the CLI skips them too)', async () => {
  const home = scratchHome()
  try {
    const a = await fp(home)
    writeFileSync(join(home, '.claude', 'projects', '-w-a', 'agent-x.jsonl'), 'sub-agent')
    assert.equal(await fp(home), a)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('grok / opencode db + WAL writes change it, but a -shm touch does not', async () => {
  const home = scratchHome()
  try {
    const a = await fp(home)
    writeFileSync(join(home, '.grok', 'sessions', 'session_search.sqlite-shm'), 'reader touched me')
    writeFileSync(join(home, '.local', 'share', 'opencode', 'opencode.db-shm'), 'reader touched me')
    assert.equal(await fp(home), a, '-shm is ignored')
    writeFileSync(join(home, '.local', 'share', 'opencode', 'opencode.db-wal'), 'commit')
    const b = await fp(home)
    assert.notEqual(b, a)
    bump(join(home, '.grok', 'sessions', 'session_search.sqlite'), 1_700_000_000)
    assert.notEqual(await fp(home), b)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('copilot session events change it; env overrides pick other dirs', async () => {
  const home = scratchHome()
  try {
    const a = await fp(home)
    appendFileSync(join(home, '.copilot', 'session-state', 'u1', 'events.jsonl'), '{}\n')
    assert.notEqual(await fp(home), a)
    const other = await sessionStoresFingerprint({ home, env: { CLAUDE_CONFIG_DIR: join(home, 'nope') } })
    assert.notEqual(other, await fp(home))
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('missing stores everywhere still yields a fingerprint (no throw)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sessfp-empty-'))
  try { assert.equal(typeof (await fp(home)), 'string') } finally { rmSync(home, { recursive: true, force: true }) }
})

test('GatedScan: skips the scan while the fingerprint holds; rescans on change / force / max-age / null', async () => {
  let print: string | null = 'A'
  let t = 0
  let scans = 0
  const g = new GatedScan<{ n: number; live: boolean }>({
    fingerprint: async () => print,
    scan: async () => { scans++; return [{ n: scans, live: false }] },
    refresh: (rows) => rows.map((r) => ({ ...r, live: true })),
    now: () => t,
    maxAgeMs: 1000
  })
  assert.deepEqual(await g.run(), [{ n: 1, live: false }])
  assert.deepEqual(await g.run(), [{ n: 1, live: true }], 'cached rows pass through refresh')
  assert.equal(scans, 1)
  print = 'B'
  await g.run()
  assert.equal(scans, 2, 'fingerprint changed')
  await g.run(true)
  assert.equal(scans, 3, 'forced')
  t = 5000
  await g.run()
  assert.equal(scans, 4, 'max age passed')
  print = null
  await g.run(); await g.run()
  assert.equal(scans, 6, 'unknown fingerprint always scans')
})

test('GatedScan: concurrent callers share one in-flight scan', async () => {
  let scans = 0
  const g = new GatedScan<number>({
    fingerprint: async () => 'X',
    scan: async () => { scans++; await new Promise((r) => setTimeout(r, 10)); return [scans] }
  })
  const [a, b] = await Promise.all([g.run(), g.run()])
  assert.equal(scans, 1)
  assert.equal(a, b)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
