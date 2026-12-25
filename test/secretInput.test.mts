/**
 * Secrets stay out of the DOM's markup. A React-controlled <input value={secret}>
 * mirrors the secret into the element's `value` attribute, so a password, token or
 * key field must be a <SecretInput> (ui/SecretInput.tsx), which never hands React a
 * value. Checked on the source, since the repo has no DOM to render into.
 * Run: `npm test`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('../src/renderer/src/', import.meta.url))

function tsx(dir = SRC, out: { rel: string; text: string }[] = []): { rel: string; text: string }[] {
  for (const name of readdirSync(dir)) {
    if (name === '_archive') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) tsx(p, out)
    else if (name.endsWith('.tsx')) out.push({ rel: p.slice(SRC.length), text: readFileSync(p, 'utf8') })
  }
  return out
}

test('no raw <input type="password"> in the renderer: secret fields use SecretInput', () => {
  const bad: string[] = []
  for (const f of tsx()) {
    if (f.rel === 'ui/SecretInput.tsx') continue
    // Every <input …> element, across lines, up to its closing ">".
    for (const m of f.text.matchAll(/<input\b[^>]*>/g)) {
      if (/type=(["'])password\1|type=\{\s*['"]password['"]\s*\}/.test(m[0])) bad.push(`${f.rel}: ${m[0].replace(/\s+/g, ' ').slice(0, 80)}`)
    }
  }
  assert.deepEqual(bad, [])
})

test('SecretInput is used where a secret is typed', () => {
  const users = tsx().filter((f) => /<SecretInput\b/.test(f.text)).map((f) => f.rel).sort()
  assert.deepEqual(users, ['components/mcp/SyntheticMemSection.tsx', 'components/office/SignInForm.tsx', 'modals/RemoteRunModal.tsx'])
})

test('SecretInput never gives React a value or defaultValue for the element', () => {
  const src = readFileSync(join(SRC, 'ui/SecretInput.tsx'), 'utf8')
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  const el = code.match(/<input\b[^>]*\/>/)
  assert.ok(el, 'SecretInput renders one <input />')
  assert.doesNotMatch(el![0], /\bvalue=|\bdefaultValue=/)
  // `value` is taken out of the props that are spread onto the element…
  assert.match(code, /\{\s*value,\s*type = 'password',\s*\.\.\.rest\s*\}/)
  // …and reaches the element only as a property, when it differs.
  assert.match(code, /el\.value !== value\) el\.value = value/)
  assert.doesNotMatch(code, /setAttribute/)
})
