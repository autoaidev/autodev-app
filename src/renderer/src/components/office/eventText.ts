/**
 * What an office event row says, in words.
 *
 * An event with no prose message arrives with a machine label as its text —
 * `tool_start · Bash`, `tool_end · Read`, `stop` — which repeated the row's own type
 * chip ("Tool · Bash  tool_start · Bash") and told the reader nothing. This replaces
 * that label with what the tool was asked to do (the command, the file, the search
 * pattern), or failing that a short phrase. A real message is always kept as it is.
 *
 * Pure, so it is unit-tested directly (test/classicDesign.test.mts).
 */
export interface EventLike {
  evt: string
  tool?: string
  text: string
  toolInput?: unknown
}

const MAX = 160
/** Input fields that say what a tool call is about, most telling first. */
const TELLING = ['command', 'file_path', 'filePath', 'pattern', 'query', 'url', 'path', 'description', 'prompt', 'title', 'name']

const PHRASES: Record<string, string> = {
  stop: 'Finished its turn',
  session_start: 'Session started',
  session_end: 'Session ended',
  user_prompt_submit: 'Got a new message',
  notification: 'Sent a notification',
  task_start: 'Started a task',
  task_complete: 'Finished a task',
  task_assigned: 'Was given a task'
}

const oneLine = (s: string): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > MAX ? t.slice(0, MAX - 1) + '…' : t
}

/** The text is the machine label main falls back to (`evt` or `evt · tool`). */
export function isRawEventText(e: EventLike): boolean {
  const text = e.text.trim()
  return text === e.evt || (!!e.tool && text === `${e.evt} · ${e.tool}`)
}

/**
 * A long input (a file's whole content) is cut off before it reaches the renderer, so
 * it no longer parses. The telling field usually comes first: read it from the text.
 */
function cutJsonSummary(s: string): string {
  for (const k of TELLING) {
    // No closing quote needed: the value itself may be where the text was cut.
    const m = s.match(new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`))
    if (!m) continue
    for (const body of [m[1], m[1].replace(/\\+$/, '')]) {
      try {
        const v = JSON.parse(`"${body}"`) as string
        if (v.trim()) return oneLine(v)
      } catch { /* cut inside an escape: try without it, then the next field */ }
    }
  }
  return ''
}

/** What a tool call was asked to do, from its input; '' when nothing says. */
export function toolInputSummary(input: unknown): string {
  if (typeof input === 'string') {
    const s = input.trim()
    // A capped payload may arrive as JSON text: read the same fields from it.
    if (s.startsWith('{')) {
      try { return toolInputSummary(JSON.parse(s)) } catch { return cutJsonSummary(s) }
    }
    // Other JSON (a list, null) and main's "[unserializable]" marker say nothing.
    if (s.startsWith('[') || s === 'null' || s === 'true' || s === 'false') return ''
    return oneLine(s)
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return ''
  const o = input as Record<string, unknown>
  for (const k of TELLING) {
    const v = o[k]
    if (typeof v === 'string' && v.trim()) return oneLine(v)
  }
  return ''
}

const isEnd = (evt: string): boolean => evt === 'tool_end' || evt === 'post_tool_use'
const isTool = (evt: string): boolean => isEnd(evt) || evt === 'tool_start' || evt === 'pre_tool_use'

/** The row's text for a reader: the message, else what the tool did, else a phrase. */
export function eventText(e: EventLike): string {
  if (!isRawEventText(e)) return e.text
  const detail = toolInputSummary(e.toolInput)
  if (detail) return detail
  if (isTool(e.evt)) return e.tool ? `${isEnd(e.evt) ? 'Finished' : 'Started'} ${e.tool}` : isEnd(e.evt) ? 'Finished a tool call' : 'Started a tool call'
  return PHRASES[e.evt] ?? e.evt.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
}

/**
 * The one-line "latest activity" for a character card or the chat list: the tool
 * name in front when the text is about that tool call ("Bash: npm test"), and not
 * when the text already names it ("Started Bash") or is a message.
 */
export function eventPreview(e: EventLike): string {
  const text = eventText(e)
  if (!e.tool || !isRawEventText(e) || !toolInputSummary(e.toolInput)) return text
  return `${e.tool}: ${text}`
}
