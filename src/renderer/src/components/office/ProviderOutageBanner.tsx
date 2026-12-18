/**
 * ProviderOutageBanner — one line per down provider across the selected office:
 * "⚠ Grok is unavailable since 16:37 — 4 agents are waiting and will continue
 * automatically". Informational (role=status), no action: the loops keep their
 * tasks and resume by themselves; it disappears on recovery.
 */
import React from 'react'
import { outageBannerText, type ProviderOutage } from '../../../../shared/providerOutage'

export function ProviderOutageBanner({ outages }: { outages: readonly ProviderOutage[] }): React.JSX.Element | null {
  if (!outages.length) return null
  return (
    <div role="status" data-testid="provider-outage-banner" style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: '8px var(--pad-x)', background: 'var(--st-needsyou-wash)', borderBottom: '1px solid var(--st-needsyou-bd)' }}>
      {outages.map((o) => (
        <div key={o.family} style={{ fontSize: 'var(--fs-meta)', fontWeight: 600, color: 'var(--st-needsyou)' }}>
          {outageBannerText(o)}
        </div>
      ))}
    </div>
  )
}
