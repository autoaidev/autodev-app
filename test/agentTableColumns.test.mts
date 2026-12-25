// Office agents table — how wide the columns are, and the widths a user sets by hand.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  COLUMNS, MAX_WIDTH, MIN_WIDTH, NO_WISHES, hasWishes, layoutColumns, parseWishes, resizeColumn, widest, type ColumnWishes, type LayoutInput
} from '../src/renderer/src/components/office/agentTableColumns.ts'
import { folderFull } from '../src/renderer/src/components/office/agentTableModel.ts'
import { importBundled } from './_bundle.mts'

const natural = { name: 333, role: 455, provider: 178, status: 163, folder: 528, task: 300 }
const lay = (avail: number, over: Partial<LayoutInput> = {}) => layoutColumns({ natural, avail, fixed: 243, pinned: 208, wishes: NO_WISHES, taskEmpty: false, ...over })
const sum = (w: Record<string, number>): number => COLUMNS.reduce((n, k) => n + w[k], 0)

test('room for everything: full names, the spare shared out, none of it to an empty task column', () => {
  const small = { name: 200, role: 120, provider: 96, status: 112, folder: 200, task: 104 }
  const l = lay(1400, { natural: small, taskEmpty: true })
  assert.equal(l.width.task, 104)
  for (const k of ['name', 'role', 'provider', 'status', 'folder'] as const) assert.ok(l.width[k] > small[k], k)
  assert.equal(l.total, 1400)
  assert.ok(sum(l.width) + 243 + l.spare === 1400 && l.spare < 6)
  assert.ok(lay(1400, { natural: small }).width.task > 104, 'a column with a task gets its part')
})

test('too little room: long text gives way first, the name last, then it scrolls', () => {
  const full = lay(1750)
  assert.ok(full.width.name >= 333)
  // Every width on the way down: full name until the others are at their least.
  let wrapped = 0
  for (let avail = 1900; avail >= 300; avail -= 7) {
    const l = lay(avail)
    assert.ok(Math.abs(sum(l.width) + 243 + l.spare - l.total) < 1e-6, `${avail}: adds up`)
    for (const k of COLUMNS) assert.ok(l.width[k] >= MIN_WIDTH[k], `${avail} ${k}`)
    if (l.width.name < 333 && !wrapped) wrapped = avail
    if (!wrapped) assert.equal(l.total, avail, `${avail}: no scrolling before the name gave way`)
  }
  const before = lay(wrapped + 7).width, after = lay(wrapped).width
  assert.ok(before.role <= 110 && before.folder <= 140 && before.task <= 156, JSON.stringify(before))
  assert.ok(after.role + after.folder + after.task > before.role + before.folder + before.task, 'what the name frees is used')
  // Scrolling: text is readable again, and name + buttons leave some of the rest in view.
  const tiny = lay(618)
  assert.ok(tiny.total > 618)
  assert.ok(tiny.width.role > 104 && tiny.width.folder > 132)
  assert.ok(tiny.width.name + 208 <= 618 - 100)
})

/** One drag, as the hook does it: what is shown before, and after the release. */
function drag(avail: number, key: 'role' | 'folder' | 'name' | 'status', to: (w: number) => number, over: Partial<LayoutInput> = {}) {
  const before = lay(avail, over)
  const px = Math.min(Math.round(to(before.width[key])), widest(key, avail, 208))
  const r = resizeColumn(over.wishes ?? NO_WISHES, key, px, before.width)
  return { before: before.width, px, r, after: lay(avail, { ...over, wishes: r.wishes, hold: r.hold }) }
}

test('releasing an edge: the width is kept, its edge and the name don’t move', () => {
  for (const avail of [618, 898, 1138, 1618, 1900]) for (const key of ['role', 'folder', 'status'] as const) for (const by of [-40, 90, 400]) {
    const { before, px, after } = drag(avail, key, (w) => w + by)
    const at = `${avail} ${key} ${by}`
    assert.equal(after.width[key], Math.max(MIN_WIDTH[key], px), `${at}: no snapping back`)
    for (const k of COLUMNS.slice(0, COLUMNS.indexOf(key))) assert.ok(Math.abs(after.width[k] - before[k]) <= 1, `${at}: ${k} moved`)
  }
})

test('a wider column scrolls the table; it never narrows the name, also after a restart', () => {
  for (const avail of [898, 1138, 1300, 1500, 1618]) {
    const alone = lay(avail).width.name
    for (const role of [300, 500, 900]) {
      const l = lay(avail, { wishes: { set: { role } } })
      assert.ok(l.width.name >= Math.min(333, alone), `${avail}/${role}: ${l.width.name} < ${alone}`)
      assert.equal(l.width.role, role)
    }
  }
  assert.ok(lay(1138, { wishes: { set: { role: 900 } } }).total > 1138)
})

test('“fit” follows the content; a later drag replaces it', () => {
  const { wishes } = resizeColumn(NO_WISHES, 'folder', 'fit', natural)
  assert.equal(lay(1400, { wishes }).width.folder, 528)
  assert.equal(lay(1400, { wishes, natural: { ...natural, folder: 210 } }).width.folder, 210)
  assert.equal(resizeColumn(wishes, 'folder', 5, natural).wishes.set.folder, MIN_WIDTH.folder)
  assert.equal(resizeColumn(wishes, 'folder', 99999, natural).wishes.set.folder, MAX_WIDTH)
})

test('widths from a big window don’t break a small one', () => {
  const wishes: ColumnWishes = { set: Object.fromEntries(COLUMNS.map((k) => [k, 900])) }
  const l = lay(618, { wishes })
  assert.ok(l.width.name + 208 <= 618 - 100, 'name and buttons stay in view and leave something to scroll')
  assert.ok(l.total > 618)
  assert.equal(wishes.set.name, 900, 'the wish itself is kept for the big window')
  assert.ok(lay(5000, { wishes: { set: Object.fromEntries(COLUMNS.map((k) => [k, 100])) } }).spare > 3000, 'all by hand: the rest goes to the end')
})

test('saved widths: only what makes sense is taken', () => {
  for (const bad of [null, '', 'x', '[]', '3', '{"set":7}', '{"set":{"gone":90}}', '{"set":{"role":"12","name":-4,"task":null}}']) {
    assert.deepEqual(parseWishes(bad), { set: {} }, String(bad))
  }
  assert.deepEqual(parseWishes('{"set":{"role":1,"task":5000,"folder":"fit","gone":90}}'), { set: { role: MIN_WIDTH.role, task: MAX_WIDTH, folder: 'fit' } })
  const { wishes } = resizeColumn(NO_WISHES, 'role', 210, natural)
  assert.deepEqual(parseWishes(JSON.stringify(wishes)), wishes)
  assert.ok(hasWishes(wishes) && !hasWishes(NO_WISHES))
})

test('folderFull shortens only the home folder', () => {
  assert.equal(folderFull('/home/u/a/b/c/d'), '~/a/b/c/d')
  assert.equal(folderFull('C:\\Users\\u\\a\\b'), '~\\a\\b')
  assert.equal(folderFull('/srv/a'), '/srv/a')
})

test('the table: a resize handle per column, the badge under the name, two-line text', async () => {
  ;(globalThis as any).window ??= { api: {}, addEventListener() {}, removeEventListener() {} }
  const ui = await importBundled('test/_office.entry.tsx')
  const h = ui.table({ office: 'T', officeSlug: 't', id: '1', slug: 'ceo', name: 'A very long character name indeed', online: true, isLeader: true, role: 'Team leader' })
  assert.equal(h.match(/role="separator"/g)?.length, 6)
  assert.match(h, /aria-label="Resize Current task column" aria-valuemin="88" aria-valuemax="900" tabindex="0"/)
  assert.match(h, /data-cell="Name"[^>]*>A very long character name indeed<\/span><span[^>]*data-leader-badge/)
  assert.doesNotMatch(h, /Reset widths/)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
