import React from 'react'
import type { AgentState } from '@renderer/services/model'
import { isWindowActive, subscribeWindowActive } from '@renderer/services/windowFocus'

/**
 * useAgentTasks — the ONE reconciled task truth for an agent, shared by the
 * AgentDetail header ("N/M done") and the Inspector TODO.md panel ("N / M").
 *
 * Before this the header read `agent.tasks` (the store summary) while the panel
 * re-parsed TODO.md and recomputed its own denominator, so an idle agent whose
 * file shows all-complete diverged: header "1019/1021", panel "1019/1019". Both
 * now derive done/total from THIS hook, so they can never disagree.
 *
 * The reconciliation mirrors what the panel always did: when the parsed TODO.md is
 * empty the summary's "in-progress" tasks are phantom (an idle agent isn't working
 * them), so the denominator collapses to `done` — while a running agent with real
 * remaining work keeps the full total and surfaces an in-progress row.
 */

export interface TodoItem {
  state: 'done' | 'active' | 'pending'
  text: string
}

function sameItems(a: TodoItem[], b: TodoItem[]): boolean {
  return a.length === b.length && a.every((x, i) => x.state === b[i].state && x.text === b[i].text)
}

export interface AgentTasks {
  /** parsed TODO.md items; null while the first read is in flight */
  items: TodoItem[] | null
  loaded: boolean
  done: number
  total: number
  ratio: number
  remaining: number
  /** running with work tracked outside TODO.md (empty file, remaining > 0) */
  inProgress: boolean
  /** file empty / all complete — the denominator has collapsed to `done` */
  emptyDone: boolean
}

/** Read the agent's TODO.md checklist (main reads it in-process — it used to spawn
 *  `autodev status --all`) and reconcile it against the store summary. `path` may
 *  be undefined (no selection) → an unloaded, zeroed result. `visible` = the view
 *  showing it is on screen: the live refresh pauses while hidden and catches up
 *  when shown again. */
const REFRESH_MS = 4000

export function useAgentTasks(agent?: Pick<AgentState, 'path' | 'running' | 'tasks'>, visible = true): AgentTasks {
  const [items, setItems] = React.useState<TodoItem[] | null>(null)
  const path = agent?.path
  const running = agent?.running ?? false
  // A mutation signal: whenever the store summary moves (a task completed, or the
  // composer appended one via sendAgentMessage → TODO.md), re-parse the file so the
  // Inspector checklist re-renders instead of freezing at its first read.
  const sig = agent?.tasks ? `${agent.tasks.done}/${agent.tasks.total}/${agent.tasks.remaining}` : ''
  // Only blank to the loading state when the SELECTED agent actually changes; a
  // refresh from the poll or a summary bump refreshes in place (no null flash).
  const prevPath = React.useRef<string | undefined>(undefined)

  React.useEffect(() => {
    if (!path) {
      prevPath.current = undefined
      setItems(null)
      return
    }
    let live = true
    const fetchNow = (): void => {
      window.api
        .agentTodoItems(path)
        .then((list: TodoItem[]) => {
          if (!live) return
          const next = Array.isArray(list) ? list : []
          // Keep the same array when nothing changed (no re-render of the checklist).
          setItems((cur) => (cur && sameItems(cur, next) ? cur : next))
        })
        .catch(() => {
          if (live) setItems((cur) => cur ?? [])
        })
    }
    if (prevPath.current !== path) {
      prevPath.current = path
      setItems(null)
    }
    // Hidden view: keep the last checklist, don't read. Showing it again re-runs
    // this effect (`visible` dep) → an immediate catch-up read.
    if (!visible) return () => { live = false }
    fetchNow()
    // While the agent is actively working, TODO.md changes without any store-summary
    // delta (an item flips ~→x); poll so the checklist tracks it live.
    // Gated on isWindowActive() so an unattended window doesn't keep reading; the
    // moment the window is active again we catch up.
    const iv = running ? setInterval(() => { if (isWindowActive()) fetchNow() }, REFRESH_MS) : null
    const offActive = running ? subscribeWindowActive(() => { if (isWindowActive()) fetchNow() }) : null
    return () => {
      live = false
      if (iv) clearInterval(iv)
      if (offActive) offActive()
    }
  }, [path, running, sig, visible])

  const list = items ?? []
  const loaded = items !== null
  const summary = agent?.tasks ?? { total: 0, remaining: 0, done: 0 }
  const inProgress = loaded && list.length === 0 && running && summary.remaining > 0
  const emptyDone = loaded && list.length === 0 && !inProgress
  const done = summary.done
  const total = emptyDone ? done : summary.total || list.length
  const ratio = total > 0 ? done / total : 0

  return { items, loaded, done, total, ratio, remaining: summary.remaining, inProgress, emptyDone }
}
