/**
 * Cloud-side `mac_files` tool and authenticated Desktop pull relay.
 *
 * The Cloud host owns no Mac filesystem access. It queues only the pending
 * scoped operation for the connected Desktop, which polls over the existing
 * authenticated Cloud local forward and posts the bounded result back. No new
 * listener or SSH forwarding rule is involved. The Mac bridge decides whether a
 * folder was granted; search is snippet-only and read is a bounded window.
 *
 * @module @yharness/web-app/mac-files
 */

import { randomUUID } from 'node:crypto'
import type { ConnectionFetchRoute } from '@yharness/client-connection'
import type { Context } from '@yharness/cordis'
import { defineTool, type PreToolDecision } from '@yharness/tools'

/** Maximum response body retained from one Desktop relay request. */
export const MAC_FILES_RELAY_BODY_BYTES = 16 * 1024

/** Maximum result body accepted from one bounded Mac read or search. */
export const MAC_FILES_RELAY_RESULT_BYTES = 256 * 1024

const MAX_QUERY_CHARS = 200
const MAX_PATH_CHARS = 1024
const DEFAULT_SEARCH_TIMEOUT_MS = 15_000
const GRANT_TIMEOUT_MS = 180_000
const DEFAULT_OFFLINE_WAIT_MS = 2_000
const DEFAULT_LONG_POLL_MS = 25_000
const MIN_SCOPE_LENGTH = 16
const MAX_SCOPE_LENGTH = 128

/** Operator presets allowed to receive the Mac files tool. */
export const MAC_FILES_PRESETS = /^(?:standard|cordis|ptc)$/u

/**
 * Decide whether one composed Agent preset may receive `mac_files`.
 * @param preset - composed preset name, when known.
 * @returns true only for operator presets; shared Bots never receive the tool.
 */
export function macFilesPresetAllowed(preset: string | undefined): boolean {
  return preset !== undefined && MAC_FILES_PRESETS.test(preset)
}

/** One bounded search match returned by the Mac bridge. */
export interface MacFilesSearchMatch {
  readonly path: string
  readonly line: number
  readonly text: string
}

/** Result of a Mac folder search. */
export interface MacFilesSearchResult {
  readonly folder: string
  readonly query: string
  readonly matches: readonly MacFilesSearchMatch[]
  readonly filesScanned: number
  readonly truncated: boolean
}

/** Result of a bounded Mac file read. */
export interface MacFilesReadResult {
  readonly folder: string
  readonly path: string
  readonly offset: number
  readonly lines: readonly { readonly number: number; readonly text: string }[]
  readonly totalLines: number
  readonly truncated: boolean
}

/** Current Mac folder grant. */
export interface MacFilesStatus {
  readonly granted: boolean
  readonly readOnly: true
  readonly folder?: string
}

/** Active read-only grant. */
export interface MacFilesGrant {
  readonly folder: string
  readonly label: string
  readonly readOnly: true
}

interface MacFilesToolValue {
  action: 'read' | 'request_folder' | 'revoke' | 'search' | 'status'
  message: string
  online?: boolean
  folder?: string
  readOnly?: boolean
  query?: string
  matches?: { path: string; line: number; text: string }[]
  path?: string
  offset?: number
  lines?: { number: number; text: string }[]
  totalLines?: number
  truncated?: boolean
}

/** Failure vocabulary the tool turns into owner-facing guidance. */
export type MacFilesClientErrorCode =
  | 'cancelled'
  | 'denied'
  | 'grant-held'
  | 'no-grant'
  | 'offline'
  | 'out-of-scope'
  | 'protocol'
  | 'too-large'
  | 'unsupported'

/** A Cloud-side failure with a stable code for tests and tool wording. */
export class MacFilesClientError extends Error {
  /**
   * @param code - failure category.
   * @param message - owner-facing explanation.
   */
  constructor(readonly code: MacFilesClientErrorCode, message: string) {
    super(message)
    this.name = 'MacFilesClientError'
  }
}

/** Transport-independent client surface consumed by the tool. */
export interface MacFilesClientApi {
  grant(signal: AbortSignal, purpose?: string): Promise<MacFilesGrant>
  search(query: string, signal: AbortSignal): Promise<MacFilesSearchResult>
  read(path: string, signal: AbortSignal, offset?: number, limit?: number): Promise<MacFilesReadResult>
  status(signal: AbortSignal): Promise<MacFilesStatus>
  revoke(signal: AbortSignal): Promise<{ readonly revoked: boolean }>
}

interface ErrorBody {
  readonly code?: unknown
  readonly message?: unknown
}

interface PendingOperation {
  readonly id: string
  readonly scope: string
  readonly operation: 'grant' | 'read' | 'revoke' | 'search' | 'status'
  readonly payload: {
    readonly purpose?: string
    readonly query?: string
    readonly path?: string
    readonly offset?: number
    readonly limit?: number
  }
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly signal: AbortSignal
  timer?: NodeJS.Timeout
  offlineTimer?: NodeJS.Timeout
  abort?: () => void
}

/** Relay options for the offline wait and long-poll window. */
export interface MacFilesRelayOptions {
  readonly offlineWaitMs?: number
  readonly longPollMs?: number
}

class MacFilesRelayBusy extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function failureFromCode(code: unknown, message: string): MacFilesClientError {
  switch (code) {
    case 'cancelled': return new MacFilesClientError('cancelled', message)
    case 'denied': return new MacFilesClientError('denied', message)
    case 'grant-held': return new MacFilesClientError('grant-held', message)
    case 'no-grant': return new MacFilesClientError('no-grant', message)
    case 'out-of-scope': return new MacFilesClientError('out-of-scope', message)
    case 'too-large': return new MacFilesClientError('too-large', message)
    case 'unsupported': return new MacFilesClientError('unsupported', message)
    default: return new MacFilesClientError('protocol', message)
  }
}

function offlineError(): MacFilesClientError {
  return new MacFilesClientError('offline',
    'Mac is offline or the Mac Files relay is not connected. Open Y Harness on the Mac and reconnect Cloud, then try again.')
}

function scopePattern(value: unknown): value is string {
  return typeof value === 'string' && value.length >= MIN_SCOPE_LENGTH && value.length <= MAX_SCOPE_LENGTH
    && /^[A-Za-z0-9_-]+$/u.test(value)
}

/**
 * Queue pending scoped operations for one authenticated Desktop poller.
 *
 * Only one operation is active at a time. The Desktop receives the operation,
 * runs it on the Mac, and posts the result; a request never exposes the rest of
 * the Mac or another chat's grant.
 */
export class MacFilesRelay {
  /** Random identity of this Cloud Host process; a change revokes Mac grants. */
  readonly id = randomUUID()
  private readonly queue: string[] = []
  private readonly pending = new Map<string, PendingOperation>()
  private readonly waiters = new Set<() => void>()
  private active: string | undefined
  private lastPollAt = 0

  /** @param options - offline wait and long-poll timing. */
  constructor(private readonly options: MacFilesRelayOptions = {}) {}

  private offlineWaitMs(): number {
    return this.options.offlineWaitMs ?? DEFAULT_OFFLINE_WAIT_MS
  }

  private hasPoller(): boolean {
    return this.active !== undefined || this.waiters.size > 0
      || Date.now() - this.lastPollAt < this.offlineWaitMs()
  }

  /**
   * Queue one operation and wait for the Desktop result.
   * @param scope - random per-chat scope.
   * @param operation - bounded operation name.
   * @param payload - operation arguments.
   * @param signal - caller cancellation.
   * @param timeoutMs - overall wait for the Mac result.
   * @returns the Mac result value.
   */
  request(
    scope: string,
    operation: PendingOperation['operation'],
    payload: PendingOperation['payload'],
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<unknown> {
    if (!scopePattern(scope)) {
      return Promise.reject(new MacFilesClientError('protocol', 'A valid Cloud chat scope is required.'))
    }
    signal.throwIfAborted()
    const id = randomUUID()
    return new Promise<unknown>((resolve, reject) => {
      const pending: PendingOperation = { id, scope, operation, payload, resolve, reject, signal }
      const cleanup = (): void => {
        if (pending.timer !== undefined) clearTimeout(pending.timer)
        if (pending.offlineTimer !== undefined) clearTimeout(pending.offlineTimer)
        if (pending.abort !== undefined) pending.signal.removeEventListener('abort', pending.abort)
        this.pending.delete(id)
        const index = this.queue.indexOf(id)
        if (index >= 0) this.queue.splice(index, 1)
        if (this.active === id) this.active = undefined
      }
      pending.abort = () => {
        cleanup()
        reject(new MacFilesClientError('cancelled', 'The Mac Files request was cancelled.'))
      }
      signal.addEventListener('abort', pending.abort, { once: true })
      pending.offlineTimer = setTimeout(() => {
        if (this.hasPoller()) return
        cleanup()
        reject(offlineError())
      }, this.offlineWaitMs())
      pending.timer = setTimeout(() => {
        cleanup()
        reject(new MacFilesClientError('offline', 'The Mac did not answer in time. Check that Y Harness is open on the Mac.'))
      }, timeoutMs)
      this.pending.set(id, pending)
      this.queue.push(id)
      this.wakeWaiters()
    })
  }

  /**
   * Take the next pending operation for the authenticated Desktop.
   * @param signal - long-poll cancellation.
   * @returns the relay identity and one operation, or null after the poll window.
   */
  async takeNext(signal: AbortSignal): Promise<{
    readonly relayId: string
    readonly request: null | {
      readonly id: string
      readonly scope: string
      readonly operation: PendingOperation['operation']
      readonly payload: PendingOperation['payload']
    }
  } | null> {
    if (this.active !== undefined) throw new MacFilesRelayBusy()
    this.lastPollAt = Date.now()
    const deadline = Date.now() + (this.options.longPollMs ?? DEFAULT_LONG_POLL_MS)
    while (!signal.aborted) {
      while (this.queue.length > 0) {
        const id = this.queue.shift()
        if (id === undefined) break
        const pending = this.pending.get(id)
        if (pending === undefined) continue
        this.active = id
        return {
          relayId: this.id,
          request: {
            id: pending.id,
            scope: pending.scope,
            operation: pending.operation,
            payload: pending.payload,
          },
        }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return null
      await this.wait(remaining, signal)
    }
    return null
  }

  /**
   * Complete the active operation.
   * @param id - operation identity returned by {@link takeNext}.
   * @param result - Mac result or typed error.
   * @returns whether the operation was active.
   */
  complete(id: string, result: { readonly ok: boolean; readonly value?: unknown; readonly error?: ErrorBody }): boolean {
    if (this.active !== id) return false
    this.active = undefined
    const pending = this.pending.get(id)
    if (pending === undefined) return false
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    if (pending.offlineTimer !== undefined) clearTimeout(pending.offlineTimer)
    if (pending.abort !== undefined) pending.signal.removeEventListener('abort', pending.abort)
    this.pending.delete(id)
    if (result.ok) pending.resolve(result.value)
    else pending.reject(failureFromCode(result.error?.code, typeof result.error?.message === 'string'
      ? result.error.message
      : 'The Mac could not complete the request.'))
    this.wakeWaiters()
    return true
  }

  /** Reject every pending operation because the Desktop channel closed. */
  disconnect(): void {
    this.lastPollAt = 0
    this.active = undefined
    for (const pending of [...this.pending.values()]) {
      if (pending.timer !== undefined) clearTimeout(pending.timer)
      if (pending.offlineTimer !== undefined) clearTimeout(pending.offlineTimer)
      if (pending.abort !== undefined) pending.signal.removeEventListener('abort', pending.abort)
      this.pending.delete(pending.id)
      pending.reject(offlineError())
    }
    this.queue.length = 0
    this.wakeWaiters()
  }

  private wait(milliseconds: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.waiters.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      this.waiters.add(done)
      const timer = setTimeout(done, milliseconds)
      signal.addEventListener('abort', done, { once: true })
    })
  }

  private wakeWaiters(): void {
    for (const wake of [...this.waiters]) wake()
  }
}

async function readPayload(request: Request, limit = MAC_FILES_RELAY_BODY_BYTES): Promise<unknown> {
  const reader = request.body?.getReader()
  if (reader === undefined) return undefined
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > limit) {
        await reader.cancel()
        return undefined
      }
      chunks.push(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
}

/**
 * Build the exact authenticated relay routes on the shared `/api` channel.
 * @param relay - pending-operation owner shared with the tool.
 * @returns the three private POST routes.
 */
export function macFilesRoutes(relay: MacFilesRelay): readonly ConnectionFetchRoute[] {
  return [
    {
      path: '/api/mac-files/next',
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: async (request) => {
        try {
          await readPayload(request)
          return json(await relay.takeNext(request.signal))
        } catch (error) {
          if (error instanceof MacFilesRelayBusy) return json({ error: 'busy' }, 409)
          // A malformed poll is never allowed to hold an operation.
          void error
          return json({ error: 'invalid-request' }, 400)
        }
      },
    },
    {
      path: '/api/mac-files/result',
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: async (request) => {
        try {
          const payload = await readPayload(request, MAC_FILES_RELAY_RESULT_BYTES)
          if (!isRecord(payload) || typeof payload.id !== 'string' || typeof payload.ok !== 'boolean') {
            return json({ error: 'invalid-request' }, 400)
          }
          const error = isRecord(payload.error) ? payload.error : undefined
          return relay.complete(payload.id, { ok: payload.ok, value: payload.value, ...error === undefined ? {} : { error } })
            ? json({ ok: true })
            : json({ error: 'not-active' }, 409)
        } catch (error) {
          // Malformed or interrupted result uploads never complete work.
          void error
          return json({ error: 'invalid-request' }, 400)
        }
      },
    },
    {
      path: '/api/mac-files/closed',
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: async (request) => {
        try {
          await readPayload(request)
        } catch {
          // The channel is closing; a malformed notice changes nothing.
        }
        relay.disconnect()
        return json({ ok: true })
      },
    },
  ]
}

/**
 * Report the Mac folder status scoped to a retained owner chat.
 * @param resolveClient - resolves only currently eligible root chats.
 * @returns an authenticated read-only route for the composer.
 */
export function macFilesChatStatusRoute(
  resolveClient: (sessionId: string) => Pick<MacFilesClientApi, 'status'> | undefined,
): ConnectionFetchRoute {
  return {
    path: '/api/mac-files/chat-status',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const sessionId = new URL(request.url).searchParams.get('session')
      if (sessionId === null || sessionId === '' || sessionId.length > 256) return json({ error: 'invalid-request' }, 400)
      const client = resolveClient(sessionId)
      if (client === undefined) return json({ error: 'not-found' }, 404)
      try {
        const { granted, folder } = await client.status(request.signal)
        if (request.signal.aborted || resolveClient(sessionId) !== client) return json({ error: 'not-found' }, 404)
        return json({ online: true, folder: granted && typeof folder === 'string' ? folder : null })
      } catch (error: unknown) {
        if (request.signal.aborted || resolveClient(sessionId) !== client) return json({ error: 'not-found' }, 404)
        if (error instanceof MacFilesClientError && error.code === 'offline') return json({ online: false, folder: null })
        return json({ error: 'status-unavailable' }, 503)
      }
    },
  }
}

/** Client backed by the authenticated Desktop relay. */
export class MacFilesRelayClient implements MacFilesClientApi {
  /** Random scope binding every request to one Cloud chat. */
  readonly scope: string

  /**
   * @param relay - shared pending-operation relay.
   * @param scope - random per-chat scope; generated when omitted.
   */
  constructor(private readonly relay: MacFilesRelay, scope: string = randomUUID()) {
    this.scope = scope
  }

  /**
   * Ask the owner to choose a folder.
   * @param signal - caller cancellation.
   * @param purpose - optional owner-visible reason.
   * @returns the active read-only grant.
   */
  async grant(signal: AbortSignal, purpose?: string): Promise<MacFilesGrant> {
    try {
      return await this.relay.request(this.scope, 'grant', purpose === undefined ? {} : { purpose }, signal,
        GRANT_TIMEOUT_MS) as MacFilesGrant
    } catch (error) {
      if (error instanceof MacFilesClientError && (error.code === 'cancelled' || error.code === 'offline')) {
        // A dialog that finishes after this chat stopped waiting must not leave
        // a grant behind. The revoke queues behind that grant on the Desktop.
        void this.relay.request(this.scope, 'revoke', {}, AbortSignal.timeout(30_000), 30_000).catch(() => undefined)
      }
      throw error
    }
  }

  /**
   * Search the granted folder for matching lines.
   * @param query - case-insensitive text to find.
   * @param signal - caller cancellation.
   * @returns bounded matching snippets.
   */
  async search(query: string, signal: AbortSignal): Promise<MacFilesSearchResult> {
    return await this.relay.request(this.scope, 'search', { query }, signal,
      DEFAULT_SEARCH_TIMEOUT_MS) as MacFilesSearchResult
  }

  /**
   * Read one bounded window inside the granted folder.
   * @param path - path relative to the granted folder.
   * @param signal - caller cancellation.
   * @param offset - 1-based first line.
   * @param limit - maximum lines to return.
   * @returns the bounded read window.
   */
  async read(path: string, signal: AbortSignal, offset?: number, limit?: number): Promise<MacFilesReadResult> {
    return await this.relay.request(this.scope, 'read', {
      path,
      ...offset === undefined ? {} : { offset },
      ...limit === undefined ? {} : { limit },
    }, signal, DEFAULT_SEARCH_TIMEOUT_MS) as MacFilesReadResult
  }

  /**
   * Read whether a grant is active.
   * @param signal - caller cancellation.
   * @returns current grant state.
   */
  async status(signal: AbortSignal): Promise<MacFilesStatus> {
    return await this.relay.request(this.scope, 'status', {}, signal,
      DEFAULT_SEARCH_TIMEOUT_MS) as MacFilesStatus
  }

  /**
   * Revoke the active grant.
   * @param signal - caller cancellation.
   * @returns whether a grant existed.
   */
  async revoke(signal: AbortSignal): Promise<{ readonly revoked: boolean }> {
    return await this.relay.request(this.scope, 'revoke', {}, signal,
      DEFAULT_SEARCH_TIMEOUT_MS) as { readonly revoked: boolean }
  }
}

function searchText(result: MacFilesSearchResult): string {
  const heading = `Mac folder: ${result.folder}\nQuery: ${result.query}\n`
  if (result.matches.length === 0) {
    return `${heading}No matching lines were found${result.truncated ? ' in the bounded part of the folder scanned' : ''}.`
  }
  const lines = result.matches.map(match => `${match.path}:${String(match.line)}: ${match.text}`)
  return `${heading}${lines.join('\n')}\n\n${String(result.matches.length)} matching line(s) from ${String(result.filesScanned)} file(s).`
    + (result.truncated ? ' The result was bounded; refine the query or use read for one matching file.' : '')
}

function readText(result: MacFilesReadResult): string {
  const heading = `Mac folder: ${result.folder}\nFile: ${result.path} (${String(result.offset)}-${String(result.offset + result.lines.length - 1)} of ${String(result.totalLines)})\n\n`
  const body = result.lines.map(line => `${String(line.number)}\t${line.text}`).join('\n')
  return `${heading}${body}${result.truncated ? '\n\n[Read window truncated. Use offset to continue or search to narrow the request.]' : ''}`
}

function grantText(grant: MacFilesGrant): string {
  return `Mac folder access granted (read-only).\nFolder: ${grant.folder}\n`
    + 'This Cloud chat can search and read files inside this folder. It cannot modify files, list the whole folder, or export it. '
    + 'Revoke with Workspace → Revoke Mac Folder Access in Y Harness on the Mac, or call mac_files with action "revoke".'
}

export function macFilesStatusMessage(status: MacFilesStatus, online: boolean): string {
  if (!online) {
    return 'Mac is offline or the Mac Files relay is not connected. No Mac folder grant can be read. '
      + 'Open Y Harness on the Mac and reconnect Cloud, then call status again.'
  }
  return status.granted && status.folder !== undefined
    ? `Mac is online. Mac folder access is active (read-only).\nFolder: ${status.folder}`
    : 'Mac is online. No Mac folder is granted. It may have been revoked or never granted. Call mac_files with action "request_folder" to ask the owner.'
}

function requestFolderText(grant: MacFilesGrant): string {
  return grantText(grant)
}

/**
 * Decide whether one `mac_files` call needs the chat approval seam.
 * @param execution - the live tool name and model arguments.
 * @returns an `ask` decision for a new folder grant, otherwise undefined.
 */
export function macFilesApproval(execution: { readonly name: string; readonly arguments: unknown }): PreToolDecision | undefined {
  if (execution.name !== 'mac_files') return undefined
  const action = isRecord(execution.arguments) ? execution.arguments.action : undefined
  if (action !== 'request_folder') return undefined
  return {
    kind: 'ask',
    reason: 'Cloud chat requested read-only access to a Mac folder; the owner chooses the exact folder on the Mac.',
    displayReason: {
      en: 'Allow this Cloud chat to ask for read-only access to a Mac folder? You will choose and confirm the folder in Y Harness on the Mac.',
      zh: '允许这个 Cloud 对话请求只读访问 Mac 文件夹吗？你将在 Mac 上的 Y Harness 中选择并确认该文件夹。',
    },
  }
}

/**
 * Register the Cloud-side `mac_files` tool on one operator agent.
 *
 * `request_folder` uses the normal chat approval seam before the Mac shows its
 * native folder and confirmation dialogs. Search and read rely on the grant
 * the owner already approved; a revoked or missing grant is a clear failure.
 *
 * @param ctx - the operator agent's context.
 * @param client - authenticated relay client for this chat.
 */
export function registerMacFilesTool(ctx: Context, client: MacFilesClientApi): void {
  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    return macFilesApproval(exec) ?? next()
  })

  ctx.tools.register(defineTool({
    name: 'mac_files',
    description: 'Search or read files inside one folder the owner explicitly grants from Y Harness on the Mac. '
      + 'Access is read-only, bounded to that folder, and revocable. Call action "request_folder" first; the owner selects and confirms the folder in a Mac dialog. '
      + 'Then call "search" with a query or "read" with a path relative to the granted folder. Search returns only matching snippets; read returns at most 200 lines or 64 KiB. '
      + 'Never ask for the whole vault, a folder listing, or an absolute path. If the Mac is offline or the grant was revoked, explain that clearly and ask the owner to reconnect or grant again.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['request_folder', 'search', 'read', 'status', 'revoke'],
        description: 'request_folder asks the owner to choose and confirm one Mac folder; search and read use that grant; status reports it; revoke ends it.',
      },
      purpose: {
        type: 'string',
        description: 'Optional short reason shown to the owner in the Mac confirmation dialog when action is request_folder.',
      },
      query: {
        type: 'string',
        description: 'Case-insensitive text to find when action is search.',
      },
      path: {
        type: 'string',
        description: 'Path relative to the granted folder when action is read. Absolute paths and .. escapes are rejected.',
      },
      offset: {
        type: 'number',
        description: '1-based first line for read. Defaults to 1.',
      },
      limit: {
        type: 'number',
        description: 'Maximum lines for read. The Mac caps this at 200.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          message: { type: 'string', required: true },
          online: { type: 'boolean' },
          action: {
            type: 'string',
            required: true,
            enum: ['request_folder', 'search', 'read', 'status', 'revoke'],
          },
          folder: { type: 'string' },
          readOnly: { type: 'boolean' },
          query: { type: 'string' },
          matches: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                line: { type: 'integer', required: true },
                text: { type: 'string', required: true },
              },
            },
          },
          path: { type: 'string' },
          offset: { type: 'integer' },
          lines: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                number: { type: 'integer', required: true },
                text: { type: 'string', required: true },
              },
            },
          },
          totalLines: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    timeoutMs: GRANT_TIMEOUT_MS + 5_000,
    async execute(args, exec): Promise<MacFilesToolValue> {
      switch (args.action) {
        case 'request_folder': {
          const purpose = args.purpose?.trim()
          if (purpose !== undefined && purpose.length > 500) throw new Error('purpose must be at most 500 characters')
          const grant = await client.grant(exec.signal, purpose === undefined || purpose === '' ? undefined : purpose)
          return { action: 'request_folder', message: requestFolderText(grant), folder: grant.folder, readOnly: true }
        }
        case 'search': {
          const query = args.query?.trim()
          if (query === undefined || query === '') throw new Error('query must be a non-empty string when action is search')
          if (query.length > MAX_QUERY_CHARS) throw new Error(`query must be at most ${String(MAX_QUERY_CHARS)} characters`)
          const result = await client.search(query, exec.signal)
          return {
            action: 'search',
            message: searchText(result),
            folder: result.folder,
            readOnly: true,
            query: result.query,
            matches: [...result.matches],
            truncated: result.truncated,
          }
        }
        case 'read': {
          const path = args.path?.trim()
          if (path === undefined || path === '') throw new Error('path must be a non-empty string when action is read')
          if (path.length > MAX_PATH_CHARS) throw new Error(`path must be at most ${String(MAX_PATH_CHARS)} characters`)
          const result = await client.read(path, exec.signal, args.offset, args.limit)
          return {
            action: 'read',
            message: readText(result),
            folder: result.folder,
            readOnly: true,
            path: result.path,
            offset: result.offset,
            lines: [...result.lines],
            totalLines: result.totalLines,
            truncated: result.truncated,
          }
        }
        case 'status': {
          try {
            const status = await client.status(exec.signal)
            return {
              action: 'status',
              message: macFilesStatusMessage(status, true),
              online: true,
              readOnly: true,
              ...status.folder === undefined ? {} : { folder: status.folder },
            }
          } catch (error) {
            if (error instanceof MacFilesClientError && error.code === 'offline') {
              return {
                action: 'status',
                message: macFilesStatusMessage({ granted: false, readOnly: true }, false),
                online: false,
                readOnly: true,
              }
            }
            throw error
          }
        }
        case 'revoke': {
          const result = await client.revoke(exec.signal)
          return {
            action: 'revoke',
            message: result.revoked
              ? 'Mac folder access revoked. This Cloud chat can no longer search or read that folder.'
              : 'No Mac folder grant was active.',
          }
        }
      }
    },
  }))
}
