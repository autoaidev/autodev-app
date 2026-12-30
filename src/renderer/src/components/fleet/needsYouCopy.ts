/**
 * Copy for the Fleet "Needs you" card.
 *
 * The card lists agents on this computer. The status bar counts every office.
 * Naming the computer on the card keeps the two numbers from looking like a
 * contradiction. Classic already uses the same local count in its status pill
 * and on this card, so it keeps the shorter line.
 */
export function needsYouCardTitle(count: number, onThisComputer: boolean): string {
  if (onThisComputer) {
    return count > 0 ? `Needs you · ${count} on this computer` : 'Nothing on this computer needs you'
  }
  return count > 0 ? `Needs you · ${count}` : 'Nothing needs you right now'
}
