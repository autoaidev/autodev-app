import React from 'react'
import { Button, InfoTip } from '@renderer/ui'
import { isAuthProviders, type AuthProviders, type SocialVia } from '../../../../shared/authProviders'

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
 *
 * When that server says Google or GitHub sign-in is on (`/api/auth/providers`),
 * those are the first buttons — the same labels as app.pixeloffice.org. They run
 * the same browser connect, starting at the provider. A server that doesn't say
 * so keeps the single "Sign in with your browser" button.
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
   *  `server` is the URL to use (never blank). `via` is Google or GitHub when
   *  the user picked that provider; omitted for the office's own sign-in page. */
  onBrowserConnect?: (server: string, via?: SocialVia) => void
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
  const [lastAction, setLastAction] = React.useState<'browser' | 'google' | 'github' | 'email'>(onBrowserConnect ? 'browser' : 'email')
  // What this server offers. Null until it answers — and on any failure — so we
  // never show "Continue with Google" for a server that didn't say yes.
  const [providers, setProviders] = React.useState<AuthProviders | null>(null)

  const baseValid = urlLooksValid(base)
  const baseMalformed = base.trim() !== '' && !baseValid
  const server = effectiveServer(base, basePlaceholder)
  const host = serverHost(server)
  const isDefaultServer = server.replace(/\/+$/, '') === DEFAULT_BASE
  const showServerField = serverOpen || baseMalformed
  const showEmail = emailOpen || !onBrowserConnect
  const showGoogle = !!providers?.google
  const showGithub = !!providers?.github
  const showSocial = showGoogle || showGithub
  // Boolean, not the callback. Callers pass a fresh function every render; depending
  // on that would clear the buttons and refetch on every parent update.
  const browserOffered = !!onBrowserConnect
  const providersServer = React.useRef<string | null>(null)

  // Ask the chosen server which social buttons to show. The first load for a server
  // is immediate. A later edit waits a beat so a half-typed address does not fetch,
  // and the previous host's Google button is cleared at once.
  React.useEffect(() => {
    if (!browserOffered || baseMalformed) {
      setProviders(null)
      return
    }
    let cancelled = false
    const sameServer = providersServer.current === server
    const delay = providersServer.current === null || sameServer ? 0 : 250
    if (providersServer.current !== null && !sameServer) setProviders(null)
    providersServer.current = server
    const timer = window.setTimeout(() => {
      const load = window.api?.officeAuthProviders
      if (!load) return
      void load(server).then(
        (p) => {
          if (cancelled) return
          setProviders(isAuthProviders(p) ? { google: p.google, github: p.github, signup: p.signup } : null)
        },
        () => { if (!cancelled) setProviders(null) }
      )
    }, delay)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [browserOffered, baseMalformed, server])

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

  const browser = (via?: SocialVia): void => {
    if (!onBrowserConnect || loading || browserBusy) return
    setLastAction(via ?? 'browser')
    if (refuseBadServer()) return
    setMissing(null)
    onBrowserConnect(server, via)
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
.signin-social{box-sizing:border-box;display:flex;align-items:center;justify-content:center;gap:10px;width:100%;min-height:44px;padding:10px 14px;border-radius:var(--r-button);border:1px solid var(--bd-strong);background:var(--bg-panel);color:var(--tx-1);font-family:var(--font-sans);font-size:var(--fs-body);font-weight:600;line-height:1.2;cursor:pointer}
.signin-social:hover:not(:disabled){border-color:var(--accent)}
.signin-social:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.signin-social:disabled{cursor:not-allowed;opacity:.55}
.signin-social-mark{flex:none;display:block}
.signin-or{display:flex;align-items:center;gap:10px;margin:10px 0 0;color:var(--tx-4);font-size:11px;letter-spacing:.04em}
.signin-or:before,.signin-or:after{content:"";flex:1;height:1px;background:var(--bd-1)}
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
            {showSocial && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {showGoogle && (
                  <button type="button" className="signin-social" disabled={loading || browserBusy} onClick={() => browser('google')}>
                    <GoogleMark />
                    {browserBusy && lastAction === 'google' ? 'Waiting for your browser…' : 'Continue with Google'}
                  </button>
                )}
                {showGithub && (
                  <button type="button" className="signin-social" disabled={loading || browserBusy} onClick={() => browser('github')}>
                    <GitHubMark />
                    {browserBusy && lastAction === 'github' ? 'Waiting for your browser…' : 'Continue with GitHub'}
                  </button>
                )}
              </div>
            )}
            {showSocial && <div className="signin-or" role="separator">or</div>}
            <Button variant={showSocial ? 'secondary' : 'cta'} type="button" block disabled={loading || browserBusy} onClick={() => browser()} style={showSocial ? { marginTop: 10 } : undefined}>
              {browserBusy && lastAction === 'browser' ? 'Waiting for your browser…' : 'Sign in with your browser'}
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
            {problem && lastAction !== 'email' && !browserBusy && problemLine}
            {!browserBusy && (
              <p style={{ margin: '8px 0 0', fontSize: 'var(--fs-desc)', color: 'var(--tx-4)', lineHeight: 1.45 }}>
                {providers?.signup === false
                  ? 'Sign in with an existing account. The app never sees your password.'
                  : showSocial
                    ? 'Or sign in on the office page. The app never sees your password.'
                    : 'Sign in or create a free account. The app never sees your password.'}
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

        {/* Create-account line — never a dead click (see openSignUp). Hidden when
            this server has said sign-up is closed; an unknown server keeps the link. */}
        {providers && providers.signup === false ? (
          <p style={{ margin: '16px 0 0', fontSize: 'var(--fs-desc)', color: 'var(--tx-4)', lineHeight: 1.45 }}>
            Sign-up is closed on this server. Use an existing account.
          </p>
        ) : (
          <p style={{ margin: '16px 0 0', fontSize: 'var(--fs-desc)', color: 'var(--tx-4)', lineHeight: 1.45 }}>
            No account yet?{' '}
            <button type="button" className="signin-link" onClick={openSignUp} style={linkButton}>
              {isDefaultServer ? 'See what a Pixel Office is and sign up' : `Open ${host}`}
            </button>
          </p>
        )}
        {footer && <div style={{ marginTop: 16 }}>{footer}</div>}
      </form>
    </div>
  )
}

/** The same marks as app.pixeloffice.org's sign-in buttons. Decorative. */
function GoogleMark(): React.JSX.Element {
  return (
    <svg className="signin-social-mark" viewBox="0 0 48 48" width="18" height="18" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.3 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.7-.4-3.5z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 16 19 12 24 12c3.1 0 5.8 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.6 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.3 0-9.7-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.3 4.2-4.2 5.6l6.2 5.2C37.4 38.4 44 34 44 24c0-1.3-.1-2.7-.4-3.5z" />
    </svg>
  )
}

function GitHubMark(): React.JSX.Element {
  return (
    <svg className="signin-social-mark" viewBox="0 0 16 16" width="18" height="18" aria-hidden="true">
      <path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
    </svg>
  )
}

export default SignInForm
