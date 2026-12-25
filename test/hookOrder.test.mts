// Rules of hooks over the renderer, by React's own lint rule
// (eslint-plugin-react-hooks `rules-of-hooks`, config in eslint.hooks.config.mjs —
// the same one `npm run lint:hooks` uses).
//
// Why a test: ChatTab called useMemo/useEffect below `if (unavailable) return …`.
// The "unavailable" card comes and goes (the agent list loads, the office session
// connects), so the hook count changed between renders, React threw #300, and the
// whole Agents screen was replaced by "Agents hit an error" (0.3.170).
//
// This replaces a hand-written syntax-tree check that only read .tsx files and only
// saw a hook after a top-level early return; it missed hooks inside `if`, loops,
// ternaries and `&&`, a `return` inside a loop, and the renderer's .ts hook modules.
// (The rule cannot tell that an ANONYMOUS function is a component, so an anonymous
// default export is not checked; the renderer has none.)
// Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ESLint } from 'eslint'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const eslint = new ESLint({ cwd: ROOT, overrideConfigFile: resolve(ROOT, 'eslint.hooks.config.mjs') })

async function violations(code: string, file = 'src/renderer/src/__probe__.tsx'): Promise<string[]> {
  const res = await eslint.lintText(code, { filePath: resolve(ROOT, file) })
  return res.flatMap((r) => r.messages.filter((m) => m.severity === 2).map((m) => `${m.ruleId}:${m.line}`))
}

test('the rule catches every shape of a conditional hook (and passes correct code)', async () => {
  const bad: Record<string, string> = {
    'after an early return': `function Card({ a }) {\n const [x] = useState(0)\n if (!a) return null\n const y = useMemo(() => x, [x])\n return y }`,
    'inside an if': `function Card({ a }) {\n if (a) { useEffect(() => {}, []) }\n return null }`,
    'inside a loop': `function Card({ list }) {\n for (const i of list) { useRef(i) }\n return null }`,
    'in a ternary': `function Card({ a }) {\n const v = a ? useMemo(() => 1, []) : 0\n return v }`,
    'behind &&': `function Card({ a }) {\n const v = a && useRef(null)\n return v }`,
    'after a return inside a loop': `function Card({ list }) {\n for (const i of list) { if (i) return null }\n const r = useRef(null)\n return r }`,
    'in a custom hook': `function useThing(a) {\n if (!a) return 0\n return useMemo(() => 1, []) }`,
    'in a memo() wrapper': `const Row = memo(function Row({ a }) {\n if (!a) return null\n const r = useRef(null)\n return r })`
  }
  for (const [name, code] of Object.entries(bad)) {
    const v = await violations(code)
    assert.ok(v.some((x) => x.startsWith('react-hooks/rules-of-hooks')), `not caught: a hook ${name}`)
  }
  const good = `function Card({ a }) {\n const [x] = useState(0)\n const y = useMemo(() => x, [x])\n const onClick = () => { if (!a) return; console.log(y) }\n if (!a) return null\n return <button onClick={onClick}>{y}</button> }`
  assert.deepEqual(await violations(good), [])
  // a .ts hook module is checked too, and an inline comment cannot switch the rule off
  assert.ok((await violations(`export function useThing(a: boolean) {\n if (a) return 1\n // eslint-disable-next-line react-hooks/rules-of-hooks\n return useMemo(() => 2, []) }`, 'src/renderer/src/__probe__.ts')).length > 0)
})

test('no renderer file breaks the rules of hooks', async () => {
  const results = await eslint.lintFiles(['src/renderer/src/**/*.{ts,tsx}'])
  assert.ok(results.length > 100, `the glob found the renderer (${results.length} files)`)
  assert.ok(results.some((r) => r.filePath.endsWith('.ts')) && results.some((r) => r.filePath.endsWith('.tsx')))
  // Errors only: the rule itself, or a file that could not be parsed. (Warnings are
  // the notes that an inline disable comment has no effect under this config.)
  const found = results.flatMap((r) => r.messages.filter((m) => m.severity === 2).map((m) => `${relative(ROOT, r.filePath)}:${m.line} ${m.ruleId ?? 'parse'} — ${m.message}`))
  assert.deepEqual(found, [], 'a conditional hook changes the hook count between renders and crashes the screen')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
