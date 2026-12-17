/**
 * ownSessionStart — the explicit "Connect" on a character run by the user's own
 * session while none is running: carry on that folder's last conversation in a normal
 * interactive terminal of this app.
 *
 * Two processes on one conversation lose messages, so nothing is started unless it is
 * CERTAIN that nobody has it open: checked here, right before the terminal is spawned,
 * and once more guarded by a one-time permit that the spawn itself must present
 * (main/index.ts pty:spawn). The user's own settings apply: no extra flags, and nothing
 * is written into their folder. Pure apart from its injected deps
 * (test/ownSessionStart.test.mts).
 */

export interface AgentProcess { provider: string; cwd: string; host: string; pid?: number; argv?: string[]; tty?: boolean; record?: { sessionId: string }; owned?: boolean }

export type OpenVerdict = { open: 'no' } | { open: 'unknown' } | { open: 'yes'; place?: string }

/** Where a session runs, only when that is really known ("VS Code", "terminal"). */
export function knownPlace(p: { host: string; tty?: boolean }): string | undefined {
  if (p.host === 'terminal') return p.tty ? 'a terminal' : undefined
  return p.host && p.host !== 'editor' && p.host !== 'recent session' ? p.host : undefined
}

/**
 * Is the conversation `sessionId` (undefined = a new one) of `folder` open in any of
 * `processes`? Interactive or a one-off `claude -p`: both write to it.
 *
 * Claude says itself what it has open (`record`), so a conversation opened from another
 * folder is found; a Claude without a trustworthy record could have any open → unknown.
 * A process in the folder counts whatever it shows: that can change inside it. Other
 * providers: grok keeps conversations per folder; for the rest one elsewhere is unknown
 * unless it plainly shows another conversation. `null` = no process list at all.
 */
export function openVerdict(
  processes: readonly AgentProcess[] | null,
  o: { folder: string; provider: string; sessionId?: string; sameFolder: (a: string, b: string) => boolean; ignoreOwned?: boolean }
): OpenVerdict {
  if (!processes) return { open: 'unknown' }
  let unknown = false
  for (const p of processes) {
    if (o.ignoreOwned && p.owned) continue
    const args = p.argv ?? []
    const yes: OpenVerdict = { open: 'yes', place: knownPlace(p) }
    if (o.sessionId && (p.record?.sessionId === o.sessionId || args.some((a) => a.includes(o.sessionId as string)))) return yes
    if (p.provider !== o.provider) continue
    if (p.cwd && o.sameFolder(p.cwd, o.folder)) return yes
    if (!o.sessionId || p.record) continue // nothing to collide with / it has another one open
    if (p.provider === 'grok' && p.cwd) continue
    const i = args.findIndex((a) => /^(--resume|-r|--session|-s|--session-id)(=|$)/.test(a))
    const other = i >= 0 ? args[i].split('=')[1] || args[i + 1] || '' : ''
    // Claude can move on to another conversation after it started: only its record counts.
    if (p.provider === 'claude' || !/^[0-9a-z_-]{16,}$/i.test(other)) unknown = true
  }
  return unknown ? { open: 'unknown' } : { open: 'no' }
}

/** The command that carries on a conversation interactively (no id = a new one), or
 *  null for a provider we have no terminal for. */
export function resumeCommand(provider: string, sessionId?: string): string | null {
  const id = sessionId && /^[A-Za-z0-9_-]{1,128}$/.test(sessionId) ? sessionId : ''
  if (sessionId && !id) return null
  switch (provider) {
    case 'claude': return id ? `claude --resume ${id}` : 'claude'
    // grok finds the folder's newest conversation itself; by id it often starts blank
    // (see operateCommand.ts).
    case 'grok': return id ? 'grok --continue' : 'grok'
    case 'opencode': return id ? `opencode --session ${id}` : 'opencode'
    case 'copilot': return id ? `copilot --resume=${id}` : 'copilot'
    default: return null
  }
}

export type StartResult =
  | { ok: true; cwd: string; command: string; provider: string; resumed: boolean }
  /** Not started yet: it was in use a moment ago and may be coming back. Ask. */
  | { ask: string }
  /** Not started: it is (or may be) open elsewhere. Show it read-only and say why. */
  | { readOnly: true; open: 'yes' | 'unknown'; reason: string }
  | { error: string }

export interface StartDeps {
  conversation: (folder: string, provider?: string, only?: boolean) => Promise<{ provider: string; id?: string; writtenAt?: number }>
  /** When a session outside this app was last seen running in the folder. */
  lastSeen?: (folder: string) => number | undefined
  processes: () => Promise<readonly AgentProcess[] | null>
  sameFolder: (a: string, b: string) => boolean
  /** A terminal of this app is running the folder's session. */
  startedHere: (folder: string) => boolean
  /** An error when the provider's command isn't installed. */
  missing: (command: string) => string | null
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** A restarting VS Code has no process for a while. Within this long after a session was
 *  last seen (or wrote its transcript), "nobody has it open" isn't trusted.
 *  (= ownSessionPresence RESTART_GAP_MS.) */
export const RESTART_GAP_MS = 75_000
const PERMIT_MS = 15_000
/** A terminal of ours that just closed may take a moment to be gone. */
const JUST_CLOSED_MS = 6000

export class OwnSessionStarter {
  private _busy = new Set<string>()
  private _permits: Array<{ folder: string; command: string; until: number }> = []
  private _closed = new Map<string, number>()
  private readonly d: StartDeps
  private readonly now: () => number
  constructor(deps: StartDeps) { this.d = deps; this.now = deps.now ?? Date.now }

  async start(folder: string, provider?: string, o: { evenIfRecent?: boolean } = {}): Promise<StartResult> {
    const taken = (): boolean => this.d.startedHere(folder) || this._permits.some((p) => p.until > this.now() && this.d.sameFolder(p.folder, folder))
    if (this._busy.has(folder) || taken()) return { error: 'Already connecting.' }
    this._busy.add(folder)
    try {
      const conv = await this.d.conversation(folder, provider)
      const command = resumeCommand(conv.provider, conv.id)
      if (!command) return { error: `AutoDev can’t open a ${conv.provider} session in a terminal.` }
      const missing = this.d.missing(command)
      if (missing) return { error: missing }
      const ask = async (): Promise<OpenVerdict> => openVerdict(await this.d.processes(), { folder, provider: conv.provider, sessionId: conv.id, sameFolder: this.d.sameFolder })
      let v = await ask()
      const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
      while (v.open === 'yes' && this.now() - (this._closed.get(folder) ?? -Infinity) < JUST_CLOSED_MS) { await sleep(500); v = await ask() }
      if (v.open === 'yes') return { readOnly: true, open: 'yes', reason: `This session is already running${v.place ? ` in ${v.place}` : ''}, so AutoDev didn’t start it a second time.` }
      if (v.open === 'unknown') return { readOnly: true, open: 'unknown', reason: 'AutoDev couldn’t tell whether this conversation is already open on this computer, so it didn’t start it.' }
      if (!o.evenIfRecent && this._usedJustNow(folder, conv.writtenAt)) {
        return { ask: 'This conversation was in use a moment ago and may be about to open again where it was. Two copies at once lose messages.' }
      }
      if (taken()) return { error: 'Already connecting.' }
      this._permits.push({ folder, command, until: this.now() + PERMIT_MS })
      return { ok: true, cwd: folder, command, provider: conv.provider, resumed: !!conv.id }
    } finally { this._busy.delete(folder) }
  }

  /** …by someone else: what our own terminal wrote before it closed doesn't count. */
  private _usedJustNow(folder: string, writtenAt?: number): boolean {
    const closed = this._closed.get(folder)
    const written = writtenAt !== undefined && !(closed !== undefined && writtenAt <= closed + 5000) ? writtenAt : -Infinity
    return this.now() - Math.max(this.d.lastSeen?.(folder) ?? -Infinity, written) < RESTART_GAP_MS
  }

  /**
   * Would an agent of AutoDev's that continues `folder`'s last `provider` conversation
   * join one the user has open? Asked right before starting it. 'unknown' counts as yes
   * for the caller. A conversation only AutoDev's own agents have open is fine.
   */
  async inUse(folder: string, provider: string): Promise<OpenVerdict> {
    const conv = await this.d.conversation(folder, provider, true)
    if (!conv.id) return { open: 'no' } // nothing to continue
    const ask = async (): Promise<OpenVerdict> => openVerdict(await this.d.processes(), { folder, provider, sessionId: conv.id, sameFolder: this.d.sameFolder, ignoreOwned: true })
    let v = await ask()
    if (v.open === 'unknown') v = await ask() // a busy machine: once more before giving up
    if (v.open === 'no' && this.now() - (this.d.lastSeen?.(folder) ?? -Infinity) < RESTART_GAP_MS) return { open: 'yes' }
    return v
  }

  /**
   * Would a LOOP of AutoDev's join a conversation the user has open? A loop resumes the
   * session it stored itself (`stored`); only some runners fall back to the folder's newest
   * one when they have none (`fallback`). So the user's own conversation next to it is no
   * conflict, and what can't be told (an unrelated agent elsewhere, no process list) never
   * stops the user's office: that takes a process that has this conversation, or one in
   * this folder that may have it.
   */
  async loopWouldJoin(folder: string, provider: string, o: { stored?: string; fallback: boolean; processes?: () => Promise<readonly AgentProcess[] | null> }): Promise<boolean> {
    if (!o.stored && !o.fallback) return false
    let newest: string | undefined | null = null // not asked yet
    const newestId = async (): Promise<string | undefined> => (newest === null ? (newest = (await this.d.conversation(folder, provider, true)).id) : newest)
    const id = o.stored ?? await newestId()
    if (!id) return false
    const scan = o.processes ?? this.d.processes
    for (const p of (await scan()) ?? (await scan()) ?? []) {
      if (p.owned) continue
      if (p.record?.sessionId === id || (p.argv ?? []).some((a) => a.includes(id))) return true
      if (p.provider !== provider || p.record || !p.cwd || !this.d.sameFolder(p.cwd, folder)) continue
      // In this folder, without saying what it has open: most likely the newest one.
      if (!o.stored || await newestId() === id) return true
    }
    return !o.stored && this.now() - (this.d.lastSeen?.(folder) ?? -Infinity) < RESTART_GAP_MS
  }

  /** The spawn presents what it was given; each permit is good for one. */
  take(folder: string, command: string | undefined): boolean {
    const i = this._permits.findIndex((p) => p.until > this.now() && p.command === command && this.d.sameFolder(p.folder, folder))
    this._permits = this._permits.filter((p, k) => k !== i && p.until > this.now())
    return i >= 0
  }

  /** A terminal of this app that ran the folder's session ended. */
  closed(folder: string): void { this._closed.set(folder, this.now()) }
}
