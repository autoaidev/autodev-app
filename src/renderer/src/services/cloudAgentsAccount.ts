/**
 * Shared renderer cache for GET/PUT /api/account/cloud-agents.
 * One fetch for Settings and every placement control. A save publishes the
 * server's response so the switches and the pickers move together.
 */
import { useEffect, useSyncExternalStore } from 'react'
import { useOfficeConnection } from './officeService'
import type { CloudAgentsAccount, CloudAgentsFetch, CloudAgentsPrefs } from '../../../shared/cloudAgentsAccount'

export type CloudAgentsView = CloudAgentsFetch | { state: 'loading' }

interface Store {
  key: string
  view: CloudAgentsView
}

let store: Store = { key: '', view: { state: 'loading' } }
let req = 0
const listeners = new Set<() => void>()

function emit(): void {
  for (const l of listeners) l()
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

export function cloudAgentsKey(conn: { connected: boolean; base?: string; email?: string }): string {
  return conn.connected ? `${conn.base ?? ''}|${conn.email ?? ''}` : ''
}

/** Load (or reload) the account for this connection key. `''` is signed out. */
export async function loadCloudAgents(key: string): Promise<void> {
  const n = ++req
  store = { key, view: key ? { state: 'loading' } : { state: 'signed-out' } }
  emit()
  if (!key) return
  try {
    const view = await window.api.officeCloudAgents()
    if (n !== req) return
    store = { key, view }
  } catch (e) {
    if (n !== req) return
    store = { key, view: { state: 'error', message: String((e as Error)?.message ?? e) } }
  }
  emit()
}

/** Replace the cache with a PUT response so every open picker updates at once. */
export function publishCloudAgents(account: CloudAgentsAccount, key: string): void {
  req++
  store = { key, view: { state: 'ok', account } }
  emit()
}

export async function saveCloudAgents(prefs: CloudAgentsPrefs, key: string): Promise<{ ok: true } | { error: string }> {
  const r = await window.api.officeSetCloudAgents(prefs)
  if ('error' in r) return r
  publishCloudAgents(r.account, key)
  return { ok: true }
}

export function useCloudAgentsAccount(): Store {
  const conn = useOfficeConnection()
  const key = cloudAgentsKey(conn)
  useEffect(() => {
    if (!conn.ready) return
    if (store.key === key && store.view.state !== 'loading') return
    void loadCloudAgents(key)
  }, [conn.ready, key])
  return useSyncExternalStore(subscribe, () => store)
}
