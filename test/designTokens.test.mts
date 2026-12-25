/**
 * The design bar, as checks on the stylesheets and the renderer source, so it does
 * not drift back:
 *   • Classic light: text colours pass WCAG AA (4.5:1) on every surface they sit on.
 *   • Spacing tokens are steps of one 4px scale, and a card's inner padding is
 *     smaller than the gap between cards.
 *   • Motion: one duration token (200–350ms) with an ease-out curve; no stray short
 *     hard-coded transitions.
 *   • Type: no text under 10px and no half-pixel sizes.
 * Run: `npm test`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('../src/renderer/src/', import.meta.url))
const theme = readFileSync(join(SRC, 'ui/theme.css'), 'utf8')

/** Every renderer source file that ships (the archive is out of the compile graph). */
function sources(exts: string[]): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === '_archive' || name === 'assets') continue
      const p = join(dir, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (exts.some((e) => name.endsWith(e))) out.push({ rel: p.slice(SRC.length), text: readFileSync(p, 'utf8') })
    }
  }
  walk(SRC)
  return out
}

const lum = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const ratio = (a: string, b: string): number => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)

test('classic light: text colours pass AA on the canvas, a zebra row and white', () => {
  const light = theme.slice(theme.indexOf(":root[data-theme='light'] {"))
  assert.ok(light.length > 100, 'the light block exists')
  const token = (name: string): string => {
    const m = light.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`))
    assert.ok(m, `--${name} is a hex colour in the light block`)
    return m![1]
  }
  const surfaces = [token('surface-stage'), token('surface-stage-2'), '#ffffff']
  // Status words ("1 need you", "Stop all", "LIVE", "On") and the faint text tiers
  // (timestamps, previews, key hints, section labels).
  for (const name of ['st-running', 'st-needsyou', 'st-error', 'st-done', 'tx-dim', 'tx-faint', 'tx-ghost', 'tx-gutter', 'tx-section', 'accent-ink', 'prov-opencode-ink']) {
    for (const bg of surfaces) {
      const r = ratio(token(name), bg)
      assert.ok(r >= 4.5, `--${name} ${token(name)} on ${bg} is ${r.toFixed(2)}:1, under 4.5:1`)
    }
  }
})

test('spacing tokens are steps of one 4px scale', () => {
  const seen: string[] = []
  for (const m of theme.matchAll(/--(pad|gap)-[a-z-]+:\s*([^;]+);/g)) {
    for (const px of m[2].match(/\d+px/g) ?? []) {
      const n = parseInt(px, 10)
      seen.push(m[0])
      assert.ok(n % 4 === 0 && n <= 32, `${m[0].trim()} — ${n}px is off the 4/8/12/16/20/24/32 scale`)
    }
  }
  assert.ok(seen.length > 30, 'the spacing tokens were found')
})

test('a card is padded less than the cards are spaced', () => {
  // Checked for the roomy block and for the compact-density override.
  const pairs = [...theme.matchAll(/--pad-card:\s*(\d+)px/g)].map((m) => +m[1])
  const gaps = [...theme.matchAll(/--gap-grid:\s*(\d+)px/g)].map((m) => +m[1])
  assert.equal(pairs.length, gaps.length)
  assert.ok(pairs.length >= 2)
  pairs.forEach((pad, i) => assert.ok(pad < gaps[i], `--pad-card ${pad}px is not smaller than --gap-grid ${gaps[i]}px`))
})

test('motion: one 200–350ms duration with an ease-out curve', () => {
  const dur = theme.match(/--dur:\s*(\d+)ms/)
  assert.ok(dur, '--dur is defined in ms')
  assert.ok(+dur![1] >= 200 && +dur![1] <= 350, `--dur is ${dur![1]}ms`)
  // ease-out = starts fast, ends slow: the first control point rises faster than it runs.
  const ease = theme.match(/--ease:\s*cubic-bezier\(([^)]+)\)/)
  assert.ok(ease, '--ease is a cubic-bezier')
  const [x1, y1, x2, y2] = ease![1].split(',').map((v) => parseFloat(v))
  assert.ok(y1 > x1 && y2 >= 1 - 1e-9 && x2 < 1, `--ease (${ease![1]}) is not an ease-out curve`)
})

test('no transition is shorter than the motion token', () => {
  const bad: string[] = []
  for (const f of sources(['.css', '.tsx', '.ts'])) {
    f.text.split('\n').forEach((line, i) => {
      if (!/transition/.test(line) || /\.001ms/.test(line)) return
      // .08s / .1s / .12s / .15s / 120ms: the flicker-fast values this pass removed.
      if (/(^|[^\d.\w])(0?\.(0\d|1\d?)s|1[0-9]{2}ms|[1-9]\dms)\b/.test(line)) bad.push(`${f.rel}:${i + 1}: ${line.trim().slice(0, 90)}`)
    })
  }
  assert.deepEqual(bad, [])
})

test('type: no text under 10px and no half-pixel sizes', () => {
  const bad: string[] = []
  for (const f of sources(['.tsx', '.ts', '.css'])) {
    f.text.split('\n').forEach((line, i) => {
      const hits = [
        ...line.matchAll(/fontSize:\s*'?(\d+(?:\.\d+)?)(?:px')?(?=[,\s}])/g),
        ...line.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)
      ]
      for (const h of hits) {
        const n = parseFloat(h[1])
        if (n < 10 || !Number.isInteger(n)) bad.push(`${f.rel}:${i + 1}: ${h[0]}`)
      }
    })
  }
  assert.deepEqual(bad, [])
})
