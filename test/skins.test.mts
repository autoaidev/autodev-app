// Skins: the persisted Classic / Modern choice, the Modern sidebar's row text and
// ordering, and the rule that the Modern stylesheet cannot touch Classic.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { importBundled } from './_bundle.mts'

test('skin: classic by default, saved at once, other settings keep it', async () => {
  const s = await importBundled('src/main/appSettings.ts')
  assert.equal(s.getSettings().skin, 'classic')
  assert.equal(s.updateSettings({ skin: 'modern' }).skin, 'modern')
  s.updateSettings({ theme: 'light' })
  assert.equal(s.getSettings().skin, 'modern', 'a theme change keeps the skin')
  assert.equal(s.getSettings().theme, 'light', 'and the skin kept the theme')
  assert.equal(s.updateSettings({ skin: 'neon' as never }).skin, 'classic', 'an unknown skin reads as classic')
  assert.equal(s.updateSettings({ skin: 'modern' }).skin, 'modern')
  assert.equal(s.updateSettings({ skin: 'classic' }).skin, 'classic')
})

type A = Record<string, unknown>
const agent = (o: A = {}): A => ({
  path: '/w/team/dev', name: 'dev', running: true, online: true, activity: 'idle',
  tasks: { total: 0, remaining: 0, done: 0 }, ...o
})

test('sidebar row: the preview line says what the agent is doing', async () => {
  const m = await importBundled('src/renderer/src/components/modern/sidebarModel.ts')
  assert.deepEqual(
    m.rowPreview(agent({ activity: 'working', currentTask: '[7ef6ecb4] Fix the login form', tasks: { total: 3, remaining: 2, done: 1 } })),
    { text: 'Fix the login form', tone: 'default' }
  )
  assert.deepEqual(m.rowPreview(agent({ tasks: { total: 7, remaining: 0, done: 7 } })), { text: 'All 7 tasks done', tone: 'default' })
  assert.deepEqual(m.rowPreview(agent({ tasks: { total: 1, remaining: 0, done: 1 } })), { text: 'All 1 task done', tone: 'default' })
  assert.deepEqual(m.rowPreview(agent({ tasks: { total: 3, remaining: 1, done: 2 } })), { text: '2 of 3 tasks done', tone: 'default' })
  assert.deepEqual(m.rowPreview(agent()), { text: 'Waiting for a task', tone: 'default' })
  assert.deepEqual(m.rowPreview(agent({ running: false, activity: 'stopped' })), { text: 'No tasks yet', tone: 'default' })
  assert.deepEqual(m.rowPreview(agent({ activity: 'needs-auth' })), { text: 'waiting on you', tone: 'attention' })
  assert.equal(m.rowPreview(agent({ activity: 'crashed', exitCode: 1 })).tone, 'error')
})

test('sidebar row: the corner is the state word, never a ticking timer', async () => {
  const m = await importBundled('src/renderer/src/components/modern/sidebarModel.ts')
  assert.equal(m.rowStatus(agent({ activity: 'working' })), 'Working')
  assert.equal(m.rowStatus(agent({ activity: 'idle' })), 'Idle')
  assert.equal(m.rowStatus(agent({ activity: 'needs-auth' })), 'Needs you')
  assert.equal(m.rowStatus(agent({ running: false, activity: 'stopped' })), 'Stopped')
})

test('sidebar order: needs-you pinned on top, everyone else in fleet order', async () => {
  const m = await importBundled('src/renderer/src/components/modern/sidebarModel.ts')
  const list = [
    agent({ name: 'stopped', running: false, activity: 'stopped' }),
    agent({ name: 'idle-1' }),
    agent({ name: 'working', activity: 'working' }),
    agent({ name: 'leader', isLeader: true }),
    agent({ name: 'idle-2' }),
    agent({ name: 'auth', activity: 'needs-auth' })
  ]
  const order = (l: A[]): string[] => m.orderRows(l).map((a: A) => a.name)
  assert.deepEqual(order(list), ['auth', 'stopped', 'idle-1', 'working', 'leader', 'idle-2'])
  assert.equal(list[0].name, 'stopped', 'the input is not reordered')
  // Starting or finishing work must not move a row under the cursor.
  const later = list.map((a) => (a.name === 'idle-2' ? { ...a, activity: 'working' } : a.name === 'working' ? { ...a, activity: 'idle' } : a))
  assert.deepEqual(order(later), order(list))
})

test('live switch to Modern: the Agents layer is mounted before its first visit', async () => {
  const m = await importBundled('src/renderer/src/components/modern/shellModel.ts')
  // Classic start: only Office + Settings were visited, then the skin flips.
  const visited = new Set(['office', 'settings'])
  assert.equal(m.layersFor(visited, false), visited, 'Classic mounts only what was visited')
  const modern = m.layersFor(visited, true)
  assert.deepEqual([...modern].sort(), ['agents', 'office', 'settings'])
  assert.equal(visited.has('agents'), false, 'the visited set itself is not mutated')
  // Once kept, the same set comes back (no render loop), and a later switch back
  // to Classic keeps the layer mounted — its terminals must survive.
  assert.equal(m.layersFor(modern, true), modern)
  assert.equal(m.layersFor(modern, false), modern)
})

test('live switch to Modern: the sidebar reaches an Agents view that was never visited', async () => {
  // The sidebar's actions are broadcasts with no queue, so App must mount the
  // Agents layer from layersFor (not from the visited set alone).
  const app = readFileSync(new URL('../src/renderer/src/App.tsx', import.meta.url), 'utf8')
  assert.match(app, /const opened = layersFor\(openedByVisit, modern\)/)
  assert.match(app, /\{opened\.has\('agents'\) && \(/)
  assert.doesNotMatch(app, /openedByVisit\.has\(/, 'no layer is gated on the raw visited set')
})

test('chat time separators: one per group, on a gap or a new day', async () => {
  const m = await importBundled('src/renderer/src/components/modern/chatModel.ts')
  const at = (d: number, h: number, min: number): string => new Date(2026, 11, d, h, min).toISOString()
  const msgs = [
    { id: 'a', at: at(21, 23, 55) },
    { id: 'b', at: at(22, 0, 1) }, // 6 min later but a new day
    { id: 'c', at: at(22, 0, 4) },
    { id: 'd' }, // no timestamp: never a break, does not move the clock
    { id: 'e', at: at(22, 0, 12) }, // 8 min after c
    { id: 'f', at: at(22, 0, 40) }, // 28 min gap
    { id: 'g', at: 'not a date' }
  ]
  assert.deepEqual([...m.groupStarts(msgs)], ['a', 'b', 'f'])
  assert.deepEqual([...m.groupStarts([])], [])
  const hm = (d: Date): string => `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
  const now = new Date(2026, 11, 22, 10, 0).getTime()
  assert.equal(m.groupLabel(at(22, 0, 40), now, hm), '0:40')
  assert.equal(m.groupLabel(at(21, 23, 55), now, hm), 'Yesterday 23:55')
  assert.match(m.groupLabel(at(18, 9, 5), now, hm), /18.*, 9:05$/)
  assert.equal(m.groupLabel(undefined, now, hm), '')
})

test('sidebar search: name, folder, office and provider; blank keeps everything', async () => {
  const m = await importBundled('src/renderer/src/components/modern/sidebarModel.ts')
  const list = [
    agent({ name: 'qa-tester-9f68d', path: '/w/acme/qa-tester-9f68d', provider: 'grok-cli', officeSlug: 'acme' }),
    agent({ name: 'Docs Writer', path: '/w/other/docs', provider: 'claude-cli' })
  ]
  const names = (q: string): string[] => m.filterRows(list, q).map((a: A) => a.name)
  assert.equal(names('  ').length, 2)
  assert.deepEqual(names('Qa Tester'), ['qa-tester-9f68d'], 'matches the human headline')
  assert.deepEqual(names('GROK'), ['qa-tester-9f68d'])
  assert.deepEqual(names('acme'), ['qa-tester-9f68d'])
  assert.deepEqual(names('docs'), ['Docs Writer'])
  assert.deepEqual(names('nobody'), [])
})

test('account initials come from the signed-in email', async () => {
  const m = await importBundled('src/renderer/src/components/modern/sidebarModel.ts')
  assert.equal(m.accountInitials('avery.kim@example.com'), 'AK')
  assert.equal(m.accountInitials('peter@example.com'), 'PE')
  assert.equal(m.accountInitials(''), '')
})

// Classic must look exactly as before: every rule the Modern skin adds has to be
// gated on the data-skin attribute (or be a Modern-only class), so with no
// attribute — or data-skin="classic" — nothing in these files can match.
const selectors = (css: string): string[] => {
  const out: string[] = []
  const body = css.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const m of body.matchAll(/(^|[}{])\s*([^{}@]+?)\s*\{/g)) {
    for (const sel of m[2].split(',')) out.push(sel.trim())
  }
  return out.filter(Boolean)
}

test('modern.css (tokens): every selector is gated on data-skin="modern"', () => {
  const css = readFileSync(new URL('../src/renderer/src/ui/skins/modern.css', import.meta.url), 'utf8')
  const all = selectors(css)
  assert.ok(all.length > 20, 'parsed the stylesheet')
  const loose = all.filter((s) => !s.startsWith(":root[data-skin='modern']"))
  assert.deepEqual(loose, [])
})

test('modern.css (structure): only Modern-only classes', () => {
  const css = readFileSync(new URL('../src/renderer/src/components/modern/modern.css', import.meta.url), 'utf8')
  const loose = selectors(css).filter((s) => !s.startsWith('.md-'))
  assert.deepEqual(loose, [])
})

test('theme.css: the two avatar tokens keep the classic corner and face', () => {
  const css = readFileSync(new URL('../src/renderer/src/ui/theme.css', import.meta.url), 'utf8')
  assert.match(css, /--r-avatar:\s*var\(--r-chip\);/)
  assert.match(css, /--font-avatar:\s*var\(--font-mono\);/)
  assert.doesNotMatch(css, /data-skin/, 'skins live in their own files')
})

test('office watch panel: the timeline uses the block markdown renderer', () => {
  // DOMPurify needs a DOM, so this checks the wiring, not the HTML: agent text in
  // the timeline goes through renderMarkdown into `.dv-md` (as in the Chat tab);
  // only the one-line compact preview stays inline.
  const src = readFileSync(new URL('../src/renderer/src/components/office/AgentStream.tsx', import.meta.url), 'utf8')
  const timeline = src.slice(src.indexOf('{/* timeline */}'))
  assert.match(timeline, /className="dv-md" dangerouslySetInnerHTML=\{\{ __html: renderMarkdown\(m\.text\) \}\}/)
  assert.doesNotMatch(timeline, /renderMarkdownInline/)
})
