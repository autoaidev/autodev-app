// Events-rail merge — the 0.3.129 CPU/memory fix. Proves: an unchanged poll keeps the
// SAME array (React bails out), the cap is enforced in both directions with an honest
// dropped count, row objects keep identity across merges (React.memo), the paging
// cursor derives from the oldest kept row, and kept payloads are size-bounded.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mergeById, mergeEvents, cursorBefore, slimEvent, capDetail, capRaw, hasDetail,
  HEAD_KEEP, MAX_ROWS, MAX_DETAIL_CHARS, type EventRow
} from '../src/renderer/src/components/office/eventsMerge.ts'

const ev = (n: number, extra: Partial<EventRow> = {}): EventRow =>
  ({ id: `e-${n}`, at: 1_000_000 + n * 1000, evt: 'tool_start', tool: 'Bash', text: `event ${n}`, ...extra })
/** Newest-first page of ids hi..lo (inclusive). */
const page = (hi: number, lo: number): EventRow[] => { const out: EventRow[] = []; for (let n = hi; n >= lo; n--) out.push(ev(n)); return out }

test('identity: re-merging the same page (fresh objects) returns the SAME array', () => {
  const first = mergeById([], page(200, 1))
  const again = mergeById(first, page(200, 1)) // new objects, same content — like every 4s poll
  assert.equal(again, first)
  assert.equal(mergeById(first, []), first)
})

test('identity: unchanged rows keep their object identity when new rows arrive', () => {
  const first = mergeById([], page(10, 1))
  const next = mergeById(first, page(11, 2))
  assert.notEqual(next, first)
  assert.equal(next.length, 11)
  assert.equal(next[0].id, 'e-11')
  for (const r of next.slice(1)) assert.equal(r, first.find((x) => x.id === r.id)) // same object
})

test('a changed row (same id, new text) is replaced', () => {
  const first = mergeById([], [ev(1)])
  const next = mergeById(first, [ev(1, { text: 'streamed more' })])
  assert.notEqual(next, first)
  assert.equal(next[0].text, 'streamed more')
})

test('cap (keep newest): live head is bounded and reports dropped rows', () => {
  let rows: EventRow[] = []
  let dropped = 0
  // 40 polls × 200 fresh events — the unbounded growth that hit 40k rows in prod.
  for (let p = 0; p < 40; p++) {
    const r = mergeEvents(rows, page((p + 1) * 200, p * 200 + 1), HEAD_KEEP, 'newest')
    rows = r.rows; dropped += r.dropped
  }
  assert.equal(rows.length, HEAD_KEEP)
  assert.equal(rows[0].id, 'e-8000') // newest kept
  assert.equal(rows[HEAD_KEEP - 1].id, `e-${8000 - HEAD_KEEP + 1}`)
  assert.equal(dropped, 8000 - HEAD_KEEP)
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].at >= rows[i].at) // newest-first
})

test('cap (keep oldest): paging older past the cap slides the window, newest unload', () => {
  let rows = mergeEvents([], page(3000, 1001), MAX_ROWS, 'newest').rows
  assert.equal(rows.length, MAX_ROWS)
  const r = mergeEvents(rows, page(1000, 801), MAX_ROWS, 'oldest')
  rows = r.rows
  assert.equal(r.dropped, 200)
  assert.equal(rows.length, MAX_ROWS)
  assert.equal(rows[rows.length - 1].id, 'e-801') // the just-loaded older page is kept
  assert.equal(rows[0].id, 'e-2800') // the newest 200 slid out
})

test('an over-cap existing list is trimmed even when the page adds nothing', () => {
  const big = page(500, 1)
  const r = mergeEvents(big, [], 100)
  assert.equal(r.rows.length, 100)
  assert.equal(r.dropped, 400)
})

test('cursorBefore derives the server before= id from the oldest kept row', () => {
  assert.equal(cursorBefore(page(50, 7)), 7)
  assert.equal(cursorBefore([]), null)
  assert.equal(cursorBefore([{ ...ev(1), id: 'weird' }]), null)
})

test('slimEvent bounds payloads; small rows pass through untouched (same object)', () => {
  const small = ev(1, { toolInput: { cmd: 'ls' }, toolOutput: 'ok', raw: { id: 1, event: 'x' } })
  assert.equal(slimEvent(small), small)
  const huge = 'x'.repeat(200_000)
  const big = slimEvent(ev(2, { toolInput: huge, toolOutput: { blob: huge }, raw: { a: huge, b: huge, c: huge } }))
  assert.ok(typeof big.toolInput === 'string' && (big.toolInput as string).length < MAX_DETAIL_CHARS + 100)
  assert.match(big.toolInput as string, /truncated/)
  assert.ok(typeof big.toolOutput === 'string' && (big.toolOutput as string).length < MAX_DETAIL_CHARS + 100)
  assert.ok(JSON.stringify(big.raw).length < 20_000)
})

test('capDetail / capRaw / hasDetail basics', () => {
  assert.equal(capDetail(null), null)
  assert.equal(capDetail(42), 42)
  const o = { a: 1 }
  assert.equal(capDetail(o), o)
  const raw = { toolInput: 'dup', id: 3 }
  assert.deepEqual(capRaw(raw, ['toolInput']), { toolInput: '[shown above]', id: 3 })
  assert.equal(capRaw(raw), raw)
  assert.equal(hasDetail(ev(1)), false)
  assert.equal(hasDetail(ev(1, { toolInput: { x: 1 } })), true)
  assert.equal(hasDetail(ev(1, { raw: {} })), false)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
