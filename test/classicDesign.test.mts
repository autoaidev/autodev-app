/**
 * Classic skin design pass: the pure rules behind it.
 *   • teamLayout — Office → Team keeps the conversation readable; the Events rail and
 *     the character list give way first on a small window.
 *   • eventText / eventPreview — an event row says what the tool did, not its
 *     machine label.
 *   • friendlyOfficeError — a failed office request is a sentence, not an IPC string.
 *   • classic.css cannot reach the Modern skin.
 * Run: `npm test`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const { teamLayout, CHAT_LIST_W, CHAT_LIST_NARROW_W, CHAT_LIST_ICON_W, EVENTS_MIN_W, CONVERSATION_MIN_W, SPLITTER_W } = await import('../src/renderer/src/components/office/chatLayout.ts')
const { eventText, eventPreview, isRawEventText, toolInputSummary } = await import('../src/renderer/src/components/office/eventText.ts')
const { friendlyOfficeError } = await import('../src/renderer/src/lib/officeError.ts')

const RAIL = 282
/** The office detail pane's width for a window, as OfficeView computes it. */
const pane = (windowW: number, rail = RAIL): number => windowW - rail - SPLITTER_W
const conversation = (available: number, l: { listW: number; eventsW: number }, eventsOn: boolean): number =>
  available - l.listW - l.eventsW - (eventsOn ? SPLITTER_W : 0)

test('team layout: a wide window keeps the full list and the chosen Events width', () => {
  const l = teamLayout(pane(1440), 320, true, true)
  assert.deepEqual(l, { listW: CHAT_LIST_W, compactList: false, eventsW: 320 })
  assert.ok(conversation(pane(1440), l, true) >= CONVERSATION_MIN_W)
})

test('team layout: the default 1180px window keeps a readable conversation', () => {
  const l = teamLayout(pane(1180), 320, true, true)
  assert.equal(l.compactList, false, 'names stay visible at the default size')
  assert.equal(l.listW, CHAT_LIST_NARROW_W)
  assert.ok(l.eventsW >= EVENTS_MIN_W && l.eventsW <= 320)
  assert.ok(conversation(pane(1180), l, true) >= CONVERSATION_MIN_W, 'the conversation was under 300px before')
})

test('team layout: the 900px minimum window shows avatars only and still has a conversation', () => {
  const l = teamLayout(pane(900), 320, true, true)
  assert.deepEqual(l, { listW: CHAT_LIST_ICON_W, compactList: true, eventsW: EVENTS_MIN_W })
  assert.ok(conversation(pane(900), l, true) >= 300, 'it was about 20px before')
})

test('team layout: the Events rail never grows past what the user chose, nor under its minimum', () => {
  for (const w of [900, 1000, 1100, 1180, 1280, 1440, 1920]) {
    for (const pref of [220, 320, 500, 720]) {
      const l = teamLayout(pane(w), pref, true, true)
      assert.ok(l.eventsW <= pref, `${w}/${pref}: ${l.eventsW} is wider than the chosen ${pref}`)
      assert.ok(l.eventsW >= Math.min(pref, EVENTS_MIN_W), `${w}/${pref}: ${l.eventsW} is under the minimum`)
    }
  }
})

test('team layout: with Events off the list keeps its full width sooner', () => {
  assert.deepEqual(teamLayout(pane(1180), 320, false, true), { listW: CHAT_LIST_W, compactList: false, eventsW: 0 })
  assert.equal(teamLayout(pane(900), 320, false, true).eventsW, 0)
})

test('team layout: Cards and Table have no list; the rail narrows for the stream beside it', () => {
  assert.deepEqual(teamLayout(pane(1440), 320, true, false), { listW: 0, compactList: false, eventsW: 320 })
  const small = teamLayout(pane(900), 320, true, false)
  assert.equal(small.listW, 0)
  assert.equal(small.eventsW, EVENTS_MIN_W)
  assert.deepEqual(teamLayout(pane(900), 320, false, false), { listW: 0, compactList: false, eventsW: 0 })
})

test('team layout: a wide office list is taken into account', () => {
  const l = teamLayout(pane(1180, 520), 320, true, true)
  assert.equal(l.compactList, true)
  assert.equal(l.eventsW, EVENTS_MIN_W)
})

test('event text: a real message is kept word for word', () => {
  const e = { evt: 'agent_message', text: 'Checking it now.', tool: undefined }
  assert.equal(isRawEventText(e), false)
  assert.equal(eventText(e), 'Checking it now.')
  assert.equal(eventPreview(e), 'Checking it now.')
  // A tool row that carries its own message keeps it too.
  assert.equal(eventText({ evt: 'tool_end', tool: 'Bash', text: 'exit 0', toolInput: { command: 'npm test' } }), 'exit 0')
})

test('event text: a machine label becomes what the tool was asked to do', () => {
  const bash = { evt: 'tool_start', tool: 'Bash', text: 'tool_start · Bash', toolInput: { command: 'npm   run\nbuild' } }
  assert.equal(isRawEventText(bash), true)
  assert.equal(eventText(bash), 'npm run build')
  assert.equal(eventPreview(bash), 'Bash: npm run build')
  assert.equal(eventText({ evt: 'tool_end', tool: 'Read', text: 'tool_end · Read', toolInput: { file_path: 'src/a.ts' } }), 'src/a.ts')
  // The pattern says more than the folder it was searched in.
  assert.equal(eventText({ evt: 'tool_start', tool: 'Grep', text: 'tool_start · Grep', toolInput: { path: 'src', pattern: 'checkout_v1' } }), 'checkout_v1')
  // Input that arrived as JSON text is read the same way.
  assert.equal(eventText({ evt: 'tool_start', tool: 'Bash', text: 'tool_start · Bash', toolInput: '{"command":"ls"}' }), 'ls')
})

test('event text: with nothing to show it is a short phrase, never the raw token', () => {
  assert.equal(eventText({ evt: 'tool_start', tool: 'Bash', text: 'tool_start · Bash' }), 'Started Bash')
  assert.equal(eventText({ evt: 'post_tool_use', tool: 'Edit', text: 'post_tool_use · Edit', toolInput: {} }), 'Finished Edit')
  assert.equal(eventPreview({ evt: 'tool_start', tool: 'Bash', text: 'tool_start · Bash' }), 'Started Bash', 'no "Bash: Started Bash"')
  assert.equal(eventText({ evt: 'stop', text: 'stop' }), 'Finished its turn')
  assert.equal(eventText({ evt: 'some_new_event', text: 'some_new_event' }), 'Some new event')
  assert.equal(eventText({ evt: 'tool_start', tool: 'Bash', text: 'tool_start · Bash', toolInput: '{"content":"body cut he' }), 'Started Bash', 'cut-off JSON is not shown as braces')
  for (const e of [{ evt: 'tool_start', tool: 'X', text: 'tool_start · X' }, { evt: 'stop', text: 'stop' }, { evt: 'tool_end', text: 'tool_end' }]) {
    assert.doesNotMatch(eventText(e), /_/, `${e.text} still shows a machine token`)
  }
})

test('event text: a long input is cut to one line', () => {
  const long = toolInputSummary({ command: 'x'.repeat(500) })
  assert.ok(long.length <= 160 && long.endsWith('…'))
  assert.equal(toolInputSummary(null), '')
  assert.equal(toolInputSummary(['a']), '')
  assert.equal(toolInputSummary({ count: 3 }), '')
  // A long input is cut off before it reaches the renderer and no longer parses.
  const cut = JSON.stringify({ file_path: '/a/b.ts', content: 'x'.repeat(9000) }).slice(0, 4000)
  assert.equal(toolInputSummary(cut), '/a/b.ts')
  assert.equal(toolInputSummary('{"command":"cat <<EOF\\nline one\\'), 'cat <<EOF line one')
  assert.equal(toolInputSummary('{"content":"only a body'), '')
  for (const marker of ['[unserializable]', 'null', '["a"]', 'true']) assert.equal(toolInputSummary(marker), '')
})

test('office error: the IPC wrapper and the endpoint never reach the user', () => {
  const said = friendlyOfficeError("Error invoking remote method 'office:agents': Error: /api/offices → 500")
  assert.match(said, /problem on its side \(error 500\)/)
  assert.doesNotMatch(said, /invoking|remote method|\/api\//)
  assert.match(friendlyOfficeError('/api/offices/acme/agents → 503'), /error 503/)
  assert.match(friendlyOfficeError('Error: /api/offices -> 404'), /could not find/)
  assert.match(friendlyOfficeError('/api/agents → 429'), /too many requests/)
  assert.match(friendlyOfficeError('/api/agents → 403'), /not allowed/)
  assert.match(friendlyOfficeError('/api/agents → 418'), /error 418/)
  assert.doesNotMatch(friendlyOfficeError('/api/agents → 409'), /try again/i)
  // Every status says what to do next, and none shows the endpoint.
  assert.match(friendlyOfficeError('/api/agents → 403'), /Ask the office owner|reconnect/)
  assert.match(friendlyOfficeError('/api/offices → 404'), /Try again/)
  const redirect = friendlyOfficeError('/api/agents → 302')
  assert.match(redirect, /status 302/)
  assert.doesNotMatch(redirect, /\/api\//)
})

test('office error: a message that is already a sentence is kept', () => {
  const hint = "Can't find office.example — check the office URL and your connection"
  assert.equal(friendlyOfficeError(hint), hint)
  assert.equal(friendlyOfficeError(`Error invoking remote method 'office:agents': Error: ${hint}`), hint)
  assert.equal(friendlyOfficeError(''), 'Something went wrong. Try again.')
  assert.equal(friendlyOfficeError(undefined), 'Something went wrong. Try again.')
})

test('classic.css: nothing in it can match under the Modern skin', () => {
  const css = readFileSync(fileURLToPath(new URL('../src/renderer/src/ui/skins/classic.css', import.meta.url)), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  // Classes only the Classic branch of a component renders.
  const CLASSIC_ONLY = ['.ad-agent-head', '.ad-fleet-empty', '.ad-classic-']
  const selectors = [...css.matchAll(/(^|[{}])\s*([^{}@]+?)\s*\{/g)].map((m) => m[2].trim()).filter(Boolean)
  assert.ok(selectors.length > 0, 'the file has rules')
  for (const sel of selectors) {
    for (const part of sel.split(',').map((s) => s.trim())) {
      const gated = part.startsWith(":root:not([data-skin='modern'])") || CLASSIC_ONLY.some((c) => part.startsWith(c))
      assert.ok(gated, `"${part}" is neither gated on the skin nor a Classic-only class`)
    }
  }
})
