import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Icon } from '@renderer/ui'
import type { OfficeAgent } from './officeTypes'
import { CONNECTION_COPY as C, reachCopy, reloadStep } from './connectionCopy'
import { WAKE_COPY as W, wakeOffered } from './wakeCopy'

/**
 * How a character's own `.mcp.json` entry reaches the office, and switching it. Nothing
 * changes until the user picks a switch AND confirms it (main: officeConnectionSwitch.ts).
 *
 *   ConnectionSection — in the character's settings: the type in use, either direction.
 *   ConnectionOffer   — next to its session: offered once for a plain http entry, and
 *                       "Keep http" is remembered.
 */
type State = Awaited<ReturnType<typeof window.api.officeConnection>>
type Manual = { file: string; server: string; entry: string; why: string }

/** Switched in one place (settings / next to the session) → the other shows it too. */
export const SWITCHED = 'autodev:office-connection'

function useConnection(agent: OfficeAgent | null, enabled: boolean) {
  const [state, setState] = useState<State | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [manual, setManual] = useState<Manual | null>(null)
  const inFlight = useRef(false)
  const office = agent?.officeSlug ?? ''
  const id = agent?.id ?? ''
  useEffect(() => {
    setState(null); setNote(null); setManual(null)
    if (!enabled || !id) return
    let live = true
    const load = (): void => void window.api.officeConnection(office, id).then((s) => { if (live) setState(s) }, () => { /* no control then */ })
    const onSwitched = (e: Event): void => { if (!inFlight.current && (e as CustomEvent<string>).detail === `${office}/${id}`) { setNote(null); setManual(null); load() } }
    load()
    window.addEventListener(SWITCHED, onSwitched)
    return () => { live = false; window.removeEventListener(SWITCHED, onSwitched) }
  }, [office, id, enabled])
  const own = agent?.ownSession
  const change = useCallback(async (to: 'http' | 'operate', server: string, ask = true): Promise<void> => {
    if (inFlight.current) return
    inFlight.current = true
    setNote(null); setManual(null)
    try {
      const c = to === 'http' ? C.confirmHttp : state && 'worker' in state && state.worker ? C.confirmWorkerOff : C.confirmOperate
      // Connecting a session turns wake on unless the user says no here or said so before.
      let wake: boolean | undefined
      if (ask && agent && own?.setUp && wakeOffered(agent) && agent.wake?.state !== 'blocked') {
        const now = await window.api.sessionWake(office, id).catch(() => null)
        const never = (await window.api.sessionWakeUndecided(office, [id]).catch(() => [] as string[])).length > 0
        const ticked = await window.api.confirmTickDialog(c.title, [c.detail(server), W.what(agent.name), now?.bypasses === true ? W.bypass : now?.bypasses === 'unknown' ? W.mayBypass : ''].filter(Boolean).join('\n\n'), W.toggle, !!now?.since || never)
        if (ticked === null) return
        wake = ticked
      } else if (ask && !(await window.api.confirmDialog(c.title, c.detail(server)))) return
      setBusy(true)
      const r = await window.api.officeConnectionSwitch(office, id, to, wake)
      if ('ok' in r) { setState(r.state); setNote({ ok: true, text: C.done(to) + reloadStep(own) + (r.wakeNote ? ` ${r.wakeNote}` : r.wakeOff ? C.wakeOff : '') }); window.dispatchEvent(new CustomEvent(SWITCHED, { detail: `${office}/${id}` })) }
      else if ('manual' in r) setManual(r.manual)
      else setNote({ ok: false, text: r.hint ? `${r.error} ${r.hint}` : r.error })
    } catch (e) {
      setNote({ ok: false, text: String((e as Error)?.message ?? e) })
    } finally { inFlight.current = false; setBusy(false) }
  }, [office, id, agent, own, state])
  return { state, busy, note, manual, change }
}

function Outcome({ note, manual }: { note: { ok: boolean; text: string } | null; manual: Manual | null }): React.JSX.Element | null {
  if (manual) return <ManualSteps manual={manual} />
  return note ? <div role="status" style={{ marginTop: 8, fontSize: 'var(--fs-meta)', lineHeight: 1.5, color: note.ok ? 'var(--st-running)' : 'var(--st-error)' }}>{note.text}</div> : null
}

/** git tracks the file: the exact change, to make by hand. Holds no key. */
export function ManualSteps({ manual }: { manual: Manual }): React.JSX.Element {
  return (
    <div role="status" style={{ marginTop: 8, fontSize: 'var(--fs-meta)', lineHeight: 1.5, color: 'var(--tx-2)' }}>
      {C.manual(manual.why.charAt(0).toUpperCase() + manual.why.slice(1), manual.server)}
      <pre style={{ margin: '6px 0', padding: '8px 10px', overflow: 'auto', userSelect: 'text', background: 'var(--bg-input)', border: '1px solid var(--bd-1)', borderRadius: 'var(--r-input)', fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-tiny)' }}>{manual.entry}</pre>
      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-tiny)', color: 'var(--tx-4)', wordBreak: 'break-all' }}>{manual.file}</span>
    </div>
  )
}

/** The settings section's body for a known state (separate so tests can render it). */
export function ConnectionView({ agent, state, busy, onChange }: {
  agent: Pick<OfficeAgent, 'name' | 'reach'>
  state: Exclude<State, { error: string }>
  busy: boolean
  onChange: (to: 'http' | 'operate', ask?: boolean) => void
}): React.JSX.Element {
  const operate = state.kind === 'operate'
  const line = (text: string, error = false): React.JSX.Element => (
    <div style={{ fontSize: 'var(--fs-meta)', color: error ? 'var(--st-error)' : 'var(--tx-5)', lineHeight: 1.5, marginTop: 4 }}>{text}</div>
  )
  // http, or a bridge without the live connection → what the CLI connection adds.
  const canLive = (!operate || !!state.polling) && !state.noLive
  return (
    <>
      <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--tx-2)', lineHeight: 1.45 }}>
        Now: <strong>{!operate ? C.http : state.polling ? C.polling : C.operate}</strong> <span style={{ color: 'var(--tx-5)' }}>· “{state.server}” in .mcp.json</span>
      </div>
      {state.keyStale && line(C.keyStale, true)}
      {state.worker && line(state.ownKey ? `${C.worker} ${C.workerOwn}` : C.worker, true)}
      {state.ownKey ? line(C.ownKey) : !state.keyStale && !state.worker && line(`${state.noLive ? C.noLive : C.benefit(agent.name)} ${reachCopy(agent)}`)}
      {!state.ownKey && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
          {state.worker && <Button variant="primary" size="sm" disabled={busy} onClick={() => onChange('operate')}>{busy ? 'Checking…' : C.workerOff}</Button>}
          {state.keyStale && !state.worker && <Button variant="primary" size="sm" disabled={busy} onClick={() => onChange('operate', false)}>{busy ? 'Checking…' : C.renewKey}</Button>}
          {canLive && <Button variant="secondary" size="sm" disabled={busy} onClick={() => onChange('operate')}>{busy ? 'Checking the new connection…' : C.toOperate}</Button>}
          {operate && <Button variant="secondary" size="sm" disabled={busy} onClick={() => onChange('http')}>{busy ? 'Switching…' : C.toHttp}</Button>}
        </div>
      )}
    </>
  )
}

export function ConnectionSection({ agent, enabled, labelStyle }: { agent: OfficeAgent | null; enabled: boolean; labelStyle: React.CSSProperties }): React.JSX.Element | null {
  const c = useConnection(agent, enabled)
  if (!agent || !c.state || 'error' in c.state || c.state.kind === 'none') return null
  const s = c.state
  return (
    <div style={{ borderTop: '1px solid var(--bd-2)', paddingTop: 14, marginBottom: 18 }}>
      <span style={labelStyle}>{C.label}</span>
      <ConnectionView agent={agent} state={s} busy={c.busy} onChange={(to, ask) => void c.change(to, s.server ?? '', ask)} />
      <Outcome note={c.note} manual={c.manual} />
    </div>
  )
}

const KEEP = 'autodev.connection.keepHttp'
const kept = (): string[] => { try { const v = JSON.parse(localStorage.getItem(KEEP) ?? '[]') as unknown; return Array.isArray(v) ? v.map(String) : [] } catch { return [] } }

export function ConnectionOffer({ agent }: { agent: OfficeAgent }): React.JSX.Element | null {
  const key = `${agent.officeSlug}/${agent.id}`
  const [hidden, setHidden] = useState(() => kept().includes(key))
  const c = useConnection(agent, !hidden && agent.ownSession?.setUp === true)
  if (hidden || !c.state || 'error' in c.state) return null
  const s = c.state
  const offer = s.kind === 'http' && !s.noLive
  // Once switched, only what happened stays, until the pane is left.
  if (!offer && !s.worker && !c.note && !c.manual) return null
  return (
    <div style={{ padding: '8px 14px', borderBottom: '1px solid var(--bd-2)', fontSize: 'var(--fs-desc)', lineHeight: 1.5, color: 'var(--tx-3)' }}>
      {s.worker && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ flex: '1 1 280px', minWidth: 0, color: 'var(--st-error)' }}>{s.ownKey ? `${C.worker} ${C.workerOwn}` : C.worker}</span>
          {!s.ownKey && <Button variant="secondary" size="sm" disabled={c.busy} onClick={() => void c.change('operate', s.server ?? '')}>{c.busy ? 'Checking…' : C.workerOff}</Button>}
        </div>
      )}
      {offer && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ flex: '1 1 280px', minWidth: 0 }}><span style={{ color: 'var(--tx-2)' }}>{C.offer(agent.name)}</span> {C.benefit(agent.name)} {reachCopy(agent)}</span>
          <Button variant="secondary" size="sm" disabled={c.busy} onClick={() => void c.change('operate', s.server ?? '')}>
            <Icon name="bolt" size={11} /> {c.busy ? 'Checking the new connection…' : C.toOperate}
          </Button>
          <Button variant="ghost" size="sm" disabled={c.busy} onClick={() => {
            try { localStorage.setItem(KEEP, JSON.stringify([...new Set([...kept(), key])])) } catch { /* only for now then */ }
            setHidden(true)
          }}>{C.keepHttp}</Button>
        </div>
      )}
      <Outcome note={c.note} manual={c.manual} />
    </div>
  )
}
