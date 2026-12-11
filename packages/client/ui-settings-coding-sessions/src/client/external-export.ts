/** Read explicitly selected conversation exports in the browser without sending them to a Host. */
interface JsonObject { [key: string]: JsonValue }
type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject

/** Roles shown in a local external-export preview. */
export type ExternalExportRole = 'user' | 'assistant' | 'system' | 'tool'
/** Providers supported by the browser-only preview. */
export type LocalExternalProvider = 'chatgpt' | 'cursor' | 'claude-chat' | 'grok-build'
/** One readable item from a selected external transcript. */
export interface ExternalExportEvent { role: ExternalExportRole; text: string }
/** One locally selected conversation, never a persisted coding-session source. */
export interface ExternalExportConversation {
  key: string
  title: string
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
/** Error raised before any selected Claude conversation leaves the browser. */
export class ClaudeExportError extends Error {
  /** Locale key for the local parsing failure. */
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

const maxExternalContextBytes = 24 * 1024
const encoder = new TextEncoder()

function isRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function stringValue(value: unknown): string | undefined { return typeof value === 'string' && value.length > 0 ? value : undefined }
function byteLength(value: string): number { return encoder.encode(value).byteLength }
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
      chain.push(node)
      id = stringValue(node.parent)
    }
    chain.reverse()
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
    return { key: `${id}:${index}`, title, events: chatGptEvents(conversation) }
  })
  const readable = entries.filter(entry => entry.events.length > 0)
  if (readable.length === 0) throw new ChatGptExportError('noConversations')
  return readable
}

function claudeEvents(conversation: JsonObject): ExternalExportEvent[] {
  if (!Array.isArray(conversation.chat_messages)) return []
  return conversation.chat_messages.flatMap((value): ExternalExportEvent[] => {
    if (!isRecord(value)) return []
    const role = value.sender === 'human' ? 'user' : value.sender === 'assistant' ? 'assistant' : undefined
    if (role === undefined) return []
    const blocks = Array.isArray(value.content) ? value.content : []
    const parts = blocks.flatMap(block =>
      isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])
    const text = (parts.join('\n').trim() || stringValue(value.text) || '').trim()
    return text.length === 0 ? [] : [{ role, text }]
  })
}

/**
 * Read text turns from a selected Claude account conversation export.
 * @param contents - local JSON file holding one or more conversations.
 * @returns independent entries containing readable human and assistant turns.
 */
export function parseClaudeExport(contents: string): ExternalExportConversation[] {
  if (byteLength(contents) > maxExternalExportBytes) throw new ClaudeExportError('tooLarge')
  let parsed: JsonValue
  try { parsed = JSON.parse(contents) as JsonValue } catch { throw new ClaudeExportError('invalidJson') }
  const values = Array.isArray(parsed) ? parsed : [parsed]
  const entries = values.flatMap((conversation, index): ExternalExportConversation[] => {
    if (!isRecord(conversation)) return []
    const events = claudeEvents(conversation)
    if (events.length === 0) return []
    const id = stringValue(conversation.uuid) ?? 'conversation'
    return [{ key: `claude:${id}:${index}`, title: stringValue(conversation.name) ?? '', events }]
  })
  if (entries.length === 0) throw new ClaudeExportError('noConversations')
  return entries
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
  let fence: string | undefined
  let nextContentIndex = 0
  const flush = (): void => {
    const text = body.join('\n').trim()
    if (role !== undefined && text.length > 0) events.push({ role, text })
    body = []
  }
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? ''
    const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line)
    if (fence !== undefined) {
      if (role !== undefined) body.push(line)
      const marker = fenceLine?.[1]
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && fenceLine?.[2]?.trim() === '') fence = undefined
      continue
    }
    if (fenceLine?.[1] !== undefined) {
      fence = fenceLine[1]
      if (role !== undefined) body.push(line)
      continue
    }
    const heading = cursorHeadingPattern.exec(line)
    if (heading !== null) {
      flush(); role = cursorRole(heading[1] ?? heading[2] ?? '')
    } else if (role !== undefined && /^---[ \t]*$/u.test(line)) {
      nextContentIndex = Math.max(nextContentIndex, lineIndex + 1)
      while (nextContentIndex < lines.length && lines[nextContentIndex]?.trim() === '') nextContentIndex += 1
      const nextContent = lines[nextContentIndex]
      if (nextContent === undefined || cursorHeadingPattern.test(nextContent)) {
        flush(); role = undefined
      } else body.push(line)
    } else if (role !== undefined) body.push(line)
  }
  flush()
  if (events.length === 0) throw new CursorExportError('noMessages')
  return { key: `cursor:${title}`, title, events }
}

/** Localized labels used when copied context is prepared for the current Y draft. */
export interface ExternalContextLabels {
  heading: string
  title: string
  untitled: string
  roles: Readonly<Record<ExternalExportRole, string>>
  historyOnly: string
  omitted: string
  end: string
}

function quoteTurn(role: string, text: string): string {
  return `${role}:\n> ${text.replace(/\r\n?|\n/gu, '\n> ')}`
}

function quoteTail(role: string, text: string, budget: number): string {
  if (budget <= 0) return ''
  const tail = Array.from(text.slice(-budget).replace(/^[\uDC00-\uDFFF]/u, ''))
  let lower = 0
  let upper = tail.length
  while (lower < upper) {
    const count = Math.ceil((lower + upper) / 2)
    if (byteLength(quoteTurn(role, tail.slice(-count).join(''))) <= budget) lower = count
    else upper = count - 1
  }
  return lower === 0 ? '' : quoteTurn(role, tail.slice(-lower).join(''))
}

/**
 * Prepare a bounded, attributed excerpt of the latest human and assistant messages.
 * @param conversation - conversation selected for the local preview.
 * @param labels - localized labels for the quoted excerpt and its boundary markers.
 * @returns editable draft text with no executable source instructions or tools.
 */
export function formatExternalContext(conversation: ExternalExportConversation, labels: ExternalContextLabels): string {
  const title = conversation.title.slice(0, 160).replace(/\s+/gu, ' ').trim() || labels.untitled
  const header = `${labels.heading}\n${labels.historyOnly}\n${labels.title}: ${title}\n\n`
  const footer = `\n\n${labels.end}\n\n`
  const omission = `${labels.omitted}\n\n`
  let remaining = maxExternalContextBytes - byteLength(header + footer + omission)
  const newestFirst: string[] = []
  let omitted = false
  for (let index = conversation.events.length - 1; index >= 0; index -= 1) {
    const event = conversation.events[index]
    if (event === undefined || (event.role !== 'user' && event.role !== 'assistant')) continue
    const role = labels.roles[event.role]
    const quoted = event.text.length > remaining ? '' : quoteTurn(role, event.text)
    const size = quoted === '' ? Infinity : byteLength(quoted) + 2
    if (size > remaining) {
      omitted = true
      if (newestFirst.length === 0) {
        const tail = quoteTail(role, event.text, remaining)
        if (tail !== '') newestFirst.push(tail)
      }
      break
    }
    newestFirst.push(quoted)
    remaining -= size
  }
  return header + (omitted ? omission : '') + newestFirst.reverse().join('\n\n') + footer
}
