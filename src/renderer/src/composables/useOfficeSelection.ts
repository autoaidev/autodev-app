import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAgents } from '../services/agentStore'
import type { AgentState } from '../services/model'
import { useOfficeConnection } from '../services/officeService'

/** A pixel office as returned by the office API. */
export interface Office {
  slug: string
  id: number
  name: string
}

/**
 * A LOCAL "office" — a folder that already contains one or more spawned agent
 * workspaces. Derived purely from the live fleet (agentStore), so it exists
 * independently of any pixel-office connection: it lets the Make-app flow spawn
 * new agents INTO a folder that already houses a team.
 */
export interface LocalOffice {
  /** Full path to the containing folder — used directly as the spawn root. */
  path: string
  /** Prettified folder name for display. */
  label: string
  /** How many agents currently live in this folder. */
  count: number
}

/** dirname of a workspace path — the containing "office" folder. */
function parentDir(path: string): string {
  const clean = path.replace(/\/+$/, '')
  const i = clean.lastIndexOf('/')
  return i > 0 ? clean.slice(0, i) : ''
}

/** Prettify a folder path's basename (mirrors AgentRail's office-folder label). */
function prettyFolder(path: string): string {
  const name = path.split('/').filter(Boolean).pop() || path
  return name.replace(/[-_]+/g, ' ')
}

/**
 * Group the fleet by its containing folder into a list of local offices — the
 * same folder grouping the Agents rail uses (AgentRail.groupKeyFor / parent
 * folder), but keyed on the FULL parent path so each is a concrete spawn target.
 * Pure (no hooks) so it's unit-testable; `useLocalOffices` wraps it over the store.
 */
export function deriveLocalOffices(agents: AgentState[]): LocalOffice[] {
  const counts = new Map<string, number>()
  for (const a of agents) {
    const dir = parentDir(a.path)
    if (!dir) continue // a top-level workspace has no containing office folder
    counts.set(dir, (counts.get(dir) ?? 0) + 1)
  }
  return Array.from(counts.entries())
    .map(([path, count]) => ({ path, label: prettyFolder(path), count }))
    .sort((a, b) => a.label.localeCompare(b.label))
}

/**
 * The local offices present in the live fleet. Independent of the pixel-office
 * connection — sourced entirely from the local agentStore.
 */
export function useLocalOffices(): LocalOffice[] {
  const agents = useAgents()
  return useMemo(() => deriveLocalOffices(agents), [agents])
}

/** Sentinel dropdown value: create a brand-new office (context-dependent). */
export const NEW_OFFICE = '__new__'

/**
 * What the current selection resolves to:
 *  - `none`   → the "Connect to pixel office" checkbox is off (or not connected) → local only.
 *  - `new`    → the ＋ New office option is picked (caller decides how to create it).
 *  - `office` → an existing office is picked.
 */
export type OfficeChoice =
  | { kind: 'none' }
  | { kind: 'new' }
  | { kind: 'office'; office: Office }

export interface UseOfficeSelection {
  /** Whether we have a live pixel-office session (drives whether the selector shows). */
  connected: boolean
  setConnected: (v: boolean) => void
  /** The connection state is known (the first probe has answered). Until then
   *  `connected === false` means "not known yet", not "signed out". */
  probed: boolean
  /** The user's offices (populated once connected). */
  offices: Office[]
  /** (Re)load the office list — safe to call after creating a new office. */
  loadOffices: () => Promise<void>
  /** The "Connect to pixel office" checkbox state. */
  useOffice: boolean
  setUseOffice: (v: boolean) => void
  /** The selected office id (as a string), or NEW_OFFICE. */
  selectedOfficeId: string
  setSelectedOfficeId: (v: string) => void
  /** Resolve the current selection into a concrete choice. */
  resolve: () => OfficeChoice
}

/**
 * Shared "connect to a pixel office?" selection state, extracted so the Create
 * dialog, the Spawn-agents view, and any other site drive ONE implementation.
 *
 * Owns: the live-connection probe (officeStatus + autoConnect), the office list,
 * the checkbox toggle, and the selected-office id (with the NEW_OFFICE sentinel).
 * Presentation lives in `OfficeSelector`; office-binding lives in
 * `connectAgentToNewCharacter` below.
 */
export function useOfficeSelection(opts?: {
  defaultUseOffice?: boolean
  defaultSelection?: string
}): UseOfficeSelection {
  const [connected, setConnected] = useState(false)
  const [offices, setOffices] = useState<Office[]>([])
  const [useOffice, setUseOffice] = useState(opts?.defaultUseOffice ?? false)
  const [selectedOfficeId, setSelectedOfficeId] = useState<string>(opts?.defaultSelection ?? NEW_OFFICE)

  // Follow the app's ONE office session (services/officeService) instead of asking
  // once at mount. This hook lives in keep-alive views: a mount-time probe kept
  // saying "not connected" after the user signed in on the Office tab, and kept
  // offering offices after a sign-out. The store runs the one-time probe itself.
  const conn = useOfficeConnection()
  const [probed, setProbed] = useState(false)
  useEffect(() => {
    if (!conn.ready) return
    setConnected(conn.connected)
    setProbed(true)
  }, [conn.ready, conn.connected])

  const loadOffices = useCallback(async () => {
    try {
      const list = (await window.api.officeOffices()) as Office[]
      setOffices(Array.isArray(list) ? list : [])
    } catch {
      setOffices([])
    }
  }, [])

  // Populate/refresh the dropdown whenever we (re)connect.
  useEffect(() => { if (connected) void loadOffices() }, [connected, loadOffices])

  const resolve = useCallback((): OfficeChoice => {
    if (!connected || !useOffice) return { kind: 'none' }
    if (selectedOfficeId === NEW_OFFICE) return { kind: 'new' }
    const office = offices.find((o) => String(o.id) === selectedOfficeId)
    return office ? { kind: 'office', office } : { kind: 'none' }
  }, [connected, useOffice, selectedOfficeId, offices])

  return {
    connected,
    setConnected,
    probed,
    offices,
    loadOffices,
    useOffice,
    setUseOffice,
    selectedOfficeId,
    setSelectedOfficeId,
    resolve
  }
}

/**
 * Bind a freshly-created LOCAL agent to a pixel office by creating a new
 * character in that office and connecting the workspace to it — the same
 * key-less operator entry as attaching the folder in the character's settings
 * (`characterFolderSet`, session mode). The office file browser is the
 * character's own setting. Wake is on unless this folder already has a stored no.
 *
 * Returns `{ ok }` on success or `{ ok: false, error }` with a user-facing message.
 */
export async function connectAgentToNewCharacter(
  office: { id: number; slug: string },
  charName: string,
  path: string,
  fileBrowser: boolean,
  wake?: boolean
): Promise<{ ok: boolean; error?: string; charId?: string }> {
  // The folder is checked in main before the office mints a character. A folder
  // that already holds another character’s key comes back as an error; nothing
  // is created and nothing in the folder is written.
  const created = (await window.api.officeCreateCharacter(office.id, charName, { folder: path })) as
    { ok?: boolean; id?: string; slug?: string; name?: string; error?: string }
  if (created?.error || !created?.id) return { ok: false, error: created?.error || 'Could not create the office character' }
  if (fileBrowser) {
    const updated = await window.api.officeUpdateCharacter(created.id, { fileBrowserEnabled: true })
    if (updated && 'error' in updated) return { ok: false, error: updated.error, charId: created.id }
  }
  // The folder dialog's connect: key-less operator entry, wake on unless this
  // folder already has a stored no (an explicit `wake` is the user's own tick).
  const check = await window.api.characterFolderCheck(path, office.slug, created.id)
  const chosen = typeof wake === 'boolean' ? wake : !(check.ok && check.wakeRefused)
  const set = await window.api.characterFolderSet(
    office.slug,
    { id: created.id, slug: created.slug, name: created.name || charName },
    path,
    { mode: 'session', connectSessions: true, ...(check.ok && !check.mcpTracked ? { wake: chosen } : {}) }
  )
  if ('error' in set) return { ok: false, error: set.error, charId: created.id }
  return { ok: true, charId: created.id }
}
