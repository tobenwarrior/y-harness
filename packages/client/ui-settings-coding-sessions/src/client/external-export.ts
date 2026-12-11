/** Read selected ChatGPT and Cursor exports in the browser without sending them to a Host. */
interface JsonObject { [key: string]: JsonValue }
type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject

/** Roles shown in a local external-export preview. */
export type ExternalExportRole = 'user' | 'assistant' | 'system' | 'tool'
/** Providers supported by the browser-only preview. */
export type LocalExternalProvider = 'chatgpt' | 'cursor'
/** One readable item from a selected external transcript. */
export interface ExternalExportEvent { role: ExternalExportRole; text: string }
/** One locally selected conversation, never a persisted coding-session source. */
export interface ExternalExportConversation {
  key: string
  title: string
  contents: string
  events: ExternalExportEvent[]
}
/** One conversation object selected from a ChatGPT export archive. */
export type ChatGptExportConversation = ExternalExportConversation

/** Local parsing failures that can be rendered through the Settings locale. */
export type ChatGptExportErrorCode = 'tooLarge' | 'invalidJson' | 'noConversations'
/** Error raised before any selected ChatGPT conversation leaves the browser. */
export class ChatGptExportError extends Error {
  /** Locale key for this local parsing failure. */
  readonly code: ChatGptExportErrorCode
  /** @param code - locale key for this local parsing failure. */
  constructor(code: ChatGptExportErrorCode) { super(code); this.code = code }
}
/** Local parsing failures for a selected Cursor transcript. */
export type CursorExportErrorCode = 'tooLarge' | 'noMessages'
/** Error raised before any selected Cursor transcript leaves the browser. */
export class CursorExportError extends Error {
  /** Locale key for this local parsing failure. */
  readonly code: CursorExportErrorCode
  /** @param code - locale key for this local parsing failure. */
  constructor(code: CursorExportErrorCode) { super(code); this.code = code }
}

/** Maximum UTF-8 bytes accepted from a locally selected external export. */
export const maxExternalExportBytes = 32 * 1024 * 1024

function isRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function stringValue(value: unknown): string | undefined { return typeof value === 'string' && value.length > 0 ? value : undefined }
function byteLength(value: string): number { return new TextEncoder().encode(value).byteLength }
function roleOf(value: unknown): ExternalExportRole | undefined {
  if (value === 'user' || value === 'assistant' || value === 'system' || value === 'tool') return value
  return undefined
}
function messageText(message: JsonObject): string {
  const content = isRecord(message.content) ? message.content : undefined
  if (content !== undefined) {
    const parts = content.parts
    if (Array.isArray(parts)) {
      const text = parts.filter((part): part is string => typeof part === 'string').join('\n').trim()
      if (text.length > 0) return text
    }
    const text = stringValue(content.text)
    if (text !== undefined) return text
  }
  return stringValue(message.text) ?? ''
}
function messageRole(message: JsonObject): ExternalExportRole | undefined {
  const author = isRecord(message.author) ? message.author : undefined
  return roleOf(author?.role) ?? roleOf(message.role)
}

function chatGptEvents(conversation: JsonObject): ExternalExportEvent[] {
  const mapping = isRecord(conversation.mapping) ? conversation.mapping : undefined
  if (mapping === undefined) return []
  const chain: JsonObject[] = []
  const current = stringValue(conversation.current_node)
  const currentValue = current === undefined ? undefined : mapping[current]
  if (current !== undefined && isRecord(currentValue)) {
    const seen = new Set<string>()
    let id: string | undefined = current
    while (id !== undefined && !seen.has(id)) {
      seen.add(id)
      const candidate = mapping[id]
      const node = isRecord(candidate) ? candidate : undefined
      if (node === undefined) break
      chain.unshift(node)
      id = stringValue(node.parent)
    }
  } else {
    let id = Object.entries(mapping).find(([, value]) => isRecord(value) && value.parent === null)?.[0]
    const seen = new Set<string>()
    while (id !== undefined && !seen.has(id)) {
      seen.add(id)
      const candidate = mapping[id]
      const node = isRecord(candidate) ? candidate : undefined
      if (node === undefined) break
      chain.push(node)
      const children = Array.isArray(node.children) ? node.children : []
      id = children.find((child): child is string => {
        const candidate = typeof child === 'string' ? mapping[child] : undefined
        return typeof child === 'string' && isRecord(candidate)
      })
    }
  }
  return chain.flatMap((node): ExternalExportEvent[] => {
    const message = isRecord(node.message) ? node.message : undefined
    const role = message === undefined ? undefined : messageRole(message)
    const text = message === undefined ? '' : messageText(message)
    return role === undefined || text.length === 0 ? [] : [{ role, text }]
  })
}

/**
 * Parse the user-selected ChatGPT archive and return only individual conversation objects.
 * The current-node ancestry is used when present so regenerated sibling branches are excluded.
 * @param contents - complete local file contents.
 * @returns stable picker entries whose contents contain one conversation only.
 */
export function parseChatGptExport(contents: string): ChatGptExportConversation[] {
  if (byteLength(contents) > maxExternalExportBytes) throw new ChatGptExportError('tooLarge')
  let parsed: JsonValue
  try { parsed = JSON.parse(contents) as JsonValue } catch { throw new ChatGptExportError('invalidJson') }
  const values = Array.isArray(parsed) ? parsed : [parsed]
  const conversations = values.filter((value): value is JsonObject => {
    return isRecord(value) && isRecord(value.mapping) && Object.keys(value.mapping).length > 0
  })
  if (conversations.length === 0) throw new ChatGptExportError('noConversations')
  const entries = conversations.map((conversation, index) => {
    const id = stringValue(conversation.conversation_id) ?? stringValue(conversation.id) ?? `conversation-${index + 1}`
    const title = stringValue(conversation.title) ?? ''
    return { key: `${id}:${index}`, title, contents: JSON.stringify(conversation), events: chatGptEvents(conversation) }
  })
  const readable = entries.filter(entry => entry.events.length > 0)
  if (readable.length === 0) throw new ChatGptExportError('noConversations')
  return readable
}

function cursorRole(value: string): ExternalExportRole | undefined {
  const role = value.toLowerCase()
  if (role === 'user' || role === 'human') return 'user'
  if (role === 'assistant' || role === 'ai' || role === 'cursor') return 'assistant'
  if (role === 'system') return 'system'
  if (role === 'tool') return 'tool'
  return undefined
}
const cursorRolePattern = 'User|Assistant|Human|AI|Cursor|System|Tool'
const cursorHeadingPattern = new RegExp(`^(?:#{1,6}\\s*)?(?:\\*\\*(${cursorRolePattern})\\*\\*|(${cursorRolePattern}))\\s*:?[ \\t]*$`, 'iu')

/**
 * Parse a Cursor Markdown transcript locally. Cursor exports have varied headings,
 * so the parser accepts User, Assistant, Human, AI, Cursor, System, and Tool
 * headings with an optional Markdown prefix, bold markers, and colon. A line
 * containing only `---` separates messages in Cursor's exported transcript.
 * @param contents - selected Markdown transcript.
 * @returns one read-only preview entry.
 */
export function parseCursorExport(contents: string): ExternalExportConversation {
  if (byteLength(contents) > maxExternalExportBytes) throw new CursorExportError('tooLarge')
  const lines = contents.split(/\r?\n/u)
  const title = lines.find(line => /^#\s+\S/u.test(line))?.replace(/^#\s+/u, '').trim() || ''
  const events: ExternalExportEvent[] = []
  let role: ExternalExportRole | undefined
  let body: string[] = []
  const flush = (): void => {
    const text = body.join('\n').trim()
    if (role !== undefined && text.length > 0) events.push({ role, text })
    body = []
  }
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? ''
    const heading = cursorHeadingPattern.exec(line)
    if (heading !== null) {
      flush(); role = cursorRole(heading[1] ?? heading[2] ?? '')
    } else if (role !== undefined && /^---[ \t]*$/u.test(line)) {
      const nextContent = lines.slice(lineIndex + 1).find(candidate => candidate.trim().length > 0)
      if (nextContent === undefined || cursorHeadingPattern.test(nextContent)) {
        flush(); role = undefined
      } else body.push(line)
    } else if (role !== undefined) body.push(line)
  }
  flush()
  if (events.length === 0) throw new CursorExportError('noMessages')
  return { key: `cursor:${title}`, title, contents, events }
}

/** Localized labels used when copied context is prepared for the current Y draft. */
export interface ExternalContextLabels {
  heading: string
  title: string
  untitled: string
  roles: Readonly<Record<ExternalExportRole, string>>
}
/**
 * Render a clearly attributed external transcript for explicit copy into a Y draft.
 * @param conversation - conversation selected for the local preview.
 * @param labels - localized labels for the copied context.
 * @returns attributed transcript text ready for clipboard copy.
 */
export function formatExternalContext(conversation: ExternalExportConversation, labels: ExternalContextLabels): string {
  const body = conversation.events.map(event => `${labels.roles[event.role]}:\n${event.text}`).join('\n\n')
  return `${labels.heading}\n${labels.title}: ${conversation.title || labels.untitled}\n\n${body}`
}
