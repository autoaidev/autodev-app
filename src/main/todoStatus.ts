/**
 * todoStatus — the agent's TODO.md checklist, read in-process instead of spawning
 * `autodev status <path> --all` (speed audit 2026-12-11, item 8: the Agents view's
 * useAgentTasks spawned that CLI every 4 s per running agent, ~350 ms of Node
 * start-up each, even while the view was hidden).
 *
 * Mirrors exactly what the renderer used to scrape from the CLI's output
 * (autodev-cli `commands/status.js` + `todo.js` parseLine/extractId):
 *   • in-progress `[~]` items first, then the FIRST 10 todo `[ ]` items, then every
 *     done `[x]` item with its completion date as a ` (YYYY-MM-DD)` suffix;
 *   • a leading task-id token (`[task-…]`, 16-hex, or a UUID) is stripped;
 *   • the file is the workspace's `.autodev/settings.json` `todoPath` (relative to
 *     the workspace) or `TODO.md`; a missing file → no items (the CLI errored).
 * Pure Node, unit-tested in test/todoStatus.test.mts.
 */
import { promises as fsp } from 'fs'
import { isAbsolute, join, resolve } from 'path'

export interface TodoItem {
  state: 'done' | 'active' | 'pending'
  text: string
}

const TASK_ID_RE = /^\[(task-(?:\d{4}-\d{2}-\d{2}|\d{8})-[a-f0-9]{6}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-f0-9]{16})\]\s+(.+)$/i
const stripId = (raw: string): string => { const m = raw.match(TASK_ID_RE); return m ? m[2] : raw }

/** The status checklist (same order + text as `autodev status --all`). */
export function todoStatusItems(content: string): TodoItem[] {
  const active: TodoItem[] = []
  const todo: TodoItem[] = []
  const done: TodoItem[] = []
  for (const line of content.split('\n')) {
    const ln = line.trimEnd()
    let m = ln.match(/^\s*(?:-\s*)?\[x\]\s*(\d{4}-\d{2}-\d{2}\s+)?(.+)$/iu)
    if (m) {
      const date = m[1]?.trim()
      done.push({ state: 'done', text: stripId(m[2].trim()) + (date ? ` (${date})` : '') })
      continue
    }
    m = ln.match(/^\s*(?:-\s*)?\[~\]\s*(.+)$/iu)
    if (m) { active.push({ state: 'active', text: stripId(m[1].trim()) }); continue }
    m = ln.match(/^\s*(?:-\s*)?\[\s+\]\s*(.+)$/iu)
    if (m) todo.push({ state: 'pending', text: stripId(m[1].trim()) })
  }
  return [...active, ...todo.slice(0, 10), ...done].filter((t) => t.text.trim() !== '')
}

/**
 * Workspace → its TODO (task queue) file, like the CLI resolves it: the
 * `.autodev/settings.json` `todoPath` (relative to the workspace), else
 * `.autodev/TODO.md` for an ATTACHED folder (the user's own repo — their TODO.md
 * is never the queue), else `TODO.md`. `settingsText` = that file's contents
 * (null when missing/unreadable). Pure.
 */
export function todoFileFrom(workspace: string, settingsText: string | null, attached: boolean): string {
  try {
    const s = JSON.parse(settingsText ?? '') as { todoPath?: unknown; attachedFolder?: unknown }
    if (typeof s?.todoPath === 'string' && s.todoPath.trim()) {
      return isAbsolute(s.todoPath) ? s.todoPath : resolve(workspace, s.todoPath)
    }
    if (s?.attachedFolder === true) attached = true
  } catch { /* no / unreadable settings → default */ }
  return attached ? join(workspace, '.autodev', 'TODO.md') : join(workspace, 'TODO.md')
}

/** Workspace → its TODO file (see todoFileFrom). */
export async function resolveTodoFile(workspace: string, attached = false): Promise<string> {
  let text: string | null = null
  try { text = await fsp.readFile(join(workspace, '.autodev', 'settings.json'), 'utf8') } catch { /* none */ }
  return todoFileFrom(workspace, text, attached)
}

const memo = new Map<string, { size: number; mtimeMs: number; items: TodoItem[] }>()

/**
 * The workspace's checklist, async (never blocks main) and memoised on the
 * file's (size, mtime) so a 4 s poll of an unchanged TODO.md costs one stat.
 */
export async function readTodoStatus(workspace: string, attached = false): Promise<TodoItem[]> {
  // Same queue file as the task counts (attached folder → .autodev/TODO.md).
  const file = await resolveTodoFile(workspace, attached)
  let st: { size: number; mtimeMs: number }
  try { st = await fsp.stat(file) } catch { memo.delete(file); return [] }
  const hit = memo.get(file)
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.items
  let items: TodoItem[]
  try { items = todoStatusItems(await fsp.readFile(file, 'utf8')) } catch { return [] }
  memo.set(file, { size: st.size, mtimeMs: st.mtimeMs, items })
  if (memo.size > 64) memo.delete(memo.keys().next().value as string)
  return items
}
