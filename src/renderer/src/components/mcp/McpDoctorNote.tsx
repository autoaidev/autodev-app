import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Icon } from '@renderer/ui'
import { codeSpans, doctorView, repairedNote, type DoctorSummaryLike } from './mcpDoctorView'

const codeStyle: React.CSSProperties = { fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-tiny)', color: 'var(--tx-2)' }

/** Plain text with its `code` spans set in mono. */
function Text({ children }: { children: string }): React.JSX.Element {
  return <>{codeSpans(children).map((t, i) => (i % 2 ? <code key={i} style={codeStyle}>{t}</code> : <React.Fragment key={i}>{t}</React.Fragment>))}</>
}

/**
 * McpDoctorNote — will this folder's AutoDev / npx MCP servers start? Asks the CLI's
 * `mcp doctor` (window.api.mcpDoctor: a child process in main, with a timeout; the
 * answer is kept until the app rewrites the folder's office entries or the user asks
 * again) and shows its reason and fix, with one-click Repair when the fix is deleting
 * a broken npx copy of AutoDev.
 *
 *   passive (default) — reads files only (starts nothing from the folder) once when
 *                       shown for a folder; says nothing while all is well. At the
 *                       connect UI: folder picker, the character's folder, next to its
 *                       own session.
 *   onDemand          — a "Check MCP setup" button: the full check, which also runs
 *                       AutoDev's own CLI with --version; always answers.
 * Never polls.
 */
export function McpDoctorNote({ dir, onDemand = false, style }: { dir: string | null | undefined; onDemand?: boolean; style?: React.CSSProperties }): React.JSX.Element | null {
  const [summary, setSummary] = useState<DoctorSummaryLike | null>(null)
  const [checking, setChecking] = useState(false)
  const [repairing, setRepairing] = useState(false)
  const [note, setNote] = useState('')
  const seq = useRef(0)

  const check = useCallback(async (force: boolean): Promise<void> => {
    if (!dir) return
    const n = ++seq.current
    setChecking(true)
    try {
      const s = await window.api.mcpDoctor(dir, { full: onDemand, force })
      if (n === seq.current) setSummary(s)
    } catch (e) {
      if (n === seq.current) setSummary({ ok: false, error: String((e as Error)?.message ?? e) })
    } finally { if (n === seq.current) setChecking(false) }
  }, [dir, onDemand])

  useEffect(() => {
    setSummary(null); setNote('')
    if (!onDemand) void check(false)
    return () => { seq.current++ }
  }, [check, onDemand])

  const repair = useCallback(async (): Promise<void> => {
    if (!dir || repairing) return
    const n = ++seq.current
    setRepairing(true); setNote('')
    try {
      const s = await window.api.mcpDoctor(dir, { full: onDemand, repair: true })
      if (n === seq.current) { setSummary(s); setNote(repairedNote(s)) }
    } catch (e) {
      if (n === seq.current) setNote(`The repair didn’t finish: ${String((e as Error)?.message ?? e)}`)
    } finally { if (n === seq.current) setRepairing(false) }
  }, [dir, onDemand, repairing])

  if (!dir) return null
  const view = doctorView(summary, { quiet: !onDemand && !note, max: onDemand ? 8 : 3 })
  const busy = checking || repairing
  const small: React.CSSProperties = { fontSize: 'var(--fs-meta)', lineHeight: 1.5 }
  const color = !view ? 'var(--tx-5)' : view.tone === 'error' ? 'var(--st-error)' : view.tone === 'warn' ? 'var(--st-warn-ink)' : 'var(--st-running)'

  if (!onDemand && !view && !note) return null
  return (
    <div role="status" style={{ ...small, display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6, ...style }}>
      {onDemand && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => void check(true)}>
            <Icon name="check" size={11} /> {checking ? 'Checking…' : 'Check MCP setup'}
          </Button>
          {!summary && !checking && <span style={{ color: 'var(--tx-5)' }}>Will its MCP servers start? Finds a broken npx copy of AutoDev, an old global install and Claude Code timeouts. Runs only AutoDev’s own CLI.</span>}
        </div>
      )}
      {note && <span style={{ color: 'var(--st-running)' }}>{note}</span>}
      {view && (
        <>
          <span style={{ color, display: 'flex', gap: 6, alignItems: 'flex-start' }}>
            {view.tone !== 'ok' && <Icon name="warn" size={12} />}
            <span>{view.headline}</span>
          </span>
          {view.items.map((p, i) => (
            <div key={i} style={{ paddingLeft: 18, color: 'var(--tx-3)' }}>
              <span style={{ color: p.status === 'error' ? 'var(--st-error)' : 'var(--st-warn-ink)' }}>{p.server ? `${p.server}: ` : ''}</span>
              <Text>{p.reason}</Text>
              {p.fix && !p.repairable && <span style={{ display: 'block', color: 'var(--tx-5)' }}><Text>{p.fix}</Text></span>}
              {p.command && !p.repairable && (
                <code style={{ ...codeStyle, display: 'block', marginTop: 2, userSelect: 'text', wordBreak: 'break-all' }}>{p.command}</code>
              )}
            </div>
          ))}
          {view.more > 0 && <span style={{ paddingLeft: 18, color: 'var(--tx-5)' }}>…and {view.more} more — the character’s settings → Check MCP setup lists them all.</span>}
          {(view.canRepair || (!onDemand && view.tone !== 'ok')) && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', paddingLeft: 18 }}>
              {view.canRepair && (
                <Button variant="primary" size="sm" disabled={busy} onClick={() => void repair()}>
                  {repairing ? 'Repairing…' : 'Repair'}
                </Button>
              )}
              {!onDemand && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void check(true)}>{checking ? 'Checking…' : 'Check again'}</Button>}
            </div>
          )}
        </>
      )}
    </div>
  )
}

export default McpDoctorNote
