import React from 'react'
import { Button, InfoTip } from '@renderer/ui'

/**
 * SignInForm — the ONE shared pixel-office credential form (R11 + R12).
 *
 * Both the Office tab and the Make-app tab post the same three fields to the same
 * server; before this they were two hand-rolled forms with divergent label casing
 * (Title Case vs ALL-CAPS) and opposite Connect-button states. This component is
 * the single source: ALL-CAPS field labels (matching the app's section-label
 * convention — SETTINGS / SETUP), and ONE Connect rule — always the live primary
 * blue <Button> (disabled only while connecting); Enter or a click with a missing /
 * malformed field focuses that field and says why right at the button, instead of a
 * greyed button that reads as broken. Token-only styling (theme.css vars); no hardcoded colour.
 *
 * The surrounding copy (title / description) is parametrised so each tab keeps its
 * own voice while the field set + button behave identically.
 *
 * Setup guidance (added): the SERVER URL is validated for http(s) shape (matching
 * Settings' looksValid) so the two connect surfaces agree on strictness; a
 * "Test connection" affordance probes the URL via window.api.officePing BEFORE any
 * credential is typed (real success/error feedback, not a silent server error at
 * submit); an inline InfoTip explains what a Pixel Office is; and the "create an
 * account" link is built-in and never a dead click — when the URL is blank it
 * focuses the field and says so instead of no-opping.
 *
 * First-run order (UX pass): a newcomer sees ONE button. The server is a line of
 * text with a "Change" link (the public host is the default, so a blank field is
 * never an error), and email + password sit behind "Use email and password". The
 * expert's fields are one click away; the beginner never has to pick between them.
 * Both submit callbacks receive the server that will be used, so a blank field
 * means the default instead of a "Enter the Server URL" refusal.
 */

export interface SignInFormProps {
  title: React.ReactNode
  description?: React.ReactNode
  base: string
  email: string
  password: string
  onBase: (v: string) => void
  onEmail: (v: string) => void
  onPassword: (v: string) => void
  /** Email + password sign-in. `server` is the URL to use (never blank). */
  onSubmit: (server: string) => void
  /** One-click OAuth (system browser, PKCE). When set, it is the primary action.
   *  `server` is the URL to use (never blank). */
  onBrowserConnect?: (server: string) => void
  /** Shown while the browser sign-in is waiting. Closes the loopback. */
  onBrowserCancel?: () => void
  browserBusy?: boolean
  loading?: boolean
  error?: string
  submitLabel?: string
  connectingLabel?: string
  basePlaceholder?: string
  emailPlaceholder?: string
  /** Extra content rendered under the built-in create-account line. */
  footer?: React.ReactNode
  /** width of the card (Office uses 380, Make app 340) */
  width?: number
}

/** The public Pixel Office host a solo user can sign up on from a standing start,
 *  and the marketing/sign-up site the create-account link points at when no Server
 *  URL is set yet — so onboarding never dead-ends on a blank field. */
const DEFAULT_BASE = 'https://app.pixeloffice.org'
const PUBLIC_SITE = 'https://pixeloffice.org'

/** http(s)-shape check, mirroring SettingsView2.looksValid — empty is "not yet",
 *  not an error (the Connect button already requires a non-empty base). */
function urlLooksValid(v: string): boolean {
  const s = v.trim()
  if (!s) return true
  try {
    const u = new URL(s)
    return u.protocol === 'https:' || u.protocol === 'http:'
  } catch {
    return false
  }
}

/** The server a blank field stands for: the one set in Settings, else the public host. */
export function effectiveServer(base: string, fallback?: string): string {
  const b = base.trim()
  if (b) return b
  const f = (fallback || '').trim()
  return f && f !== 'https://…' && urlLooksValid(f) ? f : DEFAULT_BASE
}

/** "app.pixeloffice.org" for "https://app.pixeloffice.org/" — what a person calls it. */
export function serverHost(url: string): string {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

const linkButton: React.CSSProperties = {
  background: 'transparent',
  border: 'none',
  padding: 0,
  color: 'var(--accent)',
  fontFamily: 'var(--font-sans)',
  fontSize: 'var(--fs-desc)',
  fontWeight: 600,
  // Underlined: in the Modern skin the accent is ink, so colour alone would not
  // say "this is a link".
  textDecoration: 'underline',
  textUnderlineOffset: 3,
  textDecorationThickness: 1,
  cursor: 'pointer'
}

const fieldLabel: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  fontSize: 'var(--fs-desc)',
  fontWeight: 700,
  letterSpacing: '.09em',
  color: 'var(--tx-4)',
  marginBottom: 5
}
const inputStyle: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '8px 11px',
  background: 'var(--bg-input)',
  border: '1px solid var(--bd-1)',
  borderRadius: 'var(--r-input)',
  color: 'var(--tx-1)',
  fontFamily: 'var(--font-sans)',
  fontSize: 'var(--fs-body)',
  outline: 'none'
}

export function SignInForm({
  title,
  description,
  base,
  email,
  password,
  onBase,
  onEmail,
  onPassword,
  onSubmit,
  onBrowserConnect,
  onBrowserCancel,
  browserBusy = false,
  loading = false,
  error,
  submitLabel = 'Connect',
  connectingLabel = 'Connecting…',
  basePlaceholder = 'https://app.pixeloffice.org',
  emailPlaceholder = 'you@example.com',
  footer,
  width = 380
}: SignInFormProps): React.JSX.Element {
  const baseRef = React.useRef<HTMLInputElement>(null)
  const [testing, setTesting] = React.useState(false)
  const [test, setTest] = React.useState<{ ok: boolean; msg: string } | null>(null)
  const emailRef = React.useRef<HTMLInputElement>(null)
  const passwordRef = React.useRef<HTMLInputElement>(null)
  // Why the last submit attempt was refused (missing/malformed field). Cleared on edit.
  const [missing, setMissing] = React.useState<string | null>(null)
  // With a browser sign-in on offer, the two expert paths start folded away.
  const [serverOpen, setServerOpen] = React.useState(false)
  const [emailOpen, setEmailOpen] = React.useState(!onBrowserConnect)
  // Which action the user last pressed, so its answer shows AT that button.
  const [lastAction, setLastAction] = React.useState<'browser' | 'email'>(onBrowserConnect ? 'browser' : 'email')

  const baseValid = urlLooksValid(base)
  const baseMalformed = base.trim() !== '' && !baseValid
  const server = effectiveServer(base, basePlaceholder)
  const host = serverHost(server)
  const isDefaultServer = server.replace(/\/+$/, '') === DEFAULT_BASE
  const showServerField = serverOpen || baseMalformed
  const showEmail = emailOpen || !onBrowserConnect

  // Clear any prior test result when the URL changes.
  const onBaseChange = (v: string): void => {
    if (test) setTest(null)
    setMissing(null)
    onBase(v)
  }

  const refuseBadServer = (): boolean => {
    if (!baseMalformed) return false
    setMissing('The server address must start with https://')
    setServerOpen(true)
    window.setTimeout(() => baseRef.current?.focus(), 0)
    return true
  }

  const browser = (): void => {
    if (!onBrowserConnect || loading || browserBusy) return
    setLastAction('browser')
    if (refuseBadServer()) return
    setMissing(null)
    onBrowserConnect(server)
  }

  const submit = (): void => {
    if (loading) return
    // Enter in the server field with the email part folded away = the browser path.
    if (!showEmail) { browser(); return }
    setLastAction('email')
    if (refuseBadServer()) return
    if (!email) {
      setMissing('Enter your email.')
      emailRef.current?.focus()
    } else if (!password) {
      setMissing('Enter your password.')
      passwordRef.current?.focus()
    } else {
      setMissing(null)
      onSubmit(server)
    }
  }

  const testConnection = React.useCallback(async (): Promise<void> => {
    if (!baseValid) {
      setTest({ ok: false, msg: 'That doesn’t look like an http(s) URL.' })
      return
    }
    setTesting(true)
    setTest(null)
    try {
      const r = (await window.api.officePing(server)) as { ok?: true; error?: string }
      setTest(r?.ok ? { ok: true, msg: 'Reachable — this is a Pixel Office.' } : { ok: false, msg: r?.error || 'Could not reach that server.' })
    } catch (e) {
      setTest({ ok: false, msg: String((e as Error)?.message ?? e) })
    } finally {
      setTesting(false)
    }
  }, [server, baseValid])

  // Never a dead click: the public Pixel Office site explains it and signs a solo
  // user (no team, no admin) up; a custom server opens that server instead.
  const openSignUp = (): void => {
    void window.api.openExternal(isDefaultServer || baseMalformed ? PUBLIC_SITE : server)
  }

  const problem = missing ?? error
  const problemLine = (
    <div
      role="alert"
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 7,
        color: 'var(--st-error-bright)',
        fontSize: 'var(--fs-meta)',
        margin: '8px 0 0',
        lineHeight: 1.45
      }}
    >
      <span aria-hidden style={{ fontWeight: 700 }}>
        !
      </span>{' '}
      <span>{problem}</span>
    </div>
  )

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        height: '100%',
        // Short windows (1024×700): the card scrolls inside its area instead of
        // being cut off above and below.
        overflowY: 'auto',
        padding: 16,
        boxSizing: 'border-box',
        background: 'var(--bg-0)',
        fontFamily: 'var(--font-sans)'
      }}
    >
      <style>{`.signin-input:focus{border-color:var(--accent)!important;box-shadow:0 0 0 3px var(--accent-tint)}
.signin-link:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:3px}
.signin-reveal{animation:signin-reveal .22s ease-out}
@keyframes signin-reveal{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion: reduce){.signin-reveal{animation:none}}`}</style>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
        style={{
          width,
          maxWidth: '100%',
          margin: 'auto',
          background: 'var(--bg-panel)',
          border: '1px solid var(--bd-strong)',
          borderRadius: 'var(--r-modal)',
          padding: 24,
          boxShadow: 'var(--shadow-modal)'
        }}
      >
        <h2 style={{ margin: '0 0 8px', fontSize: 'var(--fs-panel-title)', fontWeight: 700, color: 'var(--tx-hi)', display: 'flex', alignItems: 'center', gap: 6 }}>
          {title}
          <InfoTip label="Pixel Office" width={260}>
            A Pixel Office is an optional shared team server — a room of remote agents you and your teammates can watch, message, and steer together. You need an account on the server; agents can also run locally without one.
          </InfoTip>
        </h2>
        {description && (
          <p style={{ margin: '0 0 16px', fontSize: 'var(--fs-meta)', color: 'var(--tx-3)', lineHeight: 1.55 }}>
            {description}
          </p>
        )}

        {onBrowserConnect && (
          <>
            <Button variant="cta" type="button" block disabled={loading || browserBusy} onClick={browser}>
              {browserBusy ? 'Waiting for your browser…' : 'Sign in with your browser'}
            </Button>
            {browserBusy && (
              <p role="status" className="signin-reveal" style={{ margin: '8px 0 0', fontSize: 'var(--fs-desc)', color: 'var(--tx-3)', lineHeight: 1.45 }}>
                A sign-in page opened in your browser. Finish there and this window continues by itself.
              </p>
            )}
            {browserBusy && onBrowserCancel && (
              <Button variant="secondary" type="button" block onClick={() => onBrowserCancel()} style={{ marginTop: 8 }}>
                Cancel
              </Button>
            )}
            {problem && lastAction === 'browser' && !browserBusy && problemLine}
            {!browserBusy && (
              <p style={{ margin: '8px 0 0', fontSize: 'var(--fs-desc)', color: 'var(--tx-4)', lineHeight: 1.45 }}>
                Sign in or create a free account. The app never sees your password.
              </p>
            )}
          </>
        )}

        {/* The server, as a line of text. The public host is the default, so a
            newcomer has nothing to type or choose here. */}
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '4px 8px', marginTop: 16, fontSize: 'var(--fs-desc)', color: 'var(--tx-3)' }}>
          <span>
            Server: <strong style={{ color: 'var(--tx-1)', fontWeight: 600 }}>{host}</strong>
          </span>
          <button
            type="button"
            className="signin-link"
            aria-expanded={showServerField}
            onClick={() => {
              setServerOpen((v) => !v)
              if (!showServerField) window.setTimeout(() => baseRef.current?.focus(), 0)
            }}
            style={linkButton}
          >
            {showServerField ? 'Done' : 'Change'}
          </button>
          <InfoTip label="Server" width={250} side="left">
            Where your Pixel Office lives. <code>app.pixeloffice.org</code> is the public one anyone can sign up on. Change it only if your team gave you another address or you host your own.
          </InfoTip>
        </div>
        {showServerField && (
          <label className="signin-reveal" style={{ display: 'block', marginTop: 8 }}>
            <span style={fieldLabel}>SERVER ADDRESS</span>
            <input
              ref={baseRef}
              className="signin-input"
              type="text"
              value={base}
              onChange={(e) => onBaseChange(e.target.value)}
              placeholder={effectiveServer('', basePlaceholder)}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              style={{ ...inputStyle, fontFamily: 'var(--font-mono)', borderColor: baseMalformed ? 'var(--st-error-bd)' : 'var(--bd-1)' }}
            />
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '4px 12px', marginTop: 8 }}>
              <button type="button" className="signin-link" onClick={() => void testConnection()} disabled={testing} style={{ ...linkButton, cursor: testing ? 'default' : 'pointer' }}>
                {testing ? 'Testing…' : 'Test connection'}
              </button>
              {base.trim() !== '' && (
                <button type="button" className="signin-link" onClick={() => onBaseChange('')} style={linkButton}>
                  Use {serverHost(effectiveServer('', basePlaceholder))}
                </button>
              )}
              {(baseMalformed || test) && (
                <span
                  role="status"
                  style={{
                    fontSize: 'var(--fs-desc)',
                    lineHeight: 1.35,
                    color: baseMalformed || test?.ok === false ? 'var(--st-error-bright)' : 'var(--st-good-ink)'
                  }}
                >
                  {baseMalformed ? 'That doesn’t look like an http(s) URL.' : test?.ok ? '✓ ' + test.msg : test?.msg}
                </span>
              )}
            </div>
          </label>
        )}

        {onBrowserConnect && (
          <div style={{ marginTop: 16, paddingTop: 16, borderTop: '1px solid var(--bd-1)' }}>
            <button
              type="button"
              className="signin-link"
              aria-expanded={showEmail}
              onClick={() => {
                setEmailOpen((v) => !v)
                if (!showEmail) window.setTimeout(() => emailRef.current?.focus(), 0)
              }}
              style={linkButton}
            >
              {showEmail ? 'Hide email and password' : 'Use email and password instead'}
            </button>
          </div>
        )}

        {showEmail && (
          <div className={onBrowserConnect ? 'signin-reveal' : undefined} style={{ marginTop: onBrowserConnect ? 12 : 16 }}>
            <label style={{ display: 'block', marginBottom: 12 }}>
              <span style={fieldLabel}>EMAIL</span>
              <input
                ref={emailRef}
                className="signin-input"
                type="email"
                autoComplete="username"
                value={email}
                onChange={(e) => {
                  setMissing(null)
                  onEmail(e.target.value)
                }}
                placeholder={emailPlaceholder}
                style={inputStyle}
              />
            </label>
            <label style={{ display: 'block' }}>
              <span style={fieldLabel}>PASSWORD</span>
              <input
                ref={passwordRef}
                className="signin-input"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => {
                  setMissing(null)
                  onPassword(e.target.value)
                }}
                style={inputStyle}
              />
            </label>
            {problem && (lastAction === 'email' || !onBrowserConnect) && problemLine}
            <Button variant={onBrowserConnect ? 'secondary' : 'primary'} type="submit" block disabled={loading || browserBusy} style={{ marginTop: 12 }}>
              {loading ? connectingLabel : onBrowserConnect ? 'Sign in with email' : submitLabel}
            </Button>
          </div>
        )}

        {/* Create-account line — never a dead click (see openSignUp). */}
        <p style={{ margin: '16px 0 0', fontSize: 'var(--fs-desc)', color: 'var(--tx-4)', lineHeight: 1.45 }}>
          No account yet?{' '}
          <button type="button" className="signin-link" onClick={openSignUp} style={linkButton}>
            {isDefaultServer ? 'See what a Pixel Office is and sign up' : `Open ${host}`}
          </button>
        </p>
        {footer && <div style={{ marginTop: 16 }}>{footer}</div>}
      </form>
    </div>
  )
}

export default SignInForm
