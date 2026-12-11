import { maxExternalExportBytes } from './external-export.ts'
import type { ExternalExportConversation, ExternalExportEvent } from './external-export.ts'

/** Local parsing failures for a selected Grok Build Markdown transcript. */
export type GrokBuildExportErrorCode = 'tooLarge' | 'noMessages'

/** Error raised before a selected Grok Build transcript leaves the browser. */
export class GrokBuildExportError extends Error {
  /** Locale key for this local parsing failure. */
  readonly code: GrokBuildExportErrorCode
  /** @param code - locale key for this local parsing failure. */
  constructor(code: GrokBuildExportErrorCode) { super(code); this.code = code }
}

type SectionRole = 'user' | 'assistant' | 'skip'
interface Fence { character: '`' | '~'; length: number }

const encoder = new TextEncoder()
const fencePattern = /^ {0,3}(`{3,}|~{3,})(.*)$/u
const sectionPattern = /^ {0,3}##[ \t]+(User|Assistant|Tools?|System)[ \t]*$/iu

function sectionRole(line: string): SectionRole | undefined {
  const match = sectionPattern.exec(line)
  if (match === null) return undefined
  const role = match[1]?.toLowerCase()
  if (role === 'user') return 'user'
  if (role === 'assistant') return 'assistant'
  return 'skip'
}

function nextFence(line: string, fence: Fence | undefined): Fence | undefined {
  const match = fencePattern.exec(line)
  if (fence !== undefined) {
    const marker = match?.[1]
    if (marker !== undefined && marker[0] === fence.character && marker.length >= fence.length && match?.[2]?.trim() === '') return undefined
    return fence
  }
  const marker = match?.[1]
  return marker === undefined ? undefined : { character: marker[0] as '`' | '~', length: marker.length }
}

/**
 * Parse a Grok Build `/export` Markdown transcript while retaining only text turns.
 * Grok Build emits `## User`, `## Assistant`, and `## Tools` sections. Role-looking
 * lines inside fenced Markdown remain part of the surrounding message.
 * @param contents - selected Grok Build Markdown transcript.
 * @returns one read-only preview entry containing user and assistant turns.
 */
export function parseGrokBuildExport(contents: string): ExternalExportConversation {
  if (encoder.encode(contents).byteLength > maxExternalExportBytes) throw new GrokBuildExportError('tooLarge')
  const lines = contents.split(/\r?\n/u)
  const events: ExternalExportEvent[] = []
  let title = ''
  let role: SectionRole | undefined
  let body: string[] = []
  let fence: Fence | undefined
  let sawSection = false
  const flush = (): void => {
    const text = body.join('\n').trim()
    if ((role === 'user' || role === 'assistant') && text.length > 0) events.push({ role, text })
    body = []
  }
  for (const line of lines) {
    if (fence !== undefined) {
      if (role === 'user' || role === 'assistant') body.push(line)
      fence = nextFence(line, fence)
      continue
    }
    const headingRole = sectionRole(line)
    if (headingRole !== undefined) {
      flush()
      role = headingRole
      sawSection = true
      continue
    }
    const fenceLine = fencePattern.exec(line)
    if (fenceLine !== null) {
      fence = nextFence(line, undefined)
      if (role === 'user' || role === 'assistant') body.push(line)
      continue
    }
    if (!sawSection && title.length === 0 && /^#\s+\S/u.test(line)) title = line.replace(/^#\s+/u, '').trim()
    if (role === 'user' || role === 'assistant') body.push(line)
  }
  flush()
  if (events.length === 0) throw new GrokBuildExportError('noMessages')
  return { key: `grok-build:${title || 'export'}`, title, events }
}
