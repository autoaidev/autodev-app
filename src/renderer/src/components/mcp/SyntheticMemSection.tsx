import { SecretInput } from '@renderer/ui/SecretInput'
import React from 'react'
import { Button, Icon, InfoTip, Pill } from '@renderer/ui'
import type { McpCatalogServer, McpListEntry } from '@renderer/lib/mcp'

/**
 * SyntheticMemSection — the app surface for the OPTIONAL SyntheticMem remote MCP
 * server (permanent, provenance-aware agent memory). Mirrors CreativeAppsSection:
 * everything routes through the bundled CLI (the single source of truth). The
 * server URL + auth metadata come from the CLI catalog entry (window.api.mcpCatalog,
 * kind:'remote'); enabling writes the remote server via window.api.mcpApply.
 * Main runs the CLI saver so a bearer is not placed on the command line, and
 * the CLI propagates the server to every provider.
 * This component never hand-writes .mcp.json and never embeds the server URL.
 *
 * ONE-CLICK PERMANENT MEMORY (office characters): when this editor is scoped to an
 * office character (officeSlug + agentId known), the PRIMARY action mints a
 * PERMANENT key via window.api.syntheticMemProvision — the office mints it using the
 * character's own office api_key, so the app never holds SyntheticMem's master key.
 * If SyntheticMem is disabled on that server the mint returns { disabled } and we
 * fall back to the existing free 24h demo-key flow. For LOCAL agents (no office
 * context) the permanent path isn't offered — the paste-your-own-key and 24h demo
 * options stay exactly as before.
 */

const SYNTHETICMEM_ID = 'syntheticmem'

/** Keep a memory MCP URL only when it cannot be downgraded off https (loopback http is the dev exception). */
function secureMemoryUrl(mcpUrl: string | undefined, fallback: string): string {
  if (!mcpUrl) return fallback
  try {
    const u = new URL(mcpUrl)
    if (u.username || u.password) return fallback
    if (u.protocol === 'https:') return u.toString()
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return u.toString()
  } catch { /* not a URL */ }
  return fallback
}

const sectionLabel: React.CSSProperties = {
  fontFamily: 'var(--font-sans)',
  fontSize: 'var(--fs-section)',
  fontWeight: 700,
  letterSpacing: '.11em',
  textTransform: 'uppercase',
  color: 'var(--tx-4)'
}
const fieldInput: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  fontFamily: 'var(--font-mono)',
  fontSize: '11px',
  color: 'var(--tx-1)',
  background: 'var(--bg-input)',
  border: '1px solid var(--bd-1)',
  borderRadius: 'var(--r-input)',
  padding: '6px 8px',
  outline: 'none'
}

/** How the server was last enabled — drives the status line's wording. */
type EnableMode = 'permanent' | 'demo' | 'key'

export function SyntheticMemSection({
  agentPath,
  catalog,
  current,
  officeSlug,
  agentId,
  onMcpChanged
}: {
  agentPath: string
  catalog: McpCatalogServer[]
  current: McpListEntry[]
  /** When scoped to an office character, enables the one-click PERMANENT mint. */
  officeSlug?: string
  agentId?: string
  onMcpChanged: () => void
}): React.JSX.Element | null {
  const entry = React.useMemo(() => catalog.find((s) => s.id === SYNTHETICMEM_ID && s.kind === 'remote'), [catalog])
  const existing = React.useMemo(() => current.find((e) => e.name === SYNTHETICMEM_ID), [current])
  const enabled = !!existing && existing.enabled !== false

  // The permanent one-click path is only possible for an office character (the
  // office mints the key against the character's own api_key).
  const canMintPermanent = !!officeSlug && !!agentId

  const [key, setKey] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [demoBusy, setDemoBusy] = React.useState(false)
  const [permBusy, setPermBusy] = React.useState(false)
  const [oauthBusy, setOauthBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)

  // On an older CLI (no remote catalog entry) hide the section entirely.
  if (!entry) return null

  const auth = entry.auth
  const url = typeof entry.server.url === 'string' ? entry.server.url : ''
  const header = auth?.header || 'Authorization'
  const registerUrl = auth?.registerUrl || 'https://syntheticmem.com/app'
  const formBusy = busy || demoBusy || permBusy
  const anyBusy = formBusy || oauthBusy

  // One-click SyntheticMem OAuth. Main wires the bearer; this only hears the agent name.
  const connectBrowser = async (): Promise<void> => {
    setOauthBusy(true)
    setError(null)
    setNotice(null)
    try {
      let issuer = 'https://syntheticmem.com'
      try { issuer = new URL(url).origin } catch { /* catalog URL missing — public host */ }
      const r = await window.api.syntheticMemOAuth(issuer, agentPath)
      if (!r || !('ok' in r) || !r.ok) {
        setError(('error' in (r ?? {})) ? (r as { error?: string }).error || 'Could not connect SyntheticMem.' : 'Could not connect SyntheticMem.')
        return
      }
      const who = r.agentName?.trim()
      setNotice(who
        ? `Connected ${who} — permanent memory is synced to every provider.`
        : 'Permanent memory enabled — synced to every provider.')
      onMcpChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not connect SyntheticMem.')
    } finally {
      setOauthBusy(false)
    }
  }

  const cancelBrowser = (): void => { void window.api.oauthCancel() }

  const enable = async (useKey: string, mode: EnableMode, mcpUrl?: string): Promise<void> => {
    const k = useKey.trim()
    if (!k) {
      setError('Paste an agt_ key, or enable permanent / demo memory.')
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const wired = secureMemoryUrl(mcpUrl, url)
      const server = { type: 'http' as const, url: wired, headers: { [header]: `Bearer ${k}` } }
      const r = await window.api.mcpApply({ path: agentPath, op: 'add', name: SYNTHETICMEM_ID, server })
      if (!r.ok) {
        setError(r.error || 'Failed to enable SyntheticMem')
        return
      }
      setNotice(
        mode === 'demo'
          ? 'Demo memory enabled (24h) — synced to every provider. Register to keep memories permanently.'
          : mode === 'permanent'
            ? 'Permanent memory enabled — synced to every provider.'
            : 'SyntheticMem enabled — synced to every provider.'
      )
      onMcpChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to enable SyntheticMem')
    } finally {
      setBusy(false)
    }
  }

  const remove = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const r = await window.api.syntheticMemRemove(agentPath)
      if (!r || !('ok' in r) || !r.ok) {
        const message = r && 'error' in r ? r.error : ''
        setError(message || 'Failed to remove SyntheticMem')
        return
      }
      setKey('')
      setNotice(r.warning ? `SyntheticMem removed. ${r.warning}` : 'SyntheticMem removed.')
      onMcpChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to remove SyntheticMem')
    } finally {
      setBusy(false)
    }
  }

  // Free 24h demo key — fetched through the CLI (single source of truth for the
  // endpoint). Fills the field AND enables in one click.
  const getDemoKey = async (): Promise<void> => {
    setDemoBusy(true)
    setError(null)
    setNotice(null)
    try {
      const r = (await window.api.runCli(['mcp', 'demo-key', '--json'], agentPath)) as {
        stdout?: string
        stderr?: string
        code?: number
      }
      let parsed: { key?: string; ttl_hours?: number; error?: string } = {}
      try { parsed = JSON.parse((r?.stdout || '').trim()) } catch { /* fall through */ }
      if (parsed.error || !parsed.key) {
        setError(parsed.error || (r?.stderr || 'Could not fetch a demo key').trim())
        return
      }
      setKey(parsed.key)
      await enable(parsed.key, 'demo')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not fetch a demo key')
    } finally {
      setDemoBusy(false)
    }
  }

  // ONE-CLICK PERMANENT — ask the office to mint a permanent key (using this
  // character's own api_key) and enable it. If SyntheticMem is disabled on that
  // server, fall back to the free 24h demo key so the button still does something.
  const enablePermanent = async (): Promise<void> => {
    if (!officeSlug || !agentId) return
    setPermBusy(true)
    setError(null)
    setNotice(null)
    try {
      const r = await window.api.syntheticMemProvision(officeSlug, agentId)
      if ('ok' in r && r.ok) {
        await enable(r.key, 'permanent')
        return
      }
      if ('disabled' in r && r.disabled) {
        // SyntheticMem isn't enabled on this server — fall back to the demo key.
        setNotice('Permanent memory isn’t available on this server — enabling a free 24h demo key instead.')
        await getDemoKey()
        return
      }
      setError(('error' in r && r.error) || 'Could not enable permanent memory.')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not enable permanent memory.')
    } finally {
      setPermBusy(false)
    }
  }

  return (
    <div style={{ marginTop: 18 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
        <span style={sectionLabel}>Hosted memory</span>
        <InfoTip label="Permanent agent memory" width={300}>
          Optional. SyntheticMem gives this agent permanent, provenance-aware memory + semantic
          recall over a remote MCP server.{' '}
          {canMintPermanent
            ? 'One click mints a permanent key for this character and wires it to every provider through the AutoDev CLI'
            : 'Paste a key or grab a free 24h demo key — enabling propagates the server to every provider through the AutoDev CLI'}
          , not a hand-edit of <code>.mcp.json</code>.
        </InfoTip>
      </div>

      <div
        style={{
          padding: '12px 14px',
          background: 'var(--bg-elev)',
          border: '1px solid var(--bd-1)',
          borderRadius: 'var(--r-card)'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 'var(--fs-body)', fontWeight: 700, color: 'var(--tx-1)' }}>{entry.name}</span>
          <div style={{ marginLeft: 'auto' }}>
            {enabled ? (
              <Pill variant="green" selected>
                <Icon name="check" size={11} /> Enabled
              </Pill>
            ) : (
              <Pill variant="neutral">Optional</Pill>
            )}
          </div>
        </div>

        <div style={{ marginTop: 4, fontSize: 'var(--fs-desc)', color: 'var(--tx-4)', lineHeight: 1.5 }}>
          {entry.description || 'Permanent, provenance-aware memory + semantic recall (remote MCP).'}{' '}
          <a href={registerUrl} target="_blank" rel="noreferrer" style={{ color: 'var(--accent)', fontWeight: 600 }}>
            Register for a permanent key →
          </a>
        </div>

        {!enabled && (
          <div style={{ marginTop: 10 }}>
            <label
              style={{
                display: 'block',
                fontSize: 10,
                fontWeight: 700,
                letterSpacing: '.08em',
                textTransform: 'uppercase',
                color: 'var(--tx-4)',
                marginBottom: 3
              }}
            >
              Agent key (agt_…)
            </label>
            <SecretInput
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder="agt_…"
              spellCheck={false}
              autoComplete="off"
              style={fieldInput}
            />
          </div>
        )}

        <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {enabled ? (
            <Button variant="secondary" size="sm" onClick={() => void remove()} disabled={busy}>
              <Icon name="trash" size={12} />
              {busy ? 'Removing…' : 'Remove'}
            </Button>
          ) : canMintPermanent ? (
            // Office character — the PRIMARY action is the one-click permanent mint.
            <>
              <Button variant="secondary" size="sm" onClick={() => void connectBrowser()} disabled={anyBusy}>
                {oauthBusy ? 'Waiting for the browser…' : 'Connect in browser'}
              </Button>
              {oauthBusy && (
                <Button variant="secondary" size="sm" onClick={cancelBrowser} disabled={formBusy}>
                  Cancel
                </Button>
              )}
              <Button variant="primary" size="sm" onClick={() => void enablePermanent()} disabled={anyBusy}>
                <Icon name="sparkle" size={12} />
                {permBusy ? 'Enabling…' : 'Enable permanent memory'}
              </Button>
              <Button variant="secondary" size="sm" onClick={() => void getDemoKey()} disabled={anyBusy}>
                {demoBusy ? 'Fetching…' : 'Use a 24h demo key'}
              </Button>
              <Button variant="secondary" size="sm" onClick={() => void enable(key, 'key')} disabled={anyBusy || !key.trim()}>
                {busy ? 'Enabling…' : 'Use my key'}
              </Button>
            </>
          ) : (
            // Local agent — no office to mint against: paste a key or grab a demo key.
            <>
              <Button variant="primary" size="sm" onClick={() => void connectBrowser()} disabled={anyBusy}>
                {oauthBusy ? 'Waiting for the browser…' : 'Connect in browser'}
              </Button>
              {oauthBusy && (
                <Button variant="secondary" size="sm" onClick={cancelBrowser} disabled={formBusy}>
                  Cancel
                </Button>
              )}
              <Button variant="secondary" size="sm" onClick={() => void enable(key, 'key')} disabled={anyBusy || !key.trim()}>
                <Icon name="sparkle" size={12} />
                {busy ? 'Enabling…' : 'Enable with my key'}
              </Button>
              <Button variant="secondary" size="sm" onClick={() => void getDemoKey()} disabled={anyBusy}>
                {demoBusy ? 'Fetching…' : 'Get a free 24h demo key'}
              </Button>
            </>
          )}
        </div>

        {error && (
          <div
            style={{
              marginTop: 8,
              padding: '7px 10px',
              background: 'var(--st-error-soft)',
              border: '1px solid var(--st-error-bd)',
              borderRadius: 'var(--r-card)',
              fontSize: 'var(--fs-desc)',
              color: 'var(--st-error-bright, var(--st-error))'
            }}
          >
            {error}
          </div>
        )}
        {notice && !error && (
          <div style={{ marginTop: 8, fontSize: 'var(--fs-desc)', color: 'var(--tx-3)', lineHeight: 1.5 }}>{notice}</div>
        )}
      </div>
    </div>
  )
}

export default SyntheticMemSection
