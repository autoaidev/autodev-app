/**
 * A PTY launch that skips the shell. The card's Connect button used to hand
 * `autodev start` to cmd.exe as one quoted string. node-pty 1.1 turns every `"`
 * in that string into `\"`, and cmd.exe does not treat `\"` as a quote, so the
 * process exited at once on Windows (often with no usable text). Connect all
 * already spawns Node with a real argv and works. This is that same shape.
 */
export interface DirectPtyLaunch {
  /** Node binary (system Node ≥ 22.12, or the app binary as Node). */
  file: string
  /** `[cliJs, 'start', dir, '-p', provider]` — each path is its own argument. */
  args: string[]
  /** Overlay on the PTY environment (ELECTRON_RUN_AS_NODE, leader, workspace root). */
  env?: Record<string, string>
  /** Inherited keys to drop before `env` is applied (system Node must not keep ELECTRON_RUN_AS_NODE). */
  unset?: string[]
}

/** The `-p` provider on a direct loop launch, or '' when this is not one. */
export function providerFromLaunch(launch: DirectPtyLaunch | undefined): string {
  const args = launch?.args
  if (!args) return ''
  const i = args.indexOf('-p')
  if (i < 0) return ''
  return String(args[i + 1] ?? '').trim()
}
