/**
 * Which Fleet columns fit. Pure (test/fleetColumns.test.mts).
 *
 * The fixed columns add up to about 890px, before CURRENT TASK gets any width. In a narrower pane (the 900px
 * minimum window, or Modern, where the sidebar takes 250px of it) the row ran off
 * the right edge and took its actions with it: "Sign in", Start, Stop. So the
 * least needed columns go first, and the actions always stay on screen:
 *   MODEL (also in the agent's Setup) → ELAPSED → OFFICE.
 * `width` is the table's own width; 0 means "not measured yet" and hides nothing.
 */
export interface FleetColumns {
  check: boolean
  office: boolean
  model: boolean
  elapsed: boolean
}

export const FLEET_MODEL_MIN = 1040
export const FLEET_ELAPSED_MIN = 920
export const FLEET_OFFICE_MIN = 820

export function fleetColumns(o: { width: number; advanced: boolean; anyRunning: boolean }): FleetColumns {
  const w = o.width > 0 ? o.width : Infinity
  return {
    // The bulk-select checkbox, MODEL and ELAPSED are expert columns (Advanced only);
    // ELAPSED also needs somebody running, or it is a column of dashes.
    check: o.advanced,
    office: w >= FLEET_OFFICE_MIN,
    model: o.advanced && w >= FLEET_MODEL_MIN,
    elapsed: o.advanced && o.anyRunning && w >= FLEET_ELAPSED_MIN
  }
}
