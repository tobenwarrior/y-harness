/** Framed Host commands from the root-owned Cloud deployment broker. */

import type { Duplex } from 'node:stream'

const VERSION = 1
const MAX_FRAME_BYTES = 4096
const MAX_RESERVATION_MS = 30_000
const IDENTIFIER = /^[A-Za-z0-9_-]{16,128}$/u
const RELEASE = /^release-[a-z0-9][a-z0-9-]{0,95}$/u
const DIGEST = /^[0-9a-f]{64}$/u
const utf8 = new TextDecoder('utf-8', { fatal: true })

/** Release and kernel process identity presented to the broker at registration. */
export interface CloudAdmissionIdentity {
  readonly release: string
  readonly process: { readonly uid: number; readonly pid: string; readonly invocation: string }
}

interface Offer {
  readonly base: string
  readonly release: string
  readonly sha256: string
}

interface Hold {
  readonly lease: string
  readonly offer: Offer
  readonly release: () => Promise<void>
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value)
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function offerFrom(value: unknown): Offer | undefined {
  if (!record(value) || Object.keys(value).length !== 3) return undefined
  const { base, release, sha256 } = value
  if (typeof base !== 'string' || !RELEASE.test(base) || typeof release !== 'string' || !RELEASE.test(release)
    || base === release || typeof sha256 !== 'string' || !DIGEST.test(sha256)) return undefined
  return { base, release, sha256 }
}

async function* frames(input: AsyncIterable<unknown>): AsyncGenerator<Record<string, unknown>> {
  let pending = Buffer.alloc(0)
  for await (const chunk of input) {
    if (!Buffer.isBuffer(chunk)) throw new Error('Invalid Cloud admission frame')
    pending = Buffer.concat([pending, chunk])
    while (pending.length >= 4) {
      const bytes = pending.readUInt32BE()
      if (bytes === 0 || bytes > MAX_FRAME_BYTES) throw new Error('Invalid Cloud admission frame size')
      if (pending.length < bytes + 4) break
      const message: unknown = JSON.parse(utf8.decode(pending.subarray(4, 4 + bytes)))
      pending = pending.subarray(4 + bytes)
      if (!record(message)) throw new Error('Invalid Cloud admission message')
      yield message
    }
  }
  if (pending.length !== 0) throw new Error('Incomplete Cloud admission frame')
}

function send(connection: Duplex, message: object): void {
  const content = Buffer.from(JSON.stringify(message))
  if (content.length > MAX_FRAME_BYTES) throw new Error('Cloud admission response is too large')
  const prefix = Buffer.alloc(4)
  prefix.writeUInt32BE(content.length)
  connection.write(Buffer.concat([prefix, content]))
}

/** Carry a workload hold across reconnects until the broker reconciles its durable state. */
export class CloudAdmissionHost {
  private hold: Hold | undefined
  private connected = false

  /**
   * @param identity Release and systemd process identity validated at Host startup.
   * @param tryHold Acquire a local workload hold or return undefined if there is work in progress.
   * @param openStartup Release the initial boot gate after the broker authorizes open work.
   */
  constructor(
    private readonly identity: CloudAdmissionIdentity,
    private readonly tryHold: (signal: AbortSignal) => Promise<Hold['release'] | undefined>,
    private readonly openStartup?: () => Promise<void>,
  ) {}

  /**
   * Register this process over the trusted broker socket and handle commands serially.
   * @param connection Connected or connecting stream to the verified root broker.
   * @param signal Cancellation of this connection attempt. Acquired work stays held for reconciliation.
   * @param onRegistered Called after the broker registration is reconciled locally.
   * @returns When the stream closes or the caller cancels it.
   */
  async run(connection: Duplex, signal: AbortSignal, onRegistered?: () => void): Promise<void> {
    signal.throwIfAborted()
    if (this.connected) throw new Error('Cloud admission is already connected')
    this.connected = true
    const closed = new AbortController()
    const disconnect = (): void => { closed.abort() }
    const abort = (): void => { connection.destroy() }
    connection.once('close', disconnect)
    connection.once('end', disconnect)
    signal.addEventListener('abort', abort, { once: true })
    const connected = AbortSignal.any([signal, closed.signal])
    let ready: 'open' | 'hold' | undefined
    let registered = false
    try {
      send(connection, { version: VERSION, kind: 'host', action: 'register', ...this.identity })
      for await (const message of frames(connection)) {
        if (ready === undefined) {
          const state = await this.register(message, connected)
          connected.throwIfAborted()
          send(connection, { version: VERSION, kind: 'host-ready', ...state, process: this.identity.process })
          ready = state.state
        } else if (!registered) {
          if (message.version !== VERSION || message.state !== 'registered' || Object.keys(message).length !== 2) {
            throw new Error('Cloud admission registration was not confirmed')
          }
          connected.throwIfAborted()
          if (ready === 'open') await this.openStartup?.()
          registered = true
          onRegistered?.()
        } else {
          await this.command(connection, message, connected)
        }
      }
    } catch (error: unknown) {
      if (!signal.aborted) throw error
    } finally {
      signal.removeEventListener('abort', abort)
      connection.off('close', disconnect)
      connection.off('end', disconnect)
      connection.destroy()
      this.connected = false
    }
  }

  private async register(message: Record<string, unknown>, signal: AbortSignal): Promise<{ state: 'open' } | { state: 'hold'; lease: string }> {
    if (message.version === VERSION && message.state === 'open' && Object.keys(message).length === 2) {
      await this.release()
      return { state: 'open' }
    }
    const { lease } = message
    const offer = offerFrom(message.offer)
    if (message.version !== VERSION || message.state !== 'hold' || !identifier(lease) || Object.keys(message).length !== 4
      || offer === undefined || (offer.base !== this.identity.release && offer.release !== this.identity.release)) {
      throw new Error('Invalid Cloud admission registration')
    }
    if (this.hold === undefined) {
      const release = await this.tryHold(signal)
      if (release === undefined) throw new Error('Cloud Host has work in progress')
      this.hold = { lease, offer, release }
    } else if (this.hold.lease !== lease || !sameOffer(this.hold.offer, offer)) {
      throw new Error('Cloud admission registration has a different lease or offer')
    }
    return { state: 'hold', lease }
  }

  private async command(connection: Duplex, message: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    const { action, requestId, lease } = message
    const offer = offerFrom(message.offer)
    if (message.version !== VERSION || message.kind !== 'broker-command' || Object.keys(message).length !== 7
      || !identifier(requestId) || !identifier(lease) || offer === undefined) {
      throw new Error('Invalid Cloud admission command')
    }
    let reply: 'quiesced' | 'opened' | 'busy'
    if (action === 'quiesce' && offer.base === this.identity.release && typeof message.expiresAt === 'number'
      && Number.isSafeInteger(message.expiresAt)) {
      reply = await this.quiesce(lease, offer, message.expiresAt, signal) ? 'quiesced' : 'busy'
    } else if (action === 'open') {
      const held = this.hold
      if (held?.lease !== lease || message.activeRelease !== this.identity.release
        || (offer.base !== this.identity.release && offer.release !== this.identity.release)
        || !sameOffer(held.offer, offer)) {
        throw new Error('Cloud admission release does not match')
      }
      await this.openStartup?.()
      await this.release()
      reply = 'opened'
    } else {
      throw new Error('Invalid Cloud admission command')
    }
    signal.throwIfAborted()
    send(connection, { version: VERSION, kind: 'host-reply', action: reply, requestId, lease, process: this.identity.process })
  }

  private async quiesce(lease: string, offer: Offer, expiresAt: number, signal: AbortSignal): Promise<boolean> {
    if (this.hold !== undefined) {
      return this.hold.lease === lease && sameOffer(this.hold.offer, offer)
    }
    const deadline = Math.min(Date.now() + MAX_RESERVATION_MS, expiresAt * 1000)
    const time = deadline - Date.now()
    if (time <= 0) return false
    const expired = AbortSignal.timeout(time)
    let release: Hold['release'] | undefined
    try {
      release = await this.tryHold(AbortSignal.any([signal, expired]))
    } catch (error: unknown) {
      if (expired.aborted && !signal.aborted) return false
      throw error
    }
    if (release === undefined) return false
    this.hold = { lease, offer, release }
    if (!signal.aborted && (expired.aborted || Date.now() >= deadline)) {
      await this.release()
      return false
    }
    return true
  }

  private async release(): Promise<void> {
    const hold = this.hold
    this.hold = undefined
    await hold?.release()
  }
}

function sameOffer(left: Offer, right: Offer): boolean {
  return left.base === right.base && left.release === right.release && left.sha256 === right.sha256
}
