// Main-process start API: auth stays here, uploads are read here, launch keeps its key header.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, open, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { importBundled } from './_bundle.mts'

const seen = {
  method: '',
  path: '',
  raw: '',
  auth: '',
  idem: '',
  status: 200,
  body: {} as unknown,
  me: 0,
  unauthorized: 0
}

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = []
  req.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
  req.on('end', () => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    seen.method = req.method ?? ''
    seen.path = url.pathname
    seen.raw = Buffer.concat(chunks).toString('utf8')
    seen.auth = String(req.headers.authorization ?? '')
    seen.idem = String(req.headers['idempotency-key'] ?? '')
    if (req.method === 'GET' && url.pathname === '/api/auth/me') {
      seen.me += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { user: { id: 1, email: 'a@b.c' } } }))
      return
    }
    if (seen.unauthorized > 0) {
      seen.unauthorized -= 1
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ message: 'Unauthenticated.' }))
      return
    }
    res.writeHead(seen.status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(seen.body))
  })
})

let BASE = ''
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  BASE = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(() => { server.close() })

async function client(): Promise<any> {
  const { PixelOfficeClient } = await importBundled('src/main/pixelOffice.ts')
  const office = new PixelOfficeClient()
  ;(office as any).base = BASE
  ;(office as any)._authed = true
  ;(office as any)._pat = 'pat_office_test_value'
  return office
}

test('start exchange sends the launch key, uploads bytes, and hides the session', async () => {
  const office = await client()
  seen.status = 200
  seen.body = { presets: [{ id: 'bug-fix', title: 'Fix a bug', subtitle: '', icon: '🐞', templateId: 'bug-fix', seedPrompt: 'Fix it', repoMode: 'existing', hostKind: null }] }
  seen.unauthorized = 0
  seen.me = 0
  const presets = await office.startExchange({ method: 'GET', path: '/api/start/presets' })
  assert.equal(presets.ok, true)
  assert.equal(presets.data.presets[0].id, 'bug-fix')
  assert.equal(seen.auth.startsWith('Bearer '), true)
  assert.equal(JSON.stringify(presets).includes('pat_office'), false)

  seen.status = 201
  seen.body = { upload: { id: 'abcd1234', kind: 'file', name: 'note.txt', size: 11, mime: 'text/plain', previewable: false, secretHint: false } }
  const uploaded = await office.startExchange({
    method: 'POST',
    path: '/api/start/uploads',
    file: { filename: 'note.txt', mime: 'text/plain', bytes: Buffer.from('hello-bytes') }
  })
  assert.equal(uploaded.ok, true)
  assert.equal(uploaded.data.upload.id, 'abcd1234')
  assert.equal(seen.raw.includes('filename="note.txt"'), true)
  assert.equal(seen.raw.includes('hello-bytes'), true)
  assert.equal(seen.raw.includes('name="file"'), true)
  assert.equal(JSON.stringify(uploaded).includes('pat_office'), false)

  seen.status = 202
  seen.body = { launch: { id: 'launch1', status: 'running', officeSlug: 'bakery', step: 'running', stepError: null } }
  const launched = await office.startExchange({
    method: 'POST',
    path: '/api/start/launch',
    json: { idempotencyKey: 'key-1', prompt: 'A booking page' },
    idempotencyKey: 'key-1',
    fingerprint: true
  })
  assert.equal(launched.ok, true)
  assert.equal(seen.idem, 'key-1')
  const sent = JSON.parse(seen.raw)
  assert.equal(sent.idempotencyKey, 'key-1')
  assert.equal(JSON.stringify(launched).includes('pat_office'), false)
  assert.equal(JSON.stringify(launched).includes('Bearer '), false)

  seen.status = 403
  seen.body = { message: 'Verify your email before starting a cloud run. Resend the verification email: /api/email/resend-verification' }
  const denied = await office.startExchange({
    method: 'POST',
    path: '/api/start/launch',
    json: { idempotencyKey: 'key-1' },
    idempotencyKey: 'key-1'
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.resend, true)
  assert.equal(denied.status, 403)
  assert.match(denied.message, /Verify your email/)
  assert.equal(denied.message.includes('/api/email'), false)

  seen.status = 200
  seen.body = { presets: [] }
  seen.unauthorized = 1
  const healed = await office.startExchange({ method: 'GET', path: '/api/start/presets' })
  assert.equal(healed.ok, true)
  assert.equal(seen.me, 1)
})

test('start channels, clipboard text files, and the upload cap', async () => {
  globalThis.__ipcHandles = []
  const { PixelOfficeClient, registerStartFlow } = await importBundled('src/main/pixelOffice.ts')
  registerStartFlow(new PixelOfficeClient())
  for (const name of ['start:presets', 'start:preflight', 'start:plan', 'start:upload', 'start:launch', 'start:launch-status']) {
    assert.equal(globalThis.__ipcHandles.includes(name), true, name)
  }

  const { handleStartUpload, resetUploadQueue, readUploadFile } = await importBundled('src/main/startIpc.ts')
  resetUploadQueue()
  const dir = await mkdtemp(join(tmpdir(), 'start-flow-'))
  try {
    const calls: Array<{ path?: string; file?: { filename: string } }> = []
    let active = 0
    let max = 0
    const office = {
      async startExchange(spec: { path?: string; file?: { filename: string } }) {
        calls.push(spec)
        active += 1
        max = Math.max(max, active)
        await new Promise((resolve) => setTimeout(resolve, 40))
        active -= 1
        return { ok: true, status: 201, data: { upload: { id: 'abcd1234', kind: 'text', name: spec.file?.filename || 'a.txt', size: 4, mime: 'text/plain', previewable: false, secretHint: false } } }
      }
    }
    const sender = { send() {} }
    const env = {
      pickFiles: async () => [],
      readClipboard: () => ({ text: 'short note', image: false, imagePng: null, fileUris: [] }),
      readFile: readUploadFile
    }
    const limits = { maxFileMB: 25, maxFiles: 10, dailyMBLeft: 100, accept: ['text/plain', 'image/png'] }
    const inserted = await handleStartUpload(office, sender, { op: 'clipboard', room: 100, limits, settledCount: 0, clientId: 'clip-1234' }, env)
    assert.equal(inserted.insertText, 'short note')
    assert.equal(calls.length, 0)

    env.readClipboard = () => ({ text: 'x'.repeat(30), image: false, imagePng: null, fileUris: [] })
    const pasted = await handleStartUpload(office, sender, { op: 'clipboard', room: 5, limits, settledCount: 0, clientId: 'clip-5678' }, env)
    assert.equal(pasted.uploads[0].upload.name, 'pasted-text.txt')
    assert.equal(calls.at(-1)?.file?.filename, 'pasted-text.txt')
    assert.equal(calls.at(-1)?.path, '/api/start/uploads')

    const htmlPath = join(dir, 'page.html')
    await writeFile(htmlPath, '<p>no</p>')
    const rejected = await handleStartUpload(office, sender, { op: 'paths', paths: [htmlPath], limits, settledCount: 0 }, env)
    assert.match(rejected.uploads[0].error, /isn't supported/)

    const capped = await handleStartUpload(office, sender, {
      op: 'url', url: 'https://example.com/notes', limits: { ...limits, maxFiles: 1 }, settledCount: 1, clientId: 'url-1234'
    }, env)
    assert.match(capped.uploads[0].error, /up to 1/)

    calls.length = 0
    max = 0
    const paths: string[] = []
    for (let i = 0; i < 6; i++) {
      const path = join(dir, `n${i}.txt`)
      await writeFile(path, 'hello')
      paths.push(path)
    }
    await handleStartUpload(office, sender, { op: 'paths', paths, limits, settledCount: 0 }, env)
    assert.equal(max, 3)
    assert.equal(calls.length, 6)

    const overA = join(dir, 'over-a.txt')
    const overB = join(dir, 'over-b.txt')
    await writeFile(overA, 'a'.repeat(800))
    await writeFile(overB, 'b'.repeat(800))
    const dailyCapped = await handleStartUpload(office, sender, {
      op: 'paths',
      paths: [overA, overB],
      limits: { ...limits, dailyMBLeft: 1000 / (1024 * 1024) },
      settledCount: 0
    }, env)
    const dailyErrors = dailyCapped.uploads.map((row: { error?: string }) => row.error).filter(Boolean)
    assert.equal(dailyErrors.length, 1)
    assert.match(String(dailyErrors[0]), /Daily/)

    // The window cannot widen the server's caps: an empty accept list or a bigger
    // size limit from the renderer is ignored.
    const keyPath = join(dir, 'id_key')
    await writeFile(keyPath, 'not for upload')
    const server = { maxFileMB: 25, maxFiles: 10, dailyMBLeft: 100, accept: ['text/plain'] }
    const widened = await handleStartUpload(office, sender, {
      op: 'paths', paths: [keyPath], limits: { ...limits, accept: [] }, settledCount: 0
    }, env, server)
    assert.match(widened.uploads[0].error, /isn't supported/)
    const noServer = await handleStartUpload(office, sender, {
      op: 'paths', paths: [keyPath], limits: { ...limits, accept: [] }, settledCount: 0
    }, env)
    assert.match(noServer.uploads[0].error, /isn't supported/)
    const bigPath = join(dir, 'big.txt')
    await writeFile(bigPath, 'c'.repeat(2048))
    const bigger = await handleStartUpload(office, sender, {
      op: 'paths', paths: [bigPath], limits: { ...limits, maxFileMB: 500 }, settledCount: 0
    }, env, { ...server, maxFileMB: 1 / 1024 })
    assert.match(bigger.uploads[0].error, /over/)
    // The renderer asked for 500 MB. The server cap is what was applied, and the
    // bytes were not posted.
    assert.match(bigger.uploads[0].error, /over 0\.0009765625 MB/)
    assert.equal(calls.some((call) => call.file?.filename === 'big.txt'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readUploadFile uses the server cap from stat and does not read a file over it', async () => {
  const { readUploadFile } = await importBundled('src/main/startIpc.ts')
  const dir = await mkdtemp(join(tmpdir(), 'start-flow-cap-'))
  try {
    const path = join(dir, 'wide.bin')
    const handle = await open(path, 'w')
    await handle.truncate(2 * 1024 * 1024)
    await handle.close()
    const over = await readUploadFile(path, 1)
    assert.equal('error' in over, true)
    if ('error' in over) assert.match(over.error, /over 1 MB/)
    const under = await readUploadFile(path, 3)
    assert.equal('bytes' in under, true)
    if ('bytes' in under) assert.equal(under.size, 2 * 1024 * 1024)
    const localCeiling = await readUploadFile(path)
    assert.equal('bytes' in localCeiling, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a cancelled upload id is dropped once that upload settles', async () => {
  const { handleStartUpload, resetUploadQueue } = await importBundled('src/main/startIpc.ts')
  resetUploadQueue()
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  let posts = 0
  const office = {
    async startExchange(spec: { method?: string }) {
      if (spec.method === 'DELETE') return { ok: true, status: 200, data: {} }
      posts += 1
      if (posts === 1) {
        await gate
        return { ok: false, status: 0, message: 'Cancelled.', resend: false, cancelled: true }
      }
      return { ok: true, status: 201, data: { upload: { id: 'abcd1234', kind: 'text', name: 'a.txt', size: 4, mime: 'text/plain', previewable: false, secretHint: false } } }
    }
  }
  const sender = { send() {} }
  const env = {
    pickFiles: async () => [],
    readClipboard: () => ({ text: '', image: false, imagePng: null, fileUris: [] }),
    readFile: async () => ({ error: 'no file' })
  }
  const limits = { maxFileMB: 25, maxFiles: 10, dailyMBLeft: 100, accept: ['text/plain'] }
  const body = { op: 'text', text: 'note', name: 'a.txt', clientId: 'text-same', limits, settledCount: 0 }
  const first = handleStartUpload(office, sender, body, env)
  await handleStartUpload(office, sender, { op: 'cancel', clientId: 'text-same' }, env)
  release()
  const settled = await first as { uploads: Array<{ cancelled?: boolean; error?: string; upload?: { name: string } }> }
  assert.equal(settled.uploads[0].cancelled, true)
  const second = await handleStartUpload(office, sender, body, env) as { uploads: Array<{ cancelled?: boolean; upload?: { name: string } }> }
  assert.equal(second.uploads[0].cancelled, undefined)
  assert.equal(second.uploads[0].upload?.name, 'a.txt')
})

const changedBody = {
  code: 'launch_changed',
  error: 'launch_changed',
  message: 'Your changes start a new launch'
}

const launchOk = {
  launch: { id: 'launch1', status: 'running', officeSlug: 'studio', step: 'running', stepError: null }
}

function launchPayload(key: string): Record<string, unknown> {
  return {
    idempotencyKey: key,
    prompt: 'A booking page with a map',
    presetId: null,
    plan: { templateId: 'auto', officeName: 'Studio', roles: [], reason: 'Auto', source: 'auto' },
    repo: { mode: 'new', name: 'studio', private: true },
    uploadIds: ['abcd1234'],
    urls: ['https://example.com/brief'],
    provider: 'claude',
    model: null,
    host: { enabled: true, plan: 'small', subdomain: 'studio' }
  }
}

async function withLaunchServer(
  decide: (hit: { n: number; key: string; body: Record<string, unknown> }) => { status: number; body: unknown }
): Promise<{ hits: Array<{ key: string; body: Record<string, unknown>; path: string }>; office: any; close: () => Promise<void> }> {
  const hits: Array<{ key: string; body: Record<string, unknown>; path: string }> = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/api/auth/me') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: { user: { id: 1, email: 'a@b.c' } } }))
        return
      }
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> = {}
      try { body = raw ? JSON.parse(raw) as Record<string, unknown> : {} } catch { body = {} }
      const key = String(req.headers['idempotency-key'] ?? '')
      hits.push({ key, body, path: url.pathname })
      const next = decide({ n: hits.length, key, body })
      res.writeHead(next.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(next.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const { PixelOfficeClient } = await importBundled('src/main/pixelOffice.ts')
  const office = new PixelOfficeClient()
  ;(office as any).base = base
  ;(office as any)._authed = true
  ;(office as any)._pat = 'pat_office_test_value'
  return {
    hits,
    office,
    close: () => new Promise((resolve) => server.close(() => resolve()))
  }
}

test('a changed retry relaunches once with a new key and reuses uploads', async () => {
  const { postStartLaunch } = await importBundled('src/main/startIpc.ts')
  const rig = await withLaunchServer(({ n }) => n === 1
    ? { status: 409, body: changedBody }
    : { status: 202, body: launchOk })
  try {
    const result = await postStartLaunch(rig.office, launchPayload('key-old'))
    assert.equal(rig.hits.length, 2)
    assert.equal(rig.hits[0].path, '/api/start/launch')
    assert.equal(rig.hits[1].path, '/api/start/launch')
    assert.equal(rig.hits[0].key, 'key-old')
    assert.equal(rig.hits[0].body.idempotencyKey, 'key-old')
    assert.notEqual(rig.hits[1].key, 'key-old')
    assert.equal(rig.hits[1].body.idempotencyKey, rig.hits[1].key)
    assert.deepEqual(rig.hits[1].body.uploadIds, ['abcd1234'])
    assert.deepEqual(rig.hits[1].body.urls, ['https://example.com/brief'])
    assert.deepEqual(rig.hits[1].body.host, { enabled: true, plan: 'small', subdomain: 'studio' })
    assert.equal(rig.hits[1].body.prompt, 'A booking page with a map')
    assert.equal(result.ok, true)
    assert.equal(result.relaunched, true)
    assert.equal(result.notice, 'Your changes start a new launch')
    assert.equal(result.idempotencyKey, rig.hits[1].key)
    assert.equal(JSON.stringify(result).includes('pat_office'), false)
  } finally {
    await rig.close()
  }
})

test('a second launch_changed does not send a third launch', async () => {
  const { postStartLaunch } = await importBundled('src/main/startIpc.ts')
  const rig = await withLaunchServer(({ n }) => n < 3
    ? { status: 409, body: changedBody }
    : { status: 202, body: launchOk })
  try {
    const result = await postStartLaunch(rig.office, launchPayload('key-old'))
    assert.equal(rig.hits.length, 2, 'a third launch would mean the retry looped')
    assert.notEqual(rig.hits[0].key, rig.hits[1].key)
    assert.equal(result.ok, false)
    assert.equal(result.status, 409)
    assert.equal(result.code, 'launch_changed')
    assert.equal(result.relaunched, true)
    assert.equal(result.notice, 'Your changes start a new launch')
    assert.equal(result.message, 'Your changes start a new launch')
    assert.equal(result.idempotencyKey, rig.hits[1].key)
    assert.deepEqual(rig.hits[1].body.uploadIds, rig.hits[0].body.uploadIds)
  } finally {
    await rig.close()
  }
})

test('an identical launch and a plain 409 keep the original key', async () => {
  const { postStartLaunch } = await importBundled('src/main/startIpc.ts')
  const same = await withLaunchServer(() => ({ status: 202, body: launchOk }))
  try {
    const resumed = await postStartLaunch(same.office, launchPayload('key-same'))
    assert.equal(same.hits.length, 1)
    assert.equal(same.hits[0].key, 'key-same')
    assert.equal(resumed.ok, true)
    assert.equal(resumed.relaunched, false)
    assert.equal(resumed.notice, undefined)
    assert.equal(resumed.idempotencyKey, 'key-same')
  } finally {
    await same.close()
  }

  const busy = await withLaunchServer(() => ({
    status: 409,
    body: { error: 'Another launch is still running.', message: 'Another launch is still running.' }
  }))
  try {
    const blocked = await postStartLaunch(busy.office, launchPayload('key-same'))
    assert.equal(busy.hits.length, 1)
    assert.equal(busy.hits[0].key, 'key-same')
    assert.equal(blocked.ok, false)
    assert.equal(blocked.relaunched, false)
    assert.equal(blocked.code, undefined)
    assert.match(blocked.message, /still running/)
    assert.equal(blocked.idempotencyKey, 'key-same')
  } finally {
    await busy.close()
  }
})
