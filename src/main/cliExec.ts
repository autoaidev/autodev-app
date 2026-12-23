/**
 * Running the bundled CLI for a one-shot answer, with a time limit.
 *
 * `runCli` had none: a CLI call that hangs (a provider binary waiting on a prompt, a
 * stuck network probe) never resolved. For Settings → Providers that meant
 * "Checking…" forever, a disabled "Check again", and one more stuck process each
 * time the user came back to Settings.
 */
import { execFile } from 'child_process'

export interface CliResult { stdout: string; stderr: string; code: number }

/** Exit code reported when the time limit killed the child (as `timeout(1)` does). */
export const EXIT_TIMED_OUT = 124

export function execFileTimed(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; maxBuffer?: number; timeoutMs?: number } = {}
): Promise<CliResult> {
  return new Promise((resolve) => {
    const { timeoutMs, ...rest } = opts
    execFile(
      cmd,
      args,
      // SIGKILL: a hung child is exactly the one that may ignore SIGTERM.
      { ...rest, ...(timeoutMs ? { timeout: timeoutMs, killSignal: 'SIGKILL' as const } : {}) },
      (err, stdout, stderr) => {
        const e = err as (Error & { code?: number | string; killed?: boolean }) | null
        if (e && timeoutMs && e.killed) {
          return resolve({ stdout: stdout || '', stderr: `timed out after ${Math.round(timeoutMs / 1000)}s`, code: EXIT_TIMED_OUT })
        }
        resolve({ stdout: stdout || '', stderr: stderr || (e ? String(e.message) : ''), code: e ? (typeof e.code === 'number' ? e.code : 1) : 0 })
      }
    )
  })
}

export type ProvidersAnswer = { providers: unknown[]; defaults?: unknown } | { error: string }

/** How long `autodev providers --json` may take (it normally answers in well under 2s). */
export const PROVIDERS_TIMEOUT_MS = 15_000

/**
 * The `providers:list` answer. One check at a time: a second request while one is
 * running gets the SAME answer instead of starting another CLI.
 */
export function makeProvidersLister(
  run: (args: string[], timeoutMs: number) => Promise<CliResult>,
  timeoutMs = PROVIDERS_TIMEOUT_MS
): () => Promise<ProvidersAnswer> {
  let inFlight: Promise<ProvidersAnswer> | null = null
  const once = async (): Promise<ProvidersAnswer> => {
    try {
      const r = await run(['providers', '--json'], timeoutMs)
      if (r.code === EXIT_TIMED_OUT) {
        return { error: `The check took longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped.` }
      }
      const out = r.stdout.trim()
      if (r.code === 0 && out.startsWith('{')) {
        const parsed = JSON.parse(out) as { providers?: unknown[]; defaults?: unknown }
        if (Array.isArray(parsed.providers)) return { providers: parsed.providers, defaults: parsed.defaults }
      }
      return { error: (r.stderr || r.stdout || 'The bundled CLI could not list runners.').trim().slice(0, 300) }
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) }
    }
  }
  return () => {
    if (!inFlight) inFlight = once().finally(() => { inFlight = null })
    return inFlight
  }
}
