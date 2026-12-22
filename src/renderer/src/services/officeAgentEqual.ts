/**
 * Per-character equality + identity reuse for the office roster poll (pure, so it is
 * unit-tested without the officeService runtime).
 */
import type { OfficeAgent } from '../components/office/officeTypes'
import type { ProviderWait } from '../../../shared/providerOutage'

// Local copy of shared/providerOutage sameWait: node tests import this file directly,
// so it takes no extension-less value import. seenAt (heartbeat time) is ignored.
function sameWait(a?: ProviderWait | null, b?: ProviderWait | null): boolean {
  if (!a || !b) return !a === !b
  return a.family === b.family && a.label === b.label && a.since === b.since && a.provider === b.provider &&
    a.nextTryAt === b.nextTryAt && a.attempt === b.attempt && a.message === b.message
}

/** Shallow field-equality for one character (avoid re-render on identical polls).
 *  Must cover EVERY OfficeAgent field: reuseUnchanged keeps the old object when this
 *  says equal, so a field missing here could never update on screen. */
export function agentEqual(a: OfficeAgent, b: OfficeAgent): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.slug === b.slug &&
    a.status === b.status &&
    a.online === b.online &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.office === b.office &&
    a.officeSlug === b.officeSlug &&
    a.avatarUrl === b.avatarUrl &&
    a.color === b.color &&
    a.emoji === b.emoji &&
    a.avatarIndex === b.avatarIndex &&
    !!a.isLeader === !!b.isLeader &&
    (a.role ?? '') === (b.role ?? '') &&
    a.reach === b.reach &&
    JSON.stringify(a.wake ?? null) === JSON.stringify(b.wake ?? null) &&
    JSON.stringify(a.ownSession ?? null) === JSON.stringify(b.ownSession ?? null) &&
    JSON.stringify(a.machineHere ?? null) === JSON.stringify(b.machineHere ?? null) &&
    a.hostPlace === b.hostPlace &&
    JSON.stringify(a.signIn ?? null) === JSON.stringify(b.signIn ?? null) &&
    sameWait(a.providerWait, b.providerWait)
  )
}
/** Keep each unchanged character's PREVIOUS object, so a poll where one character
 *  changed hands the memoised CharacterCards the same `agent` reference for all
 *  the others and only the changed card re-renders. */
export function reuseUnchanged(next: OfficeAgent[], prev: readonly OfficeAgent[]): OfficeAgent[] {
  if (!prev.length) return next
  const byKey = new Map<string, OfficeAgent>()
  for (const a of prev) byKey.set(`${a.officeSlug}\0${a.id}`, a)
  return next.map((a) => {
    const p = byKey.get(`${a.officeSlug}\0${a.id}`)
    return p && agentEqual(p, a) ? p : a
  })
}
