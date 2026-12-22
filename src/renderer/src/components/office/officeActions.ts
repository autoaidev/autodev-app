/**
 * Which office-level actions one office offers right now — the ONE rule behind
 * the rail's OfficeCard buttons (Classic) and the sidebar's office menu (Modern),
 * so the two can never disagree. Pure; unit-tested in test/officeNav.test.mts.
 *
 *   stop      — "Stop all": it runs here and this app manages it.
 *   spawn     — "Connect all" / "Connect N more": something here is left to start.
 *               The SAME words as the office header and the per-character
 *               "Connect" button — one action, one name (see connectLabel).
 *   runAnyway — another account's office, fully offline: the asked-first override.
 *   openMap   — open the office in the browser.
 *
 * An office that is online but not managed from this app (liveElsewhere), or that
 * belongs to another OS account, is watch-only here: no stop, no spawn.
 */
import { connectLabel } from './spawnCount'

export interface OfficeActionInput {
  /** Online characters, or loops this app just started. */
  running: boolean
  /** Live characters, none managed from this app. */
  liveElsewhere: boolean
  /** Owning OS account when it is not the current one. */
  otherAccount?: string
  /** Characters a spawn click would start now. */
  toStart: number
  online: number
  /** Characters this computer can start at all (no cloud ones). */
  localTotal: number
  /** Every character in the office (what the header counts against). Defaults to localTotal. */
  total?: number
  advanced: boolean
  /** The caller can run another account's office here. */
  canRunAnyway: boolean
}

export interface OfficeActions {
  stop: boolean
  spawn: boolean
  /** The start button's words: "Connect all" / "Connect N more" / "Connect N". */
  connectLabel: string
  runAnyway: boolean
  openMap: boolean
}

export function officeActions(i: OfficeActionInput): OfficeActions {
  const watchOnly = (i.liveElsewhere && !i.otherAccount) || !!i.otherAccount
  return {
    stop: i.running && !watchOnly,
    spawn: i.toStart > 0 && !watchOnly,
    connectLabel: connectLabel(i.toStart, i.total ?? i.localTotal, i.online),
    runAnyway: !!i.otherAccount && i.canRunAnyway && i.toStart > 0 && i.online === 0,
    openMap: i.advanced || !!i.otherAccount
  }
}
