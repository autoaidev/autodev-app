import { SecretInput } from '@renderer/ui/SecretInput'
import React from 'react'
import { Modal, Button, Icon, AdvancedSection, SegmentedTabs } from '@renderer/ui'
import { NativeSelect } from '@renderer/components/NativeSelect'
import { ModelSelect } from '@renderer/components/ModelSelect'
import {
  useRemoteRun, startRemoteRun, cancelRemoteRun, clearRemoteRun,
  type RemotePlan, type RemoteRunRequest
} from '@renderer/services/remoteRuns'
import { refreshCloudAgents, useCloudAgentsAccount } from '@renderer/services/cloudAgentsAccount'
import { remoteCliSignInVisible, remoteRunGate, SIGN_IN_REMOTE } from '../../../shared/cloudAgentsAccount'
import { useAppActions } from '@renderer/services/appActions'

/**
 * RemoteRunModal — "Run remotely on a cloud VM" (Jira AUT-54), opened from the
 * agent detail header (AgentDetail → "Run remotely"). A task on THIS folder runs
 * on a fresh Pixel Office VM; the bundled CLI forwards the user's local gh token +
 * provider login over SSH so the PR is opened as them, then the VM is torn down.
 *
 * Flow: sign-in check (inline sign-in when the CLI isn't logged in) → form with a
 * live plan preview (`remote run --dry-run`) → Start (main shows a NATIVE consent
 * dialog listing what's forwarded) → live progress → PR link or error. The run
 * lives in services/remoteRuns, so closing this modal never stops it.
 */

const REMOTE_FAMILIES: Array<{ id: string; label: string }> = [
  { id: 'claude', label: 'Claude' },
  { id: 'grok', label: 'Grok' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'copilot', label: 'Copilot' }
]
const familyOf = (p?: string | null): string => {
  const s = String(p ?? '').toLowerCase()
  return REMOTE_FAMILIES.find((f) => s === f.id || s.startsWith(`${f.id}-`))?.id ?? ''
}
const DEFAULT_BASE = 'https://app.pixeloffice.org'

const label: React.CSSProperties = {
  display: 'block', fontSize: 'var(--fs-section)', fontWeight: 600, letterSpacing: 'var(--ls-section)',
  textTransform: 'uppercase', color: 'var(--tx-dim)', marginBottom: 6
}
const inputStyle: React.CSSProperties = {
  width: '100%', boxSizing: 'border-box', background: 'var(--bg-input)', border: '1px solid var(--bd-1)', borderRadius: 'var(--r-input)',
  color: 'var(--tx-1)', fontFamily: 'var(--font-sans)', fontSize: 'var(--fs-body)', padding: '7px 9px', outline: 'none'
}
const hint: React.CSSProperties = { marginTop: 5, fontSize: 'var(--fs-meta)', color: 'var(--tx-4)', lineHeight: 1.45 }
const errText: React.CSSProperties = { fontSize: 'var(--fs-meta)', color: 'var(--st-error-bright)', lineHeight: 1.45 }
const card: React.CSSProperties = {
  border: '1px solid var(--bd-card)', borderRadius: 'var(--r-card)', background: 'var(--bg-panel-alt)', padding: '10px 12px'
}

export interface RemoteRunModalProps {
  open: boolean
  onClose: () => void
  agent: { path: string; name: string; provider?: string; officeSlug?: string }
}

type Auth =
  | { state: 'checking' }
  | { state: 'signin'; url?: string | null; reason?: string }
  | { state: 'ready'; url: string | null; defaultOffice: string | null }
  | { state: 'error'; error: string }

export function RemoteRunModal({ open, onClose, agent }: RemoteRunModalProps): React.JSX.Element | null {
  const run = useRemoteRun(agent.path)
  const actions = useAppActions()
  const cloudView = useCloudAgentsAccount().view
  const remoteGate = remoteRunGate(cloudView)
  const [auth, setAuth] = React.useState<Auth>({ state: 'checking' })

  // The account can change while the app stays open (used time, a switch in the
  // web UI). Re-read when the dialog opens; keep the previous answer on screen.
  React.useEffect(() => {
    if (!open) return
    refreshCloudAgents()
  }, [open])

  // ── form ───────────────────────────────────────────────────────────────────
  const [task, setTask] = React.useState('')
  const [provider, setProvider] = React.useState(familyOf(agent.provider))
  const [model, setModel] = React.useState('')
  const [keepVm, setKeepVm] = React.useState(false)
  const [maxMinutes, setMaxMinutes] = React.useState('')
  const [office, setOffice] = React.useState(agent.officeSlug ?? '')
  const [repo, setRepo] = React.useState('')
  const [base, setBase] = React.useState('')
  const [title, setTitle] = React.useState('')
  const [startNote, setStartNote] = React.useState<string | null>(null)

  // ── sign-in ────────────────────────────────────────────────────────────────
  const [siUrl, setSiUrl] = React.useState(DEFAULT_BASE)
  const [siMode, setSiMode] = React.useState<'app' | 'token'>('app')
  // The office this app is signed in to. "Use this app's sign-in" only works for
  // that address (main checks it), so the field shows it and cannot be edited.
  const [appBase, setAppBase] = React.useState('')
  const [siToken, setSiToken] = React.useState('')
  const [siBusy, setSiBusy] = React.useState(false)
  const [siError, setSiError] = React.useState<string | null>(null)

  // ── plan ───────────────────────────────────────────────────────────────────
  const [plan, setPlan] = React.useState<{ loading: boolean; plan?: RemotePlan; error?: string }>({ loading: false })
  const planSeq = React.useRef(0)
  // Once the office had to be asked for, keep its field in view while it is edited.
  const needsOfficeSticky = React.useRef(false)
  const [planNonce, setPlanNonce] = React.useState(0)

  const checkAuth = React.useCallback(async (): Promise<void> => {
    setAuth({ state: 'checking' })
    const s = await window.api.remoteStatus().catch((e: unknown) => ({ error: String((e as Error)?.message ?? e) }))
    if ('ok' in s) {
      if (s.loggedIn) setAuth({ state: 'ready', url: s.url, defaultOffice: s.defaultOffice })
      else { setAuth({ state: 'signin', url: s.url }); if (s.url) setSiUrl(s.url) }
    } else setAuth({ state: 'error', error: s.error })
  }, [])

  // On open: sign-in status, and the provider default (agent → Settings default runner → claude).
  React.useEffect(() => {
    if (!open) return
    void checkAuth()
    void window.api.officeStatus()
      .then((st) => setAppBase(st?.connected && typeof st.base === 'string' ? st.base.replace(/\/+$/, '') : ''))
      .catch(() => setAppBase(''))
    if (!familyOf(agent.provider)) {
      void window.api.getSettings().then((s) => {
        setProvider((cur) => cur || familyOf(s.defaultProvider) || 'claude')
        if (s.officeBaseUrl) setSiUrl((u) => (u === DEFAULT_BASE ? s.officeBaseUrl : u))
      }).catch(() => setProvider((cur) => cur || 'claude'))
    } else {
      void window.api.getSettings().then((s) => { if (s.officeBaseUrl) setSiUrl((u) => (u === DEFAULT_BASE ? s.officeBaseUrl : u)) }).catch(() => {})
    }
  }, [open, agent.path, agent.provider, checkAuth])

  const request = (withTask: boolean): RemoteRunRequest => ({
    path: agent.path,
    task: withTask ? task.trim() : undefined,
    title: title.trim() || undefined,
    office: office.trim() || undefined,
    repo: repo.trim() || undefined,
    base: base.trim() || undefined,
    provider: provider || undefined,
    model: model.trim() || undefined,
    keepVm,
    maxMinutes: maxMinutes.trim() || undefined
  })

  // Live plan preview — re-checked (debounced) when anything that changes it changes.
  const showForm = open && auth.state === 'ready' && (!run || run.phase !== 'running') && !(run && run.phase === 'succeeded')
  React.useEffect(() => {
    if (!showForm) return
    const seq = ++planSeq.current
    setPlan((p) => ({ ...p, loading: true, error: undefined }))
    const t = setTimeout(() => {
      void window.api.remotePlan(request(false)).then((r) => {
        if (seq !== planSeq.current) return
        if ('ok' in r && (r.plan.notes ?? []).some((n) => /not logged in/i.test(n))) { setPlan({ loading: false }); setAuth({ state: 'signin' }) }
        else if ('ok' in r) setPlan({ loading: false, plan: r.plan })
        else if (r.needsLogin) { setPlan({ loading: false }); setAuth({ state: 'signin', reason: r.error }) }
        else setPlan({ loading: false, error: r.error })
      }).catch((e: unknown) => { if (seq === planSeq.current) setPlan({ loading: false, error: String((e as Error)?.message ?? e) }) })
    }, 450)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showForm, provider, office, repo, base, keepVm, maxMinutes, planNonce])

  const signIn = async (): Promise<void> => {
    setSiBusy(true)
    setSiError(null)
    const appUrl = (appBase || siUrl).trim()
    const r = await window.api.remoteLogin(
      siMode === 'token'
        ? { url: siUrl.trim(), token: siToken.trim() }
        // The saved sign-in stays in the main process and reaches the CLI on stdin.
        : { url: appUrl, useAppToken: true }
    ).catch((e: unknown) => ({ error: String((e as Error)?.message ?? e) }))
    setSiBusy(false)
    if ('ok' in r && r.loggedIn) {
      setSiToken('')
      setAuth({ state: 'ready', url: r.url, defaultOffice: r.defaultOffice })
    } else setSiError('error' in r ? r.error : 'Signed in, but the CLI still reports no login — try again.')
  }

  const start = async (): Promise<void> => {
    if (remoteGate.blocked) { setStartNote(remoteGate.reason); return }
    setStartNote(null)
    const r = await startRemoteRun(request(true))
    if (r.declined) { clearRemoteRun(agent.path); setStartNote('Cancelled — nothing was sent and no VM was created.') }
    else if (r.needsLogin) { clearRemoteRun(agent.path); setAuth({ state: 'signin', reason: r.error }) }
  }

  // Elapsed ticker while running (only while the modal is open).
  const [, setTick] = React.useState(0)
  React.useEffect(() => {
    if (!open || run?.phase !== 'running') return
    const i = setInterval(() => setTick((n) => n + 1), 1000)
    return () => clearInterval(i)
  }, [open, run?.phase])

  // Keep the progress list scrolled to the newest line.
  const logRef = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [run?.lines.length])

  if (!open) return null

  // No office from the agent, the CLI default or the workspace → ask for it up front.
  const showOfficeInline = needsOfficeSticky.current || (!!plan.plan && !plan.plan.office)
  if (showOfficeInline) needsOfficeSticky.current = true
  const officeInput = (
    <label>
      <span style={label}>Office</span>
      <input value={office} onChange={(e) => setOffice(e.target.value)} placeholder={auth.state === 'ready' && auth.defaultOffice ? auth.defaultOffice : 'office-slug'} spellCheck={false} style={inputStyle} />
    </label>
  )

  const running = run?.phase === 'running'
  const finished = !!run && run.phase !== 'running'
  const needsOffice = !!plan.plan && !plan.plan.office
  const remoteBlocked = remoteGate.blocked && !running
  // The CLI has its own login. Not being connected in the app must not hide this form.
  const showCliSignIn = remoteCliSignInVisible(cloudView, auth.state === 'signin', running)
  const canStart = auth.state === 'ready' && !!task.trim() && !!plan.plan && !needsOffice && !plan.loading && !running && !remoteBlocked

  // ── footer (feedback sits next to the button that was pressed) ────────────
  let footer: React.ReactNode
  if (running) {
    footer = (
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
        <span style={{ ...hint, marginTop: 0, flex: 1 }}>You can close this — the run keeps going.</span>
        <Button variant="secondary" danger onClick={() => void cancelRemoteRun(agent.path)} disabled={!!run?.cancelling}>
          {run?.cancelling ? 'Cancelling…' : 'Cancel run'}
        </Button>
        <Button variant="ghost" onClick={onClose}>Hide</Button>
      </div>
    )
  } else if (finished) {
    footer = (
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', justifyContent: 'flex-end' }}>
        <Button variant="ghost" onClick={() => clearRemoteRun(agent.path)}>
          {run?.phase === 'succeeded' ? 'Run another task' : 'Back to the task'}
        </Button>
        {run?.prUrl ? (
          <Button variant="cta" onClick={() => void window.api.openExternal(run.prUrl!)}>
            <Icon name="external" size={12} color="var(--tx-onaccent)" /> Open pull request
          </Button>
        ) : (
          <Button variant="secondary" onClick={onClose}>Close</Button>
        )}
      </div>
    )
  } else if (auth.state === 'ready') {
    footer = (
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
        <span role="status" style={{ ...(startNote && !remoteBlocked ? errText : hint), marginTop: 0, flex: 1 }}>
          {remoteBlocked ? remoteGate.reason : startNote ?? (!task.trim() ? 'Describe the task to start.' : plan.loading ? 'Checking the plan…' : plan.error ? 'Fix the plan error above to start.' : needsOffice ? 'Choose an office to start.' : 'You’ll confirm what’s forwarded before anything is sent.')}
        </span>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button variant="cta" onClick={() => void start()} disabled={!canStart}>
          <Icon name="play" size={10} color="var(--tx-onaccent)" /> Start on cloud VM
        </Button>
      </div>
    )
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Run remotely on a cloud VM"
      subtitle={agent.path}
      subtitleMono
      width={560}
      footer={footer}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {remoteBlocked && (
          <div role="status" style={{ ...card, color: 'var(--tx-2)', fontSize: 'var(--fs-body)', lineHeight: 1.5 }}>
            {remoteGate.reason ?? 'Remote agents aren’t available.'}
            {remoteGate.reason === SIGN_IN_REMOTE && (
              <div style={{ marginTop: 8 }}>
                <Button size="sm" variant="primary" onClick={() => { onClose(); actions.navigate('office') }}>Sign in</Button>
              </div>
            )}
          </div>
        )}
        {auth.state === 'checking' && !run && !remoteBlocked && <div style={hint}>Checking your Pixel Office sign-in…</div>}

        {auth.state === 'error' && !run && (
          <div style={card}>
            <div style={errText}>{auth.error}</div>
            <Button size="sm" variant="secondary" style={{ marginTop: 8 }} onClick={() => void checkAuth()}>Retry</Button>
          </div>
        )}

        {showCliSignIn && auth.state === 'signin' && (
          <form
            onSubmit={(e) => { e.preventDefault(); if (!siBusy) void signIn() }}
            style={{ display: 'flex', flexDirection: 'column', gap: 11 }}
          >
            <div style={{ fontSize: 'var(--fs-body)', color: 'var(--tx-2)', lineHeight: 1.5 }}>
              Remote runs are created in your Pixel Office account. Sign in once — the AutoDev CLI keeps a token in <code>~/.autodev</code> (readable only by you).
              {auth.reason && <div style={{ ...hint }}>{auth.reason}</div>}
            </div>
            <label>
              <span style={label}>Pixel Office URL</span>
              <input
                value={siMode === 'app' && appBase ? appBase : siUrl}
                readOnly={siMode === 'app' && !!appBase}
                aria-readonly={siMode === 'app' && !!appBase}
                onChange={(e) => setSiUrl(e.target.value)}
                spellCheck={false}
                style={{ ...inputStyle, fontFamily: 'var(--font-mono)', ...(siMode === 'app' && appBase ? { color: 'var(--tx-3)' } : {}) }}
              />
            </label>
            <SegmentedTabs
              variant="segmented"
              tabs={[{ id: 'app', label: "Use this app's sign-in" }, { id: 'token', label: 'Paste a token' }]}
              value={siMode}
              onChange={(v) => { setSiMode(v as 'app' | 'token'); setSiError(null) }}
            />
            {siMode === 'app' ? (
              <p style={{ margin: 0, fontSize: 'var(--fs-meta)', color: 'var(--tx-3)', lineHeight: 1.5 }}>
                Pass the sign-in already saved in this app to the AutoDev CLI. It goes through a private channel, never on the command line.
              </p>
            ) : (
              <label>
                <span style={label}>Personal access token</span>
                <SecretInput
                  value={siToken} onChange={(e) => setSiToken(e.target.value)} placeholder="pat_…" spellCheck={false}
                  style={{ ...inputStyle, fontFamily: 'var(--font-mono)' }}
                />
                <div style={hint}>Create one in Pixel Office → Account → Tokens.</div>
              </label>
            )}
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Button
                type="submit" variant="primary"
                disabled={siBusy || !siUrl.trim() || (siMode === 'token' && !siToken.trim())}
              >
                {siBusy ? 'Signing in…' : 'Sign in'}
              </Button>
              {siError && <span role="alert" style={errText}>{siError}</span>}
            </div>
          </form>
        )}

        {auth.state === 'ready' && !run && (
          <>
            <label>
              <span style={label}>Task</span>
              <textarea
                autoFocus value={task} onChange={(e) => { setTask(e.target.value); setStartNote(null) }} rows={5}
                placeholder="What should the agent do? It works on a fresh VM and opens a pull request when done."
                style={{ ...inputStyle, resize: 'vertical', minHeight: 96, lineHeight: 1.45 }}
              />
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <label>
                <span style={label}>Provider</span>
                <NativeSelect value={provider || 'claude'} onChange={(e) => { setProvider(e.target.value); setModel('') }} aria-label="Provider">
                  {REMOTE_FAMILIES.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
                </NativeSelect>
              </label>
              <div>
                <span style={label}>Model</span>
                <ModelSelect vendor={provider || 'claude'} value={model} onChange={setModel} />
                {!model && <div style={hint}>Default = your default model, copied to the VM.</div>}
              </div>
            </div>
            {showOfficeInline && (
              <div>
                {officeInput}
                <div style={hint}>The Pixel Office office that runs this (remembered as your default).</div>
              </div>
            )}
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--fs-body)', color: 'var(--tx-2)' }}>
              <input type="checkbox" checked={keepVm} onChange={(e) => setKeepVm(e.target.checked)} />
              Keep the VM afterwards (delete it from Pixel Office later)
            </label>
            <AdvancedSection hint="Leave empty for sensible defaults.">
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <label>
                  <span style={label}>Max minutes</span>
                  <input inputMode="numeric" value={maxMinutes} onChange={(e) => setMaxMinutes(e.target.value.replace(/[^0-9]/g, ''))} placeholder="60" style={inputStyle} />
                </label>
                {!showOfficeInline && officeInput}
                <label>
                  <span style={label}>GitHub repo</span>
                  <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="this folder’s origin" spellCheck={false} style={inputStyle} />
                </label>
                <label>
                  <span style={label}>Base branch</span>
                  <input value={base} onChange={(e) => setBase(e.target.value)} placeholder="current upstream" spellCheck={false} style={inputStyle} />
                </label>
                <label style={{ gridColumn: '1 / -1' }}>
                  <span style={label}>PR title</span>
                  <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="from the task" style={inputStyle} />
                </label>
              </div>
            </AdvancedSection>
            <PlanPreview plan={plan} model={model} onRetry={() => setPlanNonce((n) => n + 1)} />
          </>
        )}

        {run && (
          <RunProgress
            phase={run.phase}
            lines={run.lines}
            elapsedMs={Date.now() - run.startedAt}
            prUrl={run.prUrl}
            error={run.error}
            logRef={logRef}
          />
        )}
      </div>
    </Modal>
  )
}

function PlanPreview({ plan, model, onRetry }: {
  plan: { loading: boolean; plan?: RemotePlan; error?: string }
  model: string
  onRetry: () => void
}): React.JSX.Element {
  if (plan.error) {
    return (
      <div style={{ ...card, borderColor: 'var(--st-error-bd)' }}>
        <div style={errText}>{plan.error}</div>
        <Button size="sm" variant="secondary" style={{ marginTop: 8 }} onClick={onRetry}>Check again</Button>
      </div>
    )
  }
  const p = plan.plan
  if (!p) return <div style={{ ...card, ...hint, marginTop: 0 }}>{plan.loading ? 'Checking the plan…' : ''}</div>
  const f = p.forward ?? {}
  const row = (k: string, v: React.ReactNode): React.ReactNode => (
    <div style={{ display: 'flex', gap: 10, fontSize: 'var(--fs-meta)', lineHeight: 1.5 }}>
      <span style={{ width: 92, flexShrink: 0, color: 'var(--tx-4)' }}>{k}</span>
      <span style={{ color: 'var(--tx-2)', minWidth: 0, overflowWrap: 'anywhere' }}>{v}</span>
    </div>
  )
  const notes = (p.notes ?? []).filter((n) => !/not logged in|no office chosen/i.test(n))
  const forwarded: string[] = []
  if (f.github) forwarded.push(`GitHub login${f.github.login ? ` (@${f.github.login})` : ''}`)
  if (f.provider) forwarded.push(`${f.provider.label || p.provider} login${f.provider.file ? ` (${f.provider.file})` : ''}`)
  if (f.gitAuthor) forwarded.push('git author')
  if (f.defaults) forwarded.push('your default runner/model')
  return (
    <div style={{ ...card, opacity: plan.loading ? 0.6 : 1, transition: 'opacity var(--dur) var(--ease)' }} aria-busy={plan.loading}>
      <div style={{ ...label, marginBottom: 8 }}>Plan {plan.loading && <span style={{ textTransform: 'none', letterSpacing: 0 }}>· updating…</span>}</div>
      {row('Repo', <span style={{ fontFamily: 'var(--font-mono)' }}>{p.repo}</span>)}
      {row('Base', <span style={{ fontFamily: 'var(--font-mono)' }}>{p.base}</span>)}
      {row('Office', p.office || <span style={{ color: 'var(--st-warn-ink)' }}>none chosen yet</span>)}
      {row('Runner', `${p.provider ?? ''}${model ? ` · ${model}` : p.model ? ` · ${p.model}` : ''}`)}
      {row('Local work', p.localState?.summary || 'none — the VM clones from GitHub')}
      {row('Forwarded', forwarded.length ? forwarded.join(' · ') : 'nothing — your Pixel Office saved connections are used')}
      {!!notes.length && (
        <div style={{ marginTop: 6 }}>
          {notes.map((n, i) => <div key={i} style={{ ...hint, marginTop: 2, color: 'var(--st-warn-ink)' }}>⚠ {n}</div>)}
        </div>
      )}
    </div>
  )
}

function RunProgress({ phase, lines, elapsedMs, prUrl, error, logRef }: {
  phase: 'running' | 'succeeded' | 'failed' | 'cancelled'
  lines: string[]
  elapsedMs: number
  prUrl?: string | null
  error?: string
  logRef: React.RefObject<HTMLDivElement>
}): React.JSX.Element {
  const mins = Math.floor(elapsedMs / 60000)
  const secs = Math.floor((elapsedMs % 60000) / 1000)
  const head =
    phase === 'running' ? `Running on a cloud VM · ${mins}m ${String(secs).padStart(2, '0')}s`
      : phase === 'succeeded' ? 'Done — pull request opened'
        : phase === 'cancelled' ? 'Cancelled'
          : 'The remote run failed'
  const color = phase === 'running' ? 'var(--st-running)' : phase === 'succeeded' ? 'var(--st-done)' : phase === 'cancelled' ? 'var(--tx-3)' : 'var(--st-error-bright)'
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--fs-body)', fontWeight: 600, color }}>
        <Icon name={phase === 'succeeded' ? 'check' : phase === 'failed' ? 'warn' : phase === 'running' ? 'clock' : 'stop'} size={12} color={color} />
        {head}
      </div>
      {prUrl && (
        <a
          href={prUrl}
          onClick={(e) => { e.preventDefault(); void window.api.openExternal(prUrl) }}
          style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-meta)', color: 'var(--accent)', overflowWrap: 'anywhere' }}
        >
          {prUrl}
        </a>
      )}
      {error && phase !== 'succeeded' && <div style={{ ...card, ...errText, borderColor: 'var(--st-error-bd)' }}>{error}</div>}
      <div
        ref={logRef}
        style={{
          ...card, maxHeight: 220, overflowY: 'auto', fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-meta)',
          color: 'var(--tx-3)', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere'
        }}
      >
        {lines.length ? lines.map((l, i) => <div key={i}>{l}</div>) : <div>Starting…</div>}
      </div>
    </div>
  )
}

export default RemoteRunModal
