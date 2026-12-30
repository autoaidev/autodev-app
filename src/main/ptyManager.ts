import { providerTelemetryEnv } from './providerTelemetry'
import { describeSessionEnd } from '../shared/sessionEnd'
import { ptyTransport, type DirectPtyLaunch } from '../shared/ptyLaunch'
import { EventEmitter } from 'events'
import { spawn as spawnChild, type ChildProcess } from 'child_process'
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
import { mergeSpawnEnv } from './hookRuntime'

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

/** The slice of a live process the manager needs. node-pty and the pipe bridge both fit. */
interface LivePty {
  pid: number
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  onData(cb: (data: string) => void): void
  onExit(cb: (e: { exitCode: number | null }) => void): void
}

interface PtySpawnOpts {
  name: string
  cols: number
  rows: number
  cwd: string
  env: NodeJS.ProcessEnv
}

export type PtyFactory = (file: string, args: string[], opts: PtySpawnOpts) => LivePty

/**
 * A GUI-subsystem Electron binary (packaged AutoDev.exe) does not surface stdout
 * inside ConPTY. The ACP loop is a log, so pipes are enough for that one path.
 * stdout and stderr share the tail, the same way a PTY does.
 */
function wrapPty(raw: NodePty.IPty): LivePty {
  return {
    pid: raw.pid,
    write(data) { raw.write(data) },
    resize(cols, rows) { raw.resize(cols, rows) },
    kill() { raw.kill() },
    onData(cb) { raw.onData(cb) },
    onExit(cb) { raw.onExit(({ exitCode }) => cb({ exitCode: typeof exitCode === 'number' ? exitCode : null })) }
  }
}

function spawnPipes(file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): LivePty {
  const child: ChildProcess = spawnChild(file, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
  const dataListeners: Array<(data: string) => void> = []
  const exitListeners: Array<(e: { exitCode: number | null }) => void> = []
  let settled = false
  const emitData = (buf: Buffer | string): void => {
    // A pipe carries bare LF. xterm (no convertEol) needs CRLF, or the log staircases.
    const data = (typeof buf === 'string' ? buf : buf.toString('utf8')).replace(/(?<!\r)\n/g, '\r\n')
    for (const cb of dataListeners) cb(data)
  }
  const finish = (code: number | null): void => {
    if (settled) return
    settled = true
    for (const cb of exitListeners) cb({ exitCode: code })
  }
  child.stdout?.on('data', emitData)
  child.stderr?.on('data', emitData)
  child.on('exit', (code) => finish(typeof code === 'number' ? code : null))
  child.on('error', (err) => {
    const raw = String(err?.message ?? err ?? '')
    if (/ENOENT|not found|cannot find|no such file/i.test(raw)) {
      emitData(`Couldn't start "${file}" — AutoDev needs Node.js 22.12 or newer to run its CLI, and this Node binary was not found.`)
    } else if (raw) emitData(raw)
    finish(1)
  })
  return {
    pid: child.pid ?? 0,
    write(data: string) { try { child.stdin?.write(data) } catch { /* pipe closed */ } },
    resize() { /* a pipe has no terminal size */ },
    kill() { try { child.kill() } catch { /* already gone */ } },
    onData(cb) { dataListeners.push(cb) },
    onExit(cb) { exitListeners.push(cb) }
  }
}

export class PtyManager extends EventEmitter {
  private _ptys = new Map<string, LivePty>()
  /** Recent output per live pane (stdout and stderr share the PTY). */
  private _tail = new Map<string, string>()
  /** Spawn generation per id. A reused id must not let the old process's exit
   *  wipe the new pane's tail or mark the new session ended. */
  private _gen = new Map<string, number>()
  /** Tests inject a process so they never dlopen node-pty. */
  private _factory: PtyFactory | null = null

  /** @internal unit tests only. */
  _setPtyFactoryForTests(factory: PtyFactory | null): void {
    this._factory = factory
  }

  /** Start a PTY. `command` (e.g. "claude") runs first, then — unless
   *  `keepShell` is false — an interactive shell; omit `command` for a plain
   *  terminal. `launch` skips the shell and runs that binary with argv (the
   *  ACP loop — same shape as Connect all). Returns ok or an error string. */
  spawn(
    id: string,
    opts: {
      cwd: string
      command?: string
      cols?: number
      rows?: number
      keepShell?: boolean
      launch?: DirectPtyLaunch
      gen?: number
      /** Force the pipe bridge (tests). Production picks from the platform and the launch. */
      transport?: 'pty' | 'pipes'
    },
    extraEnv: Record<string, string> = {}
  ): { ok: true; gen: number } | { error: string } {
    // A live process with this id is already ours. A process that has exited is
    // NOT in the map: onExit drops it immediately, so a respawn during the 50 ms
    // tail wait cannot attach to the corpse.
    if (this._ptys.has(id)) return { ok: true, gen: this._gen.get(id) ?? 0 }
    const prev = this._gen.get(id) ?? 0
    let gen = typeof opts.gen === 'number' ? opts.gen : prev + 1
    // The caller re-sends the gen it already has. That follows a LIVE pty
    // (returned above). A dead pty is already out of the map, but its exit
    // timer still closes over that gen for 50 ms. Reusing it would let the
    // corpse's exit adopt the new tail. Move past it. The caller follows the
    // gen this call returns.
    if (gen <= prev) gen = prev + 1
    this._gen.set(id, gen)
    this._tail.set(id, '')
    const direct = opts.launch?.file ? opts.launch : undefined
    // Cross-platform shell + argv (win32 cmd.exe vs unix bash) — see ptyShell.ts.
    // A direct launch is the Node binary itself, not a shell wrapping a quoted line.
    const { file, args } = direct ? { file: direct.file, args: direct.args } : buildPtyInvocation(opts.command, opts.keepShell)
    // A CLI launch may pass a PATH that already names the hook node. Augment
    // that, instead of replacing it with the app's own PATH.
    const extraPath = extraEnv.PATH ?? extraEnv.Path
    const restExtra: Record<string, string> = { ...extraEnv }
    delete restExtra.PATH
    delete restExtra.Path
    // Drop an inherited ELECTRON_RUN_AS_NODE before anything else. A provider
    // shell or a plain terminal must not turn the user's `code` command into
    // Node. A direct CLI launch puts the flag back in `launch.env` only when
    // that process is the app binary running as Node.
    const merged = mergeSpawnEnv(
      {
        ...process.env,
        ...providerTelemetryEnv(),
        ...restExtra,
        TERM: 'xterm-256color',
        PATH: augmentPath(extraPath ?? process.env.PATH)
      },
      direct ? { env: direct.env, unset: direct.unset } : null
    )
    const env: Record<string, string | undefined> = { ...merged }
    const procEnv = env as NodeJS.ProcessEnv
    const cols = opts.cols || 80
    const rows = opts.rows || 24
    const transport = opts.transport ?? ptyTransport(process.platform, direct)
    try {
      const spawnOpts: PtySpawnOpts = { name: 'xterm-256color', cols, rows, cwd: opts.cwd, env: procEnv }
      const spawned: LivePty = this._factory
        ? this._factory(file, args, spawnOpts)
        : transport === 'pipes'
          ? spawnPipes(file, args, { cwd: opts.cwd, env: procEnv })
          : wrapPty(loadPty().spawn(file, args, {
            name: 'xterm-256color',
            cols,
            rows,
            cwd: opts.cwd,
            // No telemetry / session uploads (claude, opencode, grok) unless the user opted in.
            env: procEnv
          }))
      const p = spawned
      const current = (): boolean => this._gen.get(id) === gen
      // Register before wiring exit. A synchronous exit must not leave the dead
      // process in the map for the next spawn to attach to.
      this._ptys.set(id, p)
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
        // Drop the process NOW. The 50 ms below only waits for a late chunk; the
        // id is free for a respawn the whole time.
        if (this._ptys.get(id) === p) this._ptys.delete(id)
        // node-pty can emit exit before the last chunk. Wait one beat so the
        // banner (and a fast Windows failure line) is part of the reason.
        const timer = setTimeout(() => {
          // A newer generation owns this id. Do not delete its tail or emit exit.
          if (!current()) return
          const end = describeSessionEnd(code, this._tail.get(id) ?? '')
          this._tail.delete(id)
          this.emit('exit', { id, gen, ...end })
        }, 50)
        timer.unref?.()
      })
      return { ok: true, gen }
    } catch (e) {
      this._ptys.delete(id)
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
