/**
 * Modern skin follow-ups: the Fleet card names this computer, the office header
 * stays on one line, and a narrow sidebar keeps long office names readable.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { needsYouCardTitle } from '../src/renderer/src/components/fleet/needsYouCopy.ts'
import { collapseOfficeHeader, modernSideWidth, tightOfficeHeader } from '../src/renderer/src/components/modern/officeHeader.ts'

const read = (rel: string): string => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

test('the Needs you card says which number it is', () => {
  assert.equal(needsYouCardTitle(2, false), 'Needs you · 2')
  assert.equal(needsYouCardTitle(0, false), 'Nothing needs you right now')
  assert.equal(needsYouCardTitle(2, true), 'Needs you · 2 on this computer')
  assert.equal(needsYouCardTitle(0, true), 'Nothing on this computer needs you')
  const fleet = read('src/renderer/src/views/FleetView.tsx')
  const tiles = read('src/renderer/src/components/fleet/StatTiles.tsx')
  assert.match(fleet, /onThisComputer=\{modern\}/)
  assert.match(tiles, /needsYouCardTitle\(agents\.length, onThisComputer\)/)
  assert.match(tiles, /onThisComputer = false/)
  assert.doesNotMatch(tiles, /Needs you · \{agents\.length\}/)
})

test('the office header collapses only when the content is under 900px', () => {
  assert.equal(modernSideWidth(1440, false), 272)
  assert.equal(modernSideWidth(1040, false), 248)
  assert.equal(modernSideWidth(820, true), 56)
  assert.equal(modernSideWidth(820, false), 248)
  assert.equal(collapseOfficeHeader(1440, false), false, '1440 keeps the actions inline')
  assert.equal(collapseOfficeHeader(1280, false), false)
  assert.equal(collapseOfficeHeader(1279, false), false)
  assert.equal(collapseOfficeHeader(1040, false), true, 'portrait content is 792')
  assert.equal(collapseOfficeHeader(820, true), true, 'rail still leaves 764')
  assert.equal(collapseOfficeHeader(820, false), true)
  assert.equal(collapseOfficeHeader(1440, false, true), true, 'the other-account note needs a wider window')
  assert.equal(collapseOfficeHeader(1920, false, true), false)
  assert.equal(tightOfficeHeader(820, false), true, '820 with the sidebar open drops the count')
  assert.equal(tightOfficeHeader(820, true), false)
  assert.equal(tightOfficeHeader(1040, false), false)
  const view = read('src/renderer/src/views/OfficeView.tsx')
  assert.match(view, /flexWrap: modern \? 'nowrap' : 'wrap'/)
  assert.match(view, /const collapseHeader = modern && collapseOfficeHeader\(windowWidth, sidebar\.rail, !!selectedGroup && otherAccountOf\.has\(selectedGroup\.slug\)\)/)
  assert.match(view, /hidden=\{tightHeader \|\| undefined\}/)
  assert.match(view, /minWidth: modern \? 56 : 0/)
  assert.match(view, /!collapseHeader && running && !watchOnlyHere/)
  assert.match(view, /!collapseHeader && officeTab === 'team'/)
  assert.match(view, /label: stoppingOffice === selectedGroup\.slug \? 'Stopping…' : 'Stop all'/)
  assert.match(view, /label: eventsOn \? 'Hide events' : 'Show events'/)
  assert.match(view, /className=\{modern \? 'md-ohead__title' : undefined\}/)
  assert.equal((view.match(/connectLabel\(/g) ?? []).length, 2, 'header button and sidebar menu, no third copy')
  const css = read('src/renderer/src/components/modern/modern.css')
  assert.match(css, /\.md-ohead \{[^}]*flex-wrap: nowrap/)
  assert.match(css, /\.md-ohead__title \{[^}]*text-overflow: ellipsis/)
})

test('a 248px sidebar hides the live count until hover, focus, or selection', () => {
  const css = read('src/renderer/src/components/modern/modern.css')
  assert.match(css, /@media \(max-width: 1279px\) \{[^}]*\.md-side:not\(\.is-rail\) \.md-office__live:not\(\.is-note\) \{ display: none; \}/s)
  assert.match(css, /\.md-office__head:hover \.md-office__live:not\(\.is-note\)/)
  assert.match(css, /\.md-office__head:focus-within \.md-office__live:not\(\.is-note\)/)
  assert.match(css, /\.md-office\.is-current \.md-office__live:not\(\.is-note\)/)
  const nav = read('src/renderer/src/components/modern/OfficeNavigator.tsx')
  assert.match(nav, /notes\[s\.slug\] \? ' is-note' : ''/)
  assert.match(nav, /aria-label=\{`Open the office \$\{s\.name\}, \$\{liveLabel\(s\.live, s\.total\)\}`\}/)
  // The wide sidebar (no max-width rule) keeps the count in the row.
  assert.doesNotMatch(css, /\.md-side \.md-office__live:not\(\.is-note\) \{ display: none/)
})
