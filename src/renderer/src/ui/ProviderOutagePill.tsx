/**
 * ProviderOutagePill — "⚠ Grok down · 4 waiting" in the top bar while a provider
 * outage holds agents (local loops' hooks + the office's report). One pill per down
 * provider; absent otherwise. Calm amber, not the needs-you shout: nothing to do,
 * the agents continue on their own. Click → the Office view (its banner explains).
 */
import React from 'react'
import { outagePillText, clockHHMM } from '../../../shared/providerOutage'
import { useFleetOutages } from '@renderer/services/providerOutageView'
import { useAppActions } from '@renderer/services/appActions'

export function ProviderOutagePill(): React.JSX.Element | null {
  const outages = useFleetOutages()
  const { navigate } = useAppActions()
  if (!outages.length) return null
  return (
    <>
      {outages.map((o) => {
        const at = clockHHMM(o.since)
        return (
          <button
            key={o.family}
            type="button"
            className="ad-outage-pill"
            data-testid="provider-outage-pill"
            onClick={() => navigate('office')}
            title={`${o.label} is unavailable${at ? ` since ${at}` : ''}. ${o.waiting === 1 ? '1 agent is' : `${o.waiting} agents are`} waiting and will continue automatically — open Office`}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              height: 26,
              padding: '0 10px',
              boxSizing: 'border-box',
              borderRadius: 'var(--r-button)',
              background: 'var(--st-needsyou-wash)',
              border: '1px solid var(--st-needsyou-bd)',
              color: 'var(--st-needsyou)',
              fontFamily: 'var(--font-sans)',
              fontSize: 'var(--fs-desc)',
              fontWeight: 600,
              whiteSpace: 'nowrap',
              flex: 'none',
              cursor: 'pointer'
            }}
          >
            {outagePillText(o)}
          </button>
        )
      })}
    </>
  )
}
