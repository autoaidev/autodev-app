/**
 * Which processes Connect must stop so a new session can take the folder lock.
 *
 * Leader mode (always-open grok): the loop pid only. Its provider stays up and
 * the next loop reattaches. Outside leader mode the provider is a child of the
 * loop, so it has to die too — `treeKill` is the loop pid passed to killTree
 * (`taskkill /T /F` on Windows, a tree walk elsewhere) and `signal` includes
 * every descendant for platforms that can see the tree.
 */

export interface ProcNode {
  pid: number
  ppid: number
}

export interface OperateStopPlan {
  /** Pids to signal. Leader mode: the loop only. Otherwise the loop and its descendants. */
  signal: number[]
  /** Loop pids for killTree. Empty in leader mode. */
  treeKill: number[]
}

/** Descendants of `roots` (not the roots). A pid ≤ 1 is never a child. */
export function descendantsOf(nodes: readonly ProcNode[], roots: readonly number[]): number[] {
  const childrenOf = new Map<number, number[]>()
  for (const n of nodes) {
    if (!Number.isFinite(n.pid) || n.pid <= 1) continue
    const arr = childrenOf.get(n.ppid) ?? []
    arr.push(n.pid)
    childrenOf.set(n.ppid, arr)
  }
  const out: number[] = []
  const seen = new Set<number>(roots)
  const queue = [...roots]
  while (queue.length) {
    const p = queue.shift() as number
    for (const c of childrenOf.get(p) ?? []) {
      if (seen.has(c) || c <= 1) continue
      seen.add(c)
      out.push(c)
      queue.push(c)
    }
  }
  return out
}

export function operateStopSet(nodes: readonly ProcNode[], loopPids: readonly number[], leaderMode: boolean): OperateStopPlan {
  const loops = [...new Set(loopPids.filter((p) => Number.isFinite(p) && p > 1))]
  if (leaderMode) return { signal: loops, treeKill: [] }
  return { signal: [...loops, ...descendantsOf(nodes, loops)], treeKill: loops }
}
