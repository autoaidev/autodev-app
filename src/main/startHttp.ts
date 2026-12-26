// Multipart upload to the office start API. Progress and cancel live here so
// the renderer never sees file bytes or the session credential.
import http from 'node:http'
import https from 'node:https'
import { splitSetCookie } from './cookieJar'

export interface MultipartFile {
  filename: string
  mime: string
  bytes: Buffer
  signal?: AbortSignal
  onProgress?: (pct: number) => void
}

export interface MultipartResult {
  status: number
  body: unknown
  setCookie: string[]
  cancelled?: boolean
}

export function postMultipart(url: string, headers: Record<string, string>, file: MultipartFile): Promise<MultipartResult> {
  const boundary = `----autodev${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.mime}\r\n\r\n`
  )
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
  const payload = Buffer.concat([head, file.bytes, tail])
  let parsed: URL
  try { parsed = new URL(url) } catch {
    return Promise.resolve({ status: 0, body: { message: 'The office address is not a URL.' }, setCookie: [] })
  }
  const transport = parsed.protocol === 'https:' ? https : http
  const reqHeaders: Record<string, string> = { ...headers }
  delete reqHeaders['Content-Type']
  delete reqHeaders['content-type']
  reqHeaders['Content-Type'] = `multipart/form-data; boundary=${boundary}`
  reqHeaders['Content-Length'] = String(payload.length)
  reqHeaders.Accept = reqHeaders.Accept || 'application/json'

  return new Promise((resolve) => {
    const req = transport.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || undefined,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'POST',
      headers: reqHeaders
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let body: unknown = {}
        if (raw) {
          try { body = JSON.parse(raw) } catch { body = { message: raw.slice(0, 300) } }
        }
        const setCookie = setCookieLines(res.headers['set-cookie'])
        resolve({ status: res.statusCode ?? 0, body, setCookie })
      })
    })
    const fail = (message: string, cancelled = false): void => {
      resolve({ status: 0, body: { message }, setCookie: [], cancelled })
    }
    req.on('error', () => fail('This file could not be uploaded.'))
    if (file.signal) {
      if (file.signal.aborted) {
        req.destroy()
        fail('Cancelled.', true)
        return
      }
      file.signal.addEventListener('abort', () => {
        req.destroy()
        fail('Cancelled.', true)
      }, { once: true })
    }
    const chunk = 64 * 1024
    let offset = 0
    const writeMore = (): void => {
      if (file.signal?.aborted) return
      if (offset >= payload.length) {
        req.end()
        return
      }
      const end = Math.min(payload.length, offset + chunk)
      const ok = req.write(payload.subarray(offset, end))
      offset = end
      if (file.onProgress) {
        const pct = Math.max(0, Math.min(100, Math.round((offset / payload.length) * 100)))
        file.onProgress(pct)
      }
      if (ok) writeMore()
      else req.once('drain', writeMore)
    }
    writeMore()
  })
}

function setCookieLines(raw: string | string[] | undefined): string[] {
  if (!raw) return []
  if (Array.isArray(raw)) return raw.flatMap((line) => splitSetCookie(line))
  return splitSetCookie(raw)
}
