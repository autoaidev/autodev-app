/**
 * The environment an `autodev start` loop gets, whether AgentManager spawned it
 * or a card's Connect button did.
 *
 * Connect must NOT set AUTODEV_EXIT_WITH_PARENT. On Windows the ConPTY parent
 * is not the app, so a loop that exits when its parent dies ends at once.
 * AgentManager's own child does set it: closing the app must not leave a loop.
 * Everything else (leader, workspace root, attached, bundled Node) matches.
 */
export interface LoopLaunchEnvInput {
  /** Grok always-open leader daemon. */
  leader?: boolean
  /** Set only for a custom workspace root. Null/empty leaves the default alone. */
  customWorkspaceRoot?: string | null
  /** This character's own folder. An inherited value is still dropped first. */
  attached?: boolean
  /** Bundled Electron binary running as Node. A system Node must not keep the flag. */
  electronRunAsNode?: boolean
  /**
   * True for AgentManager.start (the child is parented to the app).
   * False for a PTY: the flag is listed in `unset` and not put back.
   */
  exitWithParent?: boolean
}

export function loopLaunchEnv(input: LoopLaunchEnvInput): { env: Record<string, string>; unset: string[] } {
  const env: Record<string, string> = { NODE_NO_WARNINGS: '1' }
  if (input.leader) env.AUTODEV_GROK_LEADER = '1'
  if (input.customWorkspaceRoot) env.AUTODEV_WORKSPACE_ROOT = input.customWorkspaceRoot
  if (input.attached) env.AUTODEV_ATTACHED = '1'
  if (input.electronRunAsNode) env.ELECTRON_RUN_AS_NODE = '1'
  if (input.exitWithParent) env.AUTODEV_EXIT_WITH_PARENT = '1'
  // Drop inherited flags, then `env` puts back the ones this launch wants.
  // Order is part of the contract tests lock in.
  const unset = ['AUTODEV_ATTACHED', 'AUTODEV_EXIT_WITH_PARENT']
  if (!input.electronRunAsNode) unset.push('ELECTRON_RUN_AS_NODE')
  return { env, unset }
}
