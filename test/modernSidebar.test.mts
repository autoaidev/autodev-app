// Modern skin, sidebar redesign: the status dots, the PINNED block, the folds kept
// across launches, the icon rail and its width rule, arrow-key movement, and the
// bottom status bar (only true items, nothing invented).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { importBundled } from './_bundle.mts'

const nav = await importBundled('src/renderer/src/components/modern/navModel.ts')
const side = await importBundled('src/renderer/src/components/modern/sidebarModel.ts')
const layout = await importBundled('src/renderer/src/components/modern/sidebarLayout.ts')
const status = await importBundled('src/renderer/src/components/modern/statusModel.ts')

const read = (rel: string): string => readFileSync(new URL('../' + rel, import.meta.url), 'utf8')

/** A Storage stand-in; `broken` throws on every call (a blocked localStorage). */
function mem(broken = false): Storage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    get length() { return data.size },
    clear: () => data.clear(),
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => { if (broken) throw new Error('blocked'); return data.has(k) ? data.get(k)! : null },
    setItem: (k: string, v: string) => { if (broken) throw new Error('blocked'); data.set(k, String(v)) },
    removeItem: (k: string) => { data.delete(k) }
  } as Storage & { data: Map<string, string> }
}

test('status dot of an office character: one state each', () => {
  const base = { online: true, needsAuth: false, working: false }
  assert.equal(nav.rowViewOf({ ...base, working: true, text: 'Build' }).dot, 'working')
  assert.equal(nav.rowViewOf(base).dot, 'idle')
  assert.equal(nav.rowViewOf({ ...base, needsAuth: true }).dot, 'attention', 'a sign-in is amber')
  assert.equal(nav.rowViewOf({ ...base, online: false, paneEnd: 'needs-auth' }).dot, 'attention')
  assert.equal(nav.rowViewOf({ ...base, online: false, paneEnd: 'error', endMessage: 'boom' }).dot, 'error', 'a crash is red, not amber')
  assert.equal(nav.rowViewOf({ ...base, working: true, waitingFor: 'Grok' }).dot, 'waiting')
  assert.equal(nav.rowViewOf({ ...base, online: false }).dot, 'offline')
  // The dot never disagrees with the pin: everything amber/red is in Needs you.
  for (const c of [{ ...base, needsAuth: true }, { ...base, online: false, paneEnd: 'error' as const }]) assert.equal(nav.rowViewOf(c).pin, true)
})

test('a character the office says is waiting on a person: the same verdict as its card', () => {
  const base = { online: true, needsAuth: false, working: false }
  const v = nav.rowViewOf({ ...base, needsYou: true, role: 'Frontend' })
  assert.equal(v.status, 'Needs you', 'the word the card and the table show')
  assert.equal(v.dot, 'attention')
  assert.equal(v.pin, true, 'listed in the Needs you block')
  // Offline wins (a stale flag on a character nobody runs), and so does an outage.
  assert.equal(nav.rowViewOf({ ...base, online: false, needsYou: true }).status, 'Offline')
  assert.equal(nav.rowViewOf({ ...base, needsYou: true, waitingFor: 'Grok' }).pin, false)
  // Not said → unchanged.
  assert.equal(nav.rowViewOf(base).status, 'Idle')
})

test('chat header dot: the same state as the sidebar dot', () => {
  const base = { online: true, needsAuth: false, working: false }
  // An idle character is a grey ring in the sidebar, so the header must not paint it green.
  assert.equal(nav.chatHeadDotClass(nav.rowViewOf(base).dot, true), 'md-chead__dot is-idle')
  assert.equal(nav.chatHeadDotClass(nav.rowViewOf({ ...base, working: true }).dot, true), 'md-chead__dot is-working')
  assert.equal(nav.chatHeadDotClass(nav.rowViewOf({ ...base, waitingFor: 'Grok' }).dot, false), 'md-chead__dot is-waiting')
  assert.equal(nav.chatHeadDotClass(nav.rowViewOf({ ...base, needsYou: true }).dot, false), 'md-chead__dot is-attention')
  assert.equal(nav.chatHeadDotClass(nav.rowViewOf({ ...base, online: false }).dot, false), 'md-chead__dot is-offline')
  // No dot given (an older caller): the live flag alone.
  assert.equal(nav.chatHeadDotClass(undefined, true), 'md-chead__dot is-live')
  assert.equal(nav.chatHeadDotClass(undefined, false), 'md-chead__dot')
})

test('status dot of a local agent', () => {
  const a = (o: Record<string, unknown>) => ({ path: '/w/x', name: 'x', running: true, activity: 'idle', tasks: { total: 0, remaining: 0, done: 0 }, ...o })
  assert.equal(side.agentDot(a({ activity: 'working' })), 'working')
  assert.equal(side.agentDot(a({})), 'idle')
  assert.equal(side.agentDot(a({ running: false, activity: 'stopped' })), 'offline')
  assert.equal(side.agentDot(a({ activity: 'needs-auth' })), 'attention')
  assert.equal(side.agentDot(a({ activity: 'rate-limited' })), 'attention')
  assert.equal(side.agentDot(a({ activity: 'stalled' })), 'error')
  assert.equal(side.agentDot(a({ activity: 'crashed', running: false })), 'offline', 'an exited crash reads Stopped, like its label')
  assert.equal(side.agentDot(a({ activity: 'provider-wait' })), 'waiting')
})

test('an office in the rail shows its most urgent dot', () => {
  assert.equal(nav.officeDot(['idle', 'working', 'attention']), 'attention')
  assert.equal(nav.officeDot(['idle', 'error', 'attention']), 'error')
  assert.equal(nav.officeDot(['offline', 'idle']), 'idle')
  assert.equal(nav.officeDot([]), 'offline', 'an empty office')
  for (const d of ['working', 'idle', 'attention', 'error', 'waiting', 'offline']) assert.ok(nav.dotLabel(d).length > 0)
})

const ch = (id: string, name: string) => ({ id, name })
const offices = [
  { slug: 'acme', name: 'Acme App', onlineCount: 1, agents: [ch('a1', 'Lead'), ch('a2', 'QA')] },
  { slug: 'docs', name: 'Docs', onlineCount: 0, agents: [ch('d1', 'Writer'), ch('d2', 'Editor')] }
]

test('PINNED: starred characters of every office, in office then roster order', () => {
  const pins = new Set(['docs/d2', 'acme/a2', 'docs/d1'])
  const got = nav.buildPinned(offices, (slug: string, id: string) => pins.has(`${slug}/${id}`))
  assert.deepEqual(got.map((p: { office: { slug: string }; agent: { id: string } }) => `${p.office.slug}/${p.agent.id}`), ['acme/a2', 'docs/d1', 'docs/d2'])
  assert.deepEqual(nav.buildPinned(offices, () => true, 'lead'), [], 'a search lists the matches under their offices instead')
  assert.deepEqual(nav.buildPinned(offices, () => false), [])
})

test('folded blocks and offices are kept across launches', () => {
  const s = mem()
  assert.deepEqual(nav.readOpenState(s), {}, 'nothing saved yet')
  let open = nav.writeOpenState(s, {}, nav.SEC_NEEDS, false)
  open = nav.writeOpenState(s, open, 'acme', true)
  assert.deepEqual(nav.readOpenState(s), { [nav.SEC_NEEDS]: false, acme: true }, 'read back the same')
  // An office folded by the user stays folded even though it is live (buildSections).
  assert.equal(nav.buildSections(offices, { selectedSlug: '', saved: { acme: false }, query: '' })[0].open, false)
  s.setItem(nav.OPEN_KEY, '{not json')
  assert.deepEqual(nav.readOpenState(s), {}, 'corrupt storage reads as no choice')
  s.setItem(nav.OPEN_KEY, JSON.stringify({ acme: 'yes', docs: false, list: [1] }))
  assert.deepEqual(nav.readOpenState(s), { docs: false }, 'only true/false values count')
  s.setItem(nav.OPEN_KEY, '[true]')
  assert.deepEqual(nav.readOpenState(s), {})
  const broken = mem(true)
  assert.deepEqual(nav.readOpenState(broken), {})
  assert.deepEqual(nav.writeOpenState(broken, { a: true }, 'b', false), { a: true, b: false }, 'blocked storage still folds for the session')
  assert.deepEqual(nav.readOpenState(null), {})
})

test('arrow keys move through the rows and stop at the ends', () => {
  assert.equal(nav.nextFocus(0, 'ArrowDown', 5), 1)
  assert.equal(nav.nextFocus(4, 'ArrowDown', 5), 4, 'no wrap at the end')
  assert.equal(nav.nextFocus(0, 'ArrowUp', 5), 0, 'no wrap at the start')
  assert.equal(nav.nextFocus(3, 'ArrowUp', 5), 2)
  assert.equal(nav.nextFocus(-1, 'ArrowDown', 5), 0, 'from outside the list: the first row')
  assert.equal(nav.nextFocus(-1, 'ArrowUp', 5), 4)
  assert.equal(nav.nextFocus(2, 'Home', 5), 0)
  assert.equal(nav.nextFocus(2, 'End', 5), 4)
  assert.equal(nav.nextFocus(2, 'a', 5), -1, 'other keys are left alone')
  assert.equal(nav.nextFocus(0, 'ArrowDown', 0), -1)
})

test('the rail: wide windows keep the user\'s choice, narrow ones start as a rail', () => {
  const { isRail, toggleSide, onWidth, RAIL_BELOW } = layout
  assert.equal(RAIL_BELOW, 900)
  const open = { collapsed: false, narrowOpen: false }
  assert.equal(isRail(1440, open), false, 'the full sidebar by default')
  assert.equal(isRail(1040, open), false, 'a portrait 1040px window keeps the sidebar beside the content')
  assert.equal(isRail(820, open), true, 'below 900px: icons only')
  // Toggle when wide: saved choice flips.
  const hidden = toggleSide(1440, open)
  assert.deepEqual(hidden, { collapsed: true, narrowOpen: false })
  assert.equal(isRail(1440, hidden), true)
  // Toggle when narrow: opens for now, the saved choice is untouched.
  const peek = toggleSide(820, open)
  assert.deepEqual(peek, { collapsed: false, narrowOpen: true })
  assert.equal(isRail(820, peek), false)
  // Widening forgets the narrow-only open; narrowing again starts as a rail.
  const wide = onWidth(1200, peek)
  assert.equal(wide.narrowOpen, false)
  assert.equal(isRail(820, wide), true)
  assert.equal(onWidth(820, peek), peek, 'unchanged while narrow (same object)')
})

test('the rail choice is saved for wide windows only', () => {
  const s = mem()
  assert.equal(layout.readCollapsed(s), false)
  layout.writeCollapsed(s, true)
  assert.equal(s.data.get(layout.COLLAPSED_KEY), '1')
  assert.equal(layout.readCollapsed(s), true)
  layout.writeCollapsed(s, false)
  assert.equal(layout.readCollapsed(s), false)
  assert.equal(layout.readCollapsed(mem(true)), false, 'blocked storage: the full sidebar')
  assert.doesNotThrow(() => layout.writeCollapsed(mem(true), true))
})

const conn = (o: Record<string, unknown> = {}) => ({ ready: true, connected: true, base: 'https://office.example.test', sessionEnded: false, ...o })
const keys = (items: Array<{ key: string }>): string[] => items.map((i) => i.key)

test('status bar: only items with something true to say', () => {
  const none = status.statusItems({ conn: conn(), counts: { running: 0, needsYou: 0, total: 0 }, subject: null })
  assert.deepEqual(keys(none.left), ['office'], 'no agents: no running count, no zero')
  assert.deepEqual(none.right, [], 'nothing open: the right side is empty')

  const busy = status.statusItems({ conn: conn(), counts: { running: 2, needsYou: 1, total: 4 }, subject: null })
  assert.deepEqual(busy.left.map((i: { text: string }) => i.text), ['Pixel Office connected', '2 agents running', '1 needs you'])
  assert.equal(busy.left[2].action, 'attention')
  assert.match(busy.left[0].title, /office\.example\.test/, 'the host is in the tooltip')
  assert.equal(status.statusItems({ conn: conn(), counts: { running: 1, needsYou: 3, total: 1 }, subject: null }).left[1].text, '1 agent running')
  assert.equal(status.statusItems({ conn: conn(), counts: { running: 1, needsYou: 3, total: 1 }, subject: null }).left[2].text, '3 need you')
  assert.equal(status.statusItems({ conn: conn(), counts: { running: 0, needsYou: 0, total: 3 }, subject: null }).left[1].text, 'No agents running')

  assert.equal(status.statusItems({ conn: conn({ ready: false }), counts: { running: 0, needsYou: 0, total: 0 }, subject: null }).left[0].tone, 'muted')
  assert.equal(status.statusItems({ conn: conn({ connected: false }), counts: { running: 0, needsYou: 0, total: 0 }, subject: null }).left[0].text, 'Not signed in')
  const ended = status.statusItems({ conn: conn({ connected: false, sessionEnded: true }), counts: { running: 0, needsYou: 0, total: 0 }, subject: null }).left[0]
  assert.deepEqual([ended.tone, ended.action], ['warn', 'office'])
})

test('status bar right side: the open conversation, missing fields left out', () => {
  const full = status.statusItems({ conn: conn(), counts: { running: 1, needsYou: 0, total: 1 }, subject: { name: 'Lead', where: 'Acme', provider: 'claude-cli', model: 'opus', elapsedMs: 245_000 } })
  assert.deepEqual(full.right.map((i: { text: string }) => i.text), ['Working 4m', 'Lead · Acme', 'Claude', 'opus'])
  const bare = status.statusItems({ conn: conn(), counts: { running: 0, needsYou: 0, total: 0 }, subject: { name: 'Scratch', elapsedMs: null } })
  assert.deepEqual(bare.right.map((i: { text: string }) => i.text), ['Scratch'], 'no timer, provider or model when there is none')
  assert.equal(status.vendorName('grok-acp'), 'Grok')
  assert.equal(status.vendorName('claude'), 'Claude', 'an office roster says just the family')
  assert.equal(status.vendorName('opencode'), 'OpenCode')
  assert.equal(status.vendorName('something-new'), 'something-new')
  assert.equal(status.vendorName(undefined), '')
  assert.equal(status.shortElapsed(42_000), '42s')
  assert.equal(status.shortElapsed(3_900_000), '1h05')
})

test('Classic is untouched: the sidebar and the status bar render only in Modern', () => {
  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /\{modern && <ModernSidebar /)
  assert.match(app, /\{modern && <ModernStatusBar /)
  assert.match(app, /modern \? \{ boxSizing: 'border-box' as const, paddingBottom: 'var\(--md-status-h\)' \}/, 'room for the bar only in Modern')
  const tokens = read('src/renderer/src/ui/skins/modern.css')
  assert.match(tokens, /--md-status-h:\s*28px/)
})

test('arrow keys reach the office rows: the roving handler is native, not React', () => {
  // The office navigator is portalled in by OfficeView, and React sends a portal's
  // events up OfficeView's tree, so a React onKeyDown on the <aside> never saw a key
  // pressed on an office or character row (critic run: focus stayed put).
  const src = read('src/renderer/src/components/modern/ModernSidebar.tsx')
  assert.match(src, /addEventListener\('keydown'/)
  assert.doesNotMatch(src, /<aside[^>]*onKeyDown=/)
})

test('Fleet ends in one bar in Modern: an idle bulk bar is hidden', () => {
  assert.match(read('src/renderer/src/components/fleet/FleetStatusBar.tsx'), /data-idle=\{!hasSel && showing === total/)
  assert.match(read('src/renderer/src/ui/skins/modern.css'), /:root\[data-skin='modern'\] \.fleet-bulkbar\[data-idle='true'\] \{ display: none/)
})
