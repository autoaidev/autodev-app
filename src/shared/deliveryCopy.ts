/** Plain words for the two ways a connected session hears office messages. */
export const DELIVERY_COPY = {
  auto: 'Messages start a turn automatically',
  checks: 'Only when the session checks',
  button: 'Switch to automatic delivery',
  reconnect: (server: string): string => `To make it count, type /mcp in the session, pick “${server}” and choose Reconnect, or start a new session.`,
  reconnectGeneric: 'To make it count, type /mcp in the session, pick the office server and choose Reconnect, or start a new session.',
  keptOff: 'You turned this off before, so messages still wait until the session checks.'
}
