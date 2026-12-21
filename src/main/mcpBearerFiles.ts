/**
 * Files the CLI's `mcp add` writes a remote bearer into, and the gitignore
 * patterns that keep them out of git.
 *
 * The pattern list is the CLI's `PROJECT_GITIGNORE_ENTRIES` when that module
 * can be loaded (devDependency, AUTODEV_CLI_JS, or the bundled CLI next to
 * bin/autodev.js). Otherwise the same patterns that list uses for these files.
 * A tracked copy is refused — gitignore does not untrack a file already in the index.
 */
import { createRequire } from 'node:module'
import { appendFileSync, existsSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { isTrackedByGit } from './mcpJsonEdit'

/** Every project file `syncProjectMcpServers` copies a remote bearer into. */
export const MCP_BEARER_FILES = [
  '.mcp.json',
  'opencode.json',
  '.vscode/mcp.json',
  '.grok/config.toml',
  '.autodev/copilot-mcp.json'
] as const

/**
 * Patterns from autodev-cli 1.10.17 `PROJECT_GITIGNORE_ENTRIES` that cover
 * {@link MCP_BEARER_FILES}. Used only when the CLI module cannot be loaded.
 */
const FALLBACK_IGNORE_PATTERNS = ['.mcp.json', 'opencode.json', '.vscode/mcp.json', '.grok/', '.autodev/'] as const

export interface CliGitignoreModule {
  PROJECT_GITIGNORE_ENTRIES: readonly string[]
  ensureProjectGitignore?: (root: string, entries?: readonly string[]) => string[]
}

function normIgnore(s: string): string {
  return s.trim().replace(/^\//, '').replace(/\/$/, '')
}

/** True when a gitignore pattern covers this repo-relative file. */
export function patternCovers(pattern: string, rel: string): boolean {
  const p = pattern.trim().replace(/^\//, '').replace(/\\/g, '/')
  const r = rel.replace(/\\/g, '/')
  if (!p || p.startsWith('#') || p.startsWith('!')) return false
  if (p.endsWith('/')) {
    const dir = p.slice(0, -1)
    return r === dir || r.startsWith(`${dir}/`)
  }
  return r === p
}

function loadModule(absPath: string): CliGitignoreModule | null {
  if (!existsSync(absPath)) return null
  try {
    const mod = createRequire(absPath)(absPath) as Partial<CliGitignoreModule>
    if (!Array.isArray(mod.PROJECT_GITIGNORE_ENTRIES) || mod.PROJECT_GITIGNORE_ENTRIES.length === 0) return null
    if (!mod.PROJECT_GITIGNORE_ENTRIES.every((e) => typeof e === 'string')) return null
    return mod as CliGitignoreModule
  } catch {
    return null
  }
}

/** The CLI's projectGitignore module, or null when this process cannot see it. */
export function loadCliGitignore(cliJs?: string | null): CliGitignoreModule | null {
  const fromCli = cliJs ? join(dirname(cliJs), '..', 'out', 'core', 'projectGitignore.js') : ''
  if (fromCli) {
    const hit = loadModule(fromCli)
    if (hit) return hit
  }
  try {
    const anchor = join(process.cwd(), 'package.json')
    if (existsSync(anchor)) {
      // Package exports map "./*" to "./out/*", so this is out/core/projectGitignore.js.
      const abs = createRequire(anchor).resolve('autodev-cli/core/projectGitignore')
      const hit = loadModule(abs)
      if (hit) return hit
    }
  } catch { /* not installed here */ }
  return null
}

/**
 * Ignore patterns that cover every bearer file. Each pattern is taken from
 * `entries` (the CLI list) when one matches; a file the list does not cover
 * is ignored by its own path.
 */
export function bearerIgnorePatterns(entries: readonly string[] | null): string[] {
  const source: readonly string[] = entries && entries.length ? entries : FALLBACK_IGNORE_PATTERNS
  const picked: string[] = []
  for (const file of MCP_BEARER_FILES) {
    const hits = source.filter((e) => patternCovers(e, file))
    const exact = hits.find((h) => normIgnore(h) === file)
    const chosen = exact ?? hits.find((h) => h.trim().endsWith('/')) ?? hits[0] ?? file
    if (!picked.includes(chosen)) picked.push(chosen)
  }
  return picked
}

export interface BearerIgnorePlan {
  patterns: readonly string[]
  fromCli: boolean
  ensure: ((root: string, entries?: readonly string[]) => string[]) | null
}

/** Resolve ignore patterns, preferring the CLI module beside `cliJs` or in node_modules. */
export function bearerIgnorePlan(cliJs?: string | null): BearerIgnorePlan {
  const mod = loadCliGitignore(cliJs)
  if (!mod) return { patterns: bearerIgnorePatterns(null), fromCli: false, ensure: null }
  return {
    patterns: bearerIgnorePatterns(mod.PROJECT_GITIGNORE_ENTRIES),
    fromCli: true,
    ensure: typeof mod.ensureProjectGitignore === 'function' ? mod.ensureProjectGitignore.bind(mod) : null
  }
}

function hasIgnoreLine(text: string, pattern: string): boolean {
  const want = normIgnore(pattern)
  return text.split(/\r?\n/).some((line) => normIgnore(line) === want)
}

function appendIgnore(dir: string, patterns: readonly string[]): void {
  const gi = join(dir, '.gitignore')
  let content = ''
  try { content = readFileSync(gi, 'utf8') } catch { /* none yet */ }
  const present = new Set(content.split(/\r?\n/).map(normIgnore).filter(Boolean))
  const missing: string[] = []
  for (const entry of patterns) {
    const key = normIgnore(entry)
    if (!key || present.has(key)) continue
    present.add(key)
    missing.push(entry)
  }
  if (!missing.length) return
  if (content.length > 0 && !content.endsWith('\n')) content += '\n'
  appendFileSync(gi, missing.join('\n') + '\n')
}

/**
 * Append the bearer ignore patterns to `<dir>/.gitignore`.
 * True only when every pattern is present afterwards.
 */
export function ensureBearerGitignored(
  dir: string,
  patterns: readonly string[],
  ensure?: ((root: string, entries?: readonly string[]) => string[]) | null
): boolean {
  try {
    if (ensure) ensure(dir, patterns)
    else appendIgnore(dir, patterns)
    const text = readFileSync(join(dir, '.gitignore'), 'utf8')
    return patterns.every((p) => hasIgnoreLine(text, p))
  } catch {
    return false
  }
}

/** Bearer files git tracks, or could not prove are untracked (`null`). Not a repo → none. */
export function trackedBearerFiles(
  dir: string,
  isTracked: (dir: string, rel: string) => boolean | null = isTrackedByGit
): string[] {
  const blocked: string[] = []
  for (const rel of MCP_BEARER_FILES) {
    if (isTracked(dir, rel) !== false) blocked.push(rel)
  }
  return blocked
}

export function trackedBearerError(files: readonly string[]): string {
  const list = files.join(', ')
  const one = files.length === 1
  return `${list} ${one ? 'is' : 'are'} tracked by git here. Untrack ${one ? 'it' : 'them'} before connecting SyntheticMem — the memory key cannot go in a tracked file.`
}
