import type { OfficeAgent } from './officeTypes'
import { DELIVERY_COPY } from '../../../../shared/deliveryCopy'

export { DELIVERY_COPY }

/** The local half (main sessionWake.ts WakeLocal). */
export type SessionWakeSwitch = NonNullable<Awaited<ReturnType<typeof window.api.sessionWake>>>

/**
 * Every word about the user's switch "office messages may start work in this session", and
 * what state it is really in. The switch is local (main sessionWake.ts); the office tells
 * whether the session listens, was stopped, or may not listen (agent.wake). Neither alone
 * is the truth: a change counts only once the session reconnects.
 */
export type WakeAgent = Pick<OfficeAgent, 'name' | 'wake' | 'ownSession' | 'provider'>

export const WAKE_COPY = {
  label: 'Office messages in this session',
  toggle: DELIVERY_COPY.auto,
  what: (name: string): string => `When this is on, a message to ${name} in the office starts a turn in your session, without asking you first. It works with that session’s permissions and counts towards your Claude usage limit.`,
  who: 'Who can send: you, people invited to this office as members, its other agents, and its schedules, workflows and webhooks. Messages from agents start work at most six times an hour.',
  bypass: 'This session bypasses permissions: whatever a message asks for can run on this computer with nobody approving it.',
  mayBypass: 'AutoDev can’t tell whether this session asks before it acts. If it bypasses permissions, whatever a message asks for can run on this computer with nobody approving it.',
  repo: 'Claude keeps this for the whole repository: every Claude session opened in it on this computer, its worktrees included, then works as this character.',
  confirm: (name: string): string => `Let office messages start work in ${name}’s session?`,
  moves: 'It is for this folder only: connecting the character to another folder asks again.',
  /** Characters connected before this was the default. */
  undecided: (names: string[]): string => names.length === 1
    ? `${names[0]} runs in your own session, and messages from the office wait until that session checks for them.`
    : `${names.join(', ')} run in your own sessions, and messages from the office wait until those sessions check for them.`,
  allow: (n: number): string => `Let office messages start work in ${n === 1 ? 'this session' : 'these sessions'}`,
  allowed: (servers: string[]): string => `Office messages may start work there now. To make it count, type /mcp in each session, pick ${[...new Set(servers.filter(Boolean))].map((s) => `“${s}”`).join(' or ') || 'the office server'} and choose Reconnect, or start a new session.`,
  again: 'Turn on again'
}

/** May it be turned ON: only where the office knows the switch, and for Claude (no other
 *  client can be woken). When it is on here it is always shown, so it can be turned off. */
export const wakeOffered = (a: Pick<OfficeAgent, 'wake' | 'provider'> | null): boolean => !!a?.wake && /^(claude|$)/i.test(a.provider ?? '')

/** The full story, for the question before it is turned on. */
export function confirmText(a: WakeAgent, s: SessionWakeSwitch): string {
  return [s.bypasses === 'unknown' ? WAKE_COPY.mayBypass : s.bypasses && WAKE_COPY.bypass, WAKE_COPY.what(a.name), WAKE_COPY.who, s.via === 'http' && s.repo && WAKE_COPY.repo, reconnect(a, s)].filter(Boolean).join('\n\n')
}

export function reconnect(a: WakeAgent, s: SessionWakeSwitch): string {
  return a.ownSession && !a.ownSession.running && !a.ownSession.here
    ? 'It counts from the next session you start there.'
    : `To make it count, type /mcp in the session, pick “${s.server}” and choose Reconnect, or start a new session.`
}

const clock = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

export interface WakeStatus {
  tone: 'ok' | 'wait' | 'off' | 'bad'
  text: string
  /** Turning it on anew is what helps. */
  again?: boolean
}

/**
 * @param resumed the `since` the user turned on after the session had been stopped: the
 *                office still says "stopped" until the session reconnects with it
 */
export function wakeStatus(a: WakeAgent, s: SessionWakeSwitch, resumed?: string, now = Date.now()): WakeStatus {
  if (s.broken) return { tone: 'bad', text: `AutoDev can’t tell whether this is on: ${s.broken}` }
  const w = a.wake
  if (!w) return s.since ? { tone: 'wait', text: 'On here. The office can’t say right now whether a session listens.' } : { tone: 'off', text: 'Off.' }
  // Any computer's session counts for the office; only whether one runs HERE is known.
  const runs = !!a.ownSession && (a.ownSession.running || !!a.ownSession.here)
  if (w.state === 'blocked') return { tone: 'bad', text: `The owner of this office doesn’t allow it for ${a.name}${s.since ? ', so it has no effect' : ''}.` }
  if (!s.since) {
    if (!w.listening && w.state !== 'on') return { tone: 'off', text: 'Off. Messages wait until the session checks the office.' }
    if (!runs) return { tone: 'wait', text: 'Off here. The office still hears from a session, but AutoDev sees none running on this computer.' }
    return { tone: 'wait', text: s.via === 'http'
      ? `Off from the next connection on. Until then the running session can still be started by messages: type /mcp in it, pick “${s.server}” and choose Reconnect.`
      : 'Turned off; that counts within about 10 seconds. If the office goes on listening, a session on another computer does.' }
  }
  if (s.stale) return { tone: 'bad', again: true, text: `${a.name}’s office key was changed since, so its session can’t sign in with what Claude has stored.` }
  if (s.blocked === 'shared-file') return { tone: 'bad', text: `On, through this folder’s .mcp.json, which others may be able to change. Remove the ${'X-Autodev-Wake'} header of “${s.server}” there, reconnect, and use this switch instead.` }
  if (w.state === 'stopped' && resumed !== s.since) return { tone: 'bad', again: true, text: 'Stopped in the session. Messages wait until you turn it on again and reconnect.' }
  if (w.listening) {
    const held = w.heldUntil && Date.parse(w.heldUntil) > now ? ` Messages from agents are held until ${clock(w.heldUntil)}; people’s still come through.` : ''
    return runs
      ? { tone: 'ok', text: `${a.name} is listening: a message starts a turn within seconds. With sessions on several computers, the office doesn’t say in which one.${held}` }
      : { tone: 'wait', text: `A session of ${a.name} is listening, but AutoDev sees none running on this computer.${held} ${reconnect(a, s)}` }
  }
  if (w.state === 'on') return { tone: 'wait', text: 'On, but no session is listening right now. A connected one starts listening with its next turn.' }
  return { tone: 'wait', text: `Waiting for the session to reconnect. ${reconnect(a, s)}` }
}

/** Why there is no switch to use, or null. */
export function wakeUnavailable(s: SessionWakeSwitch): string | null {
  switch (s.blocked) {
    case 'old-cli': return 'The installed AutoDev CLI can’t do this yet. It needs a newer one.'
    case 'subfolder': return 'This folder is part of a bigger repository, and Claude would keep the setting for all of it. Connect over the AutoDev CLI instead to use it for this folder only.'
    case 'project-unknown': return 'AutoDev can’t tell which project Claude counts this folder to, so it can’t set this here.'
    case 'name-taken': return `Claude already has another server called “${s.server}” for this folder in its private settings.`
    default: return null
  }
}
