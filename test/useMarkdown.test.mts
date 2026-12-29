/**
 * Agent/office markdown must not keep style, forms, or embedded frames.
 * DOMPurify's default event-handler stripping stays on.
 * Run: `npm test`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { MARKDOWN_FORBID_ATTR, MARKDOWN_FORBID_TAGS, renderMarkdown, renderMarkdownInline } from '../src/renderer/src/components/agent/useMarkdown.ts'

const dom = new JSDOM('<!doctype html><html><body></body></html>')
const g = globalThis as unknown as { window: unknown; document: unknown }
g.window = dom.window
g.document = dom.window.document

test('forbidden tags and the style attribute do not survive', () => {
  assert.deepEqual([...MARKDOWN_FORBID_TAGS], ['style', 'form', 'input', 'button', 'iframe', 'object', 'embed'])
  assert.deepEqual([...MARKDOWN_FORBID_ATTR], ['style'])
  const html = renderMarkdown([
    'Hello **world**',
    '<style>body{background:url("javascript:alert(1)")}</style>',
    '<form action="https://evil.example"><input name="p" value="x"><button>Go</button></form>',
    '<iframe src="https://evil.example"></iframe>',
    '<object data="https://evil.example"></object>',
    '<embed src="https://evil.example">',
    '<p style="background:url(javascript:alert(1))">styled</p>',
    '<img src="x" onerror="alert(1)">',
    '<a href="https://example.com" style="color:red">docs</a>'
  ].join('\n'))
  assert.match(html, /<strong>world<\/strong>/)
  assert.doesNotMatch(html, /<style[\s>]/i)
  assert.doesNotMatch(html, /<form[\s>]/i)
  assert.doesNotMatch(html, /<input[\s>]/i)
  assert.doesNotMatch(html, /<button[\s>]/i)
  assert.doesNotMatch(html, /<iframe[\s>]/i)
  assert.doesNotMatch(html, /<object[\s>]/i)
  assert.doesNotMatch(html, /<embed[\s>]/i)
  assert.doesNotMatch(html, /\sstyle\s*=/i)
  assert.doesNotMatch(html, /<[^>]*\son\w+\s*=/i)
  assert.match(html, /target="_blank"/)
  assert.match(html, /rel="noopener noreferrer nofollow"/)
  assert.match(html, /href="https:\/\/example.com"/)
})

test('inline markdown stays on one line and still drops a style attribute', () => {
  const html = renderMarkdownInline('**hi** <span style="color:red">there</span>')
  assert.match(html, /<strong>hi<\/strong>/)
  assert.doesNotMatch(html, /\sstyle\s*=/i)
  assert.doesNotMatch(html, /<br\s*\/?>/i)
})

test('task-list items keep their checked state without an <input>', () => {
  const html = renderMarkdown('- [x] shipped\n- [ ] next')
  assert.doesNotMatch(html, /<input[\s>]/i)
  assert.match(html, /<li>\u2611 shipped<\/li>/)
  assert.match(html, /<li>\u2610 next<\/li>/)
})
