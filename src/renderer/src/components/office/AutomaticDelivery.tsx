import React, { useEffect, useState } from 'react'
import { DELIVERY_COPY } from '../../../../shared/deliveryCopy'
import { WAKE_COPY } from './wakeCopy'

/**
 * One line and one button on a character's row, only when this folder still has
 * the plain-http office entry AutoDev added. The click replaces that entry with
 * the operator bridge. Someone else's entry never reaches this button.
 */
export function AutomaticDelivery({ officeSlug, agentId, attached }: { officeSlug: string; agentId: string; attached: boolean }): React.JSX.Element | null {
  const [server, setServer] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [err, setErr] = useState('')
  const [manual, setManual] = useState<{ file: string; server: string; entry: string; why: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!attached) { setServer(null); setManual(null); return }
    const ask = window.api?.characterFolderHttpOurs
    if (!ask) return
    let live = true
    void ask(officeSlug, agentId).then(
      (r) => { if (live) setServer(r?.server ?? null) },
      () => { if (live) setServer(null) }
    )
    return () => { live = false }
  }, [officeSlug, agentId, attached])

  if (!attached || (!server && !note && !err && !manual)) return null
  return (
    <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2, maxWidth: 280 }}>
      {server && <span style={{ fontSize: 'var(--fs-micro)', color: 'var(--tx-4)' }}>{DELIVERY_COPY.checks}.</span>}
      {server && (
        <button
          type="button"
          disabled={busy}
          onClick={(e) => {
            e.stopPropagation()
            const go = window.api?.characterFolderSwitchAutomatic
            if (!go) return
            setBusy(true)
            setErr('')
            // The switch turns wake on in the user's own session unless they said no
            // before: ask first, with the bypass warning, like every other way to turn
            // it on (WakeUndecidedLine). A loop or a stored no changes nothing there.
            const ask = async (): Promise<boolean> => {
              const f = await window.api.characterFolderGet(officeSlug, '', agentId)
              if (f?.mode !== 'session' || !f.path) return true
              const chk = await window.api.characterFolderCheck(f.path, officeSlug, agentId)
              if (chk.ok && chk.wakeRefused) return true
              const b = chk.ok ? chk.bypasses : 'unknown'
              const risk = b === true ? WAKE_COPY.bypass : b === false ? '' : WAKE_COPY.mayBypass
              return !!(await window.api.confirmDialog(`${DELIVERY_COPY.button}?`, [risk, WAKE_COPY.what('this character'), WAKE_COPY.who, DELIVERY_COPY.reconnectGeneric].filter(Boolean).join('\n\n'), true))
            }
            void ask().then((yes) => {
              if (!yes) { setBusy(false); return null }
              return go(officeSlug, agentId)
            }).then((r) => {
              if (r === null) return
              setBusy(false)
              if (r && 'error' in r && r.error) { setErr(r.error); return }
              if (r && 'manual' in r && r.manual) {
                setServer(null)
                setManual(r.manual)
                setNote('AutoDev didn’t change the file. Put this server in it by hand. The key is already in .autodev/settings.json.')
                return
              }
              setServer(null)
              setManual(null)
              setNote(r && 'message' in r && r.message ? r.message : DELIVERY_COPY.reconnectGeneric)
            }, (e2) => {
              setBusy(false)
              setErr(e2 instanceof Error ? e2.message : String(e2))
            })
          }}
        >
          {busy ? 'Switching…' : DELIVERY_COPY.button}
        </button>
      )}
      {note && <span style={{ fontSize: 'var(--fs-micro)', color: 'var(--tx-3)' }}>{note}</span>}
      {manual && (
        <pre style={{ margin: 0, maxWidth: 280, overflow: 'auto', userSelect: 'text', whiteSpace: 'pre-wrap', fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-tiny)' }}>{manual.entry}</pre>
      )}
      {err && <span role="alert" style={{ fontSize: 'var(--fs-micro)', color: 'var(--st-error)' }}>{err}</span>}
    </span>
  )
}
