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

test('sidebar row: the corner shows elapsed time only while working', async () => {
  const m = await importBundled('src/renderer/src/components/modern/sidebarModel.ts')
  assert.equal(m.rowStatus(agent({ activity: 'working' }), '4m'), '4m')
  assert.equal(m.rowStatus(agent({ activity: 'working' }), null), 'Working')
  assert.equal(m.rowStatus(agent({ activity: 'idle' }), '4m'), 'Idle')
  assert.equal(m.rowStatus(agent({ activity: 'needs-auth' }), null), 'Needs you')
})

test('sidebar order: needs you, leader, working, running, the rest; stable inside a group', async () => {
  const m = await importBundled('src/renderer/src/components/modern/sidebarModel.ts')
  const list = [
    agent({ name: 'stopped', running: false, activity: 'stopped' }),
    agent({ name: 'idle-1' }),
    agent({ name: 'working', activity: 'working' }),
    agent({ name: 'leader', isLeader: true }),
    agent({ name: 'idle-2' }),
    agent({ name: 'auth', activity: 'needs-auth' })
  ]
  assert.deepEqual(m.orderRows(list).map((a: A) => a.name), ['auth', 'leader', 'working', 'idle-1', 'idle-2', 'stopped'])
  assert.equal(list[0].name, 'stopped', 'the input is not reordered')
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

test('theme.css gained one token and it keeps the classic avatar corner', () => {
  const css = readFileSync(new URL('../src/renderer/src/ui/theme.css', import.meta.url), 'utf8')
  assert.match(css, /--r-avatar:\s*var\(--r-chip\);/)
  assert.doesNotMatch(css, /data-skin/, 'skins live in their own files')
})
