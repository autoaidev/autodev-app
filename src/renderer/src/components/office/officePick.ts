import { sortOffices, type OfficeGroup } from './officeTypes'

/**
 * Which office the Office tab shows. PURE; returns the slug ('' = none).
 *
 *   0. A slug the user just asked to open (`requested`) wins, even before that
 *      office is in the list — a launch must not fall through to the previous one.
 *   1. A selection that still exists stays, however the list is re-sorted.
 *   2. Else the office the user last selected, wherever it runs.
 *   3. Else the most recently active office ON THIS MACHINE (the rail's "On this
 *      machine" group), whatever the rail's sort. Never one that runs elsewhere.
 *   4. Else none.
 *
 * Nothing is picked until the office list and the remembered choice are there (`ready`),
 * and step 3 also waits for the first scan of this machine (`localReady`): with a
 * half-known machine the wrong office would win and then stick.
 */
export function pickOffice(o: {
  current: string
  remembered: string
  offices: readonly OfficeGroup[]
  local: readonly OfficeGroup[]
  ready: boolean
  localReady: boolean
  /** Slug the user just asked to open. Kept until the caller drops it. */
  requested?: string
}): string {
  if (o.requested) return o.requested
  if (!o.ready) return o.current
  const has = (slug: string): boolean => !!slug && o.offices.some((g) => g.slug === slug)
  if (has(o.current)) return o.current
  if (has(o.remembered)) return o.remembered
  if (!o.localReady) return ''
  return sortOffices(o.local, 'recent')[0]?.slug ?? ''
}
