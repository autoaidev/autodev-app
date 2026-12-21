/**
 * RFC 8252 loopback redirect for the desktop OAuth client.
 * Binds 127.0.0.1 only, accepts a single GET /callback, then closes.
 * The success page never echoes the code or the state.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { isAllowedDesktopRedirect, loopbackRedirect, safeEqualString } from './oauthPkce'

export interface LoopbackCallback {
  code?: string
  error?: string
  errorDescription?: string
}

export interface LoopbackWait {
  redirectUri: string
  done: Promise<LoopbackCallback>
  close: () => void
}

const PAGE_OK = '<!doctype html><meta charset="utf-8"><title>AutoDev</title><p>AutoDev is connected. You can close this window and return to the app.</p>'
const PAGE_NO = '<!doctype html><meta charset="utf-8"><title>AutoDev</title><p>AutoDev did not connect. You can close this window and try again in the app.</p>'

function send(res: ServerResponse, status: number, ok: boolean): void {
  const body = ok ? PAGE_OK : PAGE_NO
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(body)
}

function isLoopbackPeer(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::ffff:127.0.0.1'
}

/**
 * Start listening. `expectedState` is compared in constant time to the redirect's
 * state. `timeoutMs` rejects the wait and closes the socket (the user walked away).
 */
export function startLoopback(expectedState: string, timeoutMs: number): Promise<LoopbackWait> {
  if (!expectedState) return Promise.reject(new Error('OAuth state is missing.'))
  return new Promise((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let finish: (cb: LoopbackCallback) => void = () => { /* set once listening */ }

    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (!isLoopbackPeer(req.socket.remoteAddress)) {
        req.socket.destroy()
        return
      }
      const host = String(req.headers.host ?? '')
      // Only the exact loopback redirect. A DNS-rebinding Host is refused.
      if (host !== `127.0.0.1:${port()}`) {
        send(res, 400, false)
        return
      }
      let url: URL
      try { url = new URL(req.url ?? '/', `http://127.0.0.1:${port()}`) } catch {
        send(res, 400, false)
        return
      }
      if (req.method !== 'GET' || url.pathname !== '/callback') {
        send(res, 404, false)
        return
      }
      const state = url.searchParams.get('state') ?? ''
      const reply = (status: number, ok: boolean, cb: LoopbackCallback): void => {
        send(res, status, ok)
        // Close only after the browser has the page, so the code isn't dropped mid-response.
        res.on('finish', () => finish(cb))
      }
      // A wrong state must not cancel the real sign-in. Anything that can hit
      // 127.0.0.1 (another local page) could otherwise knock the flow down by
      // guessing the port. Only the state we generated completes it.
      // Cap the compare. Our state is 43 characters; a huge query must not allocate.
      if (state.length > 256 || !safeEqualString(state, expectedState)) {
        send(res, 400, false)
        return
      }
      const error = url.searchParams.get('error')
      if (error) {
        reply(200, false, { error, errorDescription: url.searchParams.get('error_description') ?? undefined })
        return
      }
      const code = url.searchParams.get('code') ?? ''
      if (!code || code.length > 512 || /[\s\u0000]/.test(code)) {
        reply(400, false, { error: 'invalid_request' })
        return
      }
      reply(200, true, { code })
    })

    const port = (): number => {
      const a = server.address()
      return a && typeof a === 'object' ? a.port : 0
    }

    server.on('connection', (sock) => {
      if (!isLoopbackPeer(sock.remoteAddress)) sock.destroy()
    })

    const close = (): void => {
      if (timer) clearTimeout(timer)
      timer = null
      server.close()
    }

    server.once('error', (err) => {
      if (!settled) {
        settled = true
        reject(err)
      }
    })

    server.listen(0, '127.0.0.1', () => {
      const p = port()
      let redirectUri: string
      try { redirectUri = loopbackRedirect(p) } catch (e) {
        close()
        reject(e)
        return
      }
      if (!isAllowedDesktopRedirect(redirectUri)) {
        close()
        reject(new Error('Loopback redirect failed the allow-list.'))
        return
      }
      const done = new Promise<LoopbackCallback>((res) => {
        finish = (cb) => {
          if (settled) return
          settled = true
          close()
          res(cb)
        }
      })
      timer = setTimeout(() => finish({ error: 'timeout' }), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      resolve({ redirectUri, done, close: () => finish({ error: 'cancelled' }) })
    })
  })
}
