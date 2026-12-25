/**
 * Raw `.mcp.json` view: header/env secrets are masked on screen and round-trip
 * on save. A sentinel key must not appear in the rendered text or in any attribute.
 * Run: npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'
import { maskMcpJson, restoreMcpSecrets, MCP_SECRET_MASK } from '../src/renderer/src/lib/mcpSecretMask.ts'

const SENTINEL = 'agt_SENTINEL_7f3c9e2b'

const original = `{
  "mcpServers": {
    "syntheticmem": {
      "type": "http",
      "url": "https://syntheticmem.com/api/mcp",
      "headers": {
        "Authorization": "Bearer ${SENTINEL}",
        "Accept": "application/json"
      },
      "env": { "API_TOKEN": "${SENTINEL}" }
    },
    "memory": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-memory"]
    }
  }
}
`

test('mask hides header and env secrets and leaves the rest of the file', () => {
  const masked = maskMcpJson(original)
  assert.ok(!masked.includes(SENTINEL))
  assert.ok(!masked.includes('Bearer '))
  assert.equal(masked.split(MCP_SECRET_MASK).length - 1, 2, 'authorization and env token')
  assert.ok(masked.includes('"Accept": "application/json"'))
  assert.ok(masked.includes('https://syntheticmem.com/api/mcp'))
  assert.ok(masked.includes('@modelcontextprotocol/server-memory'))
  assert.ok(masked.includes('"command": "npx"'))
})

test('save round-trips the real value when the mask is unchanged', () => {
  const masked = maskMcpJson(original)
  const saved = restoreMcpSecrets(original, masked)
  assert.equal(saved, original)
  assert.ok(saved.includes(SENTINEL))
  assert.equal(JSON.parse(saved).mcpServers.syntheticmem.headers.Authorization, `Bearer ${SENTINEL}`)
  assert.equal(JSON.parse(saved).mcpServers.syntheticmem.env.API_TOKEN, SENTINEL)
})

test('an edited masked value replaces the stored secret; an untouched mask keeps it', () => {
  const masked = maskMcpJson(original)
  const edited = masked.replace(
    '"Authorization": "' + MCP_SECRET_MASK + '"',
    '"Authorization": "Bearer replaced-key"'
  )
  assert.notEqual(edited, masked)
  const saved = restoreMcpSecrets(original, edited)
  const parsed = JSON.parse(saved)
  assert.equal(parsed.mcpServers.syntheticmem.headers.Authorization, 'Bearer replaced-key')
  assert.equal(parsed.mcpServers.syntheticmem.env.API_TOKEN, SENTINEL)
  assert.equal(parsed.mcpServers.syntheticmem.headers.Accept, 'application/json')
  assert.ok(!saved.includes('Bearer ' + SENTINEL))
})

test('a value-only secret survives an edit elsewhere instead of being saved as the mask', () => {
  const file = `{
  "mcpServers": {
    "mem": {
      "headers": {
        "X-Custom": "agt_${'SENTINEL_7f3c9e2b'}",
        "Accept": "application/json"
      }
    }
  }
}
`
  const masked = maskMcpJson(file)
  assert.ok(!masked.includes('agt_'))
  const edited = masked.replace('"Accept": "application/json"', '"Accept": "text/plain"')
  const saved = restoreMcpSecrets(file, edited)
  const parsed = JSON.parse(saved)
  assert.equal(parsed.mcpServers.mem.headers['X-Custom'], 'agt_SENTINEL_7f3c9e2b')
  assert.equal(parsed.mcpServers.mem.headers.Accept, 'text/plain')
  assert.ok(!saved.includes(MCP_SECRET_MASK))
})

test('a leading BOM does not reveal name-only secrets or save the mask', () => {
  const file = `\uFEFF{
  "mcpServers": {
    "mem": {
      "headers": {
        "Authorization": "plain-memory-key",
        "API_KEY": "sk-abcDEF123456",
        "X-Custom": "${SENTINEL}",
        "Accept": "application/json"
      }
    }
  }
}
`
  const masked = maskMcpJson(file)
  assert.ok(masked.charCodeAt(0) === 0xfeff)
  assert.ok(!masked.includes('plain-memory-key'))
  assert.ok(!masked.includes('sk-abcDEF123456'))
  assert.ok(!masked.includes(SENTINEL))
  assert.ok(masked.includes('"Accept": "application/json"'))
  const edited = masked.replace('"Accept": "application/json"', '"Accept": "text/plain"')
  const saved = restoreMcpSecrets(file, edited)
  const parsed = JSON.parse(saved.replace(/^\uFEFF/, ''))
  assert.equal(parsed.mcpServers.mem.headers.Authorization, 'plain-memory-key')
  assert.equal(parsed.mcpServers.mem.headers.API_KEY, 'sk-abcDEF123456')
  assert.equal(parsed.mcpServers.mem.headers['X-Custom'], SENTINEL)
  assert.equal(parsed.mcpServers.mem.headers.Accept, 'text/plain')
  assert.equal(restoreMcpSecrets(file, masked), file)
})

test('an unparseable file still hides credential-named values and sk- tokens', () => {
  const broken = '{ "Authorization": "plain-memory-key", "API_KEY": "sk-abcDEF123456", '
  const masked = maskMcpJson(broken)
  assert.ok(!masked.includes('plain-memory-key'))
  assert.ok(!masked.includes('sk-abcDEF123456'))
  assert.ok(masked.includes(MCP_SECRET_MASK))
})

test('comments survive the mask, and a server named env is not treated as the env bag', () => {
  const commented = `{\n  // office\n  "mcpServers": {\n    "mem": { "headers": { "Authorization": "Bearer ${SENTINEL}" } },\n    "env": { "command": "node", "args": ["tool.js"] }\n  }\n}\n`
  const masked = maskMcpJson(commented)
  assert.ok(masked.includes('// office'))
  assert.ok(!masked.includes(SENTINEL))
  assert.ok(masked.includes('"command": "node"'))
  assert.equal(restoreMcpSecrets(commented, masked), commented)
})

test('sentinel key is absent from the rendered raw view text and attributes', async () => {
  const { renderRaw } = await importBundled('test/_mcpRawRender.tsx')
  const html = renderRaw(original) as string
  assert.ok(html.includes('data-json-editor'), 'the raw editor rendered')
  assert.ok(html.includes(MCP_SECRET_MASK))
  assert.ok(html.includes('https://syntheticmem.com/api/mcp'))
  assert.ok(!html.includes(SENTINEL), html)
  assert.ok(!/value\s*=\s*["'][^"']*agt_SENTINEL/.test(html))
})
