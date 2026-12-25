// Critic round 1 for app #17: the folder dialog's refusal of an `autodev connect`-bound
// folder must not refuse the SAME character's own binding (made by the CLI, so not in
// the folder map), and must still refuse a key for another office or character.
// Keys below are fake and must not appear in a message.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { importBundled } from './_bundle.mts'

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'critic-app17-')))
process.env.HOME = path.join(base, 'home')
process.env.USERPROFILE = process.env.HOME
fs.mkdirSync(process.env.HOME, { recursive: true })
const CF = await import('../src/main/characterFolders.ts')
after(() => { fs.rmSync(base, { recursive: true, force: true }) })

const KEY = 'agt_TEST_KEEPER_KEY'
const OTHER = 'agt_TEST_OTHER_OFFICE_KEY'
const OFFICE = 'dev-office'
const AGENT = { id: '7', slug: 'keeper', name: 'Keeper' }
let seq = 0
const server = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    const send = (code: number, o: unknown): void => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)) }
    const p = new URL(req.url ?? '/', 'http://x').pathname
    if (req.method === 'GET' && p === `/api/offices/${OFFICE}/agents`) return send(200, { data: [AGENT] })
    const cred = p.match(/^\/api\/offices\/[^/]+\/agents\/([^/]+)\/credentials$/)
    if (req.method === 'GET' && cred) return decodeURIComponent(cred[1]) === AGENT.id ? send(200, { data: { apiKey: KEY, slug: AGENT.slug } }) : send(404, {})
    if (req.method === 'POST' && p === '/api/agents') { seq++; return send(200, { data: { id: `n${seq}`, slug: `n${seq}`, apiKey: OTHER } }) }
    send(404, {})
  })
})
let BASE = ''
let mod: any
before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  BASE = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  mod = await importBundled('src/main/pixelOffice.ts')
})
after(() => { server.close() })
function client(): any { const c = new mod.PixelOfficeClient(); c.base = BASE; c._authed = true; return c }
let n = 0
function cliBound(key: string, slug: string, url = BASE): { d: string; settings: string } {
  const d = path.join(base, `d${n++}`)
  fs.mkdirSync(path.join(d, '.autodev'), { recursive: true })
  const settings = JSON.stringify({ serverBaseUrl: url, serverApiKey: key, webhookSlug: slug, wsUrl: 'ws://x/ws' }, null, 2) + '\n'
  fs.writeFileSync(path.join(d, '.autodev', 'settings.json'), settings)
  return { d, settings }
}

test('C1: a folder `autodev connect` bound to THIS character (not in the map) attaches, and keeps its key', async () => {
  const { d } = cliBound(KEY, AGENT.slug)
  const c = client()
  const r = await c.attachCharacterFolder(OFFICE, AGENT, d, { mode: 'session', connectSessions: true })
  assert.equal(r.ok, true, 'the same character’s own binding is not “another character”: ' + String(r.error))
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, '.autodev', 'settings.json'), 'utf8')).serverApiKey, KEY)
  assert.ok(!JSON.stringify(r).includes('agt_'))
})

test('C2: a key for another office (or another character) is still refused, untouched, folder not protected', async () => {
  const { d, settings } = cliBound(OTHER, 'someone', 'https://other-office.test')
  const c = client()
  const r = await c.attachCharacterFolder(OFFICE, AGENT, d, { mode: 'session' })
  assert.equal(r.error, mod.BOUND_FOLDER_ERROR)
  assert.equal(fs.readFileSync(path.join(d, '.autodev', 'settings.json'), 'utf8'), settings)
  assert.notEqual(CF.characterFolderFor(OFFICE, AGENT.id, '')?.path, d, 'not mapped to the refused folder')
  assert.equal(CF.isProtectedFolder(d), false)
  assert.equal(seq, 0, 'no character is made')
})

test('C3: the dialog’s check (characterFolder:check / :set) uses the same own-key exception', () => {
  const src = fs.readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  assert.match(src, /office\.boundRefusalFor\(/, 'index.ts must ask the async own-key-aware refusal, not the map-only one')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
