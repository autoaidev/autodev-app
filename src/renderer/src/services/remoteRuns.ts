import React from 'react'

// Types derived from the preload bridge (window.api) — the web project can't import
// src/preload/index.ts directly (composite tsconfig); same pattern as lib/workspace.ts.
type Api = Window['api']
type Res<K extends keyof Api> = Api[K] extends (...a: never[]) => Promise<infer R> ? R : never
export type RemoteRunRequest = Parameters<Api['remoteStart']>[1]
export type RemoteStartResult = Res<'remoteStart'>
export type RemoteRunResult = NonNullable<Extract<RemoteStartResult, { ok: true }>['result']>
export type RemotePlan = Extract<Res<'remotePlan'>, { ok: true }>['plan']
export type RemoteStatus = Res<'remoteStatus'>

/**
 * remoteRuns — renderer state for "Run remotely on a cloud VM" (AUT-54), keyed by
 * the agent's workspace path. Lives OUTSIDE the modal so closing it never loses a
 * run: the main process keeps the CLI child alive, progress lines keep arriving
 * here, and reopening the modal (or the header button's live dot) shows where it is.
 */
export type RemotePhase = 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface RemoteRunState {
  key: string
  path: string
  phase: RemotePhase
  lines: string[]
  startedAt: number
  cancelling?: boolean
  result?: RemoteRunResult | null
  prUrl?: string | null
  error?: string
  needsLogin?: boolean
  /** The user said no in the native consent dialog — back to the form, nothing ran. */
  declined?: boolean
}

const MAX_LINES = 400
const runs = new Map<string, RemoteRunState>()
const keyToPath = new Map<string, string>()
const listeners = new Set<() => void>()
let progressUnsub: (() => void) | null = null

function emit(): void { for (const l of listeners) l() }

function put(path: string, next: RemoteRunState): void {
  runs.set(path, next)
  emit()
}

function ensureProgress(): void {
  if (progressUnsub) return
  progressUnsub = window.api.onRemoteProgress(({ key, line }) => {
    const path = keyToPath.get(key)
    const cur = path ? runs.get(path) : undefined
    if (!path || !cur || cur.key !== key) return
    const lines = cur.lines.length >= MAX_LINES ? [...cur.lines.slice(-MAX_LINES + 1), line] : [...cur.lines, line]
    put(path, { ...cur, lines })
  })
}

export function getRemoteRun(path: string): RemoteRunState | undefined {
  return runs.get(path)
}

export function useRemoteRun(path: string): RemoteRunState | undefined {
  return React.useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => { listeners.delete(cb) } },
    () => runs.get(path)
  )
}

/** Start a run for `req.path`. Resolves when the CLI exits (minutes to an hour). */
export async function startRemoteRun(req: RemoteRunRequest): Promise<RemoteRunState> {
  const path = req.path
  const existing = runs.get(path)
  if (existing?.phase === 'running') return existing
  ensureProgress()
  const key = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  keyToPath.set(key, path)
  put(path, { key, path, phase: 'running', lines: [], startedAt: Date.now() })
  let next: RemoteRunState
  try {
    const r = await window.api.remoteStart(key, req)
    const cur = runs.get(path)
    const base = cur && cur.key === key ? cur : { key, path, phase: 'running' as RemotePhase, lines: [], startedAt: Date.now() }
    if ('ok' in r) {
      const url = typeof r.result?.pullRequest?.url === 'string' ? r.result.pullRequest.url : null
      next = { ...base, phase: 'succeeded', cancelling: false, result: r.result, prUrl: url }
    } else {
      const url = typeof r.result?.pullRequest?.url === 'string' ? r.result.pullRequest.url : null
      next = {
        ...base,
        phase: r.cancelled || r.declined ? 'cancelled' : 'failed',
        cancelling: false,
        result: r.result ?? null,
        prUrl: url,
        error: r.error,
        needsLogin: !!r.needsLogin,
        declined: !!r.declined
      }
    }
  } catch (e) {
    const cur = runs.get(path)
    next = { ...(cur ?? { key, path, lines: [], startedAt: Date.now() }), phase: 'failed', cancelling: false, error: String((e as Error)?.message ?? e) }
  }
  keyToPath.delete(key)
  put(path, next)
  return next
}

export async function cancelRemoteRun(path: string): Promise<void> {
  const cur = runs.get(path)
  if (!cur || cur.phase !== 'running' || cur.cancelling) return
  put(path, { ...cur, cancelling: true })
  const ok = await window.api.remoteCancel(cur.key).catch(() => false)
  if (!ok) {
    const now = runs.get(path)
    if (now && now.key === cur.key && now.phase === 'running') put(path, { ...now, cancelling: false })
  }
}

/** Forget a finished run (back to the form). A running one is kept. */
export function clearRemoteRun(path: string): void {
  const cur = runs.get(path)
  if (!cur || cur.phase === 'running') return
  runs.delete(path)
  emit()
}
