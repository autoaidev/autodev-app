// Start-flow uploads. The renderer names a path or asks for the clipboard;
// this process reads the bytes, enforces the preflight caps, and posts them.
import { stat, readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { BrowserWindow, clipboard, dialog } from 'electron'
import {
  DEFAULT_ACCEPT,
  LAUNCH_CHANGED_NOTE,
  UPLOAD_PARALLEL,
  createLimiter,
  defaultLimits,
  fileUriToPath,
  launchChangedAction,
  mimeForName,
  planClipboard,
  rejectUpload,
  replacementIdempotencyKey,
  safeUploadName,
  uploadOf,
  type StartExchangeResult,
  type UploadLimits
} from '../shared/startFlow'

export interface StartExchange {
  method: 'GET' | 'POST' | 'DELETE'
  path: string
  json?: unknown
  idempotencyKey?: string
  fingerprint?: boolean
  timeoutMs?: number
  file?: { filename: string; mime: string; bytes: Buffer; signal?: AbortSignal; onProgress?: (pct: number) => void }
}

export interface StartOffice {
  startExchange(spec: StartExchange): Promise<StartExchangeResult>
}

export interface ClipSnapshot {
  text: string
  image: boolean
  imagePng: Buffer | null
  imageMime?: string
  fileUris: string[]
}

export interface UploadEnv {
  pickFiles(): Promise<string[]>
  readClipboard(): ClipSnapshot | Promise<ClipSnapshot>
  readFile(path: string, maxFileMB?: number): Promise<{ name: string; mime: string; bytes: Buffer; size: number } | { error: string }>
}

export interface UploadProgress {
  clientId: string
  name: string
  progress: number
  pending: boolean
  error?: string
  cancelled?: boolean
  upload?: ReturnType<typeof uploadOf>
}

export interface UploadSender {
  send(channel: string, payload: UploadProgress): void
}

const limit = createLimiter(UPLOAD_PARALLEL)
const inflight = new Map<string, AbortController>()
const cancelledIds = new Set<string>()
let reserved = 0
let reservedBytes = 0
let spentBytes = 0

export function resetUploadQueue(): void {
  for (const ctrl of inflight.values()) ctrl.abort()
  inflight.clear()
  cancelledIds.clear()
  reserved = 0
  reservedBytes = 0
  spentBytes = 0
}

/**
 * `serverLimits` are the caps from this process's last preflight. The renderer's
 * limits can only tighten them, so a renderer cannot widen the accept list.
 */
export async function handleStartUpload(
  office: StartOffice,
  sender: UploadSender,
  req: unknown,
  env: UploadEnv,
  serverLimits: UploadLimits | null = null
): Promise<unknown> {
  const body = req && typeof req === 'object' ? req as Record<string, unknown> : {}
  const op = typeof body.op === 'string' ? body.op : ''
  if (op === 'cancel') {
    const id = typeof body.clientId === 'string' ? body.clientId : ''
    if (id) cancelledIds.add(id)
    inflight.get(id)?.abort()
    return { ok: true }
  }
  if (op === 'delete') {
    const id = typeof body.id === 'string' ? body.id : ''
    if (!/^[A-Za-z0-9-]{8,80}$/.test(id)) return { ok: false, status: 400, message: 'That upload is not available.', resend: false }
    return office.startExchange({ method: 'DELETE', path: `/api/start/uploads/${encodeURIComponent(id)}` })
  }
  const limits = limitsFrom(body.limits, serverLimits)
  const settled = typeof body.settledCount === 'number' && body.settledCount >= 0 ? Math.floor(body.settledCount) : 0
  const room = typeof body.room === 'number' ? body.room : 8000

  if (op === 'url') {
    const url = typeof body.url === 'string' ? body.url : ''
    const one = await oneUrl(office, sender, clientIdOf(body, 'url'), url, limits, settled)
    return { ok: true, uploads: [one] }
  }
  if (op === 'text') {
    const text = typeof body.text === 'string' ? body.text : ''
    const name = safeUploadName(typeof body.name === 'string' ? body.name : 'pasted-text.txt', 'pasted-text.txt')
    const one = await uploadReservedBytes(office, sender, clientIdOf(body, 'text'), name, 'text/plain', Buffer.from(text, 'utf8'), limits, settled)
    return { ok: true, uploads: [one] }
  }
  if (op === 'paths' || op === 'pick') {
    const paths = op === 'pick'
      ? await env.pickFiles()
      : (Array.isArray(body.paths) ? body.paths.filter((item): item is string => typeof item === 'string') : [])
    return uploadPaths(office, sender, paths, limits, settled, env)
  }
  if (op === 'clipboard') {
    return uploadClipboard(office, sender, room, limits, settled, env, clientIdOf(body, 'clip'))
  }
  return { ok: false, status: 400, message: 'Choose a file, a link, or paste something.', resend: false }
}

function clientIdOf(body: Record<string, unknown>, prefix: string): string {
  const id = typeof body.clientId === 'string' ? body.clientId : ''
  return /^[A-Za-z0-9_-]{4,80}$/.test(id) ? id : `${prefix}-${Date.now().toString(36)}`
}

function limitsFrom(value: unknown, server: UploadLimits | null): UploadLimits {
  const base = server ?? defaultLimits(null)
  const row = value && typeof value === 'object' ? value as Partial<UploadLimits> : {}
  const tighter = (asked: unknown, cap: number): number =>
    typeof asked === 'number' && Number.isFinite(asked) && asked >= 0 ? Math.min(asked, cap) : cap
  const accept = server?.accept?.length ? server.accept : DEFAULT_ACCEPT
  return {
    maxFileMB: tighter(row.maxFileMB, base.maxFileMB),
    maxFiles: tighter(row.maxFiles, base.maxFiles),
    dailyMBLeft: tighter(row.dailyMBLeft, base.dailyMBLeft),
    accept
  }
}

async function uploadPaths(office: StartOffice, sender: UploadSender, paths: string[], limits: UploadLimits, settled: number, env: UploadEnv): Promise<unknown> {
  const results: OneResult[] = []
  const queued: Array<{ clientId: string; name: string; mime: string; bytes: Buffer }> = []
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]
    const id = `file-${Date.now().toString(36)}-${i}-${Math.random().toString(16).slice(2, 6)}`
    const maxFiles = limits.maxFiles > 0 ? limits.maxFiles : 10
    if (settled + reserved >= maxFiles) {
      const message = `You can add up to ${maxFiles} files.`
      sender.send('start:upload-progress', { clientId: id, name: safeUploadName(path), progress: 0, pending: false, error: message })
      results.push({ clientId: id, name: safeUploadName(path), error: message })
      continue
    }
    const read = await env.readFile(path, limits.maxFileMB)
    if ('error' in read) {
      cancelledIds.delete(id)
      sender.send('start:upload-progress', { clientId: id, name: safeUploadName(path), progress: 0, pending: false, error: read.error })
      results.push({ clientId: id, name: safeUploadName(path), error: read.error })
      continue
    }
    const rejection = reserve(read.name, read.bytes.length, read.mime, limits, settled)
    if (rejection) {
      cancelledIds.delete(id)
      sender.send('start:upload-progress', { clientId: id, name: read.name, progress: 0, pending: false, error: rejection })
      results.push({ clientId: id, name: read.name, error: rejection })
      continue
    }
    queued.push({ clientId: id, name: read.name, mime: read.mime, bytes: read.bytes })
  }
  const uploaded = await Promise.all(queued.map((item) => postReserved(office, sender, item.clientId, item.name, item.mime, item.bytes, item.bytes.length)))
  return { ok: true, uploads: [...results, ...uploaded] }
}

async function uploadClipboard(
  office: StartOffice,
  sender: UploadSender,
  room: number,
  limits: UploadLimits,
  settled: number,
  env: UploadEnv,
  clientId: string
): Promise<unknown> {
  const snap = await env.readClipboard()
  const plan = planClipboard({ text: snap.text, image: snap.image, fileUris: snap.fileUris }, room)
  if (plan.kind === 'insert') return { ok: true, insertText: plan.text, uploads: [] }
  if (plan.kind === 'empty') return { ok: true, uploads: [] }
  if (plan.kind === 'url') return { ok: true, uploads: [await oneUrl(office, sender, clientId, plan.url, limits, settled)] }
  if (plan.kind === 'text-file') {
    const bytes = Buffer.from(plan.text, 'utf8')
    return { ok: true, uploads: [await uploadReservedBytes(office, sender, clientId, plan.name, 'text/plain', bytes, limits, settled)] }
  }
  if (plan.kind === 'image' && snap.imagePng) {
    const mime = snap.imageMime && snap.imageMime.startsWith('image/') ? snap.imageMime : 'image/png'
    const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : mime === 'image/gif' ? 'gif' : 'png'
    return { ok: true, uploads: [await uploadReservedBytes(office, sender, clientId, `pasted-image.${ext}`, mime, snap.imagePng, limits, settled)] }
  }
  if (plan.kind === 'paths') return uploadPaths(office, sender, plan.paths, limits, settled, env)
  return { ok: true, uploads: [] }
}

interface OneResult {
  clientId: string
  name: string
  error?: string
  cancelled?: boolean
  upload?: NonNullable<ReturnType<typeof uploadOf>>
}

async function oneUrl(office: StartOffice, sender: UploadSender, clientId: string, url: string, limits: UploadLimits, settled: number): Promise<OneResult> {
  const name = url.slice(0, 80) || 'link'
  const rejection = rejectUpload({ name, size: 0, mime: 'text/uri-list' }, { ...limits, accept: limits.accept }, settled + reserved)
  // A link has no file type. Only the count and the daily quota apply.
  if (rejection && (rejection.includes('up to') || rejection.includes('Daily'))) {
    cancelledIds.delete(clientId)
    sender.send('start:upload-progress', { clientId, name, progress: 0, pending: false, error: rejection })
    return { clientId, name, error: rejection }
  }
  reserved += 1
  sender.send('start:upload-progress', { clientId, name, progress: 10, pending: true })
  try {
    const result = await limit(() => office.startExchange({ method: 'POST', path: '/api/start/uploads/url', json: { url } }))
    if (!result.ok) {
      sender.send('start:upload-progress', { clientId, name, progress: 0, pending: false, error: result.message })
      return { clientId, name, error: result.message }
    }
    const upload = uploadOf(result.data)
    if (!upload) {
      const message = 'That link could not be added.'
      sender.send('start:upload-progress', { clientId, name, progress: 0, pending: false, error: message })
      return { clientId, name, error: message }
    }
    if (cancelledIds.has(clientId)) {
      cancelledIds.delete(clientId)
      if (/^[A-Za-z0-9-]{8,80}$/.test(upload.id)) {
        await office.startExchange({ method: 'DELETE', path: `/api/start/uploads/${encodeURIComponent(upload.id)}` })
      }
      sender.send('start:upload-progress', { clientId, name, progress: 0, pending: false, cancelled: true })
      return { clientId, name, cancelled: true }
    }
    sender.send('start:upload-progress', { clientId, name: upload.name, progress: 100, pending: false, upload })
    return { clientId, name: upload.name, upload }
  } finally {
    reserved = Math.max(0, reserved - 1)
    cancelledIds.delete(clientId)
  }
}

function reserve(name: string, size: number, mime: string, limits: UploadLimits, settled: number): string | null {
  const safe = safeUploadName(name)
  const leftBytes = Math.max(0, limits.dailyMBLeft * 1024 * 1024 - reservedBytes - spentBytes)
  const rejection = rejectUpload(
    { name: safe, size, mime },
    { ...limits, dailyMBLeft: leftBytes / (1024 * 1024) },
    settled + reserved
  )
  if (rejection) return rejection
  reserved += 1
  reservedBytes += size
  return null
}

async function uploadReservedBytes(
  office: StartOffice,
  sender: UploadSender,
  clientId: string,
  name: string,
  mime: string,
  bytes: Buffer,
  limits: UploadLimits,
  settled: number
): Promise<OneResult> {
  const rejection = reserve(name, bytes.length, mime, limits, settled)
  if (rejection) {
    const safe = safeUploadName(name)
    cancelledIds.delete(clientId)
    sender.send('start:upload-progress', { clientId, name: safe, progress: 0, pending: false, error: rejection })
    return { clientId, name: safe, error: rejection }
  }
  return postReserved(office, sender, clientId, name, mime, bytes, bytes.length)
}

async function postReserved(
  office: StartOffice,
  sender: UploadSender,
  clientId: string,
  name: string,
  mime: string,
  bytes: Buffer,
  size: number
): Promise<OneResult> {
  const safe = safeUploadName(name)
  const ctrl = new AbortController()
  inflight.set(clientId, ctrl)
  sender.send('start:upload-progress', { clientId, name: safe, progress: 0, pending: true })
  try {
    const result = await limit(() => office.startExchange({
      method: 'POST',
      path: '/api/start/uploads',
      file: {
        filename: safe,
        mime: mime || mimeForName(safe),
        bytes,
        signal: ctrl.signal,
        onProgress: (progress) => sender.send('start:upload-progress', { clientId, name: safe, progress, pending: true })
      }
    }))
    if (!result.ok) {
      if (result.cancelled) {
        sender.send('start:upload-progress', { clientId, name: safe, progress: 0, pending: false, cancelled: true })
        return { clientId, name: safe, cancelled: true }
      }
      sender.send('start:upload-progress', { clientId, name: safe, progress: 0, pending: false, error: result.message })
      return { clientId, name: safe, error: result.message }
    }
    const upload = uploadOf(result.data)
    if (!upload) {
      const message = 'This file could not be uploaded.'
      sender.send('start:upload-progress', { clientId, name: safe, progress: 0, pending: false, error: message })
      return { clientId, name: safe, error: message }
    }
    if (cancelledIds.has(clientId)) {
      cancelledIds.delete(clientId)
      if (/^[A-Za-z0-9-]{8,80}$/.test(upload.id)) {
        await office.startExchange({ method: 'DELETE', path: `/api/start/uploads/${encodeURIComponent(upload.id)}` })
      }
      sender.send('start:upload-progress', { clientId, name: safe, progress: 0, pending: false, cancelled: true })
      return { clientId, name: safe, cancelled: true }
    }
    sender.send('start:upload-progress', { clientId, name: upload.name, progress: 100, pending: false, upload })
    spentBytes += size
    return { clientId, name: upload.name, upload }
  } finally {
    reserved = Math.max(0, reserved - 1)
    reservedBytes = Math.max(0, reservedBytes - size)
    inflight.delete(clientId)
    cancelledIds.delete(clientId)
  }
}

/**
 * Read a user-chosen file from disk. Directories are refused.
 * `maxFileMB` is the server cap. Size is checked from stat before the bytes are read,
 * so a file over the cap is never loaded. With no cap, 100 MB is the local ceiling.
 */
export async function readUploadFile(path: string, maxFileMB?: number): Promise<{ name: string; mime: string; bytes: Buffer; size: number } | { error: string }> {
  if (!path || typeof path !== 'string') return { error: 'Choose a file to upload.' }
  let info
  try { info = await stat(path) } catch { return { error: 'That file could not be read.' } }
  if (!info.isFile()) return { error: 'Choose a file, not a folder.' }
  const name = safeUploadName(basename(path))
  const mime = mimeForName(name)
  const capMB = typeof maxFileMB === 'number' && maxFileMB > 0 ? maxFileMB : 100
  if (info.size > capMB * 1024 * 1024) return { error: `"${name}" over ${capMB} MB` }
  try {
    const bytes = await readFile(path)
    return { name, mime, bytes, size: bytes.length }
  } catch {
    return { error: 'That file could not be read.' }
  }
}

function isBlob(value: unknown): value is Blob {
  return !!value && typeof value === 'object' && typeof (value as Blob).text === 'function' && typeof (value as Blob).arrayBuffer === 'function'
}

/** Electron's clipboard is async. File lists win over a stale image. */
export async function readElectronClipboard(): Promise<ClipSnapshot> {
  let text = ''
  const fileUris: string[] = []
  let imagePng: Buffer | null = null
  let imageMime = 'image/png'
  try { text = await clipboard.readText() } catch { text = '' }
  try {
    const items = await clipboard.read()
    for (const item of items) {
      for (const type of item.types) {
        if (type === 'text/uri-list') {
          const payload = await item.getType(type)
          const raw = isBlob(payload) ? await payload.text() : ''
          for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim()
            if (trimmed.startsWith('file:')) fileUris.push(trimmed)
          }
        } else if (type.startsWith('image/') && !imagePng) {
          const payload = await item.getType(type)
          if (isBlob(payload)) {
            imagePng = Buffer.from(await payload.arrayBuffer())
            imageMime = type.split(';')[0] || 'image/png'
          }
        }
      }
    }
  } catch { /* clipboard has nothing we can read */ }
  const hasFile = fileUris.some((uri) => fileUriToPath(uri))
  return { text, image: !!imagePng && !hasFile, imagePng: imagePng && !hasFile ? imagePng : null, imageMime, fileUris }
}

function withLaunchKey(result: StartExchangeResult, key: string, relaunched: boolean): StartExchangeResult {
  const note = relaunched ? { notice: LAUNCH_CHANGED_NOTE } : {}
  if (result.ok) return { ...result, idempotencyKey: key, relaunched, ...note }
  return { ...result, idempotencyKey: key, relaunched, ...note }
}

/**
 * POST /api/start/launch. A 409 `launch_changed` means the failed launch's prompt,
 * repo, host, or uploads differ: mint one new key and post the same body once more
 * (uploads are reused). A second `launch_changed` stops. Any other failure, including
 * an identical retry, keeps the caller's key.
 */
export async function postStartLaunch(office: StartOffice, body: Record<string, unknown>): Promise<StartExchangeResult> {
  const firstKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.slice(0, 64) : ''
  const send = (key: string): Promise<StartExchangeResult> => office.startExchange({
    method: 'POST',
    path: '/api/start/launch',
    json: { ...body, idempotencyKey: key },
    idempotencyKey: key,
    fingerprint: true,
    timeoutMs: 120_000
  })
  const first = await send(firstKey)
  if (launchChangedAction(first, false) !== 'relaunch') return withLaunchKey(first, firstKey, false)
  const nextKey = replacementIdempotencyKey(firstKey)
  const second = await send(nextKey)
  return withLaunchKey(second, nextKey, true)
}

export function electronUploadEnv(): UploadEnv {
  return {
    pickFiles: async () => {
      const opts = { properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'> }
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
      const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
      if (result.canceled) return []
      return result.filePaths
    },
    readClipboard: () => readElectronClipboard(),
    readFile: (path, maxFileMB) => readUploadFile(path, maxFileMB)
  }
}

