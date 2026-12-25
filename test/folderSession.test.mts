// "Which conversation is the user having in this folder?" + the bounded transcript
// reader behind the read-only "your session" tab (src/main/folderSession.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync, openSync, writeSync, closeSync, statSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FolderSessions, claudeProjectName, pickFolderSession, readLinesBackward, SWITCH_QUIET_MS, type FolderSessionCandidate } from '../src/main/folderSession.ts'
import { importBundled } from './_bundle.mts'

// Everything goes again when the file is done: one of them holds a (sparse) 1.2 GB file.
const made: string[] = []
const tmp = (name = 'folder-session-'): string => { const d = mkdtempSync(join(tmpdir(), name)); made.push(d); return d }
process.on('exit', () => { for (const d of made) rmSync(d, { recursive: true, force: true }) })
const iso = (ms: number): string => new Date(ms).toISOString()
const T0 = Date.now() - 3600_000
const msg = (type: string, cwd: string, at: number, text = 'hi', extra: object = {}): string =>
  JSON.stringify({ type, cwd, timestamp: iso(at), entrypoint: 'claude-vscode', message: { role: type, content: [{ type: 'text', text }] }, ...extra }) + '\n'
function transcript(home: string, projectOf: string, id: string, body: string, mtime?: number): string {
  const dir = join(home, '.claude', 'projects', claudeProjectName(projectOf))
  mkdirSync(dir, { recursive: true })
  const f = join(dir, `${id}.jsonl`)
  writeFileSync(f, body)
  if (mtime) utimesSync(f, new Date(mtime), new Date(mtime))
  return f
}

test('finds the newest conversation STARTED in exactly the folder', async () => {
  const home = tmp()
  transcript(home, '/w/code', 'old', msg('user', '/w/code', T0))
  transcript(home, '/w/code', 'new', msg('user', '/w/code', T0 + 5000))
  transcript(home, '/w/code/sub', 'sub', msg('user', '/w/code/sub', T0 + 9000)) // another folder
  transcript(home, '/w/other', 'other', msg('user', '/w/other', T0 + 9000))
  const list = await new FolderSessions({ home }).claude('/w/code')
  assert.deepEqual(list.map((s) => s.id).sort(), ['new', 'old'])
  assert.equal(pickFolderSession(list, undefined)?.id, 'new')
})

test('two folders that share a project name are told apart by the real cwd', async () => {
  const home = tmp()
  transcript(home, '/w/a-b', 'dash', msg('user', '/w/a-b', T0))
  transcript(home, '/w/a/b', 'slash', msg('user', '/w/a/b', T0 + 1000)) // same encoded dir
  const fs = new FolderSessions({ home })
  assert.deepEqual((await fs.claude('/w/a-b')).map((s) => s.id), ['dash'])
  assert.deepEqual((await fs.claude('/w/a/b')).map((s) => s.id), ['slash'])
})

test('a session that cd’d elsewhere still belongs to the folder it was started in', async () => {
  const home = tmp()
  transcript(home, '/w/code', 's', msg('user', '/w/code', T0) + msg('assistant', '/w/code/packages/x', T0 + 1))
  assert.deepEqual((await new FolderSessions({ home }).claude('/w/code')).map((s) => [s.id, s.cwd]), [['s', '/w/code']])
  // …even when the recent part only mentions the subfolder (start is read from the head)
  const long = msg('user', '/w/code', T0) + msg('assistant', '/w/code/sub', T0 + 1, 'x'.repeat(2000)).repeat(900)
  transcript(home, '/w/code', 's2', long)
  assert.ok((await new FolderSessions({ home }).claude('/w/code')).some((s) => s.id === 's2'))
})

test('ignores backups, sub-agent files, and files without a message; “last message” is not the file’s last write', async () => {
  const home = tmp()
  const f = transcript(home, '/w/code', 'real', msg('user', '/w/code', T0))
  writeFileSync(f + '.bak', msg('user', '/w/code', T0 + 99))
  transcript(home, '/w/code', 'agent-1', msg('user', '/w/code', T0 + 99))
  transcript(home, '/w/code', 'empty', JSON.stringify({ type: 'mode', cwd: '/w/code' }) + '\n')
  // a process that exits writes bookkeeping only
  appendFileSync(f, JSON.stringify({ type: 'custom-title', customTitle: 'Release work' }) + '\n' + JSON.stringify({ type: 'ai-title', aiTitle: 'x' }) + '\n')
  const list = await new FolderSessions({ home }).claude('/w/code')
  assert.equal(list.length, 1)
  assert.equal(list[0].lastMessageAt, T0)
  assert.equal(list[0].title, 'Release work')
})

test('the same conversation continued by a new process stays the same session', async () => {
  const home = tmp()
  const f = transcript(home, '/w/code', '0305', msg('user', '/w/code', T0))
  const fs = new FolderSessions({ home })
  const before = pickFolderSession(await fs.claude('/w/code'), undefined)
  // old process exits (bookkeeping), later another one resumes the same id
  appendFileSync(f, JSON.stringify({ type: 'mode' }) + '\n')
  assert.equal(pickFolderSession(await fs.claude('/w/code'), before?.id)?.id, '0305')
  appendFileSync(f, msg('user', '/w/code', T0 + 60_000, 'back again', { version: 'newer' }))
  const after = await fs.claude('/w/code')
  assert.equal(after.length, 1, 'no duplicate')
  assert.equal(pickFolderSession(after, before?.id)?.lastMessageAt, T0 + 60_000)
})

test('a last line of megabytes doesn’t make the conversation look old', async () => {
  const home = tmp()
  transcript(home, '/w/code', 'current', msg('user', '/w/code', T0 - 9e6) + msg('assistant', '/w/code', T0 + 60_000, 'x'.repeat(2_500_000)), T0 + 60_000)
  transcript(home, '/w/code', 'older', msg('user', '/w/code', T0), T0)
  // …even one too long to look into: then it is as new as the file
  transcript(home, '/w/huge', 'current', msg('user', '/w/huge', T0 - 9e6) + msg('assistant', '/w/huge', T0 + 60_000, 'x'.repeat(5_000_000)), T0 + 60_000)
  transcript(home, '/w/huge', 'older', msg('user', '/w/huge', T0), T0)
  for (const dir of ['/w/code', '/w/huge']) assert.equal(pickFolderSession(await new FolderSessions({ home }).claude(dir), undefined)?.id, 'current', dir)
})

test('whether a turn is going on comes from the newest entry', async () => {
  const home = tmp()
  const said = (type: string, content: unknown, stop?: string): string => JSON.stringify({ type, cwd: '/w/code', timestamp: iso(T0), message: { content, ...(stop ? { stop_reason: stop } : {}) } }) + '\n'
  const inTurn = async (body: string): Promise<boolean | undefined> => {
    transcript(home, '/w/code', 's', body)
    return (await new FolderSessions({ home }).claude('/w/code'))[0].inTurn
  }
  const prompt = said('user', 'do it')
  assert.equal(await inTurn(prompt), true)
  assert.equal(await inTurn(prompt + said('assistant', [{ type: 'tool_use', name: 'Bash' }], 'tool_use')), true)
  assert.equal(await inTurn(prompt + said('user', [{ type: 'tool_result', content: 'x' }])), true)
  assert.equal(await inTurn(prompt + said('assistant', [{ type: 'text', text: 'done' }], 'end_turn')), false)
  assert.equal(await inTurn(prompt + said('user', [{ type: 'text', text: '[Request interrupted by user]' }])), false)
  assert.equal(await inTurn(prompt + JSON.stringify({ type: 'system', subtype: 'turn_duration', cwd: '/w/code' }) + '\n'), false)
})

test('which conversation wins', () => {
  const c = (id: string, birthMs: number, lastMessageAt: number, scripted = false): FolderSessionCandidate =>
    ({ id, provider: 'claude', file: id, cwd: '/w', title: '', mtimeMs: lastMessageAt, birthMs, size: 1, lastMessageAt, scripted })
  const now = 1_000_000_000
  assert.equal(pickFolderSession([], undefined, now), null)
  const a = c('a', 100, now - 5000)
  assert.equal(pickFolderSession([a, c('b', 200, now - 1000)], 'a', now)?.id, 'b', 'one started later takes over at once')
  assert.equal(pickFolderSession([a, c('b', 50, now - 1000)], 'a', now)?.id, 'a', 'an older one that is also busy does not flip the tab')
  assert.equal(pickFolderSession([c('a', 100, now - SWITCH_QUIET_MS - 1), c('b', 50, now - 1000)], 'a', now)?.id, 'b', 'resuming an older one wins once this one is quiet')
  assert.equal(pickFolderSession([a, c('run', 200, now - 1, true)], 'a', now)?.id, 'a', 'a scripted `claude -p` run never takes the tab')
  assert.equal(pickFolderSession([c('run', 200, now - 1, true)], undefined, now)?.id, 'run', '…unless there is nothing else')
  assert.equal(pickFolderSession([a], 'gone', now)?.id, 'a')
})

test('grok: by its url-encoded folder, newest chat first', async () => {
  const home = tmp()
  const put = (cwd: string, id: string, at: number): void => {
    const d = join(home, '.grok', 'sessions', encodeURIComponent(cwd), id)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'chat_history.jsonl'), '{}\n')
    utimesSync(join(d, 'chat_history.jsonl'), new Date(at), new Date(at))
  }
  put('/w/code', 'g1', T0); put('/w/code', 'g2', T0 + 5000); put('/w/codex', 'g3', T0 + 9000)
  mkdirSync(join(home, '.grok', 'sessions', encodeURIComponent('/w/code'), 'empty'), { recursive: true })
  const list = await new FolderSessions({ home }).grok('/w/code')
  assert.deepEqual(list.map((s) => s.id).sort(), ['g1', 'g2'])
  assert.equal(pickFolderSession(list, undefined)?.id, 'g2')
})

test('readLinesBackward: every line once, newest first, whatever the step; an unfinished last line is left for the tail', async () => {
  const f = join(tmp(), 'x')
  const lines = Array.from({ length: 60 }, (_, i) => `${i}:${'é€'.repeat(i % 13)}`)
  writeFileSync(f, lines.join('\n') + '\n' + 'half')
  for (const step of [1, 7, 64, 100_000]) {
    const got: string[] = []
    const r = await readLinesBackward(f, (l) => { got.push(l); return true }, { step })
    assert.deepEqual(got, lines.slice().reverse(), `step ${step}`)
    assert.equal(r.end, r.size - 4)
  }
  const few: string[] = []
  await readLinesBackward(f, (l) => few.push(l) < 2)
  assert.deepEqual(few, [lines[59], lines[58]])
  writeFileSync(f, '')
  assert.deepEqual(await readLinesBackward(f, () => true), { size: 0, end: 0, bytesRead: 0 })
})

test('readLinesBackward: skips an oversized line, stops at maxBytes', async () => {
  const f = join(tmp(), 'x')
  writeFileSync(f, `first\n${'i'.repeat(50_000)}\nlast\n`)
  const got: string[] = []
  await readLinesBackward(f, (l) => { got.push(l); return true }, { step: 1000, maxLine: 10_000 })
  assert.deepEqual(got, ['last', 'first'])
  const r = await readLinesBackward(f, () => true, { step: 1000, maxBytes: 5000 })
  assert.equal(r.bytesRead, 5000)
})

// ── the real SessionManager against a home with a (sparse) multi-gigabyte transcript ──
test('a 1.2 GB transcript opens from its end only, and its tail streams complete lines', async () => {
  const home = tmp()
  const prevHome = process.env.HOME
  process.env.HOME = home
  try {
    const cwd = join(home, 'code')
    mkdirSync(cwd)
    const f = transcript(home, cwd, 'big', msg('user', cwd, T0, 'the very first'))
    const fd = openSync(f, 'r+')
    const huge = msg('user', cwd, T0 - 1, 'p'.repeat(19_999) + '👩‍👩‍👧'.repeat(1000), { uuid: 'long-one' })
    const tail = huge + Array.from({ length: 298 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', cwd, T0 + i, `m${i}`)).join('')
      + JSON.stringify({ type: 'user', cwd, timestamp: iso(T0 + 600), message: { content: [{ type: 'tool_result', content: 'out' }] } }) + '\n'
      + JSON.stringify({ type: 'user', isMeta: true, cwd, timestamp: iso(T0 + 601), message: { content: 'injected' } }) + '\n'
    writeSync(fd, '\n' + tail, 1_200_000_000)
    closeSync(fd)
    assert.ok(statSync(f).size > 1_200_000_000)

    const { SessionManager } = await importBundled('src/main/sessionManager.ts')
    const sm = new SessionManager()
    const before = process.memoryUsage().rss
    const started = Date.now()
    const found = await sm.forFolder({ cwd, provider: 'claude-tui' })
    assert.equal(found.status, 'found')
    assert.equal(found.session.id, 'big')
    const msgs = await sm.backlog({ file: f, provider: 'claude' })
    const took = Date.now() - started
    assert.equal(msgs.length, 300)
    assert.deepEqual([msgs.at(-1).role, msgs.at(-2).text], ['tool', 'm297'], 'tool output is not shown as the user talking; injected text is left out')
    assert.equal(msgs[0].text, 'p'.repeat(19_999), 'cut between characters, never inside one')
    assert.equal(msgs[0].more, 8000)
    assert.equal(await sm.fullMessage(f, msgs[0].id), 'p'.repeat(19_999) + '👩‍👩‍👧'.repeat(1000), 'and whole on request')
    assert.equal(await sm.fullMessage('/etc/passwd', 'x'), null)
    assert.ok(took < 3000, `took ${took} ms`)
    assert.ok(process.memoryUsage().rss - before < 200 * 1024 * 1024, 'never loads the file')

    const seen: string[] = []
    sm.on('data', (d: { msgs: Array<{ text: string }> }) => seen.push(...d.msgs.map((m) => m.text)))
    sm.open(f)
    await new Promise((r) => setTimeout(r, 400))
    const next = msg('user', cwd, T0 + 700, 'split in two')
    appendFileSync(f, next.slice(0, 40))
    await new Promise((r) => setTimeout(r, 500))
    assert.deepEqual(seen, [], 'half a line is not shown (and not lost)')
    appendFileSync(f, next.slice(40))
    for (let i = 0; i < 40 && !seen.length; i++) await new Promise((r) => setTimeout(r, 100))
    assert.deepEqual(seen, ['split in two'])
    sm.closeAll()

    assert.equal((await sm.forFolder({ cwd: join(home, 'empty') })).status, 'none')
    assert.equal((await sm.forFolder({ cwd: join(home, 'empty'), provider: 'mystery' })).status, 'unsupported')
    assert.ok(existsSync(f))
  } finally { process.env.HOME = prevHome }
})

test('the session a loop stored for itself, per runner', async () => {
  const { storedSessionId } = await import('../src/main/folderSession.ts')
  const { fallsBackToNewest } = await import('../src/main/runnerDefaults.ts')
  const dir = tmp('stored-')
  assert.equal(storedSessionId(dir, 'grok-acp'), undefined)
  mkdirSync(join(dir, '.autodev'))
  writeFileSync(join(dir, '.autodev', 'session-state.json'), JSON.stringify({ 'grok-acp': 'abc', 'claude-cli-cleared-at': '1' }))
  assert.equal(storedSessionId(dir, 'grok-acp'), 'abc')
  assert.equal(storedSessionId(dir, 'claude-cli'), undefined)
  writeFileSync(join(dir, '.autodev', 'session-state.json'), '{')
  assert.equal(storedSessionId(dir, 'grok-acp'), undefined)
  assert.deepEqual(['grok-tui', 'grok-cli', 'grok-acp', 'opencode-cli', 'opencode-sdk', 'claude-cli', 'claude-tui', 'copilot-cli'].map(fallsBackToNewest), [true, true, true, true, false, false, false, false])
})

test('the permission mode a conversation was last in', async () => {
  const { lastPermissionMode } = await import('../src/main/folderSession.ts')
  const f = join(tmp(), 'a.jsonl')
  const mode = (m: string): string => JSON.stringify({ type: 'permission-mode', permissionMode: m, sessionId: 'x' })
  writeFileSync(f, [mode('default'), '{"type":"user"}', mode('bypassPermissions'), '{"type":"assistant"}'].join('\n') + '\n')
  assert.equal(await lastPermissionMode(f), 'bypassPermissions')
  writeFileSync(f, '{"type":"user"}\n')
  assert.equal(await lastPermissionMode(f), undefined)
  // As in a real VS Code session: on the user's messages, no line of its own. Text that
  // only mentions it isn't it.
  const user = (o: object): string => JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' }, ...o })
  writeFileSync(f, [user({ permissionMode: 'bypassPermissions' }), user({ toolUseResult: { permissionMode: 'default' } }), user({ message: { content: '"permissionMode":"plan"' } }), '{"type":"assistant"}'].join('\n') + '\n')
  assert.equal(await lastPermissionMode(f), 'bypassPermissions')
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
