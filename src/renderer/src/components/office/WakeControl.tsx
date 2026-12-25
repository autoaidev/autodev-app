import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@renderer/ui'
import type { OfficeAgent } from './officeTypes'
import { WAKE_COPY as W, confirmText, wakeOffered, wakeStatus, wakeUnavailable, type SessionWakeSwitch, type WakeAgent } from './wakeCopy'
import { SWITCHED } from './ConnectionControl'

/**
 * The user's switch for a character their own Claude session runs: may office messages
 * start work in it? Off until they turn it on here and confirm. Shown only when the
 * office knows the switch (agent.wake).
 *
 *   WakeSection — in the character's settings, with everything there is to know.
 *   WakeBar     — on its session's tab: the state, and the same switch.
 */
const CHANGED = 'autodev:session-wake'
const RESUMED = 'autodev.wake.resumed'
const resumedMap = (): Record<string, string> => { try { const v = JSON.parse(localStorage.getItem(RESUMED) ?? '{}') as unknown; return v && typeof v === 'object' ? v as Record<string, string> : {} } catch { return {} } }
function setResumed(key: string, since?: string): void {
  const m = resumedMap()
  if (m[key] === since) return
  if (since) m[key] = since; else delete m[key]
  try { localStorage.setItem(RESUMED, JSON.stringify(m)) } catch { /* the note is then shown until it reconnects */ }
}

function useWake(agent: OfficeAgent | null, enabled: boolean) {
  const [local, setLocal] = useState<SessionWakeSwitch | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const office = agent?.officeSlug ?? '', id = agent?.id ?? ''
  const key = `${office}/${id}`
  const offered = wakeOffered(agent)
  const on = enabled && !!agent
  const seen = agent?.wake ? `${agent.wake.state}${agent.wake.listening}` : ''
  useEffect(() => { setLocal(null); setError('') }, [key])
  // Read again whenever the office's side changes, and when the other place switched it.
  useEffect(() => {
    if (!on) { setLocal(null); return }
    let live = true
    const load = (): void => void window.api.sessionWake(office, id, !offered).then((s) => { if (live && !inFlight.current) setLocal(s && (offered || s.since) ? s : null) }, () => { /* as it was */ })
    const changed = (e: Event): void => { if ((e as CustomEvent<string>).detail === key) load() }
    load()
    window.addEventListener(CHANGED, changed); window.addEventListener(SWITCHED, changed)
    return () => { live = false; window.removeEventListener(CHANGED, changed); window.removeEventListener(SWITCHED, changed) }
  }, [on, offered, office, id, key, seen])
  const state = agent?.wake?.state
  useEffect(() => { if (state && state !== 'stopped') setResumed(key) }, [key, state])

  const set = useCallback(async (to: boolean): Promise<void> => {
    if (!agent || !local || inFlight.current) return
    inFlight.current = true
    setError('')
    try {
      if (to && !(await window.api.confirmDialog(W.confirm(agent.name), confirmText(agent, local), true))) return
      setBusy(true)
      const s = await window.api.sessionWakeSet(office, id, to)
      if (s && 'error' in s) { setError(s.error); return }
      setLocal(s)
      if (agent.wake?.state === 'stopped') setResumed(key, to ? s?.since : undefined)
    } catch (e) { setError(String((e as Error)?.message ?? e)) } finally {
      inFlight.current = false
      setBusy(false)
      window.dispatchEvent(new CustomEvent(CHANGED, { detail: key }))
    }
  }, [agent, local, office, id, key])
  return { local: on ? local : null, busy, error, set, resumed: resumedMap()[key] }
}

const TONE = { ok: 'var(--st-running)', wait: 'var(--st-needsyou)', off: 'var(--tx-4)', bad: 'var(--st-error)' }

function Switch({ on, busy, disabled, onChange }: { on: boolean; busy: boolean; disabled: boolean; onChange: (to: boolean) => void }): React.JSX.Element {
  return (
    <button
      type="button" role="switch" aria-checked={on} aria-label={W.toggle} disabled={disabled || busy} onClick={() => onChange(!on)}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 9, minHeight: 24, padding: 0, background: 'transparent', border: 'none', textAlign: 'left', cursor: disabled ? 'default' : 'pointer', opacity: disabled || busy ? 0.6 : 1, fontFamily: 'var(--font-sans)' }}
    >
      <span aria-hidden style={{ position: 'relative', flex: 'none', width: 34, height: 18, borderRadius: 'var(--r-pill)', background: on ? 'var(--accent)' : 'var(--bg-input)', border: `1px solid ${on ? 'var(--accent)' : 'var(--bd-1)'}` }}>
        <span style={{ position: 'absolute', top: 1, left: on ? 17 : 1, width: 14, height: 14, borderRadius: '50%', background: on ? 'var(--tx-onaccent)' : 'var(--tx-4)', transition: 'left var(--dur) var(--ease)' }} />
      </span>
      <span style={{ fontSize: 'var(--fs-meta)', fontWeight: 600, color: 'var(--tx-2)' }}>{W.toggle}</span>
    </button>
  )
}

/** The control for a known state (separate so tests can render it). */
export function WakeView({ agent, local, busy, error, resumed, compact = false, onSet }: {
  agent: WakeAgent; local: SessionWakeSwitch; busy: boolean; error?: string; resumed?: string; compact?: boolean; onSet: (to: boolean) => void
}): React.JSX.Element {
  const why = wakeUnavailable(local)
  const st = wakeStatus(agent, local, resumed)
  const on = !!local.since
  // What can't be turned on can still be turned off; an owner's no only concerns "on".
  const off = local.blocked === 'shared-file' || (!on && (!!why || !wakeOffered(agent) || agent.wake?.state === 'blocked'))
  const small: React.CSSProperties = { fontSize: compact ? 'var(--fs-desc)' : 'var(--fs-meta)', lineHeight: 1.5, color: 'var(--tx-4)' }
  return (
    <div style={{ display: 'grid', gap: compact ? 4 : 7 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, rowGap: 4, flexWrap: 'wrap' }}>
        <Switch on={on} busy={busy} disabled={off} onChange={onSet} />
        {st.again && !off && <Button variant="secondary" size="sm" disabled={busy} onClick={() => onSet(true)}>{W.again}</Button>}
      </div>
      <div role="status" style={{ ...small, color: why && !on ? 'var(--tx-4)' : TONE[st.tone] }}>{why && !on ? why : st.text}</div>
      {error && <div role="alert" style={{ ...small, color: 'var(--st-error)' }}>{error}</div>}
      {local.bypasses && !(why && !on) && <div style={local.bypasses === true ? { ...small, color: 'var(--st-error)', fontWeight: 600 } : { ...small, color: 'var(--st-needsyou)' }}>{local.bypasses === true ? W.bypass : W.mayBypass}</div>}
      {!compact && <>
        <div style={small}>{W.what(agent.name)}</div>
        <div style={small}>{W.who}</div>
        <div style={small}>{local.via === 'http' && local.repo ? `${W.repo} ` : ''}{W.moves}</div>
      </>}
      {compact && !on && !why && <div style={small}>{W.what(agent.name)}</div>}
    </div>
  )
}

export function WakeSection({ agent, enabled, labelStyle }: { agent: OfficeAgent | null; enabled: boolean; labelStyle: React.CSSProperties }): React.JSX.Element | null {
  const w = useWake(agent, enabled)
  if (!agent || !w.local) return null
  return (
    <div style={{ borderTop: '1px solid var(--bd-2)', paddingTop: 14, marginBottom: 18 }}>
      <span style={labelStyle}>{W.label}</span>
      <WakeView agent={agent} local={w.local} busy={w.busy} error={w.error} resumed={w.resumed} onSet={(to) => void w.set(to)} />
    </div>
  )
}

export function WakeBar({ agent }: { agent: OfficeAgent }): React.JSX.Element | null {
  const w = useWake(agent, agent.ownSession?.setUp === true)
  if (!w.local) return null
  return (
    <div style={{ padding: '8px 14px', borderBottom: '1px solid var(--bd-2)' }}>
      <WakeView compact agent={agent} local={w.local} busy={w.busy} error={w.error} resumed={w.resumed} onSet={(to) => void w.set(to)} />
    </div>
  )
}

/**
 * Sessions connected before wake was the default, whose user never decided: one line for
 * all of them and one button. Nothing is switched on without that click and the question
 * after it; what to do in the sessions then stays until it is dismissed.
 */
export function WakeUndecidedLine({ agents }: { agents: readonly OfficeAgent[] }): React.JSX.Element | null {
  const [ids, setIds] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ ok: boolean; text: string } | null>(null)
  const office = agents[0]?.officeSlug ?? ''
  const asked = agents.filter((a) => a.ownSession?.setUp && wakeOffered(a) && a.wake?.state !== 'blocked').map((a) => a.id).join('\0')
  useEffect(() => { setDone(null) }, [office])
  useEffect(() => {
    let live = true
    const load = (): void => void (asked ? window.api.sessionWakeUndecided(office, asked.split('\0')) : Promise.resolve([])).then((l) => { if (live) setIds(l) }, () => { /* as it was */ })
    load()
    window.addEventListener(CHANGED, load)
    return () => { live = false; window.removeEventListener(CHANGED, load) }
  }, [office, asked])
  const who = agents.filter((a) => ids.includes(a.id))
  const allow = async (): Promise<void> => {
    setBusy(true)
    try {
      const now = await Promise.all(who.map((a) => window.api.sessionWake(office, a.id)))
      const risk = now.some((s) => s?.bypasses === true) ? W.bypass : now.some((s) => s?.bypasses === 'unknown') ? W.mayBypass : ''
      if (!(await window.api.confirmDialog(`${W.allow(who.length)}?`, [risk, W.what(who.map((a) => a.name).join(', ')), W.who].filter(Boolean).join('\n\n'), true))) return
      const servers: string[] = [], failed: string[] = []
      for (const a of who) {
        const s = await window.api.sessionWakeSet(office, a.id, true)
        if (s && 'error' in s) failed.push(`${a.name}: ${s.error}`); else if (s) servers.push(s.server)
        window.dispatchEvent(new CustomEvent(CHANGED, { detail: `${office}/${a.id}` }))
      }
      setDone({ ok: !failed.length, text: [servers.length ? W.allowed(servers) : '', ...failed].filter(Boolean).join(' ') })
    } catch (e) { setDone({ ok: false, text: String((e as Error)?.message ?? e) }) } finally { setBusy(false) }
  }
  if (!done && !who.length) return null
  return (
    <div role="status" data-testid="wake-undecided" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '8px var(--pad-x)', borderBottom: '1px solid var(--bd-2)', fontSize: 'var(--fs-meta)', lineHeight: 1.5, color: done && !done.ok ? 'var(--st-error)' : 'var(--tx-2)' }}>
      <span style={{ flex: '1 1 320px', minWidth: 0 }}>{done ? done.text : W.undecided(who.map((a) => a.name))}</span>
      {done
        ? <Button variant="ghost" size="sm" onClick={() => setDone(null)}>OK</Button>
        : <Button variant="secondary" size="sm" disabled={busy} onClick={() => void allow()}>{W.allow(who.length)}</Button>}
    </div>
  )
}
