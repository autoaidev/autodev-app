/**
 * Pure shell rules for the Modern skin (unit-tested in test/skins.test.mts).
 */

/**
 * Which keep-alive view layers must be mounted. `visited` is what the user has
 * opened so far (it never shrinks). The Modern sidebar sends its actions to the
 * Agents view from every screen, so in Modern that layer is always mounted — even
 * before the first visit, e.g. right after switching skin in Settings.
 *
 * Returns `visited` itself when nothing has to be added, so a caller can keep the
 * result in state without a render loop.
 */
export function layersFor<T extends string>(visited: Set<T>, modern: boolean, agents = 'agents' as T): Set<T> {
  if (!modern || visited.has(agents)) return visited
  return new Set(visited).add(agents)
}
