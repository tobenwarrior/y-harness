/** Authenticated loopback relay for one owner-approved Mac Computer service. */

const DEFAULT_RETRY_MS = 1_000
const NEXT_TIMEOUT_MS = 30_000
const ADMIT_TIMEOUT_MS = 10_000
const RESULT_TIMEOUT_MS = 10_000
const CLOSED_TIMEOUT_MS = 1_000
const MAX_ATTEMPTED_IDS = 256

/** Native service called after Cloud admits one scoped Computer request. */
export interface MacCloudComputerRelayService {
  /**
   * Run one scope-owned Computer request.
   * @param scope - private Cloud chat scope supplied by the Host.
   * @param payload - wire payload forwarded to the native service for validation.
   * @param signal - connection lifetime and cancellation signal.
   * @returns the service result for the Cloud Host.
   */
  handle(scope: string, payload: unknown, signal: AbortSignal): Promise<unknown>
  /** Revoke all owner-approved Computer access synchronously. */
  revoke(): void
}

/** Fetch and retry seams for the authenticated Computer relay. */
export interface MacCloudComputerRelayOptions {
  /** HTTP implementation used by the relay. */
  readonly fetch?: typeof fetch
  /** Delay before retrying a failed poll or an idle poll. */
  readonly retryMs?: number
  /** Deadline for the long-poll request. */
  readonly nextTimeoutMs?: number
  /** Deadline for the admission request. */
  readonly admitTimeoutMs?: number
  /** Deadline for result delivery. */
  readonly resultTimeoutMs?: number
  /** Deadline for the best-effort close notification. */
  readonly closedTimeoutMs?: number
}

interface RelayRequest {
  readonly id: string
  readonly scope: string
  readonly payload: unknown
}

interface RelayResult {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { readonly code: string; readonly message: string }
}

interface RelayLoop {
  readonly controller: AbortController
  readonly signal: AbortSignal
  readonly generation: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLoopbackHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  if (parts.length !== 4 || parts[0] !== '127') return false
  return parts.slice(1).every((part) => {
    if (!/^\d{1,3}$/u.test(part)) return false
    const value = Number(part)
    return value >= 0 && value <= 255
  })
}

function loopbackOrigin(value: string): string | undefined {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' || url.username !== '' || url.password !== '' || url.pathname !== '/'
      || url.search !== '' || url.hash !== '' || !isLoopbackHost(url.hostname)) return undefined
    return url.origin
  } catch {
    return undefined
  }
}

function requestOf(value: unknown): RelayRequest | null | undefined {
  if (value === null || value === undefined) return null
  if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0
    || typeof value.scope !== 'string' || value.operation !== 'request' || !('payload' in value)) return undefined
  return { id: value.id, scope: value.scope, payload: value.payload }
}

function internalError(): { readonly code: string; readonly message: string } {
  return { code: 'internal', message: 'The Mac Computer could not complete the request.' }
}

function abortError(): { readonly code: string; readonly message: string } {
  return { code: 'cancelled', message: 'The Mac Computer request was cancelled.' }
}

function safeServiceError(error: unknown): { readonly code: string; readonly message: string } {
  if (isRecord(error) && typeof error.code === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(error.code)
    && typeof error.message === 'string' && error.message.length > 0 && error.message.length <= 1_000
    && !error.message.includes('\0')) {
    return { code: error.code, message: error.message }
  }
  if (!(error instanceof Error)) return internalError()
  switch (error.message) {
    case 'Share your Mac from this private Cloud chat first.':
      return { code: 'no-grant', message: error.message }
    case 'Observe the Mac screen before sending input.':
      return { code: 'must-observe', message: error.message }
    case 'Mac Cloud Computer access has ended.':
      return { code: 'revoked', message: error.message }
    default:
      return internalError()
  }
}

/**
 * Pull admitted Mac Computer requests from an authenticated Cloud Host.
 *
 * Admission and result delivery are one-shot operations. A failed admission
 * or result revokes local access, closes the active Cloud request, and backs
 * off before polling resumes, so a command is never retried after its
 * execution may have reached the native service.
 */
export class MacCloudComputerRelay {
  private controller: AbortController | undefined
  private running: Promise<void> | undefined
  private generation = 0
  private origin: string | undefined
  private cookie: string | undefined
  private readonly attempted = new Set<string>()
  private readonly attemptedOrder: string[] = []

  /**
   * @param service - owner-approved native Computer service.
   * @param options - fetch, retry, and request deadline seams.
   */
  constructor(private readonly service: MacCloudComputerRelayService, private readonly options: MacCloudComputerRelayOptions = {}) {}

  /**
   * Start polling one authenticated loopback Cloud origin.
   * @param origin - HTTP loopback origin owned by the Cloud connection.
   * @param cookie - authenticated owner session cookie.
   * @param signal - connection lifetime.
   */
  startRelay(origin: string, cookie: string, signal: AbortSignal): void {
    const normalized = loopbackOrigin(origin)
    const previousController = this.controller
    previousController?.abort()
    this.controller = undefined
    this.running = undefined
    this.origin = undefined
    this.cookie = undefined
    this.generation += 1
    this.service.revoke()
    if (normalized === undefined || signal.aborted) return

    const controller = new AbortController()
    const loop: RelayLoop = {
      controller,
      signal: AbortSignal.any([signal, controller.signal]),
      generation: this.generation,
    }
    this.controller = controller
    this.origin = normalized
    this.cookie = cookie
    const running = this.poll(normalized, cookie, loop)
    this.running = running
    void running.finally(() => {
      if (this.controller === controller) {
        this.controller = undefined
        this.running = undefined
      }
    }).catch(() => {
      // poll() contains its own protocol failure handling; this guard keeps
      // an unexpected injected-fetch failure from becoming an unhandled rejection.
    })
  }

  /** Stop this generation, revoke access synchronously, and notify Cloud best-effort. */
  detach(): void {
    const generation = ++this.generation
    const origin = this.origin
    const cookie = this.cookie
    const controller = this.controller
    const running = this.running
    this.controller = undefined
    this.running = undefined
    this.origin = undefined
    this.cookie = undefined
    controller?.abort()
    this.service.revoke()
    if (origin === undefined || cookie === undefined || running === undefined) return
    void running.catch(() => {}).then(() => {
      if (generation === this.generation) void this.notifyClosed(origin, cookie)
    })
  }

  private current(loop: RelayLoop): boolean {
    return loop.generation === this.generation && this.controller === loop.controller && !loop.signal.aborted
  }

  private async poll(origin: string, cookie: string, loop: RelayLoop): Promise<void> {
    let relayId: string | undefined
    try {
      while (this.current(loop)) {
        let response: Response
        try {
          response = await this.post(origin, '/api/mac-computer/next', cookie, {}, loop.signal,
            this.options.nextTimeoutMs ?? NEXT_TIMEOUT_MS)
        } catch {
          if (!this.current(loop)) break
          this.service.revoke()
          await this.pause(loop.signal)
          continue
        }
        if (!this.current(loop)) break
        if (response.status === 204) {
          await this.pause(loop.signal)
          continue
        }
        if (response.status !== 200) {
          this.service.revoke()
          await this.pause(loop.signal)
          continue
        }

        let body: unknown
        try {
          body = await response.json()
        } catch {
          if (!this.current(loop)) break
          this.service.revoke()
          await this.pause(loop.signal)
          continue
        }
        if (!this.current(loop) || !isRecord(body) || typeof body.relayId !== 'string' || body.relayId.length === 0) {
          if (!this.current(loop)) break
          this.service.revoke()
          await this.pause(loop.signal)
          continue
        }
        if (relayId !== undefined && body.relayId !== relayId) this.service.revoke()
        relayId = body.relayId
        const request = requestOf(body.request)
        if (request === undefined) {
          this.service.revoke()
          await this.pause(loop.signal)
          continue
        }
        if (request === null) {
          await this.pause(loop.signal)
          continue
        }
        if (this.attempted.has(request.id)) {
          await this.pause(loop.signal)
          continue
        }
        this.attempted.add(request.id)
        this.attemptedOrder.push(request.id)
        if (this.attemptedOrder.length > MAX_ATTEMPTED_IDS) {
          const expired = this.attemptedOrder.shift()
          if (expired !== undefined) this.attempted.delete(expired)
        }

        if (!await this.admit(origin, cookie, request.id, loop)) {
          this.service.revoke()
          if (!this.current(loop)) break
          await this.notifyClosed(origin, cookie, loop.signal)
          await this.pause(loop.signal)
          continue
        }
        if (!this.current(loop)) break

        const result = await this.handle(request, loop.signal)
        if (!this.current(loop)) break
        try {
          const resultResponse = await this.post(origin, '/api/mac-computer/result', cookie,
            { id: request.id, ...result }, loop.signal, this.options.resultTimeoutMs ?? RESULT_TIMEOUT_MS)
          if (!this.current(loop)) break
          if (resultResponse.status !== 200) {
            this.service.revoke()
            if (!this.current(loop)) break
            await this.notifyClosed(origin, cookie, loop.signal)
            await this.pause(loop.signal)
          }
        } catch {
          if (!this.current(loop)) break
          this.service.revoke()
          await this.notifyClosed(origin, cookie, loop.signal)
          await this.pause(loop.signal)
        }
      }
    } finally {
      if (loop.generation !== this.generation) return
      this.service.revoke()
      this.origin = undefined
      this.cookie = undefined
      if (this.controller === loop.controller) {
        this.controller = undefined
        this.running = undefined
      }
      await this.notifyClosed(origin, cookie)
    }
  }

  private async admit(origin: string, cookie: string, id: string, loop: RelayLoop): Promise<boolean> {
    try {
      const response = await this.post(origin, '/api/mac-computer/admit', cookie, { id }, loop.signal,
        this.options.admitTimeoutMs ?? ADMIT_TIMEOUT_MS)
      return this.current(loop) && response.status === 200
    } catch {
      return false
    }
  }

  private async handle(request: RelayRequest, signal: AbortSignal): Promise<RelayResult> {
    try {
      return { ok: true, value: await this.service.handle(request.scope, request.payload, signal) }
    } catch (error) {
      if (signal.aborted) return { ok: false, error: abortError() }
      // Do not serialize an arbitrary thrown value, which may contain native
      // handles, credentials, or an unbounded diagnostic object.
      return { ok: false, error: safeServiceError(error) }
    }
  }

  private post(
    origin: string,
    path: string,
    cookie: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<Response> {
    const doFetch = this.options.fetch ?? fetch
    const timeout = AbortSignal.timeout(timeoutMs)
    return doFetch(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([signal, timeout]),
    })
  }

  private pause(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const delay = this.options.retryMs ?? DEFAULT_RETRY_MS
      const timer = setTimeout(done, Math.max(0, delay))
      signal.addEventListener('abort', done, { once: true })
    })
  }

  private async notifyClosed(origin: string, cookie: string, signal?: AbortSignal): Promise<void> {
    try {
      const timeoutMs = this.options.closedTimeoutMs ?? CLOSED_TIMEOUT_MS
      await this.post(origin, '/api/mac-computer/closed', cookie, {}, signal ?? AbortSignal.timeout(timeoutMs), timeoutMs)
    } catch {
      // Best effort: the Cloud Host also expires pending work on its deadline.
    }
  }
}
