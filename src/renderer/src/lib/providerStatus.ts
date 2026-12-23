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

/**
 * One runner ("Claude — headless CLI").
 *
 * "Login found", not "Ready" or "Signed in": the CLI only checks that a credentials
 * file or an environment key EXISTS. A Claude login that expired keeps its file, and
 * a grok token dies after a few hours with its file in place — a green "Ready"
 * beside an agent asking for that very sign-in was a contradiction on one screen.
 * `agentAsksSignIn`: an agent of this vendor is paused for sign-in right now; that
 * is the stronger evidence, so it wins.
 */
export function runnerBadge(r: RunnerReport | undefined, agentAsksSignIn = false): StatusBadge {
  if (!r) return agentAsksSignIn ? { tone: 'warn', label: 'Needs sign-in' } : { tone: 'muted', label: 'Not checked' }
  if (!r.installed) return { tone: 'muted', label: 'Not installed' }
  if (agentAsksSignIn || r.auth === 'signed-out') return { tone: 'warn', label: 'Needs sign-in' }
  if (r.auth === 'signed-in') return { tone: 'ok', label: 'Login found' }
  // Installed, and the CLI has no way to ask this tool whether a login exists.
  return { tone: 'muted', label: 'Installed' }
}

/**
 * One vendor ("Claude"), from its runners. A missing tool is not a problem to solve
 * (nobody needs all four), so "Not installed" stays quiet; a tool that is installed
 * but signed out — or whose agent is asking for sign-in — is the one state the user
 * has to act on, so it wins.
 */
export function vendorBadge(runners: readonly RunnerReport[], agentAsksSignIn = false): StatusBadge {
  if (agentAsksSignIn) return { tone: 'warn', label: 'Needs sign-in' }
  if (runners.length === 0) return { tone: 'muted', label: 'Not checked' }
  const installed = runners.filter((r) => r.installed)
  if (installed.length === 0) return { tone: 'muted', label: 'Not installed' }
  if (installed.some((r) => r.auth === 'signed-out')) return { tone: 'warn', label: 'Needs sign-in' }
  if (installed.some((r) => r.auth === 'signed-in')) return { tone: 'ok', label: 'Login found' }
  return { tone: 'muted', label: 'Installed' }
}

/**
 * The vendors ('claude', 'grok', …) that have an agent paused for sign-in ON THIS
 * COMPUTER. `runsElsewhere` (services/model) leaves out a character the office places
 * on another computer: its own banner says "sign in on the computer that runs it",
 * and it must not turn this computer's "Login found" into "Needs sign-in" with a
 * command to run here.
 */
export function signInFamilies<A extends { activity?: string; authProvider?: string; provider?: string }>(
  agents: readonly A[],
  vendorOf: (provider: string) => string,
  runsElsewhere: (a: A) => boolean
): Set<string> {
  const out = new Set<string>()
  for (const a of agents) {
    if (a.activity !== 'needs-auth' || runsElsewhere(a)) continue
    const p = a.authProvider || a.provider
    if (p) out.add(vendorOf(p))
  }
  return out
}
