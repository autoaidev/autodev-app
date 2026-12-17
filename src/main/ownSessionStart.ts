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

export interface AgentProcess { provider: string; cwd: string; host: string; pid?: number; argv?: string[]; oneShot?: boolean; tty?: boolean }

export type OpenVerdict = { open: 'no' } | { open: 'unknown' } | { open: 'yes'; place?: string }

/** Where a session runs, only when that is really known ("VS Code", "terminal"). */
export function knownPlace(p: { host: string; tty?: boolean }): string | undefined {
  if (p.host === 'terminal') return p.tty ? 'a terminal' : undefined
  return p.host && p.host !== 'editor' && p.host !== 'recent session' ? p.host : undefined
}

/**
 * Is the conversation `sessionId` (undefined = a new one) of `folder` open in any of
 * `processes`? A process in the folder counts whatever conversation it shows: which one
 * that is can change inside it. One we can't place, unless it plainly shows another
 * conversation, makes the answer unknown. `null` = the processes couldn't be listed.
 */
export function openVerdict(
  processes: readonly AgentProcess[] | null, o: { folder: string; provider: string; sessionId?: string; sameFolder: (a: string, b: string) => boolean }
): OpenVerdict {
  if (!processes) return { open: 'unknown' }
  let unknown = false
  for (const p of processes) {
    const args = p.argv ?? []
    if (o.sessionId && args.some((a) => a.includes(o.sessionId as string))) return { open: 'yes', place: knownPlace(p) }
    if (p.oneShot || p.provider !== o.provider) continue
    if (p.cwd) { if (o.sameFolder(p.cwd, o.folder)) return { open: 'yes', place: knownPlace(p) }; continue }
    const i = args.findIndex((a) => /^(--resume|-r|--session|-s|--session-id)(=|$)/.test(a))
    const other = i >= 0 && (args[i].split('=')[1] || args[i + 1] || '')
    if (!(o.sessionId && other && /^[0-9a-f-]{16,}$/i.test(other))) unknown = true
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
  /** Not started: it is (or may be) open elsewhere. Show it read-only and say why. */
  | { readOnly: true; open: 'yes' | 'unknown'; reason: string }
  | { error: string }

export interface StartDeps {
  conversation: (folder: string, provider?: string) => Promise<{ provider: string; id?: string }>
  processes: () => Promise<readonly AgentProcess[] | null>
  sameFolder: (a: string, b: string) => boolean
  /** A terminal of this app is running the folder's session. */
  startedHere: (folder: string) => boolean
  /** An error when the provider's command isn't installed. */
  missing: (command: string) => string | null
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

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

  async start(folder: string, provider?: string): Promise<StartResult> {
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
      if (taken()) return { error: 'Already connecting.' }
      this._permits.push({ folder, command, until: this.now() + PERMIT_MS })
      return { ok: true, cwd: folder, command, provider: conv.provider, resumed: !!conv.id }
    } finally { this._busy.delete(folder) }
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
