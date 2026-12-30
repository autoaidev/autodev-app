/**
 * Sign-in form states for single sign-on, and the remote-run sign-in tabs.
 * One React copy (the bundle) drives the real components.
 */
import { test, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { readFileSync } from 'node:fs'
import { importBundled } from './_bundle.mts'

// React decides, once, at import, whether `input` events work. The DOM has to
// exist before the bundle loads or it falls back to an IE property-change path.
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://127.0.0.1/', pretendToBeVisual: true })
const w = dom.window as unknown as Window & typeof globalThis
const globals: Record<string, unknown> = {
  window: w,
  document: w.document,
  HTMLElement: w.HTMLElement,
  HTMLInputElement: w.HTMLInputElement,
  HTMLButtonElement: w.HTMLButtonElement,
  Element: w.Element,
  Node: w.Node,
  DocumentFragment: w.DocumentFragment,
  MutationObserver: w.MutationObserver,
  Event: w.Event,
  InputEvent: w.InputEvent,
  KeyboardEvent: w.KeyboardEvent,
  MouseEvent: w.MouseEvent,
  getComputedStyle: w.getComputedStyle.bind(w),
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true
}
for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
}
Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true })

const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
  // The focus module arms a 60s idle timer when a DOM exists at import.
  if (typeof ms === 'number' && ms >= 60_000) return realSetTimeout(() => {}, 0)
  return realSetTimeout(fn, ms, ...args)
}) as typeof setTimeout
const ui = await importBundled<typeof import('./_ssoFormRender.tsx')>('test/_ssoFormRender.tsx')
globalThis.setTimeout = realSetTimeout
const { React, createRoot, SignInForm, discoverSso, connect, RemoteRunModal, AppActionsProvider } = ui

type Discover = { sso: boolean; enforced: boolean; idpName: string | null; failed: boolean }
type BrowserCall = { server: string; via?: string }
type Api = Record<string, (...args: never[]) => unknown>

const calls = {
  discover: [] as string[],
  browser: [] as BrowserCall[],
  submit: [] as string[],
  login: [] as unknown[],
  remote: [] as Array<Record<string, unknown>>
}

function installApi(discover?: (base: string, email: string) => Promise<unknown>): void {
  const api: Api = {
    getSettings: async () => ({}),
    officeStatus: async () => ({ connected: false }),
    officeAutoConnect: async () => false,
    officeAgents: async () => [],
    officeCloudAgents: async () => ({ state: 'signed-out' }),
    officeLogin: async (...args: unknown[]) => {
      calls.login.push(args)
      return { error: 'Wrong password.' }
    },
    officeOAuth: async () => ({ error: 'not used' }),
    officePing: async () => ({ ok: true }),
    openExternal: async () => {},
    oauthCancel: async () => {},
    remoteStatus: async () => ({ ok: true, loggedIn: false, url: null, defaultOffice: null }),
    remoteLogin: async (req: Record<string, unknown>) => {
      calls.remote.push(req)
      return { ok: true, loggedIn: true, url: req.url, defaultOffice: null }
    },
    remotePlan: async () => ({ error: 'not used' }),
    onRemoteProgress: () => () => {},
    listModels: async () => [],
    onModelsChanged: () => () => {}
  }
  if (discover) {
    api.officeSsoDiscover = async (base: string, email: string) => {
      calls.discover.push(email)
      return discover(base, email)
    }
  }
  ;(w as unknown as { api: Api }).api = api
}

installApi(async () => ({ sso: false, enforced: false, idpName: null, failed: true }))

function byText(root: ParentNode, text: string): HTMLElement | undefined {
  return [...root.querySelectorAll('button')].find((b) => (b.textContent ?? '').replace(/\s+/g, ' ').trim() === text) as HTMLElement | undefined
}

function passwordField(root: ParentNode): HTMLInputElement | null {
  return root.querySelector('input[type="password"]')
}

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
}

const roots: Array<{ unmount: () => void }> = []
after(() => {
  for (const r of roots) r.unmount()
  w.close()
})

function mountForm(opts: {
  browser?: boolean
  ssoRequired?: boolean
  ssoIdpName?: string | null
  error?: string
  email?: string
  clearSsoOnEmail?: boolean
} = {}): HTMLElement {
  calls.discover.length = 0
  calls.browser.length = 0
  calls.submit.length = 0
  const host = w.document.createElement('div')
  w.document.body.appendChild(host)
  const root = createRoot(host)
  const browser = opts.browser !== false
  function App(): React.ReactElement {
    const [email, setEmail] = React.useState(opts.email ?? 'ada@example.com')
    const [password, setPassword] = React.useState('')
    const [base, setBase] = React.useState('https://office.example')
    const [ssoRequired, setSsoRequired] = React.useState(!!opts.ssoRequired)
    const [ssoIdpName, setSsoIdpName] = React.useState<string | null>(opts.ssoIdpName ?? null)
    return React.createElement(SignInForm, {
      title: 'Sign in',
      base,
      email,
      password,
      onBase: (v: string) => {
        setBase(v)
        if (opts.clearSsoOnEmail) { setSsoRequired(false); setSsoIdpName(null) }
      },
      onEmail: (v: string) => {
        setEmail(v)
        if (opts.clearSsoOnEmail && v.trim() !== email.trim()) { setSsoRequired(false); setSsoIdpName(null) }
      },
      onPassword: setPassword,
      onSubmit: (server: string) => { calls.submit.push(server) },
      onBrowserConnect: browser ? (server: string, via?: string) => { calls.browser.push({ server, via }) } : undefined,
      ssoRequired,
      ssoIdpName,
      error: opts.error
    })
  }
  root.render(React.createElement(App))
  roots.push(root)
  return host
}

async function renderForm(opts: Parameters<typeof mountForm>[0] = {}): Promise<HTMLElement> {
  const host = mountForm(opts)
  await settle()
  return host
}

async function click(el: HTMLElement | undefined, label: string): Promise<void> {
  assert.ok(el, `missing button ${label}`)
  el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }))
  await settle()
}

async function typeInto(el: HTMLInputElement, value: string): Promise<void> {
  const proto = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value')
  proto?.set?.call(el, value)
  el.dispatchEvent(new w.Event('input', { bubbles: true }))
  await settle()
}

/** Which element has focus, as text: a failed strict-equal on DOM nodes would try to print the whole jsdom tree. */
function focusName(): string {
  const a = w.document.activeElement as HTMLElement | null
  if (!a) return 'none'
  return `${a.tagName.toLowerCase()}${(a as HTMLInputElement).type ? `[${(a as HTMLInputElement).type}]` : ''}:${(a.textContent ?? '').trim().slice(0, 30)}`
}

async function openEmail(host: HTMLElement): Promise<void> {
  await click(byText(host, 'Use email and password instead'), 'Use email and password instead')
}

describe('sign-in form states', { concurrency: false }, () => {
test('both sign-in screens pass the SSO result into the shared form', () => {
  for (const rel of ['src/renderer/src/views/OfficeView.tsx', 'src/renderer/src/MakeAppView.tsx']) {
    const src = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
    assert.match(src, /<SignInForm/)
    assert.match(src, /ssoRequired=\{ssoRequired\}/)
    assert.match(src, /ssoIdpName=\{ssoIdp\}/)
    assert.match(src, /onBrowserConnect=/)
  }
  const form = readFileSync(new URL('../src/renderer/src/components/office/SignInForm.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(form, /useSkin|data-skin/)
})

test('email is asked first and discover is not called until Continue', async () => {
  const host = await renderForm()
  assert.equal(passwordField(host), null)
  assert.equal(byText(host, 'Continue'), undefined)
  assert.equal(calls.discover.length, 0)
  await openEmail(host)
  assert.ok(host.querySelector('input[type="email"]'))
  assert.equal(passwordField(host), null)
  assert.ok(byText(host, 'Continue'))
  assert.equal(byText(host, 'Sign in with email'), undefined)
  assert.equal(calls.discover.length, 0)
})

test('a failed discover shows email and password and no SSO button', async () => {
  installApi(async () => { throw new Error('offline') })
  const host = await renderForm()
  await openEmail(host)
  await click(byText(host, 'Continue'), 'Continue')
  assert.equal(calls.discover.length, 1)
  assert.ok(passwordField(host))
  assert.equal(byText(host, 'Continue with SSO'), undefined)
  assert.ok(byText(host, 'Sign in with email'))
})

test('sso:false keeps email and password', async () => {
  installApi(async () => ({ success: true, data: { sso: false, enforced: true, idp_name: 'Okta' } }))
  const host = await renderForm()
  await openEmail(host)
  await click(byText(host, 'Continue'), 'Continue')
  assert.ok(passwordField(host))
  assert.equal([...host.querySelectorAll('button')].some((b) => /Continue with/.test(b.textContent ?? '')), false)
  assert.ok(byText(host, 'Sign in with email'))
})

test('optional SSO shows Continue with the provider and still asks for a password', async () => {
  installApi(async () => ({ success: true, data: { sso: true, idp_name: 'Okta' } }))
  const host = await renderForm()
  await openEmail(host)
  await click(byText(host, 'Continue'), 'Continue')
  assert.ok(byText(host, 'Continue with Okta'))
  assert.ok(passwordField(host))
  assert.ok(host.querySelector('[role="separator"]'))
  await click(byText(host, 'Sign in with email'), 'Sign in with email')
  assert.equal(calls.submit.length, 0)
  assert.match(host.textContent ?? '', /Enter your password/)
  const pw = passwordField(host)
  assert.ok(pw)
  await typeInto(pw, 's3cret')
  await click(byText(host, 'Sign in with email'), 'Sign in with email')
  assert.deepEqual(calls.submit, ['https://office.example'])
  assert.equal(calls.browser.length, 0)
})

test('enforced SSO hides the password and Continue with the provider opens the browser', async () => {
  let release!: (v: unknown) => void
  const pending = new Promise((r) => { release = r })
  installApi(() => pending)
  const host = await renderForm()
  await openEmail(host)
  await click(byText(host, 'Continue'), 'Continue')
  assert.ok(byText(host, 'Checking…'))
  assert.equal(passwordField(host), null)
  release({ success: true, data: { sso: true, enforced: true, idp_name: 'Okta' } })
  await settle()
  assert.ok(byText(host, 'Continue with Okta'))
  assert.equal(passwordField(host), null)
  assert.equal(byText(host, 'Sign in with email'), undefined)
  assert.equal(byText(host, 'Continue'), undefined)
  await click(byText(host, 'Continue with Okta'), 'Continue with Okta')
  assert.deepEqual(calls.browser, [{ server: 'https://office.example', via: undefined }])
  assert.equal(calls.submit.length, 0)
})

test('discover label with no provider name is the Continue button', async () => {
  installApi(async () => ({ success: true, data: { sso: true, enforced: true, label: "your organization's single sign-on" } }))
  const host = await renderForm()
  await openEmail(host)
  await click(byText(host, 'Continue'), 'Continue')
  assert.ok(byText(host, "Continue with your organization's single sign-on"))
  assert.equal(passwordField(host), null)
})

test('discover with neither label nor provider name says Continue with SSO', async () => {
  installApi(async () => ({ success: true, data: { sso: true, enforced: true } }))
  const host = await renderForm()
  await openEmail(host)
  await click(byText(host, 'Continue'), 'Continue')
  assert.ok(byText(host, 'Continue with SSO'))
  assert.equal(passwordField(host), null)
})

test('a public label wins over the provider name on the Continue button', async () => {
  installApi(async () => ({ success: true, data: { sso: true, enforced: true, idp_name: 'Okta', label: 'Company SSO' } }))
  const host = await renderForm()
  await openEmail(host)
  await click(byText(host, 'Continue'), 'Continue')
  assert.ok(byText(host, 'Continue with Company SSO'))
  assert.equal(byText(host, 'Continue with Okta'), undefined)
})

test('a missing or unsafe provider name is just SSO', async () => {
  installApi(async () => ({ success: true, data: { sso: true, enforced: true, idp_name: '<img>' } }))
  const host = await renderForm()
  await openEmail(host)
  await click(byText(host, 'Continue'), 'Continue')
  assert.ok(byText(host, 'Continue with SSO'))
  assert.equal(passwordField(host), null)
})

test('403 sso_required shows the same Continue with SSO button and hides the password', async () => {
  const host = await renderForm({ ssoRequired: true, ssoIdpName: 'Okta', error: 'Use your company login.' })
  assert.equal(byText(host, 'Use email and password instead'), undefined)
  assert.ok(byText(host, 'Continue with Okta'))
  assert.equal(passwordField(host), null)
  assert.match(host.textContent ?? '', /Use your company login/)
  await click(byText(host, 'Continue with Okta'), 'Continue with Okta')
  assert.deepEqual(calls.browser, [{ server: 'https://office.example', via: undefined }])
})

test('editing the email after SSO returns to the email step and drops a stale answer', async () => {
  let release!: (v: unknown) => void
  const pending = new Promise((r) => { release = r })
  installApi(() => pending)
  const host = await renderForm({ ssoRequired: true, ssoIdpName: 'Okta', clearSsoOnEmail: true, email: 'ada@example.com' })
  assert.ok(byText(host, 'Continue with Okta'))
  const email = host.querySelector('input[type="email"]') as HTMLInputElement
  await typeInto(email, 'other@example.com')
  assert.equal(byText(host, 'Continue with Okta'), undefined)
  assert.equal(passwordField(host), null)
  assert.ok(byText(host, 'Continue'))
  await click(byText(host, 'Continue'), 'Continue')
  assert.ok(byText(host, 'Checking…'))
  await typeInto(email, 'third@example.com')
  release({ success: true, data: { sso: true, enforced: true, idp_name: 'Okta' } })
  await settle()
  assert.equal(byText(host, 'Continue with Okta'), undefined)
  assert.equal(passwordField(host), null)
  assert.ok(byText(host, 'Continue'))
})

test('a trailing space keeps forced SSO, and editing the server drops it', async () => {
  const host = await renderForm({ ssoRequired: true, ssoIdpName: 'Okta', clearSsoOnEmail: true, email: 'ada@example.com' })
  const email = host.querySelector('input[type="email"]') as HTMLInputElement
  await typeInto(email, 'ada@example.com ')
  assert.ok(byText(host, 'Continue with Okta'))
  assert.equal(passwordField(host), null)
  await click(byText(host, 'Change'), 'Change')
  const server = host.querySelector('input[type="text"]') as HTMLInputElement
  await typeInto(server, 'https://other.example')
  assert.equal(byText(host, 'Continue with Okta'), undefined)
  assert.equal(passwordField(host), null)
  assert.ok(byText(host, 'Continue'))
})

test('discoverSso and connect map failure, sso:false, and sso_required', async () => {
  installApi()
  delete (w as unknown as { api: Api }).api.officeSsoDiscover
  assert.equal((await discoverSso('https://office.example', 'ada@example.com')).failed, true)
  installApi(async () => { throw new Error('nope') })
  assert.equal((await discoverSso('https://office.example', 'ada@example.com')).failed, true)
  installApi(async () => ({ success: true, data: { sso: false } }))
  const off = await discoverSso('https://office.example', 'ada@example.com')
  assert.deepEqual(off, { sso: false, enforced: false, idpName: null, label: null, failed: false })
  installApi(async () => ({ success: true, data: { sso: true, enforced: true, idp_name: 'Okta' } }))
  const on = await discoverSso('https://office.example', 'ada@example.com')
  assert.equal(on.sso, true)
  assert.equal(on.enforced, true)
  assert.equal(on.idpName, 'Okta')
  assert.equal(on.failed, false)

  ;(w as unknown as { api: Api }).api.officeLogin = async () => ({ error: 'Use Okta.', errorCode: 'sso_required', idpName: 'Okta' })
  const required = await connect('https://office.example', 'ada@example.com', 'secret')
  assert.equal('ssoRequired' in required && required.ssoRequired, true)
  if ('ssoRequired' in required) assert.equal(required.idpName, 'Okta')

  ;(w as unknown as { api: Api }).api.officeLogin = async () => ({ error: 'Wrong password.' })
  const bad = await connect('https://office.example', 'ada@example.com', 'secret')
  assert.equal('ssoRequired' in bad ? bad.ssoRequired : undefined, undefined)
  assert.equal('error' in bad ? bad.error : '', 'Wrong password.')
})

test("remote sign-in uses this app's saved sign-in or a pasted token", async () => {
  installApi()
  calls.remote.length = 0
  // A successful login replaces the form with the task fields. Hold the form
  // until both tabs have been submitted.
  let allowLogin = false
  ;(w as unknown as { api: Api }).api.remoteLogin = async (req: Record<string, unknown>) => {
    calls.remote.push(req)
    if (!allowLogin) return { error: 'Stay on the form.' }
    return { ok: true, loggedIn: true, url: req.url, defaultOffice: null }
  }
  const host = w.document.createElement('div')
  w.document.body.appendChild(host)
  const root = createRoot(host)
  root.render(React.createElement(AppActionsProvider, null,
    React.createElement(RemoteRunModal, {
      open: true,
      onClose: () => {},
      agent: { path: '/tmp/proj', name: 'Demo' }
    })
  ))
  roots.push(root)
  for (let i = 0; i < 20 && !byText(host, "Use this app's sign-in"); i++) await settle()
  assert.ok(byText(host, "Use this app's sign-in"), host.textContent ?? '')
  assert.ok(byText(host, 'Paste a token'))
  assert.equal(passwordField(host), null)
  assert.equal((host.textContent ?? '').includes('Email'), false)
  await click(byText(host, 'Sign in'), 'Sign in')
  assert.equal(calls.remote.length, 1)
  assert.deepEqual(calls.remote[0], { url: 'https://app.pixeloffice.org', useAppToken: true })
  assert.equal('token' in calls.remote[0], false)
  assert.equal('password' in calls.remote[0], false)
  assert.equal('email' in calls.remote[0], false)

  await click(byText(host, 'Paste a token'), 'Paste a token')
  const token = passwordField(host)
  assert.ok(token)
  await typeInto(token, 'pat_abcdefghijklmnop')
  allowLogin = true
  await click(byText(host, 'Sign in'), 'Sign in')
  assert.deepEqual(calls.remote[1], { url: 'https://app.pixeloffice.org', token: 'pat_abcdefghijklmnop' })
  assert.equal('useAppToken' in calls.remote[1], false)
  assert.equal('password' in calls.remote[1], false)
})
test('focus moves to the next step when the pressed button goes away', async () => {
  // Start from a clean document: earlier screens must not hold focus.
  for (const r of roots.splice(0)) r.unmount()
  w.document.body.replaceChildren()
  installApi(async () => ({ success: true, data: { sso: false } }))
  let host = await renderForm()
  await openEmail(host)
  let cont = byText(host, 'Continue')
  assert.ok(cont)
  cont.focus()
  await click(cont, 'Continue')
  await settle()
  assert.equal(focusName(), 'input[password]:')

  installApi(async () => ({ success: true, data: { sso: true, enforced: true } }))
  host = await renderForm()
  await openEmail(host)
  cont = byText(host, 'Continue')
  assert.ok(cont)
  cont.focus()
  await click(cont, 'Continue')
  await settle()
  assert.equal(focusName(), 'button[button]:Continue with SSO')

  // Enter in the email field keeps the caret there.
  installApi(async () => ({ success: true, data: { sso: false } }))
  host = await renderForm()
  await openEmail(host)
  const email = host.querySelector('input[type="email"]') as HTMLInputElement
  email.focus()
  await click(byText(host, 'Continue'), 'Continue')
  await settle()
  assert.equal(focusName(), 'input[email]:')
})

test('a 403 sso_required clears the unused password and an email edit clears its error', () => {
  for (const rel of ['src/renderer/src/views/OfficeView.tsx', 'src/renderer/src/MakeAppView.tsx']) {
    const src = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
    assert.match(src, /ssoRequired[\s\S]{0,200}setPassword\(''\)[\s\S]{0,40}setSsoRequired\(true\)/)
    assert.match(src, /if \(ssoRequired\) (officeService\.clearAuthError\(\)|setErr\(''\))/)
  }
})

test("app sign-in uses the address this app is signed in to, read-only", async () => {
  installApi()
  calls.remote.length = 0
  const api = (w as unknown as { api: Api }).api
  api.officeStatus = async () => ({ connected: true, base: 'https://office.example/' })
  api.getSettings = async () => ({ officeBaseUrl: 'https://settings.example' })
  api.remoteLogin = async (req: Record<string, unknown>) => {
    calls.remote.push(req)
    return { error: 'Stay on the form.' }
  }
  const host = w.document.createElement('div')
  w.document.body.appendChild(host)
  const root = createRoot(host)
  root.render(React.createElement(AppActionsProvider, null,
    React.createElement(RemoteRunModal, { open: true, onClose: () => {}, agent: { path: '/tmp/proj2', name: 'Demo' } })
  ))
  roots.push(root)
  for (let i = 0; i < 20 && !byText(host, "Use this app's sign-in"); i++) await settle()
  await settle()
  const url = [...host.querySelectorAll('input')].find((i) => i.type !== 'password') as HTMLInputElement
  assert.equal(url.value, 'https://office.example')
  assert.equal(url.readOnly, true)
  await click(byText(host, 'Sign in'), 'Sign in')
  assert.deepEqual(calls.remote[0], { url: 'https://office.example', useAppToken: true })
  // Paste a token keeps the editable address.
  await click(byText(host, 'Paste a token'), 'Paste a token')
  assert.equal(url.readOnly, false)
  assert.equal(url.value, 'https://settings.example')
})
})
