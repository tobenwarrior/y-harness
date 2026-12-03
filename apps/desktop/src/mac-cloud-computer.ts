/** Owner-approved Mac screen and input for one private Cloud chat. */

import { inputOf, type Frame, type Input, type MacDesktop, type Permissions, type ScreenSize } from './mac-computer.ts'

const MAX_GRANT_MS = 10 * 60_000
const OBSERVATION_MS = 30_000
const MAX_PURPOSE_BYTES = 500
const MAX_FRAME_CHARS = 1_450_000
const SESSION_ID = /^[a-z0-9_-]{1,128}$/iu
const SCOPE = /^[a-z0-9_-]{16,128}$/iu

/** The permission state exposed by the private Cloud Computer endpoint. */
export interface MacCloudComputerStatus {
  readonly granted: boolean
  readonly screenRecording: boolean
  readonly accessibility: boolean
  readonly expiresAt?: number
}

/** The result returned by one private Cloud Computer request. */
export interface MacCloudComputerResult {
  readonly status: MacCloudComputerStatus
  readonly frame?: Frame
}

/** Options for the owner-approved Cloud Computer adapter. */
export interface MacCloudComputerOptions {
  /** Read the current native screen-capture and input permissions. */
  readonly permissions: MacDesktop['permissions']
  /** Capture the primary display owned by the Desktop process. */
  readonly capture: MacDesktop['capture']
  /** Send one already-validated native input action. */
  readonly input: MacDesktop['input']
  /** Ask the local owner to approve this exact Cloud scope and chat. */
  readonly confirm: (
    scope: string, sessionId: string, purpose: string | undefined, signal: AbortSignal,
  ) => Promise<boolean>
  /** Clock used for lease and observation timestamps. */
  readonly now?: () => number
}

/** Wire requests accepted by {@link MacCloudComputer.handle}. */
export type MacCloudComputerInput =
  | { readonly kind: 'request_control'; readonly sessionId: string; readonly purpose?: string }
  | { readonly kind: 'status' }
  | { readonly kind: 'release' }
  | { readonly kind: 'observe' }
  | Input

interface PendingGrant {
  readonly scope: string
  readonly sessionId: string
  readonly controller: AbortController
  readonly generation: number
}

interface Observation extends ScreenSize {
  readonly at: number
  readonly generation: number
  readonly grant: Grant
}

interface Grant {
  readonly scope: string
  readonly sessionId: string
  readonly expiresAt: number
  readonly generation: number
  timer?: ReturnType<typeof setTimeout>
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid Mac Cloud Computer request.')
  return value as Record<string, unknown>
}

function scopeOf(value: string): string {
  if (typeof value !== 'string' || !SCOPE.test(value)) {
    throw new Error('Invalid Mac Cloud Computer scope.')
  }
  return value
}

function sessionIdOf(value: unknown): string {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) throw new Error('Invalid Mac Cloud Computer session.')
  return value
}

function purposeOf(value: Record<string, unknown>): string | undefined {
  if (!('purpose' in value) || value.purpose === undefined) return undefined
  if (typeof value.purpose !== 'string' || value.purpose.includes('\0')
    || Buffer.byteLength(value.purpose) > MAX_PURPOSE_BYTES) throw new Error('Invalid Mac Cloud Computer purpose.')
  return value.purpose
}

function frameOf(value: unknown): Frame {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invalid Mac Cloud Computer screenshot.')
  }
  const frame = value as Record<string, unknown>
  const { jpeg, width, height } = frame
  if (typeof jpeg !== 'string' || jpeg.length === 0 || jpeg.length > MAX_FRAME_CHARS
    || !/^[A-Za-z0-9+/]+={0,2}$/u.test(jpeg)
    || typeof width !== 'number' || !Number.isSafeInteger(width) || width < 1 || width > 16_384
    || typeof height !== 'number' || !Number.isSafeInteger(height) || height < 1 || height > 16_384) {
    throw new Error('Invalid Mac Cloud Computer screenshot.')
  }
  return { jpeg, width, height }
}

function aborted(signal: AbortSignal): void {
  signal.throwIfAborted()
}

/** Serialize one owner-approved Mac Computer scope and its lease. */
export class MacCloudComputer {
  private readonly now: () => number
  private readonly listeners = new Set<(status: MacCloudComputerStatus) => void>()
  private grant: Grant | undefined
  private pending: PendingGrant | undefined
  private observed: Observation | undefined
  private generation = 0

  /** @param options - native operations and the owner confirmation callback. */
  constructor(private readonly options: MacCloudComputerOptions) {
    this.now = options.now ?? Date.now
  }

  /**
   * Handle one request from the private Cloud Computer relay.
   * @param scope - authenticated Cloud scope that owns the request.
   * @param input - untrusted JSON request.
   * @param signal - request cancellation signal.
   * @returns permission status and, for observe, one validated screenshot.
   */
  async handle(scope: string, input: unknown, signal: AbortSignal): Promise<MacCloudComputerResult> {
    const owner = scopeOf(scope)
    const value = record(input)
    aborted(signal)
    switch (value.kind) {
      case 'request_control':
        return this.requestControl(owner, value, signal)
      case 'status': {
        const permissions = this.expire()
        return { status: this.statusFor(owner, permissions) }
      }
      case 'release': {
        if (this.grant?.scope === owner || this.pending?.scope === owner) this.revoke(owner)
        const permissions = this.expire()
        return { status: this.statusFor(owner, permissions) }
      }
      case 'observe':
        return this.observe(owner, signal)
      default:
        return this.input(owner, value, signal)
    }
  }

  /**
   * Revoke the active grant, optionally only when it belongs to one scope.
   * @param scope - authenticated scope to revoke, or all scopes when omitted.
   */
  revoke(scope?: string): void {
    const owner = scope === undefined ? undefined : scopeOf(scope)
    const grant = this.grant
    const pending = this.pending
    const revokeGrant = grant !== undefined && (owner === undefined || grant.scope === owner)
    const revokePending = pending !== undefined && (owner === undefined || pending.scope === owner)
    if (!revokeGrant && !revokePending) return
    if (revokePending) {
      this.pending = undefined
      pending.controller.abort()
      this.generation += 1
    }
    if (!revokeGrant) return
    this.grant = undefined
    this.observed = undefined
    this.generation += 1
    if (grant.timer !== undefined) clearTimeout(grant.timer)
    this.notify()
  }

  /**
   * Subscribe to grant and revoke status changes.
   * @param listener - owner-control status callback.
   * @returns a disposer that removes the callback.
   */
  subscribe(listener: (status: MacCloudComputerStatus) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private requestControl(scope: string, value: Record<string, unknown>, signal: AbortSignal): Promise<MacCloudComputerResult> {
    const sessionId = sessionIdOf(value.sessionId)
    const purpose = purposeOf(value)
    const permissions = this.expire()
    const current = this.grant
    if (current !== undefined || this.pending !== undefined || !permissions.screenRecording || !permissions.accessibility) {
      return Promise.resolve({ status: this.statusFor(scope, permissions) })
    }

    const controller = new AbortController()
    const pending: PendingGrant = { scope, sessionId, controller, generation: ++this.generation }
    this.pending = pending
    const onAbort = (): void => { controller.abort(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    return this.confirm(pending, purpose, signal, onAbort)
  }

  private async confirm(pending: PendingGrant, purpose: string | undefined, signal: AbortSignal,
    onAbort: () => void): Promise<MacCloudComputerResult> {
    try {
      const allowed = await this.options.confirm(pending.scope, pending.sessionId, purpose, pending.controller.signal)
      aborted(signal)
      const permissions = this.expire()
      if (!allowed || this.pending !== pending || pending.controller.signal.aborted
        || !permissions.screenRecording || !permissions.accessibility) {
        return { status: this.statusFor(pending.scope, permissions) }
      }
      this.pending = undefined
      const grant: Grant = {
        scope: pending.scope,
        sessionId: pending.sessionId,
        expiresAt: this.now() + MAX_GRANT_MS,
        generation: ++this.generation,
      }
      this.grant = grant
      const timer = setTimeout(() => {
        if (this.grant !== grant || this.generation !== grant.generation) return
        this.expire()
        if (this.grant === grant) this.revoke()
      }, MAX_GRANT_MS)
      timer.unref()
      grant.timer = timer
      this.notify()
      return { status: this.statusFor(pending.scope, permissions) }
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (this.pending === pending) this.pending = undefined
    }
  }

  private async observe(scope: string, signal: AbortSignal): Promise<MacCloudComputerResult> {
    const permissions = this.expire()
    const grant = this.requireGrant(scope, permissions)
    const generation = this.generation
    const frame = await this.options.capture()
    aborted(signal)
    const after = this.expire()
    if (this.grant !== grant || this.generation !== generation) throw new Error('Mac Cloud Computer access has ended.')
    const screenshot = frameOf(frame)
    this.observed = { width: screenshot.width, height: screenshot.height, at: this.now(), generation, grant }
    return { status: this.statusFor(scope, after), frame: screenshot }
  }

  private input(scope: string, value: Record<string, unknown>, signal: AbortSignal): Promise<MacCloudComputerResult> {
    const permissions = this.expire()
    const grant = this.requireGrant(scope, permissions)
    const observation = this.observed
    const generation = this.generation
    if (observation === undefined || observation.grant !== grant || observation.generation !== generation
      || this.now() - observation.at >= OBSERVATION_MS) throw new Error('Observe the Mac screen before sending input.')
    const action = inputOf(value, observation)
    aborted(signal)
    const current = this.expire()
    if (this.grant !== grant || this.generation !== generation || !current.screenRecording || !current.accessibility) {
      throw new Error('Mac Cloud Computer access has ended.')
    }
    this.options.input(action, { width: observation.width, height: observation.height })
    aborted(signal)
    const after = this.expire()
    if (this.grant !== grant || this.generation !== generation || !after.screenRecording || !after.accessibility) {
      throw new Error('Mac Cloud Computer access has ended.')
    }
    return Promise.resolve({ status: this.statusFor(scope, after) })
  }

  private requireGrant(scope: string, permissions: Permissions): Grant {
    const grant = this.grant
    if (grant === undefined || grant.scope !== scope || !permissions.screenRecording || !permissions.accessibility) {
      throw new Error('Share your Mac from this private Cloud chat first.')
    }
    return grant
  }

  private expire(): Permissions {
    const permissions = this.options.permissions()
    const grant = this.grant
    if (grant !== undefined && (this.now() >= grant.expiresAt || !permissions.screenRecording || !permissions.accessibility)) {
      this.revoke()
    }
    return permissions
  }

  private statusFor(scope: string, permissions: Permissions): MacCloudComputerStatus {
    const grant = this.grant
    const granted = grant?.scope === scope
    return {
      granted,
      screenRecording: permissions.screenRecording,
      accessibility: permissions.accessibility,
      ...(grant?.scope === scope ? { expiresAt: grant.expiresAt } : {}),
    }
  }

  private statusForAny(permissions: Permissions): MacCloudComputerStatus {
    const grant = this.grant
    return {
      granted: grant !== undefined,
      screenRecording: permissions.screenRecording,
      accessibility: permissions.accessibility,
      ...(grant === undefined ? {} : { expiresAt: grant.expiresAt }),
    }
  }

  private notify(): void {
    const status = this.statusForAny(this.expire())
    for (const listener of [...this.listeners]) this.notifyOne(listener, status)
  }

  private notifyOne(listener: (status: MacCloudComputerStatus) => void, status: MacCloudComputerStatus): void {
    try {
      listener(status)
    } catch (error: unknown) {
      console.error('Mac Cloud Computer status listener failed.', error)
    }
  }
}
