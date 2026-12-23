/**
 * What Settings → Providers says about each AI tool on this computer.
 *
 * The section used to print a green "recognized" pill beside every runner — it only
 * meant "the app knows this id". A first-time user read nine green lights, started
 * an agent, and was told to sign in. The bundled CLI already reports the truth
 * (`autodev providers --json`: installed, signed in / signed out / unknown), and
 * Settings → Default runner & model already used it; these two functions turn the
 * same report into one honest word per runner and per vendor.
 */
export interface RunnerReport {
  id: string
  family?: string
  installed: boolean
  auth?: string
}

export type StatusTone = 'ok' | 'warn' | 'muted'
export interface StatusBadge {
  tone: StatusTone
  label: string
}

/** One runner ("Claude — headless CLI"). */
export function runnerBadge(r: RunnerReport | undefined): StatusBadge {
  if (!r) return { tone: 'muted', label: 'Not checked' }
  if (!r.installed) return { tone: 'muted', label: 'Not installed' }
  if (r.auth === 'signed-in') return { tone: 'ok', label: 'Ready' }
  if (r.auth === 'signed-out') return { tone: 'warn', label: 'Needs sign-in' }
  // Installed, and the CLI has no way to ask this tool whether it is signed in.
  return { tone: 'muted', label: 'Installed' }
}

/**
 * One vendor ("Claude"), from its runners. A missing tool is not a problem to solve
 * (nobody needs all four), so "Not installed" stays quiet; a tool that is installed
 * but signed out is the one state the user has to act on, so it wins.
 */
export function vendorBadge(runners: readonly RunnerReport[]): StatusBadge {
  if (runners.length === 0) return { tone: 'muted', label: 'Not checked' }
  const installed = runners.filter((r) => r.installed)
  if (installed.length === 0) return { tone: 'muted', label: 'Not installed' }
  if (installed.some((r) => r.auth === 'signed-out')) return { tone: 'warn', label: 'Needs sign-in' }
  if (installed.some((r) => r.auth === 'signed-in')) return { tone: 'ok', label: 'Signed in' }
  return { tone: 'muted', label: 'Installed' }
}
