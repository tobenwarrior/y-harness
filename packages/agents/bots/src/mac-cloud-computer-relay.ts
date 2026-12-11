/** Cloud-side queue and authenticated Fetch routes for one connected Mac. */

import { randomUUID } from 'node:crypto'
import type { ConnectionFetchRoute } from '@yharness/client-connection'

/** Maximum body accepted by the control-plane relay routes. */
export const MAC_CLOUD_COMPUTER_RELAY_BODY_BYTES = 16 * 1024

/** Maximum JSON result body accepted from the native Mac relay. */
export const MAC_CLOUD_COMPUTER_RELAY_RESULT_BYTES = 1_500_000

/** Maximum number of unsettled Cloud requests retained by one relay. */
export const MAC_CLOUD_COMPUTER_MAX_PENDING = 32

const DEFAULT_OFFLINE_WAIT_MS = 2_000
const DEFAULT_LONG_POLL_MS = 25_000
const DEFAULT_REQUEST_TIMEOUT_MS = 180_000
const MIN_SCOPE_LENGTH = 16
const MAX_SCOPE_LENGTH = 128
const MAX_RESULT_ERROR_CODE_LENGTH = 64
const MAX_RESULT_ERROR_MESSAGE_LENGTH = 1_000

/** JSON payload sent to the native Mac for one model operation. */
export type MacCloudComputerPayload = Readonly<Record<string, unknown>>

/** Relay failure categories surfaced to the Cloud tool caller. */
export type MacCloudComputerErrorCode = 'cancelled' | 'offline' | 'busy' | 'protocol' | 'remote'

/** Stable failure returned when the Mac relay cannot complete one request. */
export class MacCloudComputerError extends Error {
  /**
   * @param code - failure category.
   * @param message - safe caller-facing message.
   */
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'MacCloudComputerError'
  }
}

/** Timing and queue controls for one Cloud Mac relay. */
export interface MacCloudComputerRelayOptions {
  /** Time to wait for a poller before reporting that the Mac is offline. */
  readonly offlineWaitMs?: number
  /** Maximum duration of one idle `/next` long poll. */
  readonly longPollMs?: number
  /** Overall duration of one queued operation, including native execution. */
  readonly requestTimeoutMs?: number
  /** Maximum unsettled operations, including the active operation. */
  readonly maxPending?: number
}

interface PendingOperation {
  readonly id: string
  readonly scope: string
  readonly payload: MacCloudComputerPayload
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly signal: AbortSignal
  state: 'queued' | 'delivered' | 'admitted'
  timer?: ReturnType<typeof setTimeout>
  offlineTimer?: ReturnType<typeof setTimeout>
  abort?: () => void
}

/** Operation returned to the native Mac before its admission permit is consumed. */
export interface MacCloudComputerNextRequest {
  readonly id: string
  readonly scope: string
  readonly operation: 'request'
  readonly payload: MacCloudComputerPayload
}

/** One successful long-poll response, or null when the poll window is idle. */
export interface MacCloudComputerNext {
  readonly relayId: string
  readonly request: MacCloudComputerNextRequest
}

interface MacCloudComputerResult {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: unknown
}

class MacCloudComputerRelayBusy extends Error {}

class RelayBodyError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validScope(value: unknown): value is string {
  return typeof value === 'string' && value.length >= MIN_SCOPE_LENGTH && value.length <= MAX_SCOPE_LENGTH
    && /^[A-Za-z0-9_-]+$/u.test(value)
}

function positiveInteger(value: number | undefined, fallback: number, allowZero = false): number {
  return value !== undefined && Number.isSafeInteger(value) && (allowZero ? value >= 0 : value > 0) ? value : fallback
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
}

function idle(): Response {
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
}

/**
 * Read one JSON body while retaining a strict byte cap for streaming routes.
 * @param request - Fetch request whose body is consumed.
 * @param limit - maximum UTF-8 body bytes.
 * @returns the parsed JSON value, including undefined for an empty body.
 */
async function readJsonPayload(request: Request, limit: number): Promise<unknown> {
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
        throw new RelayBodyError('request body exceeds the relay limit')
      }
      chunks.push(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
    return JSON.parse(text)
  } catch (error) {
    throw new RelayBodyError(error instanceof Error ? error.message : 'invalid JSON body')
  }
}

function cancellationError(): MacCloudComputerError {
  return new MacCloudComputerError('cancelled', 'The Mac Computer request was cancelled.')
}

function offlineError(message = 'The Mac Computer relay is offline or did not respond in time.'): MacCloudComputerError {
  return new MacCloudComputerError('offline', message)
}

function protocolError(message: string): MacCloudComputerError {
  return new MacCloudComputerError('protocol', message)
}

function resultError(value: unknown): MacCloudComputerError {
  if (isRecord(value)) {
    const message = typeof value.message === 'string' && value.message.length > 0 && !value.message.includes('\0')
      ? value.message.slice(0, MAX_RESULT_ERROR_MESSAGE_LENGTH)
      : 'The Mac could not complete the request.'
    const code = typeof value.code === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(value.code)
      ? value.code.slice(0, MAX_RESULT_ERROR_CODE_LENGTH)
      : 'remote'
    return new MacCloudComputerError(code, message)
  }
  return new MacCloudComputerError('remote', 'The Mac could not complete the request.')
}

/**
 * Queue owner-scoped Mac Computer operations and settle them from native relay results.
 *
 * One delivered operation remains active until the native side first admits it. The
 * admission transition is a one-shot permit: a cancelled or expired operation cannot
 * reach native execution, and a result posted before admission is stale.
 */
export class MacCloudComputerRelay {
  /** Random identity of this Cloud process; native clients revoke on change. */
  readonly id = randomUUID()

  private readonly queue: string[] = []
  private readonly pending = new Map<string, PendingOperation>()
  private readonly waiters = new Set<() => void>()
  private active: string | undefined
  private lastPollAt = 0
  private disconnectRevision = 0

  /** @param options - queue and deadline controls for this relay. */
  constructor(private readonly options: MacCloudComputerRelayOptions = {}) {}

  private offlineWaitMs(): number {
    return positiveInteger(this.options.offlineWaitMs, DEFAULT_OFFLINE_WAIT_MS, true)
  }

  private longPollMs(): number {
    return positiveInteger(this.options.longPollMs, DEFAULT_LONG_POLL_MS, true)
  }

  private requestTimeoutMs(): number {
    return positiveInteger(this.options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS)
  }

  private maxPending(): number {
    return positiveInteger(this.options.maxPending, MAC_CLOUD_COMPUTER_MAX_PENDING)
  }

  private hasPoller(): boolean {
    return this.active !== undefined || this.waiters.size > 0
      || Date.now() - this.lastPollAt < this.offlineWaitMs()
  }

  private isActive(): boolean {
    return this.active !== undefined
  }

  /**
   * Queue one owner-scoped operation until the native Mac posts a result.
   * @param scope - random per-chat scope that the native side forwards to its policy.
   * @param payload - decoded Mac operation request.
   * @param signal - caller cancellation signal.
   * @returns the native operation result.
   */
  request(scope: string, payload: MacCloudComputerPayload, signal: AbortSignal): Promise<unknown> {
    if (!validScope(scope)) return Promise.reject(protocolError('A valid Cloud chat scope is required.'))
    if (!isRecord(payload)) return Promise.reject(protocolError('A Mac Computer request payload is required.'))
    signal.throwIfAborted()
    if (this.pending.size >= this.maxPending()) {
      return Promise.reject(new MacCloudComputerError('busy', 'The Mac Computer request queue is full.'))
    }

    const id = randomUUID()
    return new Promise<unknown>((resolve, reject) => {
      const pending: PendingOperation = { id, scope, payload, resolve, reject, signal, state: 'queued' }
      pending.abort = () => {
        if (!this.pending.has(id)) return
        this.remove(pending)
        reject(cancellationError())
        this.wakeWaiters()
      }
      signal.addEventListener('abort', pending.abort, { once: true })
      const checkOffline = (): void => {
        if (!this.pending.has(id)) return
        if (this.hasPoller()) {
          pending.offlineTimer = setTimeout(checkOffline, this.offlineWaitMs())
          return
        }
        this.remove(pending)
        reject(offlineError('The Mac Computer is offline. Connect the Mac and try again.'))
        this.wakeWaiters()
      }
      pending.offlineTimer = setTimeout(checkOffline, this.offlineWaitMs())
      pending.timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.remove(pending)
        reject(offlineError())
        this.wakeWaiters()
      }, this.requestTimeoutMs())
      this.pending.set(id, pending)
      this.queue.push(id)
      this.wakeWaiters()
      if (signal.aborted) pending.abort()
    })
  }

  /**
   * Take the next queued request for the authenticated native poller.
   * @param signal - request lifetime, including long-poll cancellation.
   * @returns one active request or null after an idle poll window.
   */
  async takeNext(signal: AbortSignal): Promise<MacCloudComputerNext | null> {
    if (this.isActive()) throw new MacCloudComputerRelayBusy()
    this.lastPollAt = Date.now()
    const revision = this.disconnectRevision
    const deadline = Date.now() + this.longPollMs()
    while (!signal.aborted && revision === this.disconnectRevision) {
      while (this.queue.length > 0) {
        const id = this.queue.shift()
        if (id === undefined) break
        const pending = this.pending.get(id)
        if (pending === undefined || pending.state !== 'queued') continue
        pending.state = 'delivered'
        this.active = id
        return {
          relayId: this.id,
          request: { id: pending.id, scope: pending.scope, operation: 'request', payload: pending.payload },
        }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return null
      await this.wait(remaining, signal)
      if (this.isActive()) throw new MacCloudComputerRelayBusy()
    }
    return null
  }

  /**
   * Consume the one native execution permit for the current operation.
   * @param id - operation identity returned by {@link takeNext}.
   * @returns true only for the first admission of a current, uncancelled operation.
   */
  admit(id: string): boolean {
    const pending = this.pending.get(id)
    if (this.active !== id || pending === undefined || pending.state !== 'delivered' || pending.signal.aborted) return false
    pending.state = 'admitted'
    return true
  }

  /**
   * Settle the current admitted operation exactly once.
   * @param id - operation identity returned by {@link takeNext}.
   * @param result - native success or bounded error envelope.
   * @returns true only when the result owns the admitted active operation.
   */
  complete(id: string, result: MacCloudComputerResult): boolean {
    if (this.active !== id) return false
    const pending = this.pending.get(id)
    if (pending === undefined || pending.state !== 'admitted') return false
    this.active = undefined
    this.remove(pending)
    if (result.ok) pending.resolve(result.value)
    else pending.reject(resultError(result.error))
    this.wakeWaiters()
    return true
  }

  /** Reject all queued and active work because the native authenticated channel closed. */
  disconnect(): void {
    this.disconnectRevision += 1
    this.lastPollAt = 0
    for (const pending of [...this.pending.values()]) {
      this.remove(pending)
      pending.reject(offlineError('The Mac Computer channel closed.'))
    }
    this.queue.length = 0
    this.active = undefined
    this.wakeWaiters()
  }

  private remove(pending: PendingOperation): void {
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    if (pending.offlineTimer !== undefined) clearTimeout(pending.offlineTimer)
    if (pending.abort !== undefined) pending.signal.removeEventListener('abort', pending.abort)
    this.pending.delete(pending.id)
    const index = this.queue.indexOf(pending.id)
    if (index >= 0) this.queue.splice(index, 1)
    if (this.active === pending.id) this.active = undefined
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

/**
 * Build the owner-authenticated Mac Computer routes on Connection's shared `/api` channel.
 * @param relay - Cloud relay shared with the operator tool.
 * @returns exact POST routes for polling, admission, completion, and channel closure.
 */
export function macCloudComputerRoutes(relay: MacCloudComputerRelay): readonly ConnectionFetchRoute[] {
  return [
    {
      path: '/api/mac-computer/next',
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: async (request) => {
        try {
          await readJsonPayload(request, MAC_CLOUD_COMPUTER_RELAY_BODY_BYTES)
          const next = await relay.takeNext(request.signal)
          return next === null ? idle() : json(next)
        } catch (error) {
          if (error instanceof MacCloudComputerRelayBusy) return json({ error: 'busy' }, 409)
          return json({ error: 'invalid-request' }, 400)
        }
      },
    },
    {
      path: '/api/mac-computer/admit',
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: async (request) => {
        let payload: unknown
        try {
          payload = await readJsonPayload(request, MAC_CLOUD_COMPUTER_RELAY_BODY_BYTES)
        } catch {
          return json({ error: 'invalid-request' }, 400)
        }
        if (!isRecord(payload) || typeof payload.id !== 'string') return json({ error: 'invalid-request' }, 400)
        return relay.admit(payload.id) ? json({ ok: true }) : json({ error: 'stale-request' }, 409)
      },
    },
    {
      path: '/api/mac-computer/result',
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: async (request) => {
        let payload: unknown
        try {
          payload = await readJsonPayload(request, MAC_CLOUD_COMPUTER_RELAY_RESULT_BYTES)
        } catch {
          return json({ error: 'invalid-request' }, 400)
        }
        if (!isRecord(payload) || typeof payload.id !== 'string' || typeof payload.ok !== 'boolean') {
          return json({ error: 'invalid-request' }, 400)
        }
        return relay.complete(payload.id, {
          ok: payload.ok,
          value: payload.value,
          ...'error' in payload ? { error: payload.error } : {},
        }) ? json({ ok: true }) : json({ error: 'stale-request' }, 409)
      },
    },
    {
      path: '/api/mac-computer/closed',
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: async (request) => {
        try {
          await readJsonPayload(request, MAC_CLOUD_COMPUTER_RELAY_BODY_BYTES)
        } catch {
          return json({ error: 'invalid-request' }, 400)
        }
        relay.disconnect()
        return json({ ok: true })
      },
    },
  ]
}
