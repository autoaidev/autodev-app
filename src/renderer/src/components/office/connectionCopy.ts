import type { OwnSession } from './ownSession'

/**
 * Every word about the two ways a user's own session can reach the office (plain http ↔
 * `autodev mcp-operate`), in ONE place: what the live connection can do is still being
 * worked on (autodev-cli session wake), and only this file should have to change then.
 * It must not promise to wake an idle session.
 */
export const CONNECTION_COPY = {
  label: 'Office connection',
  http: 'Plain http',
  operate: 'Live connection (autodev mcp-operate)',
  benefit: (name: string): string =>
    `With a live connection ${name} shows online for as long as the session is open, and messages arrive immediately while it is waiting for office events. It doesn’t wake an idle session.`,
  offer: (name: string): string => `${name}’s session reaches the office over plain http.`,
  toOperate: 'Switch to a live connection…',
  toHttp: 'Switch back to plain http…',
  keepHttp: 'Keep http',
  renewKey: 'Store the new key',
  keyStale: 'The character’s office key was renewed, so this connection can’t sign in.',
  ownKey: 'This entry holds the character’s key itself. AutoDev leaves it as you wrote it.',
  confirmOperate: {
    title: 'Switch to a live connection?',
    detail: (server: string): string =>
      `AutoDev replaces the one entry “${server}” in this folder’s .mcp.json with “autodev mcp-operate”. The office key moves to .autodev/settings.json, which git ignores. Everything else in the file stays as it is, and you can switch back.`
  },
  confirmHttp: {
    title: 'Switch back to plain http?',
    detail: (server: string): string => `AutoDev puts the http entry “${server}” back in this folder’s .mcp.json, with the character’s office key in it.`
  },
  manual: (why: string, server: string): string => `${why}, so AutoDev doesn’t edit it. In mcpServers, replace the value of “${server}” with:`,
  done: (to: 'http' | 'operate'): string => (to === 'operate' ? 'Switched to a live connection.' : 'Switched back to plain http.')
}

/** A running session keeps its connection until it starts again: how, where it runs. */
export function reloadStep(own: OwnSession | undefined): string {
  if (own?.here) return ' Restart it on its card to use it.'
  if (!own?.running) return ''
  if (own.place?.startsWith('VS Code')) return ` The running session keeps the old connection until it is reloaded: in ${own.place}, run “Developer: Reload Window” and open the conversation again.`
  if (own.place === 'a terminal') return ' The running session keeps the old connection until it is started again: exit it in its terminal, then continue the conversation there.'
  return ' The running session keeps the old connection until you start it again.'
}
