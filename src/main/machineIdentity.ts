// Which computer + OS account this app runs on, to recognise offices that live on
// THIS computer under ANOTHER OS account even while they are offline (other homes
// are mode 750, so their ~/.autodev-app/offices folders can't be seen).
//
// autodev-cli (src/machineIdentity.ts, >= 1.10.2) reports the same fingerprint on
// agent_online; the office returns it per agent as `host` (owner/members only).
// PARITY: the hash below MUST stay byte-identical to the CLI's — both repos pin
// the shared vector in their tests:
//   sha256("autodev-machine-fp:v1:" + lowercase(trim(rawId))) → first 32 hex chars
// Never the raw machine id / hostname. Raw id: Linux /etc/machine-id (fallback
// /var/lib/dbus/machine-id), Windows MachineGuid, macOS IOPlatformUUID.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { execFileSync } from 'node:child_process'

export const MACHINE_FP_SALT = 'autodev-machine-fp:v1:'

/** Pure: salted hash of a raw machine id. Empty/blank id → undefined. */
export function fingerprintFromRawId(rawId: string | null | undefined): string | undefined {
  const id = String(rawId ?? '').trim().toLowerCase()
  if (!id) return undefined
  return createHash('sha256').update(MACHINE_FP_SALT + id).digest('hex').slice(0, 32)
}

function readRawMachineId(): string | undefined {
  try {
    if (process.platform === 'linux') {
      for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try { const v = readFileSync(p, 'utf8').trim(); if (v) return v } catch { /* next */ }
      }
      return undefined
    }
    if (process.platform === 'win32') {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      return /MachineGuid\s+REG_\w+\s+(\S+)/i.exec(out)?.[1]
    }
    if (process.platform === 'darwin') {
      const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'],
        { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] })
      return /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out)?.[1]
    }
  } catch { /* unavailable */ }
  return undefined
}

export interface MachineSelf { machineFp?: string; osUser?: string }

let cached: MachineSelf | null = null
/** This computer's fingerprint + the OS user this app runs as (cached). */
export function machineSelf(): MachineSelf {
  if (cached) return cached
  let osUser: string | undefined
  try { osUser = userInfo().username || undefined } catch { /* no passwd entry */ }
  osUser = osUser || process.env.USER || process.env.USERNAME || undefined
  cached = { machineFp: fingerprintFromRawId(readRawMachineId()), osUser }
  return cached
}

/** Where an office character last ran, relative to THIS app — only set when it is
 *  this computer. `sameUser` false = another OS account here (named by `user`). */
export interface MachineHere { user: string; sameUser: boolean }

/** Pure: compare an agent's reported `host` (office agent list) with this machine.
 *  Undefined when nothing was reported (old CLIs), no local fingerprint, or another
 *  computer. Usernames compare case-insensitively on Windows/macOS only. */
export function machineHereOf(host: unknown, self: MachineSelf, platform: string = process.platform): MachineHere | undefined {
  if (!host || typeof host !== 'object' || !self.machineFp) return undefined
  const h = host as { machineFp?: unknown; osUser?: unknown }
  if (typeof h.machineFp !== 'string' || h.machineFp.toLowerCase() !== self.machineFp) return undefined
  const user = typeof h.osUser === 'string' ? h.osUser.trim() : ''
  if (!user) return undefined
  const me = self.osUser ?? ''
  const sameUser = platform === 'linux' ? user === me : user.toLowerCase() === me.toLowerCase()
  return { user, sameUser }
}
