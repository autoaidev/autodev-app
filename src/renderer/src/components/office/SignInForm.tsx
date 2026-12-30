import { SecretInput } from '@renderer/ui/SecretInput'
import React from 'react'
import { Button, InfoTip } from '@renderer/ui'
import { isWindowActive, subscribeWindowActive } from '@renderer/services/windowFocus'
import {
  authProvidersOrigin,
  isAuthProviders,
  providersFetchDelay,
  SIGNIN_SIGNUP_CLOSED,
  signInBrowserNote,
  signInProblemSlot,
  type AuthProviders,
  type SocialVia
} from '../../../../shared/authProviders'
import { ssoContinueName } from '../../../../shared/ssoAuth'
import { discoverSso } from '@renderer/services/officeService'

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
  /** Password login returned 403 sso_required. Show Continue with SSO and hide the password. */
  ssoRequired?: boolean
  /** Provider name from that 403, when the server sent one. */
  ssoIdpName?: string | null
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
  ssoRequired = false,
  ssoIdpName = null,
  footer,
  width = 380
}: SignInFormProps): React.JSX.Element {
  const baseRef = React.useRef<HTMLInputElement>(null)
  const [testing, setTesting] = React.useState(false)
  const [test, setTest] = React.useState<{ ok: boolean; msg: string } | null>(null)
  const emailRef = React.useRef<HTMLInputElement>(null)
  const passwordRef = React.useRef<HTMLInputElement>(null)
  const ssoButtonRef = React.useRef<HTMLButtonElement>(null)
  // Why the last submit attempt was refused (missing/malformed field). Cleared on edit.
  const [missing, setMissing] = React.useState<string | null>(null)
  // With a browser sign-in on offer, the two expert paths start folded away.
  const [serverOpen, setServerOpen] = React.useState(false)
  const [emailOpen, setEmailOpen] = React.useState(!onBrowserConnect)
  // Which action the user last pressed, so its answer shows AT that button.
  const [lastAction, setLastAction] = React.useState<'browser' | 'google' | 'github' | 'email' | 'sso'>(onBrowserConnect ? 'browser' : 'email')
  // Email is asked first. Password (or Continue with SSO) appears only after discover.
  const [emailPhase, setEmailPhase] = React.useState<'ask' | 'checking' | 'password' | 'sso'>('ask')
  const [ssoEnforced, setSsoEnforced] = React.useState(false)
  const [ssoName, setSsoName] = React.useState<string | null>(null)
  const [ssoLabel, setSsoLabel] = React.useState<string | null>(null)
  const discoverGen = React.useRef(0)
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
  // The server field. While it is focused, a half-typed address must not fetch.
  const [serverFocused, setServerFocused] = React.useState(false)
  // Bumped when the window becomes active, so a cached providers answer is re-checked.
  const [recheck, setRecheck] = React.useState(0)
  // The first load (the card opening) and a focus/blur re-check skip the success cache.
  const wantFresh = React.useRef(true)

  React.useEffect(() => {
    return subscribeWindowActive(() => {
      if (!isWindowActive()) return
      wantFresh.current = true
      setRecheck((n) => n + 1)
    })
  }, [])

  // Ask only when the address is a real http(s) origin, and only once the field
  // is blurred or has been idle. A half-typed value fetches nothing, and the
  // previous host's buttons are cleared at once.
  React.useEffect(() => {
    const delay = providersFetchDelay({
      browserOffered,
      typed: base,
      server,
      fieldFocused: serverFocused
    })
    if (delay === null) {
      providersServer.current = null
      setProviders(null)
      return
    }
    const origin = authProvidersOrigin(server)
    if (providersServer.current !== origin) {
      providersServer.current = origin
      setProviders(null)
    }
    let cancelled = false
    // Captured here, cleared only when THIS read is the one we show. A read
    // that loses the race (the server field is filled in after the card mounts,
    // or the window refocuses mid-request) must not spend the fresh bypass —
    // the replacement read would otherwise take the 3-minute cache.
    const fresh = wantFresh.current
    const timer = window.setTimeout(() => {
      const load = window.api?.officeAuthProviders
      if (!load) return
      void load(server, fresh).then(
        (p) => {
          if (cancelled) return
          wantFresh.current = false
          setProviders(isAuthProviders(p) ? { google: p.google, github: p.github, signup: p.signup } : null)
        },
        () => { if (!cancelled) setProviders(null) }
      )
    }, delay)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [browserOffered, base, server, serverFocused, recheck])

  // A password refusal that means "use SSO" opens the email section so the
  // Continue-with-SSO button is on screen, not folded away.
  React.useEffect(() => {
    if (!ssoRequired) return
    setEmailOpen(true)
    setLastAction('sso')
  }, [ssoRequired])

  const resetEmailStep = (): void => {
    discoverGen.current += 1
    setEmailPhase('ask')
    setSsoEnforced(false)
    setSsoName(null)
    setSsoLabel(null)
  }

  // Clear any prior test result when the URL changes.
  const onBaseChange = (v: string): void => {
    if (test) setTest(null)
    setMissing(null)
    resetEmailStep()
    onBase(v)
  }

  const askDiscover = (): void => {
    if (loading || emailPhase === 'checking') return
    setLastAction('email')
    if (refuseBadServer()) return
    const addr = email.trim()
    if (!addr) {
      setMissing('Enter your email.')
      emailRef.current?.focus()
      return
    }
    const gen = ++discoverGen.current
    setEmailPhase('checking')
    setMissing(null)
    void discoverSso(server, addr).then((d) => {
      if (gen !== discoverGen.current) return
      if (d.failed || !d.sso) {
        setEmailPhase('password')
        setSsoEnforced(false)
        setSsoName(null)
        setSsoLabel(null)
        return
      }
      setEmailPhase('sso')
      setSsoEnforced(d.enforced)
      setSsoName(d.idpName)
      setSsoLabel(d.label)
    })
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

  const continueWithSso = (): void => {
    if (!onBrowserConnect || loading || browserBusy) return
    setLastAction('sso')
    if (refuseBadServer()) return
    setMissing(null)
    onBrowserConnect(server)
  }

  // A 403 sso_required uses the same button as an enforced discover.
  const forcedSso = ssoRequired
  const phase = forcedSso ? 'sso' : emailPhase
  const enforced = forcedSso || (phase === 'sso' && ssoEnforced)
  // A password 403 carries only the provider name. Discover may also send a
  // public label, which is what the button shows when it is present.
  const providerName = ssoContinueName(forcedSso ? null : ssoLabel, forcedSso ? ssoIdpName : ssoName)
  const showPassword = phase === 'password' || (phase === 'sso' && !enforced)
  const showSsoButton = phase === 'sso'

  // The button the user pressed (Continue, or Sign in with email after a 403)
  // is disabled or removed while the answer lands, so focus falls to <body> or
  // stays on a button that now means something else. Put it on the next step.
  // Focus still in the email field (Enter, or typing) is left alone.
  React.useEffect(() => {
    if (phase === 'ask' || phase === 'checking') return
    const active = document.activeElement as HTMLButtonElement | null
    const onOwnSubmit = !!active && active.tagName === 'BUTTON' && active.type === 'submit' && !!emailRef.current && active.form === emailRef.current.form
    if (active && active !== document.body && !onOwnSubmit) return
    if (showSsoButton) ssoButtonRef.current?.focus()
    else if (showPassword) passwordRef.current?.focus()
  }, [phase, showPassword, showSsoButton])

  const submit = (): void => {
    if (loading) return
    // Enter in the server field with the email part folded away = the browser path.
    if (!showEmail) { browser(); return }
    if (phase === 'ask' || phase === 'checking') { askDiscover(); return }
    if (showSsoButton && !showPassword) { continueWithSso(); return }
    setLastAction('email')
    if (refuseBadServer()) return
    if (!email) {
      setMissing('Enter your email.')
      emailRef.current?.focus()
    } else if (showPassword && !password) {
      setMissing('Enter your password.')
      passwordRef.current?.focus()
    } else if (showPassword) {
      setMissing(null)
      onSubmit(server)
    } else {
      continueWithSso()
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
  const problemSlot = lastAction === 'sso'
    ? 'sso'
    : signInProblemSlot(lastAction, { google: showGoogle, github: showGithub })
  const signupClosed = providers?.signup === false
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
/* Google's light sign-in button, in every skin and theme. The standard-colour G
   is specified on white, and these three values are not theme tokens:
   fill #FFFFFF, 1px inside stroke #747775, text #1F1F1F. */
.signin-social.signin-social-google{color-scheme:light;background:#FFFFFF;border:1px solid #747775;color:#1F1F1F}
.signin-social.signin-social-google:hover:not(:disabled){background:#FFFFFF;border-color:#747775;color:#1F1F1F;box-shadow:0 1px 2px rgba(60,64,67,.30),0 1px 3px 1px rgba(60,64,67,.15)}
.signin-social.signin-social-google:disabled{color:#1F1F1F;opacity:.55}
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
                  <>
                    <button type="button" className="signin-social signin-social-google" disabled={loading || browserBusy} onClick={() => browser('google')}>
                      <GoogleMark />
                      {browserBusy && lastAction === 'google' ? 'Waiting for your browser…' : 'Continue with Google'}
                    </button>
                    {problem && problemSlot === 'google' && !browserBusy && problemLine}
                  </>
                )}
                {showGithub && (
                  <>
                    <button type="button" className="signin-social" disabled={loading || browserBusy} onClick={() => browser('github')}>
                      <GitHubMark />
                      {browserBusy && lastAction === 'github' ? 'Waiting for your browser…' : 'Continue with GitHub'}
                    </button>
                    {problem && problemSlot === 'github' && !browserBusy && problemLine}
                  </>
                )}
              </div>
            )}
            {showSocial && <div className="signin-or" role="separator">or</div>}
            <Button variant={showSocial ? 'secondary' : 'cta'} type="button" block disabled={loading || browserBusy} onClick={() => browser()} style={showSocial ? { marginTop: 10 } : undefined}>
              {browserBusy && lastAction === 'browser' ? 'Waiting for your browser…' : 'Sign in with your browser'}
            </Button>
            {problem && problemSlot === 'browser' && !browserBusy && problemLine}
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
            {!browserBusy && (
              <p style={{ margin: '8px 0 0', fontSize: 'var(--fs-desc)', color: 'var(--tx-4)', lineHeight: 1.45 }}>
                {signInBrowserNote(signupClosed, showSocial)}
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
              onFocus={() => setServerFocused(true)}
              onBlur={() => {
                wantFresh.current = true
                setServerFocused(false)
              }}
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
            <label style={{ display: 'block', marginBottom: phase === 'ask' || phase === 'checking' ? 0 : 12 }}>
              <span style={fieldLabel}>EMAIL</span>
              <input
                ref={emailRef}
                className="signin-input"
                type="email"
                autoComplete="username"
                value={email}
                onChange={(e) => {
                  setMissing(null)
                  if (e.target.value.trim() !== email.trim()) resetEmailStep()
                  onEmail(e.target.value)
                }}
                placeholder={emailPlaceholder}
                style={inputStyle}
              />
            </label>
            {showSsoButton && (
              <>
                <button
                  ref={ssoButtonRef}
                  type="button"
                  className="signin-social"
                  disabled={loading || browserBusy}
                  onClick={continueWithSso}
                  style={{ marginTop: 12 }}
                >
                  {browserBusy && lastAction === 'sso' ? 'Waiting for your browser…' : `Continue with ${providerName}`}
                </button>
                {problem && problemSlot === 'sso' && !browserBusy && problemLine}
              </>
            )}
            {showSsoButton && showPassword && <div className="signin-or" role="separator">or</div>}
            {showPassword && (
              <label style={{ display: 'block', marginTop: showSsoButton ? 12 : 0 }}>
                <span style={fieldLabel}>PASSWORD</span>
                {/* SecretInput: the password never becomes a value="…" attribute in the DOM. */}
                <SecretInput
                  ref={passwordRef}
                  className="signin-input"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => {
                    setMissing(null)
                    onPassword(e.target.value)
                  }}
                  style={inputStyle}
                />
              </label>
            )}
            {problem && problemSlot !== 'sso' && (problemSlot === 'email' || !onBrowserConnect) && problemLine}
            {(phase === 'ask' || phase === 'checking' || showPassword) && (
              <Button variant={onBrowserConnect ? 'secondary' : 'primary'} type="submit" block disabled={loading || browserBusy || phase === 'checking'} style={{ marginTop: 12 }}>
                {phase === 'checking' ? 'Checking…' : loading && phase !== 'ask' ? connectingLabel : phase === 'ask' ? 'Continue' : onBrowserConnect ? 'Sign in with email' : submitLabel}
              </Button>
            )}
          </div>
        )}

        {/* Create-account line — never a dead click (see openSignUp). Hidden when
            this server has said sign-up is closed; an unknown server keeps the link. */}
        {signupClosed ? (
          <p style={{ margin: '16px 0 0', fontSize: 'var(--fs-desc)', color: 'var(--tx-4)', lineHeight: 1.45 }}>
            {SIGNIN_SIGNUP_CLOSED}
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

/**
 * Official four-colour Google "G" from Google's product logo
 * (fonts.gstatic.com/s/i/productlogos/googleg/v6/24px.svg). Paths and
 * colours are copied, not redrawn. Decorative.
 */
function GoogleMark(): React.JSX.Element {
  return (
    <svg className="signin-social-mark" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" />
      <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
      <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
      <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
      <path fill="none" d="M1 1h22v22H1z" />
    </svg>
  )
}

/** Official GitHub Octocat mark (octicon-mark-github). Left as GitHub ships it. */
function GitHubMark(): React.JSX.Element {
  return (
    <svg className="signin-social-mark" viewBox="0 0 16 16" width="18" height="18" aria-hidden="true">
      <path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
    </svg>
  )
}

export default SignInForm
