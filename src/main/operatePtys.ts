import type { DirectPtyLaunch } from '../shared/ptyLaunch'

/**
 * operatePtys — the Operate terminals (`op-…` PTYs) and the Agents-tab row each one
 * stands for. A row exists exactly as long as its terminal: one that was refused or
 * failed to start leaves none behind. Pure apart from its injected deps
 * (test/operatePtys.test.mts).
 */

export interface PtyOpts { cwd: string; command?: string; cols?: number; rows?: number; keepShell?: boolean; launch?: DirectPtyLaunch; gen?: number }
export type SpawnResult = { ok: true } | { error: string }

export interface OperatePtyDeps<M> {
  spawn: (id: string, opts: PtyOpts, ownSession: boolean) => SpawnResult
  isLive: (id: string) => boolean
  /** The folder of a character run by the user's own session. */
  isOwnFolder: (cwd: string) => boolean
  /** One-time permit of office:connectOwnSession for exactly this command. */
  takePermit: (cwd: string, command: string | undefined) => boolean
  register: (cwd: string, meta: M) => void
  endOperate: (cwd: string) => void
  ownStarted: (id: string, cwd: string) => void
}

export class OperatePtys<M> {
  /** Live (or starting) Operate PTY id → folder. */
  readonly cwds = new Map<string, string>()
  private _meta = new Map<string, M>()
  private readonly d: OperatePtyDeps<M>
  constructor(deps: OperatePtyDeps<M>) { this.d = deps }

  /** The row a user's own session gets once its terminal really runs. */
  announce(cwd: string, meta: M): void { this._meta.set(cwd, meta) }

  spawn(id: string, opts: PtyOpts): SpawnResult {
    if (!id.startsWith('op-') || !opts?.cwd || this.d.isLive(id)) return this.d.spawn(id, opts, false)
    const own = !id.endsWith('-login') && this.d.isOwnFolder(opts.cwd)
    if (own && !this.d.takePermit(opts.cwd, opts.command)) {
      this._gone(id, opts.cwd)
      return { error: 'This session wasn’t started: use Connect on the character’s card.' }
    }
    this.cwds.set(id, opts.cwd)
    const r = this.d.spawn(id, opts, own)
    if ('error' in r) { this._gone(id, opts.cwd); return r }
    const meta = this._meta.get(opts.cwd)
    this._meta.delete(opts.cwd)
    if (own) {
      if (meta) this.d.register(opts.cwd, meta)
      this.d.ownStarted(id, opts.cwd)
    }
    return r
  }

  private _gone(id: string, cwd: string): void {
    this.cwds.delete(id)
    this._meta.delete(cwd)
    if (![...this.cwds.values()].includes(cwd)) this.d.endOperate(cwd)
  }
}
