/**
 * Shared renderer cache for GET/PUT /api/account/cloud-agents.
 * One fetch for Settings and every placement control. A save publishes the
 * server's response so the switches and the pickers move together.
 *
 * The first answer is not kept for the whole session: Settings, Add character
 * and Run remotely call `refreshCloudAgents` when they open. A refresh keeps
 * the previous view on screen. Concurrent loads of the same key share one GET.
 */
import { useEffect, useSyncExternalStore } from 'react'
import { useOfficeConnection } from './officeService'
import { CloudAgentsCache, type CloudAgentsAccount, type CloudAgentsFetch, type CloudAgentsPrefs } from '../../../shared/cloudAgentsAccount'

export type { CloudAgentsView } from '../../../shared/cloudAgentsAccount'

const cache = new CloudAgentsCache()

function fetchAccount(): Promise<CloudAgentsFetch> {
  return window.api.officeCloudAgents()
}

export function cloudAgentsKey(conn: { connected: boolean; base?: string; email?: string }): string {
  return conn.connected ? `${conn.base ?? ''}|${conn.email ?? ''}` : ''
}

/** Load (or reload) the account for this connection key. `''` is signed out. */
export async function loadCloudAgents(key: string): Promise<void> {
  await cache.load(key, fetchAccount, { fresh: true })
}

/** Re-read the current key without flipping a known answer back to loading. */
export function refreshCloudAgents(): void {
  void cache.load(cache.key, fetchAccount, { fresh: true })
}

/** Replace the cache with a PUT response so every open picker updates at once. */
export function publishCloudAgents(account: CloudAgentsAccount, key: string): void {
  cache.publish(account, key)
}

export async function saveCloudAgents(prefs: CloudAgentsPrefs, key: string): Promise<{ ok: true } | { error: string }> {
  const r = await window.api.officeSetCloudAgents(prefs)
  if ('error' in r) return r
  publishCloudAgents(r.account, key)
  return { ok: true }
}

export function useCloudAgentsAccount(): { key: string; view: CloudAgentsFetch | { state: 'loading' } } {
  const conn = useOfficeConnection()
  const key = cloudAgentsKey(conn)
  useEffect(() => {
    if (!conn.ready) return
    void cache.load(key, fetchAccount)
  }, [conn.ready, key])
  return useSyncExternalStore(cache.subscribe, cache.snapshot)
}
