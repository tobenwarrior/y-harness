/** Native relay for coding-worker operations over the two existing authenticated Host connections. */
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CODING_WORKER_NATIVE_PATH, codingWorkerWire, type CodingWorkerAddress, type CodingWorkerCatalog,
  type CodingWorkerDesk, type CodingWorkerLaunch, type CodingWorkerOperation, type CodingWorkerPair,
  type CodingWorkerReceipt, type CodingWorkerRequestId, type CodingWorkerSettlement,
} from '@yharness/bots/coding-worker-wire'

const POLL_MS = 2_000
const REQUEST_MS = 8_000
const LAUNCH_MS = 90_000

/** Authenticated native transport limited to the coding-worker endpoint. */
export interface CodingWorkerEndpoint {
  readonly identity: object
  readonly invoke: (command: CodingWorkerOperation, signal: AbortSignal) => Promise<unknown>
}

class WorkerHttpError extends Error {
  constructor(readonly status: number) {
    super('The Host rejected the coding-worker request.')
  }
}

/**
 * Bind the existing login token and operator cookie to one native endpoint.
 * @param identity - owner-managed connection identity.
 * @param loginUrl - existing private Host launch URL.
 * @param cookie - authenticated operator cookie for this origin.
 * @param active - verifies this exact connection is still current.
 * @returns a native endpoint, or undefined if its login token is absent.
 */
export function codingWorkerEndpoint(
  identity: object, loginUrl: string, cookie: string, active: () => boolean,
): CodingWorkerEndpoint | undefined {
  const login = new URL(loginUrl)
  const token = login.searchParams.get('token')
  if (token === null) return undefined
  const url = new URL(CODING_WORKER_NATIVE_PATH, login.origin)
  return {
    identity,
    async invoke(command, signal) {
      if (!active()) throw new Error('The worker Host disconnected.')
      const timeout = command.op === 'admit' || command.op === 'launch' ? LAUNCH_MS : REQUEST_MS
      const response = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
        headers: { authorization: 'Bearer ' + token, cookie, 'content-type': 'application/json' },
        body: JSON.stringify(command),
      })
      if (!response.ok) throw new WorkerHttpError(response.status)
      const value: unknown = await response.json()
      if (!active()) throw new Error('The worker Host changed while replying.')
      return value
    },
  }
}

interface HostConnection {
  readonly catalog: CodingWorkerCatalog
  readonly endpoint: CodingWorkerEndpoint
}

interface Pair {
  readonly id: CodingWorkerPair['id']
  readonly key: string
  readonly mac: HostConnection
  readonly cloud: HostConnection
  readonly lifetime: AbortController
  readonly flights: Map<CodingWorkerRequestId, { source: CodingWorkerEndpoint; stop: AbortController }>
}

/** Relays only source-admitted worker requests and returns target acknowledgements to their source. */
export class DesktopCodingWorkers {
  private readonly lifetime = new AbortController()
  private pair: Pair | undefined
  private flight: Promise<void> | undefined
  private readonly timer: ReturnType<typeof setInterval>

  /**
   * @param endpoint - resolves the current native endpoint for each host.
   */
  constructor(private readonly endpoint: (role: 'mac' | 'cloud') => CodingWorkerEndpoint | undefined) {
    this.timer = setInterval(() => { this.refreshPair() }, POLL_MS)
    this.timer.unref()
  }

  /** Stop relaying work and invalidate the native side of the pair. */
  dispose(): void {
    clearInterval(this.timer)
    this.lifetime.abort()
    this.replacePair(undefined)
  }

  /** Fence the current relay as soon as its native connection changes. */
  connectionChanged(): void {
    const pair = this.pair
    if (pair !== undefined && !this.isCurrent(pair)) this.replacePair(undefined)
  }

  private isCurrent(pair: Pair): boolean {
    return this.pair === pair && !this.lifetime.signal.aborted
      && pair.mac.endpoint.identity === this.endpoint('mac')?.identity
      && pair.cloud.endpoint.identity === this.endpoint('cloud')?.identity
  }

  private replacePair(pair: Pair | undefined): void {
    const previous = this.pair
    previous?.lifetime.abort()
    this.pair = pair
    if (previous === undefined) return
    for (const { endpoint } of [previous.mac, previous.cloud]) {
      void endpoint.invoke({ op: 'disconnect', pair: previous.id }, AbortSignal.timeout(REQUEST_MS)).catch(() => {
        // A disconnected endpoint expires its own lease.
      })
    }
  }

  /**
   * List both hosts independently so a disconnected host is visible alongside local workers.
   * @returns each reachable Host's projects, models, and persisted worker Sessions.
   */
  async inventory(): Promise<CodingWorkerDesk> {
    const inventory = async (role: 'mac' | 'cloud') => {
      const endpoint = this.endpoint(role)
      if (endpoint === undefined) return null
      try {
        const result = codingWorkerWire.inventory.parse(await endpoint.invoke({ op: 'inventory' }, this.lifetime.signal))
        return result.host.role === role ? result : null
      } catch (_error) {
        return null
      }
    }
    const [mac, cloud] = await Promise.all([inventory('mac'), inventory('cloud')])
    return { mac, cloud }
  }

  /**
   * Submit the owner's exact selection through its connected Host.
   * @param value - untrusted desktop UI call.
   * @returns a target receipt after task submission.
   */
  async launch(value: unknown): Promise<CodingWorkerReceipt> {
    const launch: CodingWorkerLaunch = codingWorkerWire.launch.parse(value)
    const endpoint = this.endpoint(launch.spec.host.role)
    if (endpoint === undefined) throw new Error('The selected worker Host disconnected.')
    try {
      return codingWorkerWire.receipt.parse(await endpoint.invoke({ op: 'launch', launch }, this.lifetime.signal))
    } catch (error) {
      if (error instanceof WorkerHttpError) throw new Error('The selected Host rejected the worker launch.')
      throw new Error('The selected Host did not acknowledge launch. Check Agents before starting another worker.')
    }
  }

  /**
   * Verify an address on its intended, currently connected Host.
   * @param value - untrusted desktop UI navigation call or parsed result link.
   * @returns the address if the Host confirms it belongs to a worker.
   */
  async validateAddress(value: unknown): Promise<CodingWorkerAddress> {
    const address = codingWorkerWire.address.parse(value)
    const endpoint = this.endpoint(address.host.role)
    if (endpoint === undefined) throw new Error('The worker Host disconnected.')
    const result = await endpoint.invoke({ op: 'open', address }, this.lifetime.signal)
    if (typeof result !== 'object' || result === null || !('allowed' in result) || result.allowed !== true
      || endpoint.identity !== this.endpoint(address.host.role)?.identity) throw new Error('The worker is unavailable.')
    return address
  }

  private refreshPair(): void {
    this.connectionChanged()
    if (this.flight !== undefined || this.lifetime.signal.aborted) return
    const mac = this.endpoint('mac')
    const cloud = this.endpoint('cloud')
    if (mac === undefined || cloud === undefined) {
      this.replacePair(undefined)
      return
    }
    const task = this.sync(mac, cloud)
    this.flight = task
    void task.finally(() => { this.flight = undefined })
  }

  private async sync(mac: CodingWorkerEndpoint, cloud: CodingWorkerEndpoint): Promise<void> {
    try {
      const signal = this.lifetime.signal
      const [macCatalog, cloudCatalog] = await Promise.all([
        mac.invoke({ op: 'catalog' }, signal).then(value => codingWorkerWire.catalog.parse(value)),
        cloud.invoke({ op: 'catalog' }, signal).then(value => codingWorkerWire.catalog.parse(value)),
      ])
      if (signal.aborted || macCatalog.host.role !== 'mac' || cloudCatalog.host.role !== 'cloud'
        || mac.identity !== this.endpoint('mac')?.identity || cloud.identity !== this.endpoint('cloud')?.identity) {
        this.replacePair(undefined)
        return
      }
      let pair = this.pair
      if (pair?.mac.endpoint.identity !== mac.identity || pair.cloud.endpoint.identity !== cloud.identity
        || pair.mac.catalog.host.id !== macCatalog.host.id || pair.cloud.catalog.host.id !== cloudCatalog.host.id) {
        pair = {
          id: codingWorkerWire.pairId.parse(randomUUID()), key: randomBytes(32).toString('hex'),
          lifetime: new AbortController(), flights: new Map(),
          mac: { endpoint: mac, catalog: macCatalog }, cloud: { endpoint: cloud, catalog: cloudCatalog },
        }
        this.replacePair(pair)
      }
      const current = pair
      const pairSignal = AbortSignal.any([signal, current.lifetime.signal])
      const [macQueue, cloudQueue] = await Promise.all([
        mac.invoke({ op: 'sync', pair: { id: current.id, key: current.key, host: macCatalog.host, peer: cloudCatalog } }, pairSignal),
        cloud.invoke({ op: 'sync', pair: { id: current.id, key: current.key, host: cloudCatalog.host, peer: macCatalog } }, pairSignal),
      ])
      if (!this.isCurrent(current)) {
        this.connectionChanged()
        return
      }
      this.relay(current, current.mac, current.cloud, codingWorkerWire.queue.parse(macQueue).pending)
      this.relay(current, current.cloud, current.mac, codingWorkerWire.queue.parse(cloudQueue).pending)
    } catch (_error) {
      this.replacePair(undefined)
    }
  }

  private relay(pair: Pair, source: HostConnection, target: HostConnection, pending: readonly CodingWorkerRequestId[]): void {
    const pendingSet = new Set(pending)
    for (const [id, flight] of pair.flights) {
      if (flight.source.identity === source.endpoint.identity && !pendingSet.has(id)) flight.stop.abort()
    }
    for (const id of pending) {
      if (pair.flights.has(id)) continue
      const stop = new AbortController()
      pair.flights.set(id, { source: source.endpoint, stop })
      const signal = AbortSignal.any([this.lifetime.signal, pair.lifetime.signal, stop.signal])
      void this.forward(pair, source, target, id, signal).finally(() => { pair.flights.delete(id) })
    }
  }

  private async forward(
    pair: Pair, source: HostConnection, target: HostConnection, id: CodingWorkerRequestId, signal: AbortSignal,
  ): Promise<void> {
    let receipt: CodingWorkerReceipt | undefined
    let settlement: CodingWorkerSettlement
    try {
      const challenge = codingWorkerWire.challenge.parse(await target.endpoint.invoke({ op: 'prepare', id, pair: pair.id }, signal))
      const taken = await source.endpoint.invoke({ op: 'authorize', id, pair: pair.id, challenge }, signal)
      if (taken === null) return
      const launch = codingWorkerWire.approved.parse(taken)
      if (launch.id !== id || launch.pair !== pair.id || launch.source.host.id !== source.catalog.host.id
        || launch.spec.host.id !== target.catalog.host.id) return
      const admit = () => {
        signal.throwIfAborted()
        if (!this.isCurrent(pair)) throw new Error('The worker pairing changed.')
        return target.endpoint.invoke({ op: 'admit', launch }, signal)
      }
      const accepted = await admit().catch((error: unknown) => {
        if (error instanceof WorkerHttpError || signal.aborted) throw error
        // The target retains this id and payload even when the first reply is lost.
        return admit()
      })
      receipt = codingWorkerWire.receipt.parse(accepted)
      if (receipt.host.id !== target.catalog.host.id || receipt.host.role !== target.catalog.host.role) throw new Error('Unexpected worker Host.')
      const acknowledgement = await source.endpoint.invoke({ op: 'ack', id, pair: pair.id, receipt }, signal)
      if (typeof acknowledgement !== 'object' || acknowledgement === null
        || !('accepted' in acknowledgement) || acknowledgement.accepted !== true) return
      for (;;) {
        const { result } = codingWorkerWire.readResult.parse(await target.endpoint.invoke({
          op: 'result', id, host: target.catalog.host,
        }, signal))
        if (result !== null) {
          if (result.sessionId !== receipt.sessionId || result.host.id !== receipt.host.id || result.host.role !== receipt.host.role) {
            throw new Error('Unexpected worker result.')
          }
          settlement = { state: 'finished', result }
          break
        }
        await delay(POLL_MS, undefined, { signal })
      }
    } catch (error) {
      settlement = receipt === undefined && error instanceof WorkerHttpError && error.status === 409
        ? { state: 'failed' } : { state: 'unconfirmed', ...(receipt === undefined ? {} : { receipt }) }
    }
    try {
      await source.endpoint.invoke({ op: 'settle', id, pair: pair.id, settlement }, this.lifetime.signal)
    } catch (_error) {
      // The source lease reports an unconfirmed outcome if the source cannot receive settlement.
    }
  }
}

/**
 * Parse a worker handoff link only on the trusted current origin.
 * @param origin - current owner document origin.
 * @param url - attempted top-frame navigation.
 * @returns a candidate address for native validation.
 */
export function workerLinkAddress(origin: string, url: string): CodingWorkerAddress | undefined {
  const destination = new URL(url)
  if (`${destination.protocol}//${destination.host}` !== origin || destination.search !== '' || destination.hash !== '') return undefined
  const match = /^\/__yharness\/coding-worker\/(mac|cloud)\/([^/]+)\/([^/]+)$/u.exec(destination.pathname)
  if (match === null) return undefined
  const parsed = codingWorkerWire.address.safeParse({ host: { role: match[1], id: match[2] }, sessionId: match[3] })
  return parsed.success ? parsed.data : undefined
}
