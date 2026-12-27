// Start-from-a-preset client contract. Shapes match the office start API.
// Pure module: no Electron, no tokens, safe for the renderer and for tests.

export const PROMPT_MAX = 8000
export const UPLOAD_PARALLEL = 3
export const RESEND_PATH = '/api/email/resend-verification'

export type RepoMode = 'new' | 'existing' | 'either'
export type HostKind = 'static' | 'node' | 'docker' | null
export type PlanSource = 'preset' | 'auto' | 'edited'
export type UploadKind = 'image' | 'file' | 'url' | 'text'

export interface StartPreset {
  id: string
  title: string
  subtitle: string
  icon: string
  templateId: string
  seedPrompt: string
  repoMode: RepoMode
  hostKind: HostKind
}

export interface PlanRole {
  title: string
  personality: string
  skills: string[]
  count: number
  leader: boolean
}

export interface StartPlan {
  templateId: string
  officeName: string
  roles: PlanRole[]
  reason: string
  source: PlanSource
}

export interface StartUpload {
  id: string
  kind: UploadKind
  name: string
  size: number
  mime: string
  previewable: boolean
  secretHint: boolean
}

export interface StartChip {
  id: string
  name: string
  kind: UploadKind
  size: number
  mime: string
  progress?: number
  pending?: boolean
  error?: string
  secretHint?: boolean
  uploadId?: string
  url?: string
}

export interface StartProvider {
  id: string
  label: string
  connected: boolean
}

export interface HostingPlan {
  key: string
  name: string
  priceCents: number
  currency: string
  specs?: string
  purchasable: boolean
}

export interface StartHours {
  saas: boolean
  remainingMinutes: number | null
  minStartMinutes: number
  periodEnd: string | null
  plan: string
  canStart: boolean
  purchasable: boolean
}

export interface StartPreflight {
  signedIn: boolean
  github: { connected: boolean; login?: string | null }
  providers: StartProvider[]
  cloud: { remoteEnabled: boolean; reason?: string | null }
  hours: StartHours
  caps: { ownerActive: number; ownerMax: number; runningOfficeSlug?: string | null }
  hosting: {
    available: boolean
    needsPlan: boolean
    /** Some servers say it here; otherwise a purchasable plan is enough. */
    purchasable?: boolean
    plans: HostingPlan[]
  }
  uploads: { maxFileMB: number; maxFiles: number; dailyMBLeft: number; accept: string[] }
}

export interface GithubRepo {
  fullName: string
  private: boolean
  defaultBranch: string
  canPush: boolean
  updatedAt?: string | null
}

export interface LaunchSnapshot {
  id: string | number
  status: string
  officeSlug: string | null
  step?: string
  stepError: string | null
  remoteRunId?: number | null
  pr?: { url: string; number: number; state: string } | null
  hosted?: { url: string; status: string } | null
}

export type StartRepoChoice =
  | { mode: 'existing'; url: string; baseBranch?: string }
  | { mode: 'new'; name: string; private: boolean }

export interface StartAlert {
  tone: 'error' | 'warn' | 'info'
  message: string
  action?: 'retry' | 'plans' | 'sign-in' | 'clear-host' | 'resend' | 'office' | 'settings'
  actionLabel?: string
}

export type StartExchangeResult =
  | { ok: true; status: number; data: unknown; idempotencyKey?: string; relaunched?: boolean; notice?: string }
  | {
    ok: false
    status: number
    message: string
    resend: boolean
    cancelled?: boolean
    errors?: Record<string, string[]>
    /** Server error code. `launch_changed` means this key cannot resume the failed launch. */
    code?: string
    idempotencyKey?: string
    relaunched?: boolean
    notice?: string
  }

/** HTTP 409 when a failed launch is retried with a different prompt, repo, host, or uploads. */
export const LAUNCH_CHANGED_CODE = 'launch_changed'
/** Info line shown while that retry is sent again as a new launch. */
export const LAUNCH_CHANGED_NOTE = 'Your changes start a new launch'

/** Shown when the catalogue has not loaded yet (signed out, or the request failed). */
export const FALLBACK_PRESETS: StartPreset[] = [
  { id: 'landing-page', title: 'Create a landing page', subtitle: 'A public page with a clear offer', icon: '🌐', templateId: 'marketing-site', seedPrompt: 'Build a single-page marketing site: a clear offer, a short form, and honest copy. Ship it as static files.', repoMode: 'either', hostKind: 'static' },
  { id: 'make-a-game', title: 'Make a game', subtitle: 'A small playable game', icon: '🎮', templateId: 'game-studio', seedPrompt: 'Design and build a small web game that is playable in the browser.', repoMode: 'either', hostKind: 'static' },
  { id: '3d-scene', title: 'Build a 3D scene', subtitle: 'An interactive Three.js scene', icon: '🧊', templateId: 'three-scene', seedPrompt: 'Build an interactive 3D scene with Three.js. Keep it smooth and put the assets you need under public/assets/.', repoMode: 'either', hostKind: 'static' },
  { id: 'dashboard', title: 'Build a dashboard', subtitle: 'Turn data into interactive charts', icon: '📊', templateId: 'data-dashboard', seedPrompt: 'Turn the provided data into an interactive dashboard of charts. A static site is enough unless the data must be queried live.', repoMode: 'either', hostKind: 'static' },
  { id: 'fullstack-app', title: 'Build a fullstack app', subtitle: 'Create a templated full-stack app', icon: '🧱', templateId: 'saas-product', seedPrompt: 'Start from a minimal Node/TS + SQLite starter with a Dockerfile. Build the full-stack app described in the prompt.', repoMode: 'new', hostKind: 'docker' },
  { id: 'storefront', title: 'Launch a storefront', subtitle: 'A shop with a careful checkout', icon: '🛒', templateId: 'storefront', seedPrompt: 'Build a storefront. Treat payments and customer data as sensitive. Ship it as a Docker app.', repoMode: 'new', hostKind: 'docker' },
  { id: 'bug-fix', title: 'Fix a bug in my repo', subtitle: 'A focused fix and a regression test', icon: '🐞', templateId: 'bug-fix', seedPrompt: 'Fix the bug described in the prompt. Add a regression test. Do not expand the change past the bug.', repoMode: 'existing', hostKind: null }
]

export const DEFAULT_ACCEPT = [
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml',
  'application/pdf', 'application/zip',
  'text/plain', 'text/markdown', 'text/csv', 'application/json'
]

const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  zip: 'application/zip',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json'
}

const OWNER = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})'
const REPO = '[A-Za-z0-9._-]{1,100}'

export function newIdempotencyKey(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  return `k-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 12)}`
}

/** A failed launch keeps the key so an identical Retry resumes the same launch. */
export function nextIdempotencyKey(current: string, launchFailed: boolean): string {
  return launchFailed ? current : newIdempotencyKey()
}

/** A key for a new launch after `launch_changed`. Never equal to the key the server refused. */
export function replacementIdempotencyKey(current: string): string {
  const next = newIdempotencyKey().slice(0, 64)
  if (next && next !== current) return next
  return `k-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 12)}`.slice(0, 64)
}

export function isLaunchChanged(result: StartExchangeResult): boolean {
  return result.ok === false && result.status === 409 && result.code === LAUNCH_CHANGED_CODE
}

/**
 * One automatic relaunch per attempt. A second `launch_changed`, or a result that
 * already relaunched, must not mint another key.
 */
export function launchChangedAction(result: StartExchangeResult, alreadyRetried: boolean): 'relaunch' | 'keep' {
  if (alreadyRetried || result.relaunched) return 'keep'
  return isLaunchChanged(result) ? 'relaunch' : 'keep'
}

export function presetById(id: string | null | undefined, list: StartPreset[] = FALLBACK_PRESETS): StartPreset | null {
  if (!id) return null
  return list.find((item) => item.id === id) ?? null
}

export function formatMoney(cents: number, currency: string): string {
  const amount = Math.round(cents / 100).toString()
  const code = currency.toLowerCase()
  if (code === 'eur') return `€${amount} a month`
  if (code === 'usd') return `$${amount} a month`
  return `${amount} ${currency.toUpperCase()} a month`
}

export function formatReset(iso: string | null): string {
  if (!iso) return 'next month'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return 'next month'
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** Empty when SaaS is off — a self-hosted office must not mention hours. */
export function hoursSentence(hours: StartHours | null | undefined): string {
  if (!hours?.saas) return ''
  const min = hours.minStartMinutes || 15
  const left = hours.remainingMinutes ?? 0
  if (!hours.canStart || left < min) {
    const pool = hours.plan === 'free' ? '2 free hours' : 'included hours'
    return `You've used this month's ${pool}, which reset ${formatReset(hours.periodEnd)}.`
  }
  if (left < 60) return `This run is capped at ${left} min (what's left).`
  const have = Math.max(1, Math.round(left / 60))
  if (hours.plan === 'free') return `Uses about 1 h of your ${have} h free this month.`
  return `Uses about 1 h of your ${have} h this month.`
}

export function capsSentence(caps: StartPreflight['caps'] | null | undefined): string {
  const max = caps?.ownerMax ?? 5
  return `You have ${max} cloud runs going. Wait for one or cancel one.`
}

export function planSentence(plan: StartPlan | null, preset: StartPreset | null, repoPhraseText: string): string {
  if (!plan) return ''
  const icon = preset?.icon ?? '✦'
  const name = plan.officeName || preset?.title || 'A new office'
  const count = plan.roles.reduce((sum, role) => sum + Math.max(1, role.count || 1), 0)
  const agents = count === 1 ? '1 agent' : `${count} agents`
  return `We picked: ${icon} ${name} · ${agents} · ${repoPhraseText}`
}

export function repoPhrase(mode: 'existing' | 'new' | null, label: string, preset: StartPreset | null): string {
  if (mode === 'existing' && label) return label
  if (mode === 'new') return 'new private repo'
  if (preset?.repoMode === 'existing') return 'an existing repo'
  return 'new private repo'
}

export function launchStepLabel(status: string): string {
  switch (status) {
    case 'preflight':
    case 'office':
      return 'Creating office'
    case 'team':
      return 'Adding team'
    case 'repo':
      return 'Creating repo'
    case 'run':
    case 'running':
      return 'Starting VM'
    case 'pr_open':
      return 'Pull request is open'
    case 'deploying':
      return 'Deploying'
    case 'live':
      return 'Live'
    case 'failed':
      return 'Could not start'
    case 'done':
      return 'Finished'
    default:
      return 'Starting'
  }
}

export function hostingPurchasable(hosting: StartPreflight['hosting'] | null | undefined): boolean {
  if (!hosting?.available) return false
  if (typeof hosting.purchasable === 'boolean') return hosting.purchasable
  return hosting.plans.some((plan) => plan.purchasable)
}

export function hostingNote(opts: {
  enabled: boolean
  available: boolean
  needsPlan: boolean
  plan: HostingPlan | null
}): string {
  if (!opts.available) return "Hosting isn't available yet."
  if (opts.needsPlan) return 'Hosting needs a paid plan (Pro or Max) and a hosting plan.'
  if (!opts.enabled || !opts.plan) return ''
  if (!opts.plan.purchasable) return opts.plan.name
  return `${opts.plan.name} · ${formatMoney(opts.plan.priceCents, opts.plan.currency)}`
}

/** The switch is hidden unless preflight says hosting can be bought. */
export function showHostSwitch(preflight: StartPreflight | null): boolean {
  return hostingPurchasable(preflight?.hosting)
}

export function normalizeGithubRepo(input: string): string | null {
  const raw = input.trim()
  if (!raw || raw.length > 300) return null
  const stripped = raw.replace(/(\.git)?\/?$/, '')
  const match = new RegExp(`^(?:https://github\\.com/)?(${OWNER})/(${REPO})$`).exec(stripped)
  if (!match) return null
  if (match[2] === '.' || match[2] === '..') return null
  return `https://github.com/${match[1]}/${match[2]}`
}

export function repoShort(url: string | null | undefined): string {
  if (!url) return ''
  return url.replace(/^https:\/\/github\.com\//, '')
}

export function isHttpUrl(input: string): string | null {
  const text = input.trim()
  if (!/^https?:\/\/\S+$/i.test(text) || text.length > 2000) return null
  try {
    const url = new URL(text)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (!url.hostname || url.username || url.password) return null
    return url.toString()
  } catch {
    return null
  }
}

export function urlChipLabel(url: string): string {
  try {
    const u = new URL(url)
    const path = u.pathname === '/' ? '' : u.pathname
    const label = `${u.hostname}${path}`
    return label.length > 48 ? `${label.slice(0, 45)}…` : label
  } catch {
    return url.slice(0, 48)
  }
}

export function suggestRepoName(officeName: string): string {
  const slug = officeName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 100)
  return slug || 'new-app'
}

export function validRepoName(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,100}$/.test(name) && !name.startsWith('.')
}

/** A new-repo preset cannot launch against an existing repo, and the reverse. */
export function repoModeError(preset: StartPreset | null, mode: 'new' | 'existing'): string {
  if (preset?.repoMode === 'new' && mode === 'existing') return 'This starting point makes a new repository.'
  if (preset?.repoMode === 'existing' && mode === 'new') return 'This starting point works in a repository you already have.'
  return ''
}

export function fileExtension(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? name
  const dot = base.lastIndexOf('.')
  return dot >= 0 ? base.slice(dot + 1).toLowerCase() : ''
}

export function mimeForName(name: string): string {
  return EXT_MIME[fileExtension(name)] || 'application/octet-stream'
}

export function safeUploadName(name: string, fallback = 'attachment'): string {
  const base = name.split(/[/\\]/).pop() ?? fallback
  const clean = base.replace(/[\r\n"\\]/g, '').replace(/[^\w. -]+/g, '').trim().slice(0, 180)
  return clean || fallback
}

export function acceptTokens(raw: string[] | string | undefined): string[] {
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(',')
  return list
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item !== '' && item !== '.html' && item !== '.htm' && item !== 'text/html' && item !== 'application/xhtml+xml')
}

export function fileAllowed(name: string, mime: string, tokens: string[]): boolean {
  const ext = fileExtension(name)
  const type = (mime || '').toLowerCase()
  if (ext === 'html' || ext === 'htm' || type === 'text/html' || type === 'application/xhtml+xml') return false
  if (!tokens.length) return true
  const mapped = EXT_MIME[ext] || ''
  if (type && type !== 'application/octet-stream' && (tokens.includes(type) || (tokens.includes('image/*') && type.startsWith('image/')))) return true
  if (ext && (tokens.includes(`.${ext}`) || tokens.includes(ext))) return true
  if (mapped && tokens.includes(mapped)) return true
  if (mapped === 'application/zip' && tokens.includes('application/x-zip-compressed')) return true
  if (ext === 'md' && tokens.includes('text/plain')) return true
  if (ext === 'csv' && (tokens.includes('text/x-csv') || tokens.includes('application/csv'))) return true
  if (ext === 'json' && tokens.includes('text/json')) return true
  if (mapped.startsWith('image/') && tokens.includes('image/*')) return true
  return false
}

export interface UploadLimits {
  maxFileMB: number
  maxFiles: number
  dailyMBLeft: number
  accept: string[]
}

export function defaultLimits(preflight: StartPreflight | null): UploadLimits {
  const uploads = preflight?.uploads
  return {
    maxFileMB: uploads && uploads.maxFileMB > 0 ? uploads.maxFileMB : 25,
    maxFiles: uploads && uploads.maxFiles > 0 ? uploads.maxFiles : 10,
    dailyMBLeft: uploads && typeof uploads.dailyMBLeft === 'number' ? uploads.dailyMBLeft : 100,
    accept: uploads?.accept?.length ? uploads.accept : DEFAULT_ACCEPT
  }
}

/** Chips that already count toward maxFiles. In-flight chips are excluded; the main process tracks those. */
export function settledUploadCount(chips: Array<{ error?: string; pending?: boolean; kind?: string; uploadId?: string }>): number {
  return chips.filter((chip) => !chip.error && !chip.pending && (chip.kind === 'url' || !!chip.uploadId)).length
}

/** Null when the file may be uploaded. */
export function rejectUpload(file: { name: string; size: number; mime?: string }, limits: UploadLimits, settledCount: number): string | null {
  const maxFiles = limits.maxFiles > 0 ? limits.maxFiles : 10
  const maxMB = limits.maxFileMB > 0 ? limits.maxFileMB : 25
  if (settledCount >= maxFiles) return `You can add up to ${maxFiles} files.`
  if (file.size > maxMB * 1024 * 1024) {
    const label = /pdf/i.test(file.mime || '') || /\.pdf$/i.test(file.name) ? 'PDF' : `"${file.name}"`
    return `${label} over ${maxMB} MB`
  }
  if (limits.dailyMBLeft >= 0 && file.size > limits.dailyMBLeft * 1024 * 1024) return 'Daily upload limit reached.'
  if (!fileAllowed(file.name, file.mime || mimeForName(file.name), acceptTokens(limits.accept))) return "This file type isn't supported."
  return null
}

/** A paste of files, a link, or text that will not fit the box is an attachment. */
export function pasteShouldIntercept(opts: { fileCount: number; text: string; room: number }): boolean {
  if (opts.fileCount > 0) return true
  const text = opts.text ?? ''
  if (!text) return false
  if (opts.room >= 0 && text.length > opts.room) return true
  return isHttpUrl(text) !== null
}

export type ClipPlan =
  | { kind: 'insert'; text: string }
  | { kind: 'url'; url: string }
  | { kind: 'text-file'; name: string; text: string }
  | { kind: 'image' }
  | { kind: 'paths'; paths: string[] }
  | { kind: 'empty' }

/** Decide what a clipboard snapshot becomes. Bytes stay in the main process. */
export function planClipboard(snap: { text: string; image: boolean; fileUris: string[] }, room: number): ClipPlan {
  const paths = snap.fileUris.map(fileUriToPath).filter((p): p is string => !!p)
  if (paths.length) return { kind: 'paths', paths }
  if (snap.image) return { kind: 'image' }
  const text = snap.text ?? ''
  if (!text.trim()) return { kind: 'empty' }
  if (room >= 0 && text.length > room) return { kind: 'text-file', name: 'pasted-text.txt', text }
  const url = isHttpUrl(text)
  if (url) return { kind: 'url', url }
  return { kind: 'insert', text }
}

export function fileUriToPath(uri: string): string | null {
  const line = uri.trim()
  if (!line.startsWith('file:')) return null
  try {
    const url = new URL(line)
    let path = decodeURIComponent(url.pathname)
    if (/^\/[A-Za-z]:/.test(path)) path = path.slice(1)
    return path || null
  } catch {
    return null
  }
}

export function redactSecrets(input: string): string {
  return input
    .replace(/\b(pat_|agt_|msk_|ghp_|github_pat_|sk-)[A-Za-z0-9._-]{6,}/gi, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
}

export function redactUserText(input: string): string {
  return redactSecrets(input).slice(0, 500)
}

function redactTree(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value)
  if (Array.isArray(value)) return value.map(redactTree)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = redactTree(item)
    return out
  }
  return value
}

export function verificationCopy(message: string): { text: string; resend: boolean } {
  if (!message.includes(RESEND_PATH)) return { text: message, resend: false }
  const text = message.replace(RESEND_PATH, '').replace(/[:\s]+$/g, '').trim()
  return { text: text || 'Verify your email before starting a cloud run.', resend: true }
}

function asErrors(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== 'object') return {}
  const out: Record<string, string[]> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(raw)) out[key] = raw.map((item) => redactSecrets(String(item)))
    else if (typeof raw === 'string') out[key] = [redactSecrets(raw)]
  }
  return out
}

export function interpretStartBody(status: number, body: unknown): StartExchangeResult {
  if (status === 204) return { ok: true, status, data: null }
  if (status >= 200 && status < 300) return { ok: true, status, data: redactTree(body ?? null) }
  const obj = body && typeof body === 'object' ? body as Record<string, unknown> : {}
  const errors = asErrors(obj.errors)
  const field = Object.values(errors).flat()[0]
  const raw = field
    || (typeof obj.message === 'string' && obj.message ? obj.message : '')
    || (typeof obj.error === 'string' && obj.error ? obj.error : '')
    || (status === 0 ? 'The office could not be reached.' : `Request failed (${status}).`)
  const clean = redactUserText(raw)
  const verify = verificationCopy(clean)
  const rawCode = typeof obj.code === 'string' ? obj.code.trim() : ''
  const code = /^[a-z0-9_]{1,40}$/.test(rawCode) ? rawCode : ''
  const message = code === LAUNCH_CHANGED_CODE && (!verify.text || verify.text === LAUNCH_CHANGED_CODE)
    ? LAUNCH_CHANGED_NOTE
    : verify.text
  return {
    ok: false,
    status,
    message,
    resend: status === 403 && verify.resend,
    errors,
    ...(code ? { code } : {})
  }
}

export function isPreflight(value: unknown): value is StartPreflight {
  if (!value || typeof value !== 'object') return false
  const row = value as StartPreflight
  return !!row.github && typeof row.github === 'object'
    && typeof row.github.connected === 'boolean'
    && !!row.hours && typeof row.hours === 'object'
    && typeof row.hours.saas === 'boolean'
    && !!row.hosting && typeof row.hosting === 'object'
    && !!row.cloud && typeof row.cloud === 'object'
    && Array.isArray(row.providers)
    && !!row.uploads && typeof row.uploads === 'object'
}

export function presetsOf(body: unknown): StartPreset[] {
  const row = unwrapData(body)
  const list = row && typeof row === 'object' && Array.isArray((row as { presets?: unknown }).presets)
    ? (row as { presets: unknown[] }).presets
    : []
  return list.filter(isPreset)
}

function isPreset(value: unknown): value is StartPreset {
  if (!value || typeof value !== 'object') return false
  const row = value as StartPreset
  return typeof row.id === 'string' && typeof row.title === 'string' && typeof row.repoMode === 'string'
}

export function unwrapData(body: unknown): unknown {
  if (body && typeof body === 'object' && 'data' in body && !('presets' in body) && !('plan' in body) && !('upload' in body) && !('launch' in body)) {
    return (body as { data: unknown }).data
  }
  return body
}

export function uploadOf(body: unknown): StartUpload | null {
  const row = unwrapData(body)
  const upload = row && typeof row === 'object' ? (row as { upload?: unknown }).upload : null
  if (!upload || typeof upload !== 'object') return null
  const u = upload as StartUpload
  if (typeof u.id !== 'string' || typeof u.name !== 'string') return null
  return {
    id: u.id,
    kind: u.kind || 'file',
    name: u.name,
    size: typeof u.size === 'number' ? u.size : 0,
    mime: typeof u.mime === 'string' ? u.mime : 'application/octet-stream',
    previewable: !!u.previewable,
    secretHint: !!u.secretHint
  }
}

export interface PlanResponse {
  plan: StartPlan
  suggestedRepoName: string
  hostKind: HostKind
}

export function planOf(body: unknown): PlanResponse | null {
  const row = unwrapData(body)
  if (!row || typeof row !== 'object') return null
  const plan = (row as { plan?: unknown }).plan
  if (!isPlan(plan)) return null
  const name = (row as { suggestedRepoName?: unknown }).suggestedRepoName
  const host = (row as { hostKind?: unknown }).hostKind
  return {
    plan,
    suggestedRepoName: typeof name === 'string' ? name : suggestRepoName(plan.officeName),
    hostKind: host === 'static' || host === 'node' || host === 'docker' ? host : null
  }
}

function isPlan(value: unknown): value is StartPlan {
  if (!value || typeof value !== 'object') return false
  const plan = value as StartPlan
  return typeof plan.templateId === 'string' && typeof plan.officeName === 'string' && Array.isArray(plan.roles)
}

export function launchOf(body: unknown): LaunchSnapshot | null {
  const row = unwrapData(body)
  if (!row || typeof row !== 'object') return null
  const launch = (row as { launch?: unknown }).launch ?? row
  if (!launch || typeof launch !== 'object') return null
  const item = launch as LaunchSnapshot
  if (item.id === undefined || item.id === null || typeof item.status !== 'string') return null
  return {
    id: item.id,
    status: item.status,
    officeSlug: typeof item.officeSlug === 'string' ? item.officeSlug : null,
    step: typeof item.step === 'string' ? item.step : item.status,
    stepError: typeof item.stepError === 'string' ? item.stepError : null,
    remoteRunId: item.remoteRunId ?? null,
    pr: item.pr ?? null,
    hosted: item.hosted ?? null
  }
}

export function reposOf(body: unknown): GithubRepo[] {
  const row = unwrapData(body)
  const list = row && typeof row === 'object' && Array.isArray((row as { repos?: unknown }).repos)
    ? (row as { repos: unknown[] }).repos
    : []
  return list.filter((item): item is GithubRepo => {
    if (!item || typeof item !== 'object') return false
    const repo = item as GithubRepo
    return typeof repo.fullName === 'string'
  })
}

export function connectedProvider(preflight: StartPreflight | null, picked: string | null): StartProvider | null {
  const list = preflight?.providers ?? []
  if (picked) {
    const match = list.find((item) => item.id === picked && item.connected)
    if (match) return match
  }
  return list.find((item) => item.connected) ?? null
}

export function capsHit(preflight: StartPreflight | null): boolean {
  const caps = preflight?.caps
  return !!caps && caps.ownerActive >= caps.ownerMax
}

export function noHours(preflight: StartPreflight | null): boolean {
  const hours = preflight?.hours
  return !!hours?.saas && !hours.canStart
}

export interface LaunchInput {
  idempotencyKey: string
  prompt: string
  presetId: string | null
  plan: StartPlan
  repo: StartRepoChoice
  uploadIds: string[]
  urls: string[]
  provider: string
  host?: { enabled: true; plan: string; subdomain: string }
}

export function buildLaunchBody(input: LaunchInput): Record<string, unknown> {
  return {
    idempotencyKey: input.idempotencyKey,
    prompt: input.prompt.slice(0, PROMPT_MAX),
    presetId: input.presetId,
    plan: { ...input.plan, source: input.plan.source },
    repo: input.repo,
    uploadIds: input.uploadIds,
    urls: input.urls,
    provider: input.provider,
    model: null,
    ...(input.host ? { host: input.host } : {})
  }
}

export function readyToStart(opts: {
  signedIn: boolean
  launching: boolean
  prompt: string
  chips: StartChip[]
  preset: StartPreset | null
  repoMode: 'new' | 'existing'
  repoReady: boolean
  preflight: StartPreflight | null
  providerId: string | null
  hostOn: boolean
  plan: StartPlan | null
}): { disabled: boolean; reason: string } {
  if (!opts.signedIn) return { disabled: false, reason: '' }
  if (!opts.preflight) return { disabled: true, reason: '' }
  if (opts.launching) return { disabled: true, reason: '' }
  if (opts.chips.some((chip) => chip.pending)) return { disabled: true, reason: 'Wait for the uploads to finish.' }
  const readyChip = opts.chips.some((chip) => !chip.error && !chip.pending && (chip.kind === 'url' || !!chip.uploadId))
  if (!opts.prompt.trim() && !readyChip) return { disabled: true, reason: '' }
  if (opts.preflight && opts.preflight.cloud.remoteEnabled === false) return { disabled: true, reason: opts.preflight.cloud.reason || 'Remote agents are off for your account.' }
  if (noHours(opts.preflight)) return { disabled: true, reason: hoursSentence(opts.preflight?.hours) }
  if (capsHit(opts.preflight)) return { disabled: true, reason: capsSentence(opts.preflight?.caps) }
  if (opts.preflight && !opts.preflight.github.connected) return { disabled: true, reason: 'Connect GitHub before starting.' }
  if (opts.preflight && !connectedProvider(opts.preflight, opts.providerId)) return { disabled: true, reason: 'Connect a model before starting.' }
  if (opts.repoMode === 'existing' && !opts.repoReady) return { disabled: true, reason: 'Choose a repository you can push to.' }
  if (opts.preset && repoModeError(opts.preset, opts.repoMode)) return { disabled: true, reason: repoModeError(opts.preset, opts.repoMode) }
  if (opts.hostOn && opts.preflight?.hosting.needsPlan) return { disabled: true, reason: 'Hosting needs a paid plan. You can still start without hosting.' }
  if (opts.hostOn && !hostingPurchasable(opts.preflight?.hosting)) return { disabled: true, reason: "Hosting isn't available yet." }
  if (opts.plan && opts.plan.roles.length === 0) return { disabled: true, reason: 'Add at least one role to the office.' }
  return { disabled: false, reason: '' }
}

/** Cap concurrent work. The start flow uses this for uploads (limit 3). */
export function createLimiter(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0
  const queue: Array<() => void> = []
  return async function limit<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => { queue.push(resolve) })
    active += 1
    try {
      return await fn()
    } finally {
      active -= 1
      const next = queue.shift()
      if (next) next()
    }
  }
}

export function subdomainOf(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 63)
}

export function startPathAllowed(path: string): boolean {
  if (!path.startsWith('/api/') || path.includes('..') || path.includes('\\')) return false
  if (path === RESEND_PATH) return true
  return /^\/api\/start\/[A-Za-z0-9/_.-]{0,220}(\?[A-Za-z0-9&=_.%~!*'()-]{0,400})?$/.test(path)
}
