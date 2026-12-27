// Start-from-a-preset state for the Make app hero. The session stays in the
// main process: this hook only sees presets, plans, and upload names.
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import {
  FALLBACK_PRESETS,
  PROMPT_MAX,
  buildLaunchBody,
  capsSentence,
  connectedProvider,
  defaultLimits,
  LAUNCH_CHANGED_NOTE,
  hostingNote,
  hoursSentence,
  isHttpUrl,
  isLaunchChanged,
  isPreflight,
  launchOf,
  launchStepLabel,
  newIdempotencyKey,
  nextIdempotencyKey,
  noHours,
  normalizeGithubRepo,
  planOf,
  planSentence,
  presetById,
  presetsOf,
  readyToStart,
  repoModeError,
  repoPhrase,
  repoShort,
  reposOf,
  showHostSwitch,
  subdomainOf,
  suggestRepoName,
  unwrapData,
  urlChipLabel,
  validRepoName,
  pasteShouldIntercept,
  redactUserText,
  settledUploadCount,
  type GithubRepo,
  type HostKind,
  type PlanRole,
  type StartAlert,
  type StartChip,
  type StartPlan,
  type StartPreflight,
  type StartPreset,
  type StartRepoChoice,
  type StartUpload
} from '../../../../shared/startFlow'

const DRAFT_PROMPT = 'autodev.start.prompt'
const DRAFT_PRESET = 'autodev.start.preset'
const OPEN_STATUS = new Set(['running', 'pr_open', 'deploying', 'live', 'done'])

export interface StartFlowOptions {
  signedIn: boolean
  onRequestSignIn: () => void
  /** Open Office. After a launch, `officeSlug` is the office that was just created. */
  onOpenOffice: (officeSlug?: string) => void
  onOpenSettings: () => void
}

interface UploadRow {
  clientId: string
  name: string
  progress?: number
  pending?: boolean
  error?: string
  cancelled?: boolean
  upload?: StartUpload
}

interface UploadReply {
  ok?: boolean
  insertText?: string
  uploads?: UploadRow[]
  message?: string
  resend?: boolean
  status?: number
}

interface Live {
  signedIn: boolean
  prompt: string
  presetId: string | null
  presets: StartPreset[]
  chips: StartChip[]
  plan: StartPlan | null
  planAck: boolean
  preflight: StartPreflight | null
  providerId: string | null
  selectedRepo: string | null
  repoBranch: string
  newRepoChosen: boolean
  newRepoName: string
  newRepoPrivate: boolean
  suggested: string
  hostOn: boolean
  hostPlan: string
  subdomain: string
  hostKind: HostKind | undefined
  launching: boolean
}

function readDraft(): { prompt: string; presetId: string | null } {
  try {
    const prompt = (sessionStorage.getItem(DRAFT_PROMPT) ?? '').slice(0, PROMPT_MAX)
    const presetId = sessionStorage.getItem(DRAFT_PRESET) || null
    return { prompt, presetId }
  } catch {
    return { prompt: '', presetId: null }
  }
}

function writeDraft(prompt: string, presetId: string | null): void {
  try {
    sessionStorage.setItem(DRAFT_PROMPT, prompt)
    if (presetId) sessionStorage.setItem(DRAFT_PRESET, presetId)
    else sessionStorage.removeItem(DRAFT_PRESET)
  } catch { /* storage can be blocked; the form still works */ }
}

function cid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`
}

function readPreflight(data: unknown): StartPreflight | null {
  if (isPreflight(data)) return data
  const inner = unwrapData(data)
  return isPreflight(inner) ? inner : null
}

function countSettled(chips: StartChip[]): number {
  return settledUploadCount(chips)
}

function mergeChip(prev: StartChip[], row: UploadRow): StartChip[] {
  if (row.cancelled) return prev.filter((chip) => chip.id !== row.clientId)
  const index = prev.findIndex((chip) => chip.id === row.clientId)
  const prior = index >= 0 ? prev[index] : undefined
  const upload = row.upload
  const keepUrl = prior?.url || (prior?.kind === 'url' ? prior.name : undefined)
  const kind = upload?.kind || prior?.kind || 'file'
  const next: StartChip = {
    id: row.clientId,
    name: keepUrl || upload?.name || row.name || prior?.name || 'attachment',
    kind: keepUrl ? 'url' : kind,
    size: upload?.size ?? prior?.size ?? 0,
    mime: upload?.mime || prior?.mime || 'application/octet-stream',
    progress: row.progress ?? prior?.progress,
    pending: row.pending ?? (!upload && !row.error),
    error: row.error,
    secretHint: upload ? upload.secretHint : prior?.secretHint,
    uploadId: upload?.id || prior?.uploadId,
    url: keepUrl || (kind === 'url' ? upload?.name : undefined)
  }
  if (index < 0) return [...prev, next]
  const copy = prev.slice()
  copy[index] = next
  return copy
}

function effectiveMode(preset: StartPreset | null, chosenNew: boolean, selected: string | null): 'new' | 'existing' {
  if (preset?.repoMode === 'new') return 'new'
  if (preset?.repoMode === 'existing') return 'existing'
  if (selected && !chosenNew) return 'existing'
  return 'new'
}

function repoChoice(live: Live, preset: StartPreset | null): StartRepoChoice {
  const mode = effectiveMode(preset, live.newRepoChosen, live.selectedRepo)
  if (mode === 'existing' && live.selectedRepo) {
    return { mode: 'existing', url: `https://github.com/${live.selectedRepo}`, baseBranch: live.repoBranch || 'main' }
  }
  const name = (live.newRepoName || live.suggested || suggestRepoName(live.plan?.officeName || 'new-app')).trim()
  return { mode: 'new', name, private: live.newRepoPrivate }
}

function attachmentKeyOf(chips: StartChip[]): string {
  return chips
    .filter((chip) => !chip.pending && !chip.error && (chip.uploadId || chip.kind === 'url'))
    .map((chip) => chip.uploadId || chip.url || chip.name)
    .join('|')
}

function repoDetail(data: unknown): GithubRepo | null {
  const row = unwrapData(data)
  if (!row || typeof row !== 'object') return null
  const repo = row as GithubRepo
  if (typeof repo.fullName !== 'string') return null
  return repo
}

export function useStartFlow(opts: StartFlowOptions) {
  const draft = useRef(readDraft())
  const [prompt, setPromptState] = useState(draft.current.prompt)
  const [presetId, setPresetId] = useState<string | null>(draft.current.presetId)
  const [presets, setPresets] = useState<StartPreset[]>(FALLBACK_PRESETS)
  const [chips, setChips] = useState<StartChip[]>([])
  const [preflight, setPreflight] = useState<StartPreflight | null>(null)
  const [plan, setPlan] = useState<StartPlan | null>(null)
  const [planAck, setPlanAck] = useState(false)
  const [suggested, setSuggested] = useState('')
  const [hostKind, setHostKind] = useState<HostKind | undefined>(undefined)
  const [providerId, setProviderId] = useState<string | null>(null)
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null)
  const [repoBranch, setRepoBranch] = useState('main')
  const [newRepoChosen, setNewRepoChosen] = useState(false)
  const [newRepoName, setNewRepoName] = useState('')
  const [newRepoPrivate, setNewRepoPrivate] = useState(true)
  const [hostOn, setHostOn] = useState(false)
  const [hostPlan, setHostPlan] = useState('')
  const [subdomain, setSubdomainState] = useState('')
  const [launching, setLaunching] = useState(false)
  const [launchStep, setLaunchStep] = useState('')
  const [failed, setFailed] = useState('')
  const [launchNote, setLaunchNote] = useState('')
  const [resend, setResend] = useState(false)
  const [filesNote, setFilesNote] = useState('')
  const [repoOpen, setRepoOpen] = useState(false)
  const [planOpen, setPlanOpen] = useState(false)
  const [modelOpen, setModelOpen] = useState(false)
  const [repoTab, setRepoTab] = useState<'yours' | 'new' | 'link'>('yours')
  const [repoQuery, setRepoQuery] = useState('')
  const [repos, setRepos] = useState<GithubRepo[]>([])
  const [reposLoading, setReposLoading] = useState(false)
  const [reposError, setReposError] = useState('')
  const [pasteUrl, setPasteUrl] = useState('')
  const [pasteError, setPasteError] = useState('')
  const [linkDraft, setLinkDraft] = useState('')

  const idem = useRef(newIdempotencyKey())
  const launchingRef = useRef(false)
  const dropped = useRef(new Set<string>())
  const armRef = useRef(false)
  const genRef = useRef(0)
  const planGen = useRef(0)
  const alive = useRef(true)
  const optsRef = useRef(opts)
  optsRef.current = opts

  const live = useRef<Live>(null!)
  live.current = {
    signedIn: opts.signedIn,
    prompt, presetId, presets, chips, plan, planAck, preflight, providerId,
    selectedRepo, repoBranch, newRepoChosen, newRepoName, newRepoPrivate,
    suggested, hostOn, hostPlan, subdomain, hostKind, launching
  }

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      genRef.current += 1
    }
  }, [])

  useEffect(() => { writeDraft(prompt, presetId) }, [prompt, presetId])

  const setPrompt = useCallback((value: string) => {
    setPromptState(value.slice(0, PROMPT_MAX))
  }, [])

  const applyPreflight = useCallback((body: StartPreflight) => {
    setPreflight(body)
    setProviderId((current) => current || body.providers.find((item) => item.connected)?.id || null)
    setHostPlan((current) => current || body.hosting.plans.find((item) => item.purchasable)?.key || body.hosting.plans[0]?.key || '')
  }, [])

  useEffect(() => {
    if (!opts.signedIn) {
      setPreflight(null)
      setPlan(null)
      setPlanAck(false)
      setHostKind(undefined)
      setHostOn(false)
      setChips((prev) => prev.map((chip) => ({
        ...chip,
        uploadId: undefined,
        pending: false,
        progress: undefined,
        error: (chip.uploadId || chip.pending || chip.kind === 'url') && !chip.error
          ? 'Add this again after you sign in.'
          : chip.error
      })))
      if (live.current.chips.some((chip) => chip.uploadId || chip.pending || chip.kind === 'url')) {
        setFilesNote('Add the files again after you sign in.')
      }
      return
    }
    let cancel = false
    void (async () => {
      const [flight, catalogue] = await Promise.all([
        window.api.startPreflight(),
        window.api.startPresets()
      ])
      if (cancel || !alive.current || !optsRef.current.signedIn) return
      if (catalogue.ok) {
        const list = presetsOf(catalogue.data)
        if (list.length) setPresets(list)
      }
      const body = flight.ok ? readPreflight(flight.data) : null
      if (body) applyPreflight(body)
      else if (!flight.ok && flight.status !== 404) {
        setFailed(flight.message)
        setResend(flight.resend)
      }
    })()
    return () => { cancel = true }
  }, [opts.signedIn, applyPreflight])

  const refreshPlan = useCallback(async (): Promise<StartPlan | null> => {
    const snap = live.current
    const gen = ++planGen.current
    if (!snap.signedIn) return null
    const text = snap.prompt.trim()
    const uploadIds = snap.chips.filter((chip) => chip.uploadId && !chip.error && !chip.pending && chip.kind !== 'url').map((chip) => chip.uploadId as string)
    const urls = snap.chips.filter((chip) => chip.kind === 'url' && !chip.error && !chip.pending).map((chip) => chip.url || chip.name)
    if (text.length < 2 && !snap.presetId && uploadIds.length === 0 && urls.length === 0) {
      setPlan(null)
      return null
    }
    const res = await window.api.startPlan({ prompt: text, presetId: snap.presetId, uploadIds, urls })
    if (gen !== planGen.current || !alive.current || !optsRef.current.signedIn) return live.current.plan
    if (!res.ok) {
      if (res.resend) setResend(true)
      if (res.status !== 404 && res.message) setFailed(res.message)
      return live.current.plan
    }
    const parsed = planOf(res.data)
    if (!parsed) return live.current.plan
    const suggestedName = parsed.suggestedRepoName
    const hostKindNext = parsed.hostKind
    const keepEdited = live.current.plan?.source === 'edited'
    const wasAuto = !live.current.presetId && parsed.plan.source === 'auto'
    const next = keepEdited
      ? live.current.plan
      : wasAuto && live.current.planAck ? { ...parsed.plan, source: 'edited' as const } : parsed.plan
    const repoName = live.current.newRepoChosen
      ? live.current.newRepoName
      : (!live.current.newRepoName || live.current.newRepoName === live.current.suggested ? suggestedName : live.current.newRepoName)
    const hostOnNext = hostKindNext === null ? false : live.current.hostOn
    setSuggested(suggestedName)
    setHostKind(hostKindNext)
    setNewRepoName(repoName)
    if (hostKindNext === null) setHostOn(false)
    if (next) setPlan(next)
    live.current = {
      ...live.current,
      suggested: suggestedName,
      hostKind: hostKindNext,
      hostOn: hostOnNext,
      newRepoName: repoName,
      plan: next
    }
    return next
  }, [])

  const attachmentKey = attachmentKeyOf(chips)
  useEffect(() => {
    if (!opts.signedIn) return
    const handle = window.setTimeout(() => {
      if (launchingRef.current) return
      void refreshPlan()
    }, 700)
    return () => window.clearTimeout(handle)
  }, [opts.signedIn, prompt, presetId, attachmentKey, refreshPlan])

  useEffect(() => {
    return window.api.onStartUploadProgress((row) => {
      if (!alive.current) return
      if (dropped.current.has(row.clientId)) {
        if (row.upload?.id) void window.api.startUpload({ op: 'delete', id: row.upload.id })
        return
      }
      setChips((prev) => mergeChip(prev, row))
    })
  }, [])

  const limits = useMemo(() => defaultLimits(preflight), [preflight])

  const runUpload = useCallback(async (req: Record<string, unknown>, files?: File[]): Promise<void> => {
    let reply: UploadReply
    try {
      reply = files ? await window.api.startUploadDropped(files, req) : await window.api.startUpload(req)
    } catch {
      if (alive.current) setFailed('This file could not be uploaded.')
      return
    }
    if (!alive.current) return
    if (reply.insertText) setPromptState((prev) => (prev + reply.insertText).slice(0, PROMPT_MAX))
    const rows = (reply.uploads ?? []).filter((row) => !dropped.current.has(row.clientId))
    for (const row of reply.uploads ?? []) {
      if (dropped.current.has(row.clientId) && row.upload?.id) void window.api.startUpload({ op: 'delete', id: row.upload.id })
    }
    if (rows.length) setChips((prev) => rows.reduce(mergeChip, prev))
    if (reply.resend) {
      setResend(true)
      setFailed(reply.message || 'Verify your email before starting a cloud run.')
    } else if (reply.ok === false && reply.message) {
      setFailed(reply.message)
    }
  }, [])

  const selectPreset = useCallback((id: string) => {
    const next = presetById(id, live.current.presets)
    if (!next) return
    const previous = presetById(live.current.presetId, live.current.presets)
    const untouched = !live.current.prompt.trim() || live.current.prompt === previous?.seedPrompt
    if (untouched) setPromptState(next.seedPrompt.slice(0, PROMPT_MAX))
    planGen.current += 1
    setPresetId(next.id)
    setPlan(null)
    setPlanAck(true)
    if (next.repoMode === 'existing') setNewRepoChosen(false)
    if (next.repoMode === 'new') {
      setSelectedRepo(null)
      setNewRepoChosen(true)
    }
    if (next.hostKind === null) setHostOn(false)
  }, [])

  const addUrl = useCallback(async (raw: string) => {
    const url = isHttpUrl(raw)
    if (!url) {
      setFailed('Paste a full http or https link.')
      return
    }
    if (!live.current.signedIn) {
      setChips((prev) => [...prev, { id: cid('local'), name: url, kind: 'url', size: 0, mime: 'text/uri-list', url }])
      setFilesNote('Add the files again after you sign in.')
      return
    }
    const clientId = cid('url')
    setChips((prev) => [...prev, { id: clientId, name: url, kind: 'url', size: 0, mime: 'text/uri-list', pending: true, url }])
    await runUpload({ op: 'url', url, clientId, limits: defaultLimits(live.current.preflight), settledCount: countSettled(live.current.chips) })
  }, [runUpload])

  const pickFiles = useCallback(() => {
    if (!live.current.signedIn) {
      setFilesNote('Add the files again after you sign in.')
      return
    }
    void runUpload({ op: 'pick', limits: defaultLimits(live.current.preflight), settledCount: countSettled(live.current.chips) })
  }, [runUpload])

  const onPaste = useCallback((event: ClipboardEvent<HTMLTextAreaElement>) => {
    const data = event.clipboardData
    const fileCount = data?.files?.length ?? 0
    const text = data?.getData('text/plain') ?? ''
    const image = Array.from(data?.items ?? []).some((item) => item.kind === 'file' && item.type.startsWith('image/'))
    const room = PROMPT_MAX - live.current.prompt.length
    if (!image && !pasteShouldIntercept({ fileCount, text, room })) return
    event.preventDefault()
    const url = fileCount === 0 && !image ? isHttpUrl(text) : null
    if (!live.current.signedIn) {
      const names: string[] = []
      if (fileCount && data) {
        for (const file of Array.from(data.files)) names.push(file.name || 'attachment')
      } else if (image) names.push('pasted-image.png')
      else if (text.length > room) names.push('pasted-text.txt')
      else if (url) names.push(url)
      if (names.length) {
        setChips((prev) => [...prev, ...names.map((name) => ({
          id: cid('local'),
          name,
          kind: (url ? 'url' : name === 'pasted-image.png' ? 'image' : 'file') as StartChip['kind'],
          size: 0,
          mime: 'application/octet-stream',
          url: url || undefined
        }))])
        setFilesNote('Add the files again after you sign in.')
      }
      return
    }
    if (url) {
      void addUrl(url)
      return
    }
    void runUpload({
      op: 'clipboard',
      room,
      clientId: cid('clip'),
      limits: defaultLimits(live.current.preflight),
      settledCount: countSettled(live.current.chips)
    })
  }, [addUrl, runUpload])

  const onDrop = useCallback((event: DragEvent) => {
    event.preventDefault()
    const files = Array.from(event.dataTransfer.files)
    if (!files.length) return
    if (!live.current.signedIn) {
      setChips((prev) => [...prev, ...files.map((file) => ({
        id: cid('local'),
        name: file.name || 'attachment',
        kind: 'file' as const,
        size: 0,
        mime: 'application/octet-stream'
      }))])
      setFilesNote('Add the files again after you sign in.')
      return
    }
    void runUpload({ limits: defaultLimits(live.current.preflight), settledCount: countSettled(live.current.chips) }, files)
  }, [runUpload])

  const removeChip = useCallback(async (chip: StartChip) => {
    dropped.current.add(chip.id)
    setChips((prev) => prev.filter((item) => item.id !== chip.id))
    if (!live.current.signedIn) return
    if (chip.pending) await window.api.startUpload({ op: 'cancel', clientId: chip.id })
    if (chip.uploadId) await window.api.startUpload({ op: 'delete', id: chip.uploadId })
  }, [])

  const searchRepos = useCallback(async (query: string) => {
    if (!live.current.preflight?.github.connected) {
      setRepos([])
      return
    }
    setReposLoading(true)
    setReposError('')
    const res = await window.api.startRepos(query, 1)
    if (!alive.current) return
    setReposLoading(false)
    if (!res.ok) {
      setReposError(res.message)
      setRepos([])
      return
    }
    setRepos(reposOf(res.data))
  }, [])

  useEffect(() => {
    if (!repoOpen || !opts.signedIn || !preflight?.github.connected) return
    const handle = window.setTimeout(() => { void searchRepos(repoQuery) }, 250)
    return () => window.clearTimeout(handle)
  }, [repoOpen, repoQuery, opts.signedIn, preflight?.github.connected, searchRepos])

  const openRepo = useCallback(() => {
    if (!optsRef.current.signedIn) { optsRef.current.onRequestSignIn(); return }
    setPasteError('')
    setReposError('')
    setRepoTab(presetById(live.current.presetId, live.current.presets)?.repoMode === 'new' ? 'new' : 'yours')
    setRepoOpen(true)
  }, [])

  const pickRepo = useCallback((fullName: string) => {
    const preset = presetById(live.current.presetId, live.current.presets)
    if (preset?.repoMode === 'new') {
      setReposError(repoModeError(preset, 'existing'))
      return
    }
    const row = repos.find((item) => item.fullName === fullName)
    if (row && row.canPush === false) return
    setSelectedRepo(fullName)
    setRepoBranch(row?.defaultBranch || 'main')
    setNewRepoChosen(false)
    setRepoOpen(false)
  }, [repos])

  const confirmNewRepo = useCallback(() => {
    const preset = presetById(live.current.presetId, live.current.presets)
    if (preset?.repoMode === 'existing') {
      setReposError(repoModeError(preset, 'new'))
      return
    }
    if (live.current.preflight && !live.current.preflight.github.connected) {
      setReposError('Connect GitHub before creating a repository.')
      return
    }
    const name = (newRepoName || suggested || suggestRepoName(live.current.plan?.officeName || 'new-app')).trim()
    if (!validRepoName(name)) {
      setReposError('Use letters, numbers, dots, or dashes. Don\'t start with a dot.')
      return
    }
    setNewRepoName(name)
    setSelectedRepo(null)
    setNewRepoChosen(true)
    setReposError('')
    setRepoOpen(false)
  }, [newRepoName, suggested])

  const submitPastedRepo = useCallback(async () => {
    const url = normalizeGithubRepo(pasteUrl)
    if (!url) { setPasteError('Use a github.com owner/repo link.'); return }
    const preset = presetById(live.current.presetId, live.current.presets)
    if (preset?.repoMode === 'new') { setPasteError(repoModeError(preset, 'existing')); return }
    const short = repoShort(url)
    const [owner, repo] = short.split('/')
    if (live.current.preflight?.github.connected && owner && repo) {
      const res = await window.api.startRepo(owner, repo)
      if (!alive.current) return
      if (!res.ok) {
        setPasteError(res.status === 404 ? 'That repository was not found.' : res.message)
        return
      }
      const detail = res.ok ? repoDetail(res.data) : null
      if (detail && detail.canPush === false) {
        setPasteError('You can\'t push to this repo. Fork it or pick another.')
        return
      }
      if (detail?.defaultBranch) setRepoBranch(detail.defaultBranch)
    }
    setSelectedRepo(short)
    setNewRepoChosen(false)
    setPasteError('')
    setRepoOpen(false)
  }, [pasteUrl])

  const updateRole = useCallback((index: number, patch: Partial<PlanRole>) => {
    setPlan((prev) => {
      if (!prev) return prev
      const roles = prev.roles.map((role, i) => i === index ? { ...role, ...patch } : role)
      return { ...prev, roles, source: 'edited' }
    })
  }, [])

  const removeRole = useCallback((index: number) => {
    setPlan((prev) => {
      if (!prev) return prev
      return { ...prev, roles: prev.roles.filter((_, i) => i !== index), source: 'edited' }
    })
  }, [])

  const setOfficeName = useCallback((name: string) => {
    setPlan((prev) => prev ? { ...prev, officeName: name.slice(0, 100), source: 'edited' } : prev)
  }, [])

  const setPurpose = useCallback((value: string) => {
    setPlan((prev) => prev ? { ...prev, reason: value.slice(0, 400), source: 'edited' } : prev)
  }, [])

  const followLaunch = useCallback(async (id: string | number, firstStatus: string, firstError: string | null, slug: string | null): Promise<string | null> => {
    let status = firstStatus
    let stepError = firstError
    let officeSlug = slug
    const gen = genRef.current
    const showFailure = (): null => {
      setFailed(redactUserText(stepError || '') || 'The launch stopped before the office was ready.')
      setResend(false)
      return null
    }
    const judge = (): 'ok' | 'fail' | 'wait' => {
      if (status === 'failed') return 'fail'
      if (OPEN_STATUS.has(status) && officeSlug) return 'ok'
      return 'wait'
    }
    for (let i = 0; i < 90; i++) {
      if (!alive.current || gen !== genRef.current) return null
      const decision = judge()
      if (decision === 'fail') return showFailure()
      if (decision === 'ok') return officeSlug
      setLaunchStep(launchStepLabel(status))
      await new Promise((resolve) => window.setTimeout(resolve, 700))
      const res = await window.api.startLaunchStatus(id)
      if (!alive.current || gen !== genRef.current) return null
      if (!res.ok) {
        setFailed(res.message)
        setResend(res.resend)
        return null
      }
      const next = launchOf(res.data)
      if (!next) {
        setFailed('The launch stopped before the office was ready.')
        return null
      }
      status = next.status
      stepError = next.stepError
      officeSlug = next.officeSlug
    }
    if (!alive.current || gen !== genRef.current) return null
    if (judge() === 'fail') return showFailure()
    if (judge() === 'ok') return officeSlug
    if (OPEN_STATUS.has(status) && !officeSlug) {
      setFailed(redactUserText(stepError || '') || 'The office was created but its address did not come back.')
      return null
    }
    setFailed('The office is still starting. Retry uses the same launch.')
    return null
  }, [])

  const launch = useCallback(async () => {
    const snap = live.current
    if (launchingRef.current) return
    if (!snap.signedIn) { optsRef.current.onRequestSignIn(); return }
    const preset = presetById(snap.presetId, snap.presets)
    const mode = effectiveMode(preset, snap.newRepoChosen, snap.selectedRepo)
    const repoReady = mode === 'existing' ? !!snap.selectedRepo : true
    const gate = readyToStart({
      signedIn: true,
      launching: false,
      prompt: snap.prompt,
      chips: snap.chips,
      preset,
      repoMode: mode,
      repoReady,
      preflight: snap.preflight,
      providerId: snap.providerId,
      hostOn: snap.hostOn && showHostSwitch(snap.preflight),
      plan: snap.plan
    })
    if (gate.disabled) {
      if (gate.reason) setFailed(gate.reason)
      return
    }
    launchingRef.current = true
    let nextPlan = snap.plan
    try {
    if (!nextPlan || nextPlan.source !== 'edited') nextPlan = await refreshPlan()
    if (!alive.current) return
    if (!nextPlan) {
      setFailed((current) => current || 'We could not compose an office from that prompt.')
      return
    }
    if (!live.current.presetId && !live.current.planAck) {
      armRef.current = true
      setPlanOpen(true)
      return
    }
    const provider = connectedProvider(live.current.preflight, live.current.providerId)
    if (!provider) {
      setFailed('Connect a model before starting.')
      setModelOpen(true)
      return
    }
    const choice = repoChoice({ ...live.current, plan: nextPlan }, presetById(live.current.presetId, live.current.presets))
    if (choice.mode === 'new' && !validRepoName(choice.name)) {
      setFailed('Choose a repository name with letters, numbers, dots, or dashes.')
      setRepoOpen(true)
      setRepoTab('new')
      return
    }
    const uploadIds = live.current.chips.filter((chip) => chip.uploadId && !chip.error && !chip.pending && chip.kind !== 'url').map((chip) => chip.uploadId as string)
    const urls = live.current.chips.filter((chip) => chip.kind === 'url' && !chip.error && !chip.pending).map((chip) => chip.url || chip.name)
    const hostVisible = showHostSwitch(live.current.preflight)
      && presetById(live.current.presetId, live.current.presets)?.hostKind !== null
      && live.current.hostKind !== null
    const host = hostVisible && live.current.hostOn && !live.current.preflight?.hosting.needsPlan && live.current.hostPlan
      ? { enabled: true as const, plan: live.current.hostPlan, subdomain: subdomainOf(live.current.subdomain || (choice.mode === 'new' ? choice.name : live.current.suggested || 'app')) }
      : undefined
    setLaunching(true)
    setFailed('')
    setResend(false)
    setLaunchNote('')
    setLaunchStep('Creating office')
    const gen = ++genRef.current
    try {
      const body = buildLaunchBody({
        idempotencyKey: idem.current,
        prompt: live.current.prompt.trim(),
        presetId: live.current.presetId,
        plan: nextPlan,
        repo: choice,
        uploadIds,
        urls,
        provider: provider.id,
        ...(host ? { host } : {})
      })
      const res = await window.api.startLaunch(body)
      if (!alive.current || gen !== genRef.current) return
      // A 409 launch_changed is retried once inside that call, with a new key.
      // Adopt that key. Do not send again here — a second send would loop.
      if (res.idempotencyKey) idem.current = res.idempotencyKey
      if (res.relaunched || res.notice || isLaunchChanged(res)) setLaunchNote(LAUNCH_CHANGED_NOTE)
      if (!res.ok) {
        idem.current = nextIdempotencyKey(idem.current, true)
        // The one automatic relaunch was refused too. Say so, so Retry is offered.
        if (isLaunchChanged(res)) {
          setFailed('The office did not start. Try again.')
          return
        }
        setFailed(res.message)
        setResend(res.resend)
        return
      }
      const snapshot = launchOf(res.data)
      if (!snapshot) {
        idem.current = nextIdempotencyKey(idem.current, true)
        setFailed('The office did not start. Try again.')
        return
      }
      const officeSlug = await followLaunch(snapshot.id, snapshot.status, snapshot.stepError, snapshot.officeSlug)
      if (!alive.current || gen !== genRef.current) return
      if (!officeSlug) {
        idem.current = nextIdempotencyKey(idem.current, true)
        return
      }
      idem.current = nextIdempotencyKey(idem.current, false)
      writeDraft('', null)
      setPromptState('')
      setPresetId(null)
      setPlan(null)
      setPlanAck(false)
      setChips([])
      setSuggested('')
      setNewRepoName('')
      setNewRepoChosen(false)
      setSelectedRepo(null)
      setHostOn(false)
      setFailed('')
      setLaunchNote('')
      live.current = {
        ...live.current,
        prompt: '',
        presetId: null,
        plan: null,
        planAck: false,
        chips: [],
        suggested: '',
        newRepoName: '',
        newRepoChosen: false,
        selectedRepo: null,
        hostOn: false
      }
      optsRef.current.onOpenOffice(officeSlug)
    } finally {
      if (gen === genRef.current) {
        launchingRef.current = false
        setLaunching(false)
      }
    }
    } catch {
      if (alive.current) setFailed((current) => current || 'The office did not start. Try again.')
    } finally {
      launchingRef.current = false
    }
  }, [followLaunch, refreshPlan])

  const acceptPlan = useCallback(() => {
    const next = live.current.plan ? { ...live.current.plan, source: 'edited' as const } : live.current.plan
    live.current = { ...live.current, plan: next, planAck: true }
    setPlan(next)
    setPlanAck(true)
    setPlanOpen(false)
    if (armRef.current) {
      armRef.current = false
      void launch()
    }
  }, [launch])

  const closePlan = useCallback(() => {
    armRef.current = false
    setPlanOpen(false)
  }, [])

  const preset = presetById(presetId, presets)
  const mode = effectiveMode(preset, newRepoChosen, selectedRepo)
  const repoReady = mode === 'existing' ? !!selectedRepo : true
  const hostVisible = showHostSwitch(preflight) && preset?.hostKind !== null && hostKind !== null
  const ready = readyToStart({
    signedIn: opts.signedIn,
    launching,
    prompt,
    chips,
    preset,
    repoMode: mode,
    repoReady,
    preflight,
    providerId,
    hostOn: hostOn && hostVisible,
    plan
  })
  const hoursLine = hoursSentence(preflight?.hours)
  const phrase = repoPhrase(
    mode === 'existing' && selectedRepo ? 'existing' : 'new',
    repoShort(selectedRepo ? `https://github.com/${selectedRepo}` : ''),
    preset
  )
  const planLine = planSentence(plan, preset, phrase)
  const provider = connectedProvider(preflight, providerId)
  const modelLabel = !opts.signedIn ? 'Model' : !preflight ? 'Model' : provider?.label ?? 'Connect a model'
  const repoLabel = !opts.signedIn
    ? (mode === 'existing' && selectedRepo ? repoShort(`https://github.com/${selectedRepo}`) : 'New private repo')
    : preflight && !preflight.github.connected
      ? 'Connect GitHub'
      : mode === 'existing'
        ? (selectedRepo ? repoShort(`https://github.com/${selectedRepo}`) : 'Choose a repo')
        : (newRepoName ? `${newRepoName} (new)` : 'New private repo')

  const alert: StartAlert | null = failed
    ? { tone: 'error', message: failed, action: 'retry', actionLabel: 'Retry' }
    : preflight && preflight.cloud.remoteEnabled === false
      ? { tone: 'warn', message: preflight.cloud.reason || 'Remote agents are off for your account.', action: 'settings', actionLabel: 'Cloud agents' }
      : preflight && preflight.caps.ownerActive >= preflight.caps.ownerMax
        ? { tone: 'warn', message: capsSentence(preflight.caps), action: 'office', actionLabel: 'Open the running office' }
        : hostVisible && hostOn && preflight?.hosting.needsPlan
            ? { tone: 'info', message: 'Hosting needs a paid plan (Pro or Max) and a hosting plan.', action: 'clear-host', actionLabel: 'Start without hosting' }
            : ready.disabled && ready.reason
              ? { tone: 'info', message: ready.reason }
              : null

  const resendVerification = useCallback(() => {
    void (async () => {
      const res = await window.api.startResend()
      if (!alive.current) return
      if (res.ok) setFailed('Verification email sent. Open it, then Retry.')
      else setFailed(res.message)
    })()
  }, [])

  const runAlert = useCallback(() => {
    if (!alert) return
    if (alert.action === 'retry') { setFailed(''); setResend(false); void launch(); return }
    if (alert.action === 'clear-host') { setHostOn(false); return }
    if (alert.action === 'settings') { optsRef.current.onOpenSettings(); return }
    if (alert.action === 'office') { optsRef.current.onOpenOffice(live.current.preflight?.caps.runningOfficeSlug || undefined); return }
  }, [alert, launch])

  const start = useCallback(() => {
    if (!optsRef.current.signedIn) { optsRef.current.onRequestSignIn(); return }
    void launch()
  }, [launch])

  const hostNote = hostVisible
    ? hostingNote({
      enabled: hostOn,
      available: !!preflight?.hosting.available,
      needsPlan: !!preflight?.hosting.needsPlan,
      plan: preflight?.hosting.plans.find((item) => item.key === hostPlan) ?? null
    })
    : ''

  return {
    signedIn: opts.signedIn,
    prompt,
    setPrompt,
    presets,
    presetId,
    selectPreset,
    chips,
    removeChip,
    pickFiles,
    onPaste,
    onDrop,
    addUrl,
    linkDraft,
    setLinkDraft,
    limits,
    plan,
    planLine,
    planOpen,
    openPlan: () => { if (!opts.signedIn) { opts.onRequestSignIn(); return } setPlanOpen(true) },
    closePlan,
    acceptPlan,
    setOfficeName,
    setPurpose,
    updateRole,
    removeRole,
    hoursLine,
    alert,
    launchNote,
    runAlert,
    filesNote,
    repoLabel,
    repoOpen,
    openRepo,
    closeRepo: () => setRepoOpen(false),
    repoTab,
    setRepoTab,
    repoQuery,
    setRepoQuery,
    repos,
    reposLoading,
    reposError,
    pickRepo,
    confirmNewRepo,
    pasteUrl,
    setPasteUrl,
    pasteError,
    submitPastedRepo,
    newRepoName,
    setNewRepoName,
    newRepoPrivate,
    setNewRepoPrivate,
    presetMode: preset?.repoMode ?? 'either',
    modelLabel,
    modelOpen,
    toggleModel: () => setModelOpen((open) => !open),
    closeModel: () => setModelOpen(false),
    providers: preflight?.providers ?? [],
    providerId,
    pickProvider: (id: string) => { setProviderId(id); setModelOpen(false) },
    showHost: hostVisible,
    hostOn,
    toggleHost: () => setHostOn((on) => !on),
    hostNote,
    hostPlans: (preflight?.hosting.plans ?? []).filter((item) => item.purchasable),
    hostPlan,
    setHostPlan,
    subdomain,
    setSubdomain: (value: string) => setSubdomainState(subdomainOf(value)),
    needsPlan: !!preflight?.hosting.needsPlan,
    githubConnected: !!preflight?.github.connected,
    canResend: resend,
    resendVerification,
    startHidden: opts.signedIn && noHours(preflight),
    startDisabled: opts.signedIn && (launching || ready.disabled),
    startLabel: launching ? (launchStep || 'Starting') : 'Start',
    launching,
    start
  }
}

export type StartFlow = ReturnType<typeof useStartFlow>
