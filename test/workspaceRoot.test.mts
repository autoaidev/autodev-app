// workspaceRoot — the single resolver for where office workspaces live.
//
// Locks: default vs custom root, STICKY resolution (current root wins), slug
// sanitization (parity with officeSanitize.safeSeg), OWNERSHIP (a custom root must
// be empty or carry our marker; only `.autodev-office`-marked subfolders of a
// non-default root are offices; settings folders / home / registered workspaces are
// never roots; persisted roots are re-validated), ensureOfficeDir (marker, refuses
// an unavailable custom root / a foreign folder), the logout plan (never deletes in
// a custom root), Windows drive-letter + `\\?\` helpers via path.win32, the CLI
// mirror (root + legacy roots).
// Run: npm test
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  configureWorkspaceRoots, DEFAULT_WORKSPACE_ROOT, getWorkspaceRoot, getCustomWorkspaceRoot, getLegacyWorkspaceRoots,
  knownWorkspaceRoots, isDefaultWorkspaceRoot, resolveOfficeDir, resolveAgentDir, listLocalOffices, listLocalOfficesAsync,
  isInsideKnownRoot, validateWorkspaceRoot, checkRootRules, samePath, isInside, isSameOrInside, isFilesystemRoot,
  diskSpace, mirrorCliWorkspaceRoots, logoutPlan, nearestExistingAncestor, ensureOfficeDir, ensureAgentDir,
  markWorkspaceRoot, isRecognizedOffice, rebasePath, stripLongPrefix, sensitiveDirs, ROOT_MARKER, OFFICE_MARKER,
  unavailableRootError, rootAvailable, removeOfficeDirIfEmpty, cleanupWorkspaceRoots, moveLeftoversIn, probeRootsFresh, nearestExistingAncestorAsync, cachedRootAvailability, exampleRootHint
} from '../src/main/workspaceRoot.ts'
import { safeSeg } from '../src/main/officeSanitize.ts'
import { OFFICE_MARKER as MOVE_OFFICE_MARKER } from '../src/main/workspaceMove.ts'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wsroot-'))
after(() => {
  configureWorkspaceRoots({ custom: null, legacy: [], defaultRoot: null, sensitiveDirs: [] })
  fs.rmSync(base, { recursive: true, force: true })
})

let n = 0
function fresh(): { def: string; custom: string; legacy: string; dir: string } {
  const dir = path.join(base, `case-${n++}`)
  fs.mkdirSync(dir, { recursive: true })
  return { dir, def: path.join(dir, 'def'), custom: path.join(dir, 'custom'), legacy: path.join(dir, 'legacy') }
}
/** An office: `marked` writes the `.autodev-office` marker (what ensureOfficeDir does). */
function mkOffice(root: string, slug: string, opts: { agent?: string; marked?: boolean; agentMarker?: '.mcp.json' | '.autodev' | null } = {}): string {
  const office = path.join(root, slug)
  const d = path.join(office, opts.agent ?? 'a1')
  fs.mkdirSync(d, { recursive: true })
  const m = opts.agentMarker === undefined ? '.mcp.json' : opts.agentMarker
  if (m === '.mcp.json') fs.writeFileSync(path.join(d, '.mcp.json'), '{}')
  else if (m === '.autodev') fs.mkdirSync(path.join(d, '.autodev'))
  else fs.writeFileSync(path.join(d, 'notes.txt'), 'x')
  if (opts.marked !== false) fs.writeFileSync(path.join(office, OFFICE_MARKER), '{}')
  return office
}

beforeEach(() => configureWorkspaceRoots({ custom: null, legacy: [], defaultRoot: null, sensitiveDirs: [] }))

test('default root is ~/.autodev-app/offices when unset', () => {
  assert.equal(DEFAULT_WORKSPACE_ROOT(), path.join(os.homedir(), '.autodev-app', 'offices'))
  assert.equal(getWorkspaceRoot(), DEFAULT_WORKSPACE_ROOT())
  assert.equal(isDefaultWorkspaceRoot(), true)
  assert.equal(MOVE_OFFICE_MARKER, OFFICE_MARKER, 'marker name parity with workspaceMove')
})

test('default vs custom root: new offices go under the effective root', () => {
  const t = fresh()
  configureWorkspaceRoots({ custom: null, legacy: [], defaultRoot: t.def })
  assert.equal(resolveOfficeDir('alpha'), path.join(t.def, 'alpha'))
  assert.equal(resolveAgentDir('alpha', 'bob'), path.join(t.def, 'alpha', 'bob'))
  configureWorkspaceRoots({ custom: t.custom, legacy: [], defaultRoot: t.def })
  assert.equal(getWorkspaceRoot(), t.custom)
  assert.equal(isDefaultWorkspaceRoot(), false)
  assert.equal(resolveOfficeDir('alpha'), path.join(t.custom, 'alpha'))
  configureWorkspaceRoots({ custom: t.def, legacy: [], defaultRoot: t.def })
  assert.equal(isDefaultWorkspaceRoot(), true)
})

test('sticky resolution: existing offices keep their root; current root wins; unmarked folders in a custom root do not count', async () => {
  const t = fresh()
  mkOffice(t.def, 'old', { marked: false }) // default root: historic rule, no marker needed
  mkOffice(t.legacy, 'leg')
  mkOffice(t.legacy, 'both')
  mkOffice(t.custom, 'both')
  mkOffice(t.legacy, 'usersown', { marked: false }) // a user folder in a legacy root
  configureWorkspaceRoots({ custom: t.custom, legacy: [t.legacy], defaultRoot: t.def })
  assert.deepEqual(knownWorkspaceRoots(), [t.custom, t.legacy, t.def])
  assert.equal(resolveOfficeDir('old'), path.join(t.def, 'old'))
  assert.equal(resolveOfficeDir('leg'), path.join(t.legacy, 'leg'))
  assert.equal(resolveOfficeDir('both'), path.join(t.custom, 'both'))
  assert.equal(resolveOfficeDir('usersown'), path.join(t.custom, 'usersown'), 'unmarked legacy folder is not sticky')
  assert.equal(resolveOfficeDir('brand-new'), path.join(t.custom, 'brand-new'))
  // An unprobed legacy root is optimistically listed (no blocking stat on the main
  // thread) while an async probe runs; once it answers "missing" it is skipped.
  const gone = path.join(t.dir, 'gone')
  configureWorkspaceRoots({ custom: t.custom, legacy: [gone], defaultRoot: t.def })
  assert.deepEqual(knownWorkspaceRoots(), [t.custom, gone, t.def], 'unknown ⇒ available-but-unprobed')
  assert.equal(await rootAvailable(gone), false)
  assert.deepEqual(knownWorkspaceRoots(), [t.custom, t.def])
  assert.equal(resolveOfficeDir('leg'), path.join(t.custom, 'leg'), 'nothing resolves into a missing root')
})

test('slug sanitization mirrors safeSeg, never escapes; empty → null', () => {
  const t = fresh()
  configureWorkspaceRoots({ custom: t.custom, legacy: [], defaultRoot: t.def })
  for (const s of ['../../etc', '..', '.hidden', 'a/b', 'a\\b', 'ok-slug_1.2', 'ü?*', '/abs']) {
    const d = resolveOfficeDir(s) as string
    assert.equal(path.basename(d), safeSeg(s), `parity for ${s}`)
    assert.ok(d.startsWith(t.custom + path.sep), `contained: ${s} → ${d}`)
    assert.ok((resolveAgentDir(s, '../../..') as string).startsWith(d + path.sep))
  }
  assert.equal(resolveOfficeDir(''), null)
  assert.equal(resolveOfficeDir('   '), null)
  assert.equal(resolveAgentDir('', 'a'), null)
})

test('listLocalOffices: union across roots, deduped (current wins); custom roots need the office marker', async () => {
  const t = fresh()
  mkOffice(t.custom, 'o1')
  mkOffice(t.custom, 'shared')
  mkOffice(t.legacy, 'shared')
  mkOffice(t.legacy, 'o2')
  mkOffice(t.def, 'o3', { marked: false })
  mkOffice(t.custom, 'clients', { marked: false, agentMarker: '.autodev' }) // user's repo with .autodev — NOT an office
  fs.mkdirSync(path.join(t.legacy, 'empty'), { recursive: true })
  fs.mkdirSync(path.join(t.custom, '.o9.autodev-moving', 'a'), { recursive: true })
  configureWorkspaceRoots({ custom: t.custom, legacy: [t.legacy], defaultRoot: t.def })
  const want = ['o1@custom', 'o2@legacy', 'o3@def', 'shared@custom']
  assert.deepEqual(listLocalOffices().map((o) => `${o.slug}@${path.basename(o.root)}`).sort(), want)
  assert.deepEqual((await listLocalOfficesAsync()).map((o) => `${o.slug}@${path.basename(o.root)}`).sort(), want)
  assert.equal(isRecognizedOffice(t.custom, path.join(t.custom, 'clients')), false)
  assert.equal(isRecognizedOffice(t.def, path.join(t.def, 'o3')), true)
  assert.equal(isInsideKnownRoot(path.join(t.legacy, 'o2', 'a1')), true)
  assert.equal(isInsideKnownRoot(path.join(t.dir, 'elsewhere')), false)
  assert.equal(isInsideKnownRoot('relative/path'), false)
})

test('repro: root ~/code holding the user\'s own folders → nothing is an office, logout deletes nothing', () => {
  const t = fresh()
  const code = path.join(t.dir, 'code')
  fs.mkdirSync(path.join(code, 'clients', 'acme-api', '.autodev'), { recursive: true })
  fs.writeFileSync(path.join(code, 'clients', 'invoice.pdf'), 'precious')
  fs.mkdirSync(path.join(code, 'notes'))
  fs.writeFileSync(path.join(code, 'notes', 'a.md'), 'x')
  // Picking it is refused (non-empty, not ours)…
  const v = validateWorkspaceRoot(code, { currentRoot: t.def, knownRoots: [t.def], home: path.join(t.dir, 'home'), create: false, defaultRoot: t.def })
  assert.equal(v.ok, false)
  assert.match((v as { error: string }).error, /already contains other files/)
  // …and even if a corrupted setting pointed at it, nothing is treated as an office.
  configureWorkspaceRoots({ custom: code, legacy: [], defaultRoot: t.def })
  assert.deepEqual(listLocalOffices(), [])
  const plan = logoutPlan()
  assert.deepEqual(plan.purge, [])
  assert.deepEqual(plan.deprovision, [])
  assert.equal(fs.readFileSync(path.join(code, 'clients', 'invoice.pdf'), 'utf8'), 'precious')
})

test('logout plan: default root purged; custom root only deprovisioned (never deleted); temp copies purged only at a root', () => {
  const t = fresh()
  mkOffice(t.def, 'd1', { marked: false, agentMarker: null })
  const mine = mkOffice(t.custom, 'mine', { agentMarker: '.autodev' })
  mkOffice(t.custom, 'photos', { marked: false, agentMarker: null })
  fs.mkdirSync(path.join(t.custom, '.mine.autodev-moving', 'a'), { recursive: true })
  fs.mkdirSync(path.join(t.custom, '.not-a-temp'), { recursive: true })
  fs.mkdirSync(path.join(mine, '.nested.autodev-moving'), { recursive: true }) // not directly in a root
  configureWorkspaceRoots({ custom: t.custom, legacy: [], defaultRoot: t.def })
  const plan = logoutPlan()
  assert.deepEqual(plan.purge.sort(), [path.join(t.custom, '.mine.autodev-moving'), path.join(t.def, 'd1')].sort())
  assert.deepEqual(plan.deprovision, [path.join(mine, 'a1')])
  assert.ok(!plan.purge.includes(t.custom) && !plan.purge.includes(t.def))
})

test('M1: the office marker never counts as content; Remove office deletes a marker-only office dir', () => {
  const t = fresh()
  configureWorkspaceRoots({ custom: null, legacy: [], defaultRoot: t.def })
  const made = ensureAgentDir('acme', 'bob')
  assert.ok('ok' in made)
  assert.deepEqual(listLocalOffices().map((o) => o.slug), ['acme'])
  // "Remove office" deletes only the agent dirs → marker (+ OS clutter) left behind.
  fs.rmSync(made.dir, { recursive: true })
  fs.writeFileSync(path.join(t.def, 'acme', '.DS_Store'), 'x')
  assert.deepEqual(listLocalOffices(), [], 'a marker-only office is not "On this machine"')
  assert.equal(removeOfficeDirIfEmpty(path.join(t.def, 'acme')), true)
  assert.equal(fs.existsSync(path.join(t.def, 'acme')), false)
  // never removes an office with content, a dot dir, or something outside a root
  const kept = ensureAgentDir('keep', 'a')
  assert.ok('ok' in kept)
  assert.equal(removeOfficeDirIfEmpty(path.join(t.def, 'keep')), false)
  assert.ok(fs.existsSync(path.join(t.def, 'keep', 'a')))
  const outside = path.join(t.dir, 'outside', 'o')
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(outside, OFFICE_MARKER), '{}')
  assert.equal(removeOfficeDirIfEmpty(outside), false)
  assert.ok(fs.existsSync(outside))
})

test('M2: sticky resolution = the listing rule — empty / marker-only / dot leftovers in the default root never win', () => {
  const t = fresh()
  fs.mkdirSync(path.join(t.def, 'oldoffice'), { recursive: true })            // empty leftover (upgraded user)
  fs.mkdirSync(path.join(t.def, 'markeronly'), { recursive: true })
  fs.writeFileSync(path.join(t.def, 'markeronly', OFFICE_MARKER), '{}')
  fs.writeFileSync(path.join(t.def, 'filesonly'), 'x')
  fs.mkdirSync(path.join(t.def, '.oldoffice.autodev-old', 'a'), { recursive: true }) // half-deleted old copy
  fs.mkdirSync(t.custom)
  configureWorkspaceRoots({ custom: t.custom, legacy: [], defaultRoot: t.def })
  assert.equal(resolveOfficeDir('oldoffice'), path.join(t.custom, 'oldoffice'))
  assert.equal(resolveOfficeDir('markeronly'), path.join(t.custom, 'markeronly'))
  const made = ensureAgentDir('oldoffice', 'a')
  assert.ok('ok' in made)
  assert.equal(made.dir, path.join(t.custom, 'oldoffice', 'a'), 'new agents land in the custom root')
  assert.deepEqual(listLocalOffices().map((o) => `${o.slug}@${path.basename(o.root)}`), ['oldoffice@custom'])
})

test('cleanup roots: roots ever used are swept for move leftovers only (never their offices)', () => {
  const t = fresh()
  const dropped = path.join(t.dir, 'dropped')
  mkOffice(dropped, 'theiroffice')
  fs.mkdirSync(path.join(dropped, '.x.autodev-moving', 'a'), { recursive: true })
  fs.mkdirSync(path.join(dropped, '.y.autodev-old', 'a'), { recursive: true })
  fs.mkdirSync(path.join(dropped, '.z.autodev-moving.bak'), { recursive: true }) // not an exact name
  configureWorkspaceRoots({ custom: null, legacy: [], defaultRoot: t.def, everUsed: [dropped, '/', os.homedir()] })
  assert.deepEqual(cleanupWorkspaceRoots(), [t.def, dropped], 'unsafe ever-used roots dropped')
  assert.deepEqual(moveLeftoversIn(dropped).sort(), [path.join(dropped, '.x.autodev-moving'), path.join(dropped, '.y.autodev-old')])
  const plan = logoutPlan()
  assert.deepEqual(plan.purge.sort(), [path.join(dropped, '.x.autodev-moving'), path.join(dropped, '.y.autodev-old')])
  assert.deepEqual(plan.deprovision, [], 'offices in a dropped root are not touched')
  configureWorkspaceRoots({ custom: null, legacy: [], defaultRoot: t.def, everUsed: [] })
})

test('E2E bug A: a cached "missing" root never hides a root we created; user-facing reads re-probe; configure warms the cache', async () => {
  const t = fresh()
  configureWorkspaceRoots({ custom: null, legacy: [], defaultRoot: t.def })
  assert.equal(await rootAvailable(t.def), false, 'startup probe: default root not created yet')
  // Created through the office path → the cache is updated immediately.
  assert.ok('ok' in ensureAgentDir('e2e-office', 'a'))
  assert.deepEqual(listLocalOffices().map((o) => o.slug), ['e2e-office'])
  // Created behind our back → a fresh (user-facing) probe sees it.
  const t2 = fresh()
  fs.mkdirSync(t2.custom)
  configureWorkspaceRoots({ custom: t2.custom, legacy: [], defaultRoot: t2.def })
  assert.equal(await rootAvailable(t2.def), false)
  mkOffice(t2.def, 'later', { marked: false })
  assert.deepEqual(listLocalOffices().map((o) => o.slug), [], 'cached verdict still says missing')
  await probeRootsFresh()
  assert.deepEqual(listLocalOffices().map((o) => o.slug), ['later'])
  // configure primes probes: a missing legacy root drops out without an explicit probe.
  // rootAvailable() would start a probe itself, so this must wait on the cache.
  const gone = path.join(t2.dir, 'gone')
  configureWorkspaceRoots({ custom: t2.custom, legacy: [gone], defaultRoot: t2.def })
  for (const end = Date.now() + 3000; cachedRootAvailability(gone) !== false && Date.now() < end;) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.equal(cachedRootAvailability(gone), false)
  assert.ok(!knownWorkspaceRoots().includes(gone))
})

test('dead share: async ancestor / diskSpace never stat inside an unavailable root; cached verdicts only', async () => {
  const t = fresh()
  const dead = path.join(t.dir, 'dead-share')
  configureWorkspaceRoots({ custom: null, legacy: [dead], defaultRoot: t.def })
  assert.equal(await rootAvailable(dead), false)
  assert.equal(cachedRootAvailability(dead), false)
  // Starts from the root's PARENT (never stats inside it) — here that's t.dir.
  assert.equal(await nearestExistingAncestorAsync(path.join(dead, 'o', 'a')), t.dir)
  assert.equal(await nearestExistingAncestorAsync(path.join(t.dir, 'x', 'y')), t.dir)
  const s = await diskSpace(path.join(dead, 'o'))
  assert.ok(s === null || s.total > 0)
  fs.mkdirSync(t.def, { recursive: true })
  await probeRootsFresh()
  assert.equal(cachedRootAvailability(t.def), true)
})

test('hints are platform-aware', () => {
  assert.equal(exampleRootHint(path.win32), 'D:\\AutoDev')
  assert.equal(exampleRootHint(path.posix), '~/AutoDev')
  const r = checkRootRules('/home/me/.claude/x', { knownRoots: [], home: '/home/me', sensitive: ['/home/me/.claude'] }, path.posix)
  assert.match((r as { hint: string }).hint, /~\/AutoDev/)
  assert.doesNotMatch((r as { hint: string }).hint, /D:/)
})

test('ensureOfficeDir: stamps the marker; refuses an unavailable custom root and a foreign folder', () => {
  const t = fresh()
  // Default root is auto-created.
  configureWorkspaceRoots({ custom: null, legacy: [], defaultRoot: t.def })
  const d = ensureAgentDir('acme', 'bob')
  assert.ok('ok' in d)
  assert.equal(d.dir, path.join(t.def, 'acme', 'bob'))
  assert.ok(fs.existsSync(path.join(t.def, 'acme', OFFICE_MARKER)))
  // A custom root that is missing (unplugged drive) is never silently created.
  configureWorkspaceRoots({ custom: t.custom, legacy: [], defaultRoot: t.def })
  const miss = ensureOfficeDir('neu')
  assert.ok('error' in miss)
  assert.equal(miss.error, unavailableRootError(t.custom))
  assert.equal(fs.existsSync(t.custom), false)
  // The existing default-root office stays sticky even with a custom root set.
  assert.equal(resolveAgentDir('acme', 'bob'), path.join(t.def, 'acme', 'bob'))
  // Custom root present: new office + marker; a foreign non-empty folder is refused.
  fs.mkdirSync(t.custom)
  const ok = ensureOfficeDir('neu')
  assert.ok('ok' in ok)
  assert.ok(fs.existsSync(path.join(t.custom, 'neu', OFFICE_MARKER)))
  fs.mkdirSync(path.join(t.custom, 'theirs'))
  fs.writeFileSync(path.join(t.custom, 'theirs', 'x.txt'), 'x')
  const foreign = ensureOfficeDir('theirs')
  assert.ok('error' in foreign)
  assert.equal(fs.existsSync(path.join(t.custom, 'theirs', OFFICE_MARKER)), false)
  fs.mkdirSync(path.join(t.custom, 'emptyone'))
  assert.ok('ok' in ensureOfficeDir('emptyone'), 'an empty folder is adopted')
  assert.ok('error' in ensureOfficeDir(''))
})

test('validate: root ownership — empty / OS junk only / our marker / default root ok; foreign files refused', () => {
  const t = fresh()
  const ctx = { currentRoot: t.def, knownRoots: [], home: path.join(t.dir, 'home'), create: false, defaultRoot: t.def }
  const junk = path.join(t.dir, 'junk')
  fs.mkdirSync(junk)
  fs.writeFileSync(path.join(junk, '.DS_Store'), 'x')
  fs.writeFileSync(path.join(junk, 'Thumbs.db'), 'x')
  fs.writeFileSync(path.join(junk, 'desktop.ini'), 'x')
  assert.equal(validateWorkspaceRoot(junk, ctx).ok, true)
  const foreign = path.join(t.dir, 'foreign')
  fs.mkdirSync(foreign)
  fs.writeFileSync(path.join(foreign, 'report.docx'), 'x')
  const r = validateWorkspaceRoot(foreign, ctx)
  assert.equal(r.ok, false)
  assert.match((r as { hint: string }).hint, /empty folder/)
  configureWorkspaceRoots({ custom: null, legacy: [], defaultRoot: t.def })
  markWorkspaceRoot(foreign)
  assert.ok(fs.existsSync(path.join(foreign, ROOT_MARKER)))
  assert.equal(validateWorkspaceRoot(foreign, ctx).ok, true, 'our marker makes it ours')
  fs.mkdirSync(t.def, { recursive: true })
  fs.writeFileSync(path.join(t.def, 'whatever'), 'x')
  assert.equal(validateWorkspaceRoot(t.def, ctx).ok, true, 'default root is always ours')
})

test('validate: nesting refused in both directions; equality is fine', () => {
  const t = fresh()
  fs.mkdirSync(t.def, { recursive: true })
  const ctx = { currentRoot: t.def, knownRoots: [t.def, t.legacy], home: path.join(base, 'elsewhere-home'), create: false, defaultRoot: t.def }
  const inside = validateWorkspaceRoot(path.join(t.def, 'sub'), ctx)
  assert.match((inside as { error: string }).error, /inside an existing workspace folder/)
  const contains = validateWorkspaceRoot(t.dir, ctx)
  assert.match((contains as { error: string }).error, /contains an existing workspace folder/)
  assert.equal(validateWorkspaceRoot(path.join(t.legacy, 'x'), ctx).ok, false)
  const same = validateWorkspaceRoot(t.def, ctx)
  assert.equal((same as { sameAsCurrent: boolean }).sameAsCurrent, true)
})

test('validate: fs root, home (and its ancestors), settings folders, registered workspaces refused', () => {
  const t = fresh()
  const home = path.join(t.dir, 'home')
  fs.mkdirSync(home, { recursive: true })
  const sensitive = [path.join(home, '.claude'), path.join(home, '.config', 'AutoDev')]
  const proj = path.join(t.dir, 'projects', 'myrepo')
  const officeAgent = path.join(t.def, 'o', 'a') // an office agent: lives in a root → not a conflict
  const ctx = { currentRoot: t.def, knownRoots: [], home, create: false, sensitive, workspaces: [proj, officeAgent], defaultRoot: t.def }
  assert.ok((validateWorkspaceRoot(path.parse(t.dir).root, ctx) as { hint?: string }).hint)
  assert.equal(validateWorkspaceRoot(home, ctx).ok, false)
  assert.equal(validateWorkspaceRoot(home + path.sep, ctx).ok, false)
  assert.equal(validateWorkspaceRoot(t.dir, { ...ctx, currentRoot: path.join(base, 'zz') }).ok, false, 'ancestor of home')
  assert.equal(validateWorkspaceRoot(path.join(home, '.claude'), ctx).ok, false)
  assert.equal(validateWorkspaceRoot(path.join(home, '.claude', 'x'), ctx).ok, false)
  assert.equal(validateWorkspaceRoot(path.join(home, '.config'), ctx).ok, false, 'contains userData')
  assert.equal(validateWorkspaceRoot(proj, ctx).ok, false, 'a registered workspace')
  assert.equal(validateWorkspaceRoot(path.join(proj, 'sub'), ctx).ok, false, 'inside one')
  assert.equal(validateWorkspaceRoot(path.join(t.dir, 'projects'), ctx).ok, false, 'containing one')
  assert.equal(validateWorkspaceRoot(path.join(home, 'AutoDev'), ctx).ok, true, 'a fresh home subfolder is fine')
  assert.equal(validateWorkspaceRoot('relative/dir', ctx).ok, false)
  assert.equal(validateWorkspaceRoot('', ctx).ok, false)
  const f = path.join(t.dir, 'file.txt')
  fs.writeFileSync(f, 'x')
  assert.equal(validateWorkspaceRoot(f, ctx).ok, false)
  // the built-in list covers ~/.claude, ~/.autodev, ~/.grok, ~/.config
  const h = os.homedir()
  for (const d of ['.claude', '.autodev', '.grok', '.config']) assert.ok(sensitiveDirs().includes(path.join(h, d)), d)
})

test('configureWorkspaceRoots re-validates persisted roots (corrupted settings can\'t widen scope)', () => {
  const t = fresh()
  const h = os.homedir()
  configureWorkspaceRoots({ custom: '/', legacy: [h, path.join(h, '.claude'), 'relative', t.legacy, path.parse(t.dir).root], defaultRoot: t.def, sensitiveDirs: [] })
  assert.equal(getCustomWorkspaceRoot(), null)
  assert.equal(getWorkspaceRoot(), t.def)
  assert.deepEqual(getLegacyWorkspaceRoots(), [t.legacy])
  configureWorkspaceRoots({ custom: path.join(t.dir, 'ud', 'x'), legacy: [], defaultRoot: t.def, sensitiveDirs: [path.join(t.dir, 'ud')] })
  assert.equal(getCustomWorkspaceRoot(), null, 'inside the userData dir')
  configureWorkspaceRoots({ custom: t.custom, legacy: [], defaultRoot: t.def, sensitiveDirs: [] })
  assert.equal(getCustomWorkspaceRoot(), t.custom)
})

test('validate: willCreate — check-only leaves no trace, create:true keeps it', () => {
  const t = fresh()
  const target = path.join(t.dir, 'new', 'deep', 'AutoDev')
  const ctx = { currentRoot: t.def, knownRoots: [], home: path.join(t.dir, 'home') }
  const check = validateWorkspaceRoot(target, { ...ctx, create: false })
  assert.equal((check as { willCreate: boolean }).willCreate, true)
  assert.equal(fs.existsSync(path.join(t.dir, 'new')), false, 'probe dirs removed again')
  assert.equal(validateWorkspaceRoot(target, { ...ctx, create: true }).ok, true)
  assert.deepEqual(fs.readdirSync(target), [], 'probe file cleaned up')
  assert.equal((validateWorkspaceRoot(target, { ...ctx, create: true }) as { willCreate: boolean }).willCreate, false)
})

test('validate: unwritable folder refused', { skip: typeof process.getuid === 'function' && process.getuid() === 0 ? 'running as root' : process.platform === 'win32' }, () => {
  const t = fresh()
  const ro = path.join(t.dir, 'ro')
  fs.mkdirSync(ro)
  fs.chmodSync(ro, 0o500)
  try {
    const r = validateWorkspaceRoot(ro, { currentRoot: t.def, knownRoots: [], home: path.join(t.dir, 'home'), create: false })
    assert.match((r as { error: string }).error, /writable/)
  } finally { fs.chmodSync(ro, 0o700) }
})

test('Windows path helpers (path.win32): drive letters, case-insensitivity, \\\\?\\ prefixes', () => {
  const W = path.win32
  const def = 'C:\\Users\\me\\.autodev-app\\offices'
  const ctx = { knownRoots: [def], home: 'C:\\Users\\me', sensitive: ['C:\\Users\\me\\.claude', 'C:\\Users\\me\\AppData\\Roaming'] }
  assert.equal(samePath('D:\\AutoDev\\', 'd:\\autodev', W), true)
  assert.equal(samePath('\\\\?\\D:\\AutoDev', 'D:\\autodev', W), true)
  assert.equal(stripLongPrefix('\\\\?\\UNC\\srv\\share\\x'), '\\\\srv\\share\\x')
  assert.equal(isInside('c:\\users\\ME\\.AUTODEV-APP\\offices\\o', def, W), true)
  assert.equal(isInside('\\\\?\\C:\\Users\\me\\.autodev-app\\offices\\o', def, W), true)
  assert.equal(isInside(def, def, W), false)
  assert.equal(isSameOrInside('C:\\USERS\\me\\.autodev-app\\offices', def, W), true)
  assert.equal(rebasePath('c:\\users\\ME\\.autodev-app\\offices\\o\\a', 'C:\\Users\\me\\.autodev-app\\offices\\o', 'D:\\AutoDev\\o', W), 'D:\\AutoDev\\o\\a')
  assert.equal(rebasePath('C:\\other', def, 'D:\\x', W), null)
  assert.equal(isFilesystemRoot('D:\\', W), true)
  assert.equal(isFilesystemRoot('\\\\?\\D:\\', W), true)
  assert.equal(isFilesystemRoot('\\\\server\\share\\', W), true)
  assert.deepEqual(checkRootRules('D:\\AutoDev', ctx, W), { ok: true, path: 'D:\\AutoDev' })
  assert.deepEqual(checkRootRules('\\\\?\\D:\\AutoDev', ctx, W), { ok: true, path: 'D:\\AutoDev' })
  const drive = checkRootRules('D:\\', ctx, W)
  assert.match((drive as { hint: string }).hint, /D:\\AutoDev/)
  assert.equal(checkRootRules('c:\\users\\ME\\.autodev-app\\offices\\sub', ctx, W).ok, false, 'nested inside, different case')
  assert.equal(checkRootRules('C:\\Users\\me\\.AUTODEV-APP', ctx, W).ok, false, 'contains a known root')
  assert.equal(checkRootRules('c:\\users\\Me', ctx, W).ok, false, 'home itself')
  assert.equal(checkRootRules('C:\\Users', ctx, W).ok, false, 'ancestor of home')
  assert.equal(checkRootRules('c:\\users\\me\\appdata\\roaming\\AutoDev', ctx, W).ok, false, 'inside APPDATA')
  assert.equal(checkRootRules('C:\\Users\\me\\AutoDev', ctx, W).ok, true)
  assert.equal(checkRootRules('AutoDev', ctx, W).ok, false, 'relative')
  assert.equal(checkRootRules('C:\\Users\\me\\.autodev-app\\offices', ctx, W).ok, true, 'equal to a known root is allowed')
})

test('CLI config mirror: root + legacy roots, keeps other keys, 0600, removes keys when unset, never clobbers bad JSON', () => {
  const t = fresh()
  const f = path.join(t.dir, 'cli', 'config.json')
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, JSON.stringify({ baseUrl: 'https://x', token: 'pat_secret' }))
  assert.equal(mirrorCliWorkspaceRoots({ custom: '/data/AutoDev', legacy: ['/old/root'] }, f), true)
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { baseUrl: 'https://x', token: 'pat_secret', workspaceRoot: '/data/AutoDev', workspaceLegacyRoots: ['/old/root'] })
  if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o600)
  assert.equal(mirrorCliWorkspaceRoots({ custom: '/data/AutoDev', legacy: [] }, f), true)
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { baseUrl: 'https://x', token: 'pat_secret', workspaceRoot: '/data/AutoDev' })
  assert.equal(mirrorCliWorkspaceRoots({ custom: null, legacy: [] }, f), true)
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { baseUrl: 'https://x', token: 'pat_secret' })
  fs.writeFileSync(f, '{not json')
  assert.equal(mirrorCliWorkspaceRoots({ custom: '/data/AutoDev', legacy: [] }, f), false)
  assert.equal(fs.readFileSync(f, 'utf8'), '{not json')
  const nf = path.join(t.dir, 'cli2', 'config.json')
  assert.equal(mirrorCliWorkspaceRoots({ custom: null, legacy: [] }, nf), true)
  assert.equal(fs.existsSync(nf), false, 'reset with no file creates nothing')
})

test('diskSpace + nearestExistingAncestor', async () => {
  const t = fresh()
  assert.equal(nearestExistingAncestor(path.join(t.dir, 'a', 'b', 'c')), t.dir)
  const s = await diskSpace(path.join(t.dir, 'not', 'yet'))
  assert.ok(s && s.total > 0 && s.free >= 0 && s.free <= s.total)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
