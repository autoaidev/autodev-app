// The model picker as rendered: current Claude rows, saved older ids, other families.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'

const g = globalThis as any
g.window ??= { api: {}, addEventListener() {}, removeEventListener() {} }
const ui = await importBundled('test/_modelSelect.entry.tsx')

const selected = (html: string): string | undefined => html.match(/<option value="([^"]*)" selected="">/)?.[1]
const options = (html: string): string[] => [...html.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1])

test('claude menu lists the current family first, with context hints', () => {
  const html = ui.picker('claude-tui', '')
  assert.deepEqual(options(html), [
    '', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5',
    'claude-opus-5', 'claude-opus-4-8', 'claude-sonnet-5', 'claude-haiku-4-5', '__custom__'
  ])
  assert.match(html, />Opus 5\.5 · 1M ctx</)
  assert.match(html, />Opus 4\.8 · 200k ctx</)
  assert.match(html, />Haiku 4\.5 · 200k ctx</)
  assert.equal(selected(html), '')
})

test('a saved older claude id stays selected under its own label', () => {
  const html = ui.picker('claude', 'claude-sonnet-4-5')
  assert.equal(selected(html), 'claude-sonnet-4-5')
  assert.match(html, /<option value="claude-sonnet-4-5" selected="">Sonnet 4\.5<\/option>/)
  assert.doesNotMatch(html, /aria-label="Custom model id"/)
})

test('a gateway-prefixed current claude id selects its row', () => {
  const html = ui.picker('claude', 'anthropic/claude-opus-5-5')
  assert.equal(selected(html), 'claude-opus-5-5')
  assert.doesNotMatch(html, /aria-label="Custom model id"/)
})

test('an unknown claude id keeps the saved text in Custom', () => {
  const html = ui.picker('claude', 'claude-opus-55')
  assert.equal(selected(html), '__custom__')
  assert.match(html, /aria-label="Custom model id"/)
  assert.match(html, /value="claude-opus-55"/)
})

test('another family with a prefixed id is not folded onto a claude-style match', () => {
  const html = ui.picker('opencode', 'openai/gpt-5')
  assert.equal(selected(html), '__custom__')
  assert.match(html, /value="openai\/gpt-5"/)
})
