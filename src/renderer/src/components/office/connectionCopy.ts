import type { OwnSession } from './ownSession'
import type { OfficeAgent } from './officeTypes'

/**
 * Every word about how a user's own session reaches the office, in ONE place.
 *
 * When a message is READ doesn't follow from the connection type: an idle Claude Code
 * session can be woken over plain http and over `mcp-operate` alike, if the office and
 * the session support it. So that is only ever said from the office's own answer for
 * the character (`reach`); an office that doesn't say gets the cautious wording. What
 * mcp-operate adds is named for what it is.
 */
export function reachCopy(a: Pick<OfficeAgent, 'name' | 'reach'>): string {
  switch (a.reach) {
    case 'loop': return `${a.name} takes office messages as they arrive.`
    case 'wake': return `${a.name}’s session is woken for an office message, with either connection.`
    case 'check': return `${a.name}’s session reads office messages the next time it checks the office.`
    case 'offline': return `${a.name} is offline in the office; messages wait until it connects.`
    default: return 'Either way, don’t count on an office message waking an idle session.'
  }
}

/** Under the message box: the text becomes an office task. When is it read? */
export function taskHelp(a: Pick<OfficeAgent, 'name' | 'reach'>, place?: string): string {
  const read = a.reach === 'loop' ? `${a.name} takes it from its office tasks.`
    : a.reach === 'wake' ? `${a.name}’s session is woken to read it.`
      : a.reach === 'offline' ? `it waits until ${a.name} connects to the office.`
        : `it is read the next time ${a.name} checks its office tasks while working.`
  return `Not typed into the conversation: ${read}${place ? ` To talk to it now, type in ${place}.` : ''}`
}

export const CONNECTION_COPY = {
  label: 'Office connection',
  http: 'Plain http',
  operate: 'AutoDev CLI (autodev mcp-operate)',
  polling: 'AutoDev CLI, without a live connection (autodev mcp-operate --no-socket)',
  benefit: (name: string): string =>
    `Over the AutoDev CLI, ${name} shows online for as long as the session is connected, and the office’s file browser, git and remote desktop can reach this folder if you turn them on. It needs the AutoDev CLI on this computer.`,
  noLive: 'Switching to the AutoDev CLI isn’t offered yet: the installed version would also start a second, hidden Claude in this folder for office tasks, with permissions bypassed. It needs a newer AutoDev CLI.',
  worker: 'This connection also starts a second, hidden Claude in this folder for office tasks, with permissions bypassed.',
  workerOff: 'Turn the hidden Claude off',
  workerOwn: 'Add --no-worker to its args to turn that off (needs a newer AutoDev CLI than 1.9.1).',
  offer: (name: string): string => `${name}’s session reaches the office over plain http.`,
  toOperate: 'Switch to the AutoDev CLI…',
  toHttp: 'Switch back to plain http…',
  keepHttp: 'Keep http',
  renewKey: 'Store the new key',
  keyStale: 'The character’s office key was renewed, so this connection can’t sign in.',
  ownKey: 'This entry holds the character’s key itself. AutoDev leaves it as you wrote it.',
  confirmOperate: {
    title: 'Connect over the AutoDev CLI?',
    detail: (server: string): string =>
      `AutoDev replaces the one entry “${server}” in this folder’s .mcp.json with “autodev mcp-operate”. It doesn’t start a Claude of its own. The office key moves to .autodev/settings.json, which git ignores. Everything else in the file stays as it is, and you can switch back.`
  },
  confirmWorkerOff: {
    title: 'Turn the hidden Claude off?',
    detail: (server: string): string => `AutoDev changes the one entry “${server}” in this folder’s .mcp.json. Office tasks are then left to your own session.`
  },
  confirmHttp: {
    title: 'Switch back to plain http?',
    detail: (server: string): string => `AutoDev puts the http entry “${server}” back in this folder’s .mcp.json, with the character’s office key in it.`
  },
  wakeOff: ' Office messages no longer start work in this session; turn that on again if you want it.',
  manual: (why: string, server: string): string => `${why}, so AutoDev doesn’t edit it. In mcpServers, replace the value of “${server}” with:`,
  done: (to: 'http' | 'operate'): string => (to === 'operate' ? 'Connected over the AutoDev CLI.' : 'Switched back to plain http.')
}

/** A running session keeps its connection until it starts again: how, where it runs. */
export function reloadStep(own: OwnSession | undefined): string {
  if (own?.here) return ' Restart it on its card to use it.'
  if (!own?.running) return ''
  if (own.place?.startsWith('VS Code')) return ` The running session keeps the old connection until it is reloaded: in ${own.place}, run “Developer: Reload Window” and open the conversation again.`
  if (own.place === 'a terminal') return ' The running session keeps the old connection until it is started again: exit it in its terminal, then continue the conversation there.'
  return ' The running session keeps the old connection until you start it again.'
}
