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
 *     itself is a bearer / agent key. Harmless headers such as Accept stay
 *     visible. Formatting and comments stay; only the secret characters change.
 *   - `restoreMcpSecrets` is what a save must run. An unchanged mask keeps the
 *     stored secret. A value the user actually edited replaces it. Anything
 *     that is not a header/env secret is left as the user typed it.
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
 * Mask secrets in free text such as a command line (`node cli.js mcp-operate --key agt_…`).
 * Used for the Connectivity tab's detail line, which shows the stdio command.
 */
export function maskSecretText(text: string): string {
  if (!text) return text
  return text
    .replace(/Bearer\s+\S+/gi, 'Bearer ' + MCP_SECRET_MASK)
    .replace(/(--?(?:key|token|api[-_]?key|secret|password|auth(?:orization)?|bearer)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi, (_a, flag: string) => flag + MCP_SECRET_MASK)
    .replace(new RegExp(TOKEN_RE.source, 'g'), MCP_SECRET_MASK)
}

/** Header/env entries that carry a credential. Names and values are matched, not every header. */
function isSecretValue(key: string, value: string): boolean {
  if (!value) return false
  if (/(?:authorization|api[-_]?key|token|secret|password|credential|(?:^|[-_])key$)/i.test(key)) return true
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
  return tokened.replace(/("(?:\\.|[^"\\])*")(\s*:\s*)("(?:\\.|[^"\\])*")/g, (all, keyTok: string, sep: string, valTok: string) => {
    const key = unquoteJson(keyTok)
    const val = unquoteJson(valTok)
    if (key == null || val == null || val === MCP_SECRET_MASK) return all
    if (!isSecretValue(key, val)) return all
    return `${keyTok}${sep}"${MCP_SECRET_MASK}"`
  })
}

function propName(prop: Node): string | null {
  const key = prop.children?.[0]
  if (!key || key.type !== 'string') return null
  return typeof key.value === 'string' ? key.value : null
}

function propValue(prop: Node): Node | undefined {
  return prop.children?.[1]
}

/** Source spans (inside the quotes) of header/env string values. */
function secretSpans(root: Node): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = []
  if (root.type !== 'object') return spans
  let servers: Node | undefined
  for (const c of root.children ?? []) {
    if (c.type === 'property' && propName(c) === 'mcpServers') servers = propValue(c)
  }
  if (!servers || servers.type !== 'object') return spans
  for (const serverProp of servers.children ?? []) {
    if (serverProp.type !== 'property') continue
    const server = propValue(serverProp)
    if (!server || server.type !== 'object') continue
    for (const field of server.children ?? []) {
      if (field.type !== 'property') continue
      const name = propName(field)
      if (name === 'args') {
        const arr = propValue(field)
        if (!arr || arr.type !== 'array') continue
        let prev: string | null = null
        for (const el of arr.children ?? []) {
          const v = el.type === 'string' && typeof el.value === 'string' ? el.value : null
          if (v != null && el.length >= 2) {
            const eq = SECRET_FLAG_EQ_RE.exec(v)
            if (eq) {
              // Only the part after `=`. Recompute from the raw token so escapes stay valid.
              const raw = JSON.stringify(eq[1])
              spans.push({ start: el.offset + raw.length - 1, end: el.offset + el.length - 1 })
            } else if ((prev != null && SECRET_FLAG_RE.test(prev)) || TOKEN_RE.test(v)) {
              spans.push({ start: el.offset + 1, end: el.offset + el.length - 1 })
            }
          }
          prev = v
        }
        continue
      }
      if (!name || !SECRET_FIELDS.has(name)) continue
      const bag = propValue(field)
      if (!bag || bag.type !== 'object') continue
      for (const entry of bag.children ?? []) {
        if (entry.type !== 'property') continue
        const keyName = propName(entry)
        const value = propValue(entry)
        if (!keyName || !value || value.type !== 'string') continue
        if (typeof value.value !== 'string' || !isSecretValue(keyName, value.value)) continue
        // offset/length cover the quotes. The replacement is itself a JSON string body.
        if (value.length >= 2) spans.push({ start: value.offset + 1, end: value.offset + value.length - 1 })
      }
    }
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
  for (const s of spans) out = out.slice(0, s.start) + MCP_SECRET_MASK + out.slice(s.end)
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
