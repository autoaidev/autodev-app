import { useSyncExternalStore } from 'react'

/**
 * agentSelection — which agent the Agents view is showing, readable from outside
 * it. AgentsView still OWNS the selection (it has to: the keep-alive terminals hang
 * off it); it mirrors the value here so the Modern skin's sidebar — which lives in
 * the app shell, not inside AgentsView — can highlight the open conversation.
 *
 * It also carries one request the sidebar needs to hand back: "open the new-agent
 * dialog", which AgentsView owns. Selecting an agent does NOT go through here — the
 * sidebar uses the existing typed bus (useAppActions().openAgent).
 */
let selected: string | undefined
const subs = new Set<() => void>()
const newAgentSubs = new Set<() => void>()

export function setSelectedAgentPath(path: string | undefined): void {
  if (selected === path) return
  selected = path
  subs.forEach((f) => f())
}

export function getSelectedAgentPath(): string | undefined {
  return selected
}

function subscribe(cb: () => void): () => void {
  subs.add(cb)
  return () => {
    subs.delete(cb)
  }
}

export function useSelectedAgentPath(): string | undefined {
  return useSyncExternalStore(subscribe, getSelectedAgentPath)
}

/** Ask the Agents view to open its single-agent "New agent" dialog. */
export function requestNewAgent(): void {
  newAgentSubs.forEach((f) => f())
}

export function onNewAgentRequest(cb: () => void): () => void {
  newAgentSubs.add(cb)
  return () => {
    newAgentSubs.delete(cb)
  }
}
