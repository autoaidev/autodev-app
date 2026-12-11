/**
 * Visibility helpers for kept-alive views. Inactive views stay mounted; most are
 * display:none, but the Office layer is skipped with content-visibility:hidden +
 * visibility:hidden (keeps its layout cached). offsetParent is still non-null
 * there, so "am I on screen?" checks must use checkVisibility.
 */

/** Fired on window whenever App shows/hides a view layer. */
export const LAYER_CHANGE_EVENT = 'autodev:layerchange'

/** True when `el` is rendered and visible: not under display:none,
 *  content-visibility:hidden or visibility:hidden. */
export function isShown(el: Element): boolean {
  const cv = (el as Element & { checkVisibility?: (o?: Record<string, boolean>) => boolean }).checkVisibility
  if (typeof cv === 'function') return cv.call(el, { visibilityProperty: true })
  return (el as HTMLElement).offsetParent !== null
}
