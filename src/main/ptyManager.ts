import { providerTelemetryEnv } from './providerTelemetry'
import { describeSessionEnd } from '../shared/sessionEnd'
import type { DirectPtyLaunch } from '../shared/ptyLaunch'
import { EventEmitter } from 'events'
import type * as NodePty from 'node-pty'

// node-pty is a native addon (~5–9 ms to load + dlopen); it is only needed when the
// first interactive terminal opens, so load it then instead of at app start. The
// packaged path (asarUnpack'd node_modules/node-pty) resolves exactly as before.
let _pty: typeof NodePty | null = null
function loadPty(): typeof NodePty {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  if (!_pty) _pty = require('node-pty') as typeof NodePty
  return _pty
}
import { augmentPath } from './spawnEnv'
import { buildPtyInvocation, friendlySpawnError } from './ptyShell'

/**
 * Spawns interactive PTYs (one per pane) so the renderer can run a real terminal
 * — primarily `claude` in a chosen folder — via xterm.js. Data is streamed both
 * ways; panes can be resized and killed.
 *
 * By default, when the launched command exits we drop to an interactive login
 * shell so the pane stays usable. Callers that need to OBSERVE the command's exit
 * (e.g. an operate/resume pane where `claude` exiting means the office character
 * went offline) pass `keepShell:false` so `command` is the PTY's final process and
 * its exit propagates as a real `exit` event instead of being masked by the shell.
 */
/** How much of a PTY's output we keep so a fast exit can still say why. */
const EXIT_TAIL_CHARS = 12_000

export class PtyManager extends EventEmitter {
  private _ptys = new Map<string, NodePty.IPty>()
  /** Recent output per live pane (stdout and stderr share the PTY). */
  private _tail = new Map<string, string>()
  /** Spawn generation per id. A reused id must not let the old process's exit
   *  wipe the new pane's tail or mark the new session ended. */
  private _gen = new Map<string, number>()

  /** Start a PTY. `command` (e.g. "claude") runs first, then — unless
   *  `keepShell` is false — an interactive shell; omit `command` for a plain
   *  terminal. `launch` skips the shell and runs that binary with argv (the
   *  ACP loop — same shape as Connect all). Returns ok or an error string. */
  spawn(
    id: string,
    opts: { cwd: string; command?: string; cols?: number; rows?: number; keepShell?: boolean; launch?: DirectPtyLaunch; gen?: number },
    extraEnv: Record<string, string> = {}
  ): { ok: true; gen: number } | { error: string } {
    if (this._ptys.has(id)) return { ok: true, gen: this._gen.get(id) ?? 0 }
    const gen = typeof opts.gen === 'number' ? opts.gen : (this._gen.get(id) ?? 0) + 1
    this._gen.set(id, gen)
    this._tail.set(id, '')
    const direct = opts.launch?.file ? opts.launch : undefined
    // Cross-platform shell + argv (win32 cmd.exe vs unix bash) — see ptyShell.ts.
    // A direct launch is the Node binary itself, not a shell wrapping a quoted line.
    const { file, args } = direct ? { file: direct.file, args: direct.args } : buildPtyInvocation(opts.command, opts.keepShell)
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...providerTelemetryEnv(),
      ...extraEnv,
      TERM: 'xterm-256color',
      PATH: augmentPath(process.env.PATH)
    }
    if (direct) {
      for (const k of direct.unset ?? []) delete env[k]
      Object.assign(env, direct.env)
    }
    try {
      const p = loadPty().spawn(file, args, {
        name: 'xterm-256color',
        cols: opts.cols || 80,
        rows: opts.rows || 24,
        cwd: opts.cwd,
        // No telemetry / session uploads (claude, opencode, grok) unless the user opted in.
        env: env as NodeJS.ProcessEnv
      })
      const current = (): boolean => this._gen.get(id) === gen
      p.onData((data) => {
        // A newer spawn reused this id. Drop the old process's bytes.
        if (!current()) return
        this.emit('data', { id, data })
        const prev = this._tail.get(id) ?? ''
        const next = prev.length + data.length > EXIT_TAIL_CHARS ? (prev + data).slice(-EXIT_TAIL_CHARS) : prev + data
        this._tail.set(id, next)
      })
      p.onExit(({ exitCode }) => {
        const code = typeof exitCode === 'number' ? exitCode : null
        // node-pty can emit exit before the last chunk. Wait one beat so the
        // banner (and a fast Windows failure line) is part of the reason.
        const timer = setTimeout(() => {
          if (!current()) return
          const end = describeSessionEnd(code, this._tail.get(id) ?? '')
          this._tail.delete(id)
          if (this._ptys.get(id) === p) this._ptys.delete(id)
          this.emit('exit', { id, gen, ...end })
        }, 50)
        timer.unref?.()
      })
      this._ptys.set(id, p)
      return { ok: true, gen }
    } catch (e) {
      this._tail.delete(id)
      // Map a node-pty ENOENT / "File not found" to a clear, provider-named reason
      // (e.g. "Couldn't start "grok" — it wasn't found on your PATH…") rather than
      // the raw error, on every platform. A direct Node launch names that binary
      // (often a path with spaces) instead of the first shell token.
      if (direct) {
        const raw = String((e as Error)?.message ?? e ?? '')
        if (/ENOENT|File not found|not found|cannot find|no such file/i.test(raw)) {
          return { error: `Couldn't start "${direct.file}" — AutoDev needs Node.js 22.12 or newer to run its CLI, and this Node binary was not found.` }
        }
      }
      return { error: friendlySpawnError(e, opts.command) }
    }
  }

  /** The OS process id of a live PTY (node-pty IPty.pid), or undefined if the id
   *  is unknown. Read this BEFORE kill(id) — kill() deletes the entry, after which
   *  the pid is gone. Used to reap the child's whole tree (e.g. grok's subprocess
   *  tree on Windows) via the bundled CLI's `kill-tree <pid>`. */
  pidOf(id: string): number | undefined {
    return this._ptys.get(id)?.pid
  }

  write(id: string, data: string): void {
    this._ptys.get(id)?.write(data)
  }

  resize(id: string, cols: number, rows: number): void {
    try { this._ptys.get(id)?.resize(Math.max(1, cols), Math.max(1, rows)) } catch { /* pane gone */ }
  }

  kill(id: string): void {
    const p = this._ptys.get(id)
    if (p) { try { p.kill() } catch { /* already gone */ } this._ptys.delete(id) }
    // Leave the tail for onExit. Deleting it here made a fast death report
    // "no output" whenever the pane was closed in the same turn as the exit.
  }

  killAll(): void {
    for (const p of this._ptys.values()) { try { p.kill() } catch { /* */ } }
    this._ptys.clear()
  }
}
