// Rules of hooks, checked on the syntax tree of every renderer component: no hook
// may be called after a conditional early `return` at the top level of a component.
//
// Why a test: ChatTab called useMemo/useEffect below `if (unavailable) return …`.
// The "unavailable" card comes and goes (the agent list loads, the office session
// connects), so the hook count changed between renders, React threw #300, and the
// whole Agents screen was replaced by "Agents hit an error" — for every agent that
// is not connected to a Pixel Office. The project has no eslint; this is the guard.
// Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SRC = join(ROOT, 'src/renderer/src')

function tsxFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    if (name === '_archive' || name === 'node_modules') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...tsxFiles(p))
    else if (name.endsWith('.tsx')) out.push(p)
  }
  return out
}

const isHookName = (n: string): boolean => /^use[A-Z0-9]/.test(n)
const isComponentOrHook = (n: string): boolean => /^[A-Z]/.test(n) || isHookName(n)

/** Does this statement call a hook in the component's own scope (not inside a nested function)? */
function hookCallIn(node: ts.Node): ts.CallExpression | null {
  let hit: ts.CallExpression | null = null
  const walk = (n: ts.Node): void => {
    if (hit) return
    if (ts.isFunctionLike(n)) return // a nested function is its own scope
    if (ts.isCallExpression(n)) {
      const c = n.expression
      const name = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : ''
      if (isHookName(name)) { hit = n; return }
    }
    ts.forEachChild(n, walk)
  }
  walk(node)
  return hit
}

/** Can this top-level statement leave the function early? (`if (…) return`, a switch/try with a return) */
function returnsEarly(node: ts.Statement): boolean {
  if (ts.isReturnStatement(node)) return true
  let found = false
  const walk = (n: ts.Node): void => {
    if (found || ts.isFunctionLike(n)) return
    if (ts.isReturnStatement(n)) { found = true; return }
    ts.forEachChild(n, walk)
  }
  if (ts.isIfStatement(node) || ts.isSwitchStatement(node) || ts.isTryStatement(node) || ts.isBlock(node)) walk(node)
  return found
}

/** Hook calls that follow an early return in `body`, as "name (line N)". */
export function hooksAfterEarlyReturn(sf: ts.SourceFile, body: ts.Block): string[] {
  const bad: string[] = []
  let seenReturn = false
  for (const st of body.statements) {
    if (seenReturn) {
      const call = hookCallIn(st)
      if (call) {
        const { line } = sf.getLineAndCharacterOfPosition(call.getStart(sf))
        bad.push(`${call.expression.getText(sf)} (line ${line + 1})`)
      }
    }
    if (returnsEarly(st)) seenReturn = true
  }
  return bad
}

function check(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const out: string[] = []
  const visit = (n: ts.Node): void => {
    let name = ''
    let body: ts.Node | undefined
    if (ts.isFunctionDeclaration(n) && n.name) { name = n.name.text; body = n.body }
    else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      let init: ts.Expression = n.initializer
      // memo(function X() {…}) / forwardRef((props, ref) => {…}) / React.memo(…)
      while (ts.isCallExpression(init) && init.arguments.length > 0) init = init.arguments[0]
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) { name = n.name.text; body = init.body }
    }
    if (name && isComponentOrHook(name) && body && ts.isBlock(body)) {
      for (const b of hooksAfterEarlyReturn(sf, body)) out.push(`${name}: ${b}`)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

test('the checker catches a hook after an early return (and only that)', () => {
  const bad = `
    function Card({ a }) {
      const [x] = useState(0)
      if (!a) return null
      const y = useMemo(() => x, [x])
      useEffect(() => {}, [])
      return y
    }`
  assert.deepEqual(check('bad.tsx', bad), ['Card: useMemo (line 5)', 'Card: useEffect (line 6)'])
  const good = `
    function Card({ a }) {
      const [x] = useState(0)
      const y = useMemo(() => x, [x])
      const onClick = () => { if (!a) return; use(y) }
      if (!a) return null
      return <button onClick={onClick}>{y}</button>
    }
    function helper(a) { if (!a) return 1; return useless(a) }`
  assert.deepEqual(check('good.tsx', good), [])
  const memoed = `const Row = memo(function Row({ a }) { if (!a) return null; const r = useRef(null); return r })`
  assert.deepEqual(check('memo.tsx', memoed), ['Row: useRef (line 1)'])
})

test('no renderer component calls a hook after an early return', () => {
  const found: string[] = []
  for (const f of tsxFiles(SRC)) {
    for (const hit of check(f, readFileSync(f, 'utf8'))) found.push(`${relative(ROOT, f)} — ${hit}`)
  }
  assert.deepEqual(found, [], 'a hook below an early return changes the hook count between renders and crashes the screen')
})
