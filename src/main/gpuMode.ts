/**
 * Software-compositing detection — pure (no electron import) so it is unit-testable.
 *
 * On boxes without usable GL (headless Xvnc tenants, Xvfb, some VMs / RDP sessions)
 * Chromium composites in SOFTWARE: `app.getGPUFeatureStatus().gpu_compositing` is
 * `disabled_software` / `unavailable_software` / `disabled_off` / … . There, every
 * running CSS animation forces a full raster + composite every frame on the CPU —
 * measured: one smooth 1.4 s status-dot pulse ≈ +5.5 % CPU, a steps() variant still
 * ≈ +2.6 % (Blink ticks every frame regardless of the step), no animation ≈ 0 %.
 * main passes the verdict to the renderer as the `gpu-soft` class on <html>, and the
 * stylesheet replaces the infinite status motions with static (still distinct) dots.
 */

export type GpuFeatureStatus = Record<string, string> | null | undefined

/**
 * True when Chromium composites in software. Only an explicit `enabled*` value counts
 * as hardware (`enabled`, `enabled_on`, `enabled_force`, `enabled_readback`);
 * anything else that is present (`disabled_software`, `unavailable_software`,
 * `disabled_off`, `unavailable_off`, `software_only`…) is software. A MISSING status
 * means "unknown" → false, so a platform that never reports keeps today's motion.
 *
 * `override` (AUTODEV_GPU_SOFT) forces the verdict: '1'/'true'/'on' → soft,
 * '0'/'false'/'off' → hard; anything else is ignored.
 */
export function isSoftwareCompositing(status: GpuFeatureStatus, override?: string | null): boolean {
  const o = (override ?? '').trim().toLowerCase()
  if (o === '1' || o === 'true' || o === 'on' || o === 'yes') return true
  if (o === '0' || o === 'false' || o === 'off' || o === 'no') return false
  const v = status && typeof status === 'object' ? status['gpu_compositing'] : undefined
  if (typeof v !== 'string' || !v) return false
  return !v.startsWith('enabled')
}

/** The renderer launch flag (webPreferences.additionalArguments) the preload reads. */
export const GPU_SOFT_ARG = '--autodev-gpu-soft'
