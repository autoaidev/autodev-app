/**
 * Raw `.mcp.json` view: header/env secrets are masked on screen and round-trip
 * on save. A sentinel key must not appear in the rendered text or in any attribute.
 * Run: npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importBundled } from './_bundle.mts'
import { maskMcpJson, maskSecretText, restoreMcpSecrets, unmatchedMcpMasks, MCP_SECRET_MASK } from '../src/renderer/src/lib/mcpSecretMask.ts'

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

const PW_PG = 'pw-SENTINEL-pg-7f3c'
const PW_MY = 'pw-SENTINEL-my-7f3c'
const PW_MG = 'pw-SENTINEL-mg-7f3c'
const PW_RD = 'pw-SENTINEL-rd-7f3c'
const PW_AM = 'pw-SENTINEL-am-7f3c'
const PW_HT = 'pw-SENTINEL-ht-7f3c'
const Q_API = 'qk-SENTINEL-api-7f3c'
const Q_TOK = 'qk-SENTINEL-tok-7f3c'
const Q_ACC = 'qk-SENTINEL-acc-7f3c'
const Q_KEY = 'qk-SENTINEL-key-7f3c'
const URL_SENTINELS = [PW_PG, PW_MY, PW_MG, PW_RD, PW_AM, PW_HT, Q_API, Q_TOK, Q_ACC, Q_KEY]

const urlsFile = `{
  "mcpServers": {
    "db": {
      "command": "env",
      "args": [
        "DB_URL=postgres://app:${PW_PG}@db.internal:5432/app",
        "mysql://app:${PW_MY}@sql.internal:3306/app",
        "mongodb://app:${PW_MG}@mongo.internal:27017/app",
        "redis://:${PW_RD}@cache.internal:6379/0",
        "amqp://app:${PW_AM}@mq.internal:5672/vhost",
        "https://hooks.example/mcp?api_key=${Q_API}&ready=1",
        "X-Callback: https://cb.example/h?access_token=${Q_ACC}&key=${Q_KEY}",
        "--password",
        "postgres://app:flag-only@flag.internal/app"
      ],
      "env": {
        "DB_URL": "postgres://app:${PW_PG}@db.internal:5432/app",
        "MYSQL_URL": "mysql://app:${PW_MY}@sql.internal:3306/app",
        "MONGO_URL": "mongodb://app:${PW_MG}@mongo.internal:27017/app?authSource=admin",
        "REDIS_URL": "redis://:${PW_RD}@cache.internal:6379/0",
        "AMQP_URL": "amqp://app:${PW_AM}@mq.internal:5672/vhost",
        "CACHE_URL": "https://app:${PW_HT}@cache.internal/obj",
        "PUBLIC_URL": "https://status.example/health?ready=1",
        "DOCS_URL": "postgres://reporter@db.internal:5432/app",
        "PROBE_URL": "http://127.0.0.1:8080/status",
        "PASSWORD": "postgres://app:whole-field@secret.internal/app"
      }
    },
    "hook": {
      "type": "http",
      "url": "https://user:${PW_HT}@mcp.example/mcp?token=${Q_TOK}&page=2",
      "headers": {
        "X-Link": "https://example.com/in?key=${Q_KEY}&page=2",
        "X-Next": "https://proxy.example/in?next=https://db.internal/mcp?token=${Q_TOK}",
        "Accept": "application/json"
      }
    }
  }
}
`

test('url userinfo passwords and secret query values are masked; ordinary urls are not', () => {
  const masked = maskMcpJson(urlsFile)
  for (const s of URL_SENTINELS) assert.ok(!masked.includes(s), s)
  assert.ok(masked.includes('postgres://app:' + MCP_SECRET_MASK + '@db.internal:5432/app'))
  assert.ok(masked.includes('mysql://app:' + MCP_SECRET_MASK + '@sql.internal:3306/app'))
  assert.ok(masked.includes('mongodb://app:' + MCP_SECRET_MASK + '@mongo.internal:27017/app?authSource=admin'))
  assert.ok(masked.includes('redis://:' + MCP_SECRET_MASK + '@cache.internal:6379/0'))
  assert.ok(masked.includes('amqp://app:' + MCP_SECRET_MASK + '@mq.internal:5672/vhost'))
  assert.ok(masked.includes('https://app:' + MCP_SECRET_MASK + '@cache.internal/obj'))
  assert.ok(masked.includes('https://user:' + MCP_SECRET_MASK + '@mcp.example/mcp?token=' + MCP_SECRET_MASK + '&page=2'))
  assert.ok(masked.includes('api_key=' + MCP_SECRET_MASK + '&ready=1'))
  assert.ok(masked.includes('access_token=' + MCP_SECRET_MASK + '&key=' + MCP_SECRET_MASK))
  assert.ok(masked.includes('?key=' + MCP_SECRET_MASK + '&page=2'))
  assert.ok(masked.includes('?next=https://db.internal/mcp?token=' + MCP_SECRET_MASK))
  assert.ok(masked.includes('https://status.example/health?ready=1'))
  assert.ok(masked.includes('postgres://reporter@db.internal:5432/app'))
  assert.ok(masked.includes('http://127.0.0.1:8080/status'))
  assert.ok(masked.includes('"Accept": "application/json"'))
  assert.ok(masked.includes('"PASSWORD": "' + MCP_SECRET_MASK + '"'))
  assert.ok(!masked.includes('whole-field'))
  assert.ok(!masked.includes('flag-only'))
  assert.ok(masked.includes('"--password"'))
})

test('an unchanged masked connection string round-trips; an edit that still contains the mask is refused', () => {
  const masked = maskMcpJson(urlsFile)
  assert.equal(restoreMcpSecrets(urlsFile, masked), urlsFile)
  const editedElsewhere = masked.replace('"Accept": "application/json"', '"Accept": "text/plain"')
  const saved = restoreMcpSecrets(urlsFile, editedElsewhere)
  const parsed = JSON.parse(saved)
  assert.equal(parsed.mcpServers.db.env.DB_URL, `postgres://app:${PW_PG}@db.internal:5432/app`)
  assert.equal(parsed.mcpServers.db.env.REDIS_URL, `redis://:${PW_RD}@cache.internal:6379/0`)
  assert.equal(parsed.mcpServers.db.env.PUBLIC_URL, 'https://status.example/health?ready=1')
  assert.equal(parsed.mcpServers.db.env.PASSWORD, 'postgres://app:whole-field@secret.internal/app')
  assert.equal(parsed.mcpServers.hook.url, `https://user:${PW_HT}@mcp.example/mcp?token=${Q_TOK}&page=2`)
  assert.equal(parsed.mcpServers.hook.headers['X-Link'], `https://example.com/in?key=${Q_KEY}&page=2`)
  assert.equal(parsed.mcpServers.hook.headers.Accept, 'text/plain')
  assert.ok(!saved.includes(MCP_SECRET_MASK))
  // Changing the host but leaving the bullets is not a clean edit: the mask no longer
  // matches the stored value, so the save is refused (the password is not written onto the new host).
  const maskedUrl = 'postgres://app:' + MCP_SECRET_MASK + '@db.internal:5432/app'
  const stillMasked = masked.replace(maskedUrl, 'postgres://app:' + MCP_SECRET_MASK + '@other.internal:5432/app')
  assert.notEqual(stillMasked, masked)
  assert.ok(unmatchedMcpMasks(urlsFile, stillMasked).length > 0)
  const refused = restoreMcpSecrets(urlsFile, stillMasked)
  assert.ok(refused.includes('postgres://app:' + MCP_SECRET_MASK + '@other.internal:5432/app'))
  assert.ok(!refused.includes('postgres://app:' + PW_PG + '@other.internal'))
})

test('url masking follows url parsing: last @, ipv6, srv, encoded names; plain params stay', () => {
  const file = `{
  "mcpServers": {
    "extra": {
      "env": {
        "AT": "postgres://app:sec@${PW_PG}@db.internal/app",
        "V6": "postgres://app:${PW_PG}@[2001:db8::1]:5432/app",
        "SRV": "mongodb+srv://app:${PW_MG}@cluster.example.com/app",
        "PG": "postgresql://app:${PW_PG}@db.internal:5432/app",
        "SET": "mongodb://app:${PW_MG}@h1.internal:27017,h2.internal:27017/app",
        "ENC": "https://api.example/mcp?api%5Fkey=${Q_API}&keyboard=keep-me&page=2"
      }
    }
  },
  "note": "https://docs.example/mcp?token=${Q_TOK}"
}
`
  const masked = maskMcpJson(file)
  for (const s of [PW_PG, PW_MG, Q_API, Q_TOK]) assert.ok(!masked.includes(s), s)
  assert.ok(masked.includes('postgres://app:' + MCP_SECRET_MASK + '@db.internal/app'))
  assert.ok(!masked.includes('sec@'))
  assert.ok(masked.includes('postgres://app:' + MCP_SECRET_MASK + '@[2001:db8::1]:5432/app'))
  assert.ok(masked.includes('mongodb+srv://app:' + MCP_SECRET_MASK + '@cluster.example.com/app'))
  assert.ok(masked.includes('postgresql://app:' + MCP_SECRET_MASK + '@db.internal:5432/app'))
  assert.ok(masked.includes('mongodb://app:' + MCP_SECRET_MASK + '@h1.internal:27017,h2.internal:27017/app'))
  assert.ok(masked.includes('api%5Fkey=' + MCP_SECRET_MASK))
  assert.ok(masked.includes('keyboard=keep-me'))
  assert.ok(masked.includes('page=2'))
  assert.equal(restoreMcpSecrets(file, masked), file)
})

test('apostrophes, encoded connection strings, and api-key flags do not leak or eat the rest of the url', () => {
  const pw = "O'Brien"
  const enc = 'ENCSECRET'
  const file = `{
  "mcpServers": {
    "a": { "env": { "DB_URL": "postgres://app:${pw}@db.internal/app" } },
    "b": { "env": { "SPACE": "postgres://app:my password@db.internal/app" } },
    "c": { "url": "https://example.com/search?q=don't&token=${Q_TOK}&page=2" },
    "d": { "url": "https://example.com/cb?state={\\"a\\":1}&api_key=${Q_API}&page=2" },
    "e": { "url": "https://proxy.example/fetch?target=postgres%3A%2F%2Fapp%3A${enc}%40db.internal%2Fapp&page=2" },
    "f": { "env": { "NEST": "https://example.com/mcp?api-key=${Q_API}&page=2&ready=1" } }
  },
  "mcpServers": {
    "g": { "env": { "DB_URL": "postgres://app:${PW_PG}@other.internal/app" } }
  }
}
`
  const masked = maskMcpJson(file)
  assert.ok(!masked.includes(pw), 'apostrophe password')
  assert.ok(!masked.includes('my password@'), 'space in password')
  assert.ok(!masked.includes(Q_TOK))
  assert.ok(!masked.includes(Q_API))
  assert.ok(!masked.includes(enc))
  assert.ok(!masked.includes(PW_PG))
  assert.ok(masked.includes("postgres://app:" + MCP_SECRET_MASK + "@db.internal/app"))
  assert.ok(masked.includes('postgres://app:' + MCP_SECRET_MASK + '@db.internal/app'))
  assert.ok(masked.includes("q=don't&token=" + MCP_SECRET_MASK + '&page=2'))
  assert.ok(masked.includes('&page=2'))
  assert.ok(masked.includes('api-key=' + MCP_SECRET_MASK + '&page=2&ready=1'))
  assert.ok(masked.includes('postgres://app:' + MCP_SECRET_MASK + '@other.internal/app'))
  assert.equal(restoreMcpSecrets(file, masked), file)

  const line = maskSecretText(`node https://example.com/mcp?api-key=${Q_API}&page=2&ready=1 postgres://app:s3cret-password=hunter2@db.internal/app --password postgres://app:flag-only@flag.internal/app`)
  assert.ok(!line.includes(Q_API))
  assert.ok(line.includes('page=2&ready=1'))
  assert.ok(line.includes('postgres://app:' + MCP_SECRET_MASK + '@db.internal/app'))
  assert.ok(!line.includes('hunter2'))
  assert.ok(!line.includes('s3cret'))
  assert.ok(!line.includes('flag-only'))
  assert.ok(line.includes('--password ' + MCP_SECRET_MASK))
  const plain = maskSecretText('https://example.com/how-to/api-key=publicpage https://example.com/reset-password welcome')
  assert.ok(plain.includes('publicpage'))
  assert.ok(plain.includes('welcome'))
})

test('a broken file still hides a connection-string password and a secret query value', () => {
  const broken = '{ "DB_URL": "postgres://app:' + PW_PG + '@db.internal/app", "u": "https://x.example/mcp?api_key=' + Q_API + '", '
  const masked = maskMcpJson(broken)
  assert.ok(!masked.includes(PW_PG))
  assert.ok(!masked.includes(Q_API))
  assert.ok(masked.includes('postgres://app:' + MCP_SECRET_MASK + '@db.internal/app'))
  assert.ok(masked.includes('api_key=' + MCP_SECRET_MASK))
})

test('sentinel connection strings and urls are absent from the rendered raw view and Connectivity', async () => {
  const { renderRaw, renderConnectivity } = await importBundled('test/_mcpRawRender.tsx')
  const html = renderRaw(urlsFile) as string
  assert.ok(html.includes('data-json-editor'))
  for (const s of URL_SENTINELS) {
    assert.ok(!html.includes(s), 'raw view leaked ' + s)
    assert.ok(!new RegExp('(?:value|title)\\s*=\\s*["\'][^"\']*' + s).test(html), 'attribute leaked ' + s)
  }
  assert.ok(html.includes('postgres://app:' + MCP_SECRET_MASK + '@db.internal:5432/app'))
  assert.ok(html.includes('https://status.example/health?ready=1'))
  assert.ok(html.includes('http://127.0.0.1:8080/status'))

  const stdio = JSON.parse(urlsFile).mcpServers.db
  const remote = JSON.parse(urlsFile).mcpServers.hook
  const commandLine = [stdio.command, ...stdio.args].join(' ')
  let host = ''
  try { host = new URL(remote.url).host } catch { host = '' }
  const rows = renderConnectivity([
    { name: 'db', detail: commandLine },
    { name: 'hook', detail: host, kind: 'remote', status: 'unreachable', error: 'fetch failed ' + remote.url },
    { name: 'hdr', detail: 'node', status: 'unreachable', error: 'HTTP 401 ' + remote.headers['X-Link'] + ' ' + remote.headers['X-Next'] },
    { name: 'runner', detail: stdio.env.DB_URL, status: 'missing' }
  ]) as string
  assert.ok(rows.includes('data-connectivity'))
  for (const s of URL_SENTINELS) {
    assert.ok(!rows.includes(s), 'connectivity leaked ' + s)
    assert.ok(!new RegExp('(?:value|title)\\s*=\\s*["\'][^"\']*' + s).test(rows), 'connectivity attribute leaked ' + s)
  }
  assert.ok(rows.includes('postgres://app:' + MCP_SECRET_MASK + '@db.internal:5432/app'))
  assert.ok(rows.includes('api_key=' + MCP_SECRET_MASK))
  assert.ok(rows.includes('mcp.example'))
  assert.ok(rows.includes('token=' + MCP_SECRET_MASK))
  assert.ok(rows.includes('Runner'))
  assert.ok(!rows.includes('flag-only'))
})
