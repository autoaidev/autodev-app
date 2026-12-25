/**
 * Mask header and env secrets in a raw `.mcp.json` body for the MCP editor.
 *
 * The Servers tab types those secrets through SecretInput, which never puts the
 * value in the DOM. The raw view used to print the same file as page text (and
 * into the textarea's value attribute), so a long-term-memory key showed up in
 * plain text beside the masked field. This module is the display/edit pair:
 *
 *   - `maskMcpJson` replaces secret `headers` / `env` strings under `mcpServers`
 *     with the same bullet mask a password field shows. A value is a secret when
 *     its name looks like one (Authorization, API key, token, …) or the value
 *     itself is a bearer / agent key. A password in any URL userinfo
 *     (`postgres://user:secret@host/db`, any scheme) and the value of a
 *     secret-looking query parameter (`api_key`, `token`, `access_token`,
 *     `key`, …) are masked in place — the host and the rest of the URL stay
 *     visible, including under a neutral name like `DB_URL`. Harmless headers
 *     such as Accept stay visible. Formatting and comments stay; only the
 *     secret characters change.
 *   - `restoreMcpSecrets` is what a save must run. An unchanged mask keeps the
 *     stored secret (including a password or query value masked inside a URL).
 *     A value the user actually edited replaces it. A mask that no longer
 *     matches the stored value is refused by the editor, same as before.
 *
 * The mask is a fixed run of U+2022 BULLET, the disc a `type="password"` field
 * draws. It does not include the secret and does not reveal its length.
 */
import { applyEdits, modify, parse as parseJsonc, parseTree, type Node, type ParseError } from 'jsonc-parser'

/** Password-disc mask. Fixed length so the raw view does not leak the secret or its size. */
export const MCP_SECRET_MASK = '••••••••'

const SECRET_FIELDS = new Set(['headers', 'env'])

/** Token shapes that are secrets wherever they appear (agent keys, PATs, provider keys). */
const TOKEN_RE = /(?:pat_|agt_|sk-|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abposr]-)[A-Za-z0-9._-]{6,}/
/** An `args` flag whose NEXT element is a secret (`--key agt_…`, the office entry's shape). */
const SECRET_FLAG_RE = /^--?(?:key|token|api[-_]?key|secret|password|auth(?:orization)?|bearer)$/i
/** `--key=agt_…` in one element: mask only what follows `=`. */
const SECRET_FLAG_EQ_RE = /^(--?(?:key|token|api[-_]?key|secret|password|auth(?:orization)?|bearer)=)(.+)$/i

/**
 * Same notion of a secret-looking name the header/env check uses.
 * `token` matches `access_token`; `key` matches `key` and `api_key`, not `keyboard`.
 */
function isSecretName(name: string): boolean {
  return /(?:authorization|api[-_]?key|token|secret|password|credential|(?:^|[-_])key$)/i.test(name)
}

/**
 * Password is everything in the userinfo after the first colon. The userinfo
 * ends at the last `@` before `/`, `?`, or `#` — the same cut a URL parser
 * makes — so a port (`http://host:8080/x`) is not a password and a raw `@`
 * inside the password (`user:sec@ret@host`) is part of the password.
 * An apostrophe is allowed (`O'Brien`). In embedded text (a command line or a
 * raw JSON document) whitespace and `"` still end the URL so the next word or
 * the closing quote is not swallowed. A password that itself contains a raw
 * `?`, `#`, or `/` has to be percent-encoded to stay in the userinfo.
 * Replacements run from the end so earlier offsets stay valid.
 */
function maskUserinfoPasswords(text: string, embedded: boolean): string {
  const endAuth = embedded ? /[/?#\s"]/ : /[/?#]/
  const starts: number[] = []
  for (const m of text.matchAll(/[a-z][a-z0-9+.-]*:\/\//gi)) {
    if (m.index !== undefined) starts.push(m.index)
  }
  let out = text
  for (let i = starts.length - 1; i >= 0; i--) {
    const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(out.slice(starts[i]))
    if (!scheme) continue
    const authStart = starts[i] + scheme[0].length
    const endRel = endAuth.exec(out.slice(authStart))
    const authEnd = endRel ? authStart + endRel.index : out.length
    const authority = out.slice(authStart, authEnd)
    const at = authority.lastIndexOf('@')
    if (at < 0) continue
    const userinfo = authority.slice(0, at)
    const colon = userinfo.indexOf(':')
    if (colon < 0) continue
    const pass = userinfo.slice(colon + 1)
    if (!pass || pass === MCP_SECRET_MASK) continue
    const passStart = authStart + colon + 1
    const passEnd = authStart + at
    out = out.slice(0, passStart) + MCP_SECRET_MASK + out.slice(passEnd)
  }
  return out
}

/**
 * Mask URL userinfo passwords and secret-looking query values inside `text`.
 * The host, the username, and ordinary query parameters stay. Surgery is on
 * the raw text so an untouched mask still round-trips on save.
 * `embedded` is for a command line or a raw document: a URL ends at whitespace
 * or `"`. A parsed JSON string is one value, so spaces and quotes inside it
 * can still be part of the password or a query.
 */
export function maskUrlSecrets(text: string, embedded = false, depth = 0): string {
  if (!text || depth > 4) return text
  const passwords = maskUserinfoPasswords(text, embedded)
  if (embedded) {
    return passwords.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"]+/gi, (url) => maskUrlQuery(url, depth))
  }
  return maskUrlQuery(passwords, depth)
}

function maskUrlQuery(url: string, depth: number): string {
  const q = url.indexOf('?')
  if (q < 0) return url
  const hash = url.indexOf('#', q)
  const query = url.slice(q, hash >= 0 ? hash : undefined)
  const tail = hash >= 0 ? url.slice(hash) : ''
  const masked = query.replace(
    /([?&])([^=?&#\s"]*)(=)([^?&#\s"]*)/g,
    (all, sep: string, name: string, eq: string, value: string) => {
      if (!value || value === MCP_SECRET_MASK) return all
      let decodedName = name
      try { decodedName = decodeURIComponent(name) } catch { /* keep the raw name */ }
      if (isSecretName(decodedName)) return sep + name + eq + MCP_SECRET_MASK
      // A neutral param can still carry a percent-encoded connection string
      // (`target=postgres%3A%2F%2Fuser%3ASECRET%40host%2Fdb`). Decode, mask, re-encode.
      if (depth >= 4 || !value.includes('%')) return all
      let decodedVal = value
      try { decodedVal = decodeURIComponent(value) } catch { return all }
      if (!decodedVal.includes('://')) return all
      const inner = maskUrlSecrets(decodedVal, false, depth + 1)
      if (inner === decodedVal) return all
      return sep + name + eq + encodeURIComponent(inner)
    }
  )
  return url.slice(0, q) + masked + tail
}

/**
 * Mask secrets in free text such as a command line (`node cli.js mcp-operate --key agt_…`).
 * Used for the Connectivity tab's detail line, which shows the stdio command.
 * URL userinfo passwords and secret query values are masked here too, so a
 * connection string in an arg does not show its password on that line.
 */
export function maskSecretText(text: string): string {
  if (!text) return text
  // The flag must be its own word. A bare `-key=` would also match inside
  // `api-key=` and inside a password like `s3cret-password=hunter2`, and `\S+`
  // would then eat the rest of the URL (the host, and ordinary query params).
  return maskUrlSecrets(text
    .replace(/Bearer\s+\S+/gi, 'Bearer ' + MCP_SECRET_MASK)
    .replace(/(^|[\s])(--?(?:key|token|api[-_]?key|secret|password|auth(?:orization)?|bearer)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi, (_a, lead: string, flag: string) => lead + flag + MCP_SECRET_MASK)
    .replace(new RegExp(TOKEN_RE.source, 'g'), MCP_SECRET_MASK), true)
}

/** Header/env entries that carry a credential. Names and values are matched, not every header. */
function isSecretValue(key: string, value: string): boolean {
  if (!value) return false
  if (isSecretName(key)) return true
  if (/^Bearer\s+\S+/i.test(value)) return true
  if (TOKEN_RE.test(value)) return true
  return false
}

/** A leading BOM is one character. jsonc-parser flags it and the tree offsets then disagree with the raw text. */
function stripBom(text: string): { bom: string; body: string } {
  return text.charCodeAt(0) === 0xfeff ? { bom: text[0], body: text.slice(1) } : { bom: '', body: text }
}

function unquoteJson(token: string): string | null {
  try {
    const v: unknown = JSON.parse(token)
    return typeof v === 'string' ? v : null
  } catch {
    return null
  }
}

function fallbackMask(text: string): string {
  // Unparseable file: still hide bearer / agent tokens and any string whose
  // name is a credential, so a broken document cannot put a memory key on screen.
  const tokened = text
    .replace(/Bearer\s+\S+/gi, MCP_SECRET_MASK)
    .replace(new RegExp(TOKEN_RE.source, 'g'), MCP_SECRET_MASK)
  const keyed = tokened.replace(/("(?:\\.|[^"\\])*")(\s*:\s*)("(?:\\.|[^"\\])*")/g, (all, keyTok: string, sep: string, valTok: string) => {
    const key = unquoteJson(keyTok)
    const val = unquoteJson(valTok)
    if (key == null || val == null || val === MCP_SECRET_MASK) return all
    if (!isSecretValue(key, val)) return all
    return `${keyTok}${sep}"${MCP_SECRET_MASK}"`
  })
  // A neutral name (DB_URL) is not a credential key, but the URL in its value can still carry one.
  // Embedded: this is raw document text, so a URL must not run past the closing quote.
  return maskUrlSecrets(keyed, true)
}

function propName(prop: Node): string | null {
  const key = prop.children?.[0]
  if (!key || key.type !== 'string') return null
  return typeof key.value === 'string' ? key.value : null
}

function propValue(prop: Node): Node | undefined {
  return prop.children?.[1]
}

type Span = { start: number; end: number; text: string }

/** JSON string body (no surrounding quotes) so a partial URL mask stays valid JSON. */
function jsonStringBody(value: string): string {
  return JSON.stringify(value).slice(1, -1)
}

function pushFull(spans: Span[], node: Node): void {
  if (node.type !== 'string' || node.length < 2) return
  spans.push({ start: node.offset + 1, end: node.offset + node.length - 1, text: MCP_SECRET_MASK })
}

/** Mask only the secret parts of a URL inside this string. Leave the node alone when nothing is secret. */
function pushUrl(spans: Span[], node: Node): void {
  if (node.type !== 'string' || typeof node.value !== 'string' || node.length < 2) return
  const masked = maskUrlSecrets(node.value)
  if (masked === node.value) return
  spans.push({ start: node.offset + 1, end: node.offset + node.length - 1, text: jsonStringBody(masked) })
}

function maskLoose(node: Node, spans: Span[]): void {
  if (node.type === 'string') { pushUrl(spans, node); return }
  if (node.type === 'array') {
    for (const el of node.children ?? []) maskLoose(el, spans)
    return
  }
  if (node.type === 'object') {
    for (const prop of node.children ?? []) {
      if (prop.type !== 'property') continue
      const v = propValue(prop)
      if (v) maskLoose(v, spans)
    }
  }
}

/** Source spans (inside the quotes) of secret header/env/arg values and of URL secrets in any server string. */
function maskServerObject(server: Node, spans: Span[]): void {
  for (const field of server.children ?? []) {
      if (field.type !== 'property') continue
      const name = propName(field)
      const val = propValue(field)
      if (!val) continue
      if (name === 'args' && val.type === 'array') {
        let prev: string | null = null
        for (const el of val.children ?? []) {
          const v = el.type === 'string' && typeof el.value === 'string' ? el.value : null
          if (v != null && el.length >= 2) {
            const eq = SECRET_FLAG_EQ_RE.exec(v)
            if (eq) {
              // Only the part after `=`. Recompute from the raw token so escapes stay valid.
              const raw = JSON.stringify(eq[1])
              spans.push({ start: el.offset + raw.length - 1, end: el.offset + el.length - 1, text: MCP_SECRET_MASK })
            } else if ((prev != null && SECRET_FLAG_RE.test(prev)) || TOKEN_RE.test(v)) {
              pushFull(spans, el)
            } else {
              pushUrl(spans, el)
            }
          } else {
            maskLoose(el, spans)
          }
          prev = v
        }
        continue
      }
      if (name && SECRET_FIELDS.has(name) && val.type === 'object') {
        for (const entry of val.children ?? []) {
          if (entry.type !== 'property') continue
          const keyName = propName(entry)
          const value = propValue(entry)
          if (!keyName || !value) continue
          if (value.type === 'string' && typeof value.value === 'string' && isSecretValue(keyName, value.value)) pushFull(spans, value)
          else maskLoose(value, spans)
        }
        continue
      }
      // `url`, command lines, and any other string on the server. A query secret in `url` is still on screen.
      maskLoose(val, spans)
  }
}

/** Source spans (inside the quotes) of secret header/env/arg values and of URL secrets in any server string. */
function secretSpans(root: Node): Span[] {
  const spans: Span[] = []
  if (root.type !== 'object') return spans
  for (const c of root.children ?? []) {
    if (c.type !== 'property') continue
    const name = propName(c)
    const val = propValue(c)
    if (!val) continue
    // A duplicate `mcpServers` key is invalid JSON but the raw view still shows the first copy.
    if (name === 'mcpServers' && val.type === 'object') {
      for (const serverProp of val.children ?? []) {
        if (serverProp.type !== 'property') continue
        const server = propValue(serverProp)
        if (server && server.type === 'object') maskServerObject(server, spans)
      }
      continue
    }
    maskLoose(val, spans)
  }
  return spans
}

/** Raw `.mcp.json` text with header/env secrets replaced by {@link MCP_SECRET_MASK}. */
export function maskMcpJson(text: string): string {
  if (!text) return text
  const { bom, body } = stripBom(text)
  const errors: ParseError[] = []
  const root = parseTree(body, errors, { allowTrailingComma: true, disallowComments: false })
  if (!root || errors.length) return bom + fallbackMask(body)
  const spans = secretSpans(root).sort((a, b) => b.start - a.start)
  if (!spans.length) return text
  let out = body
  for (const s of spans) out = out.slice(0, s.start) + s.text + out.slice(s.end)
  return bom + out
}

function parseObject(text: string): Record<string, unknown> | null {
  const { body } = stripBom(text)
  try {
    const v: unknown = JSON.parse(body)
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  } catch { /* comments or trailing commas — try JSONC */ }
  const errors: ParseError[] = []
  const v = parseJsonc(body, errors, { allowTrailingComma: true, disallowComments: false }) as unknown
  if (errors.length || !v || typeof v !== 'object' || Array.isArray(v)) return null
  return v as Record<string, unknown>
}

type Path = (string | number)[]

/** Every string leaf whose masked form differs from the stored one: path → { masked, real }. */
function maskedLeaves(orig: unknown, masked: unknown, path: Path, out: Map<string, { path: Path; masked: string; real: string }>): void {
  if (typeof orig === 'string' && typeof masked === 'string') {
    if (orig !== masked) out.set(JSON.stringify(path), { path, masked, real: orig })
    return
  }
  if (Array.isArray(orig) && Array.isArray(masked)) {
    orig.forEach((v, i) => maskedLeaves(v, masked[i], [...path, i], out))
    return
  }
  if (orig && masked && typeof orig === 'object' && typeof masked === 'object') {
    for (const [k, v] of Object.entries(orig as Record<string, unknown>)) maskedLeaves(v, (masked as Record<string, unknown>)[k], [...path, k], out)
  }
}

function stringLeaves(v: unknown, path: Path, out: { path: Path; value: string }[]): void {
  if (typeof v === 'string') { out.push({ path, value: v }); return }
  if (Array.isArray(v)) { v.forEach((x, i) => stringLeaves(x, [...path, i], out)); return }
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) stringLeaves(x, [...path, k], out)
}

/**
 * Merge a masked edit back onto the stored file.
 * A masked value left exactly as shown, at the same path, is the stored secret again.
 * Any other string replaces it. When the edit is exactly the masked original, the
 * original text is returned (formatting, comments, and the real secrets).
 * A mask that no longer matches its path (a renamed server or key, a mask pasted
 * somewhere new) is left as typed; {@link unmatchedMcpMasks} reports those so a
 * caller can refuse the save, as Pixel Office does (422).
 */
export function restoreMcpSecrets(original: string, edited: string): string {
  return restoreWithReport(original, edited).text
}

/** Paths in `edited` that still contain the mask after a restore (would save bullets). */
export function unmatchedMcpMasks(original: string, edited: string): string[] {
  return restoreWithReport(original, edited).unmatched
}

function restoreWithReport(original: string, edited: string): { text: string; unmatched: string[] } {
  if (edited === maskMcpJson(original)) return { text: original, unmatched: [] }
  const { bom, body } = stripBom(edited)
  const orig = parseObject(original)
  const maskedOrig = parseObject(maskMcpJson(original))
  const next = parseObject(body)
  if (!orig || !maskedOrig || !next) {
    return { text: edited, unmatched: edited.includes(MCP_SECRET_MASK) ? ['(unparseable)'] : [] }
  }
  const known = new Map<string, { path: Path; masked: string; real: string }>()
  maskedLeaves(orig, maskedOrig, [], known)
  const leaves: { path: Path; value: string }[] = []
  stringLeaves(next, [], leaves)
  // modify() offsets ignore a BOM, so edit the body and put the mark back.
  let text = body
  const unmatched: string[] = []
  for (const leaf of leaves) {
    if (!leaf.value.includes(MCP_SECRET_MASK)) continue
    const k = known.get(JSON.stringify(leaf.path))
    if (k && k.masked === leaf.value) text = applyEdits(text, modify(text, leaf.path, k.real, {}))
    else if (!k || k.real !== leaf.value) unmatched.push(leaf.path.join('.'))
  }
  return { text: bom + text, unmatched }
}
