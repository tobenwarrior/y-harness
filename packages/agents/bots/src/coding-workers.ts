/** Host-local worker inventory, admission, and paired Bot dispatch. */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { brandString } from '@yharness/brand'
import type { Context } from '@yharness/cordis'
import type { ConnectionFetchRoute } from '@yharness/client-connection'
import type { SessionCreateRequest } from '@yharness/api-session-controller'
import { runWorkerTask } from './worker-tools.ts'
import {
  CODING_WORKER_CHAT_PATH, CODING_WORKER_NATIVE_PATH, codingWorkerWire,
  type CodingWorkerApproval, type CodingWorkerCatalog, type CodingWorkerDelegation, type CodingWorkerHostId, type CodingWorkerInventory,
  type CodingWorkerLaunch, type CodingWorkerOperation, type CodingWorkerOutcome, type CodingWorkerPair,
  type CodingWorkerReceipt, type CodingWorkerRequestId, type CodingWorkerSettlement, type CodingWorkerSource,
} from './coding-worker-wire.ts'

const PAIR_LEASE_MS = 15_000
const CHALLENGE_MS = 10_000
const CATALOG_MS = 10_000
const MAX_PENDING = 32
const MAX_REQUESTS = 8192
const MAX_BYTES = 256 * 1024

interface PairLease {
  pair: CodingWorkerPair
  readonly lifetime: AbortController
  timer: ReturnType<typeof setTimeout>
}

interface InboundWorker {
  readonly launch: CodingWorkerLaunch | CodingWorkerApproval
  readonly receipt: Promise<CodingWorkerReceipt>
  result: CodingWorkerOutcome | null
}

interface PairedRequest {
  readonly launch: CodingWorkerDelegation
  readonly signal: AbortSignal
  readonly stillOwner: () => Promise<boolean>
  readonly resolve: (outcome: CodingWorkerSettlement) => void
  taken: boolean
  receipt?: CodingWorkerReceipt
}

interface ProjectIdentity {
  readonly id: CodingWorkerCatalog['projects'][number]['id']
  readonly path: string
  readonly name: string
}

function sameHost(left: CodingWorkerHostId, right: CodingWorkerHostId): boolean {
  return left.id === right.id && left.role === right.role
}

function approvalSignature(launch: Omit<CodingWorkerApproval, 'approval'>, key: string): string {
  return createHmac('sha256', key).update(JSON.stringify(launch)).digest('hex')
}

function response(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
}

async function readBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader()
  if (reader === undefined) throw new Error('Missing request body')
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_BYTES) {
      await reader.cancel()
      throw new Error('Worker request exceeds size limit')
    }
    chunks.push(value)
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
}

function nativeAuthorized(request: Request, token: string): boolean {
  const header = request.headers.get('authorization')
  if (header === null || !header.startsWith('Bearer ') || request.headers.has('origin')
    || request.headers.has('sec-fetch-site')) return false
  const supplied = Buffer.from(header.slice(7))
  const expected = Buffer.from(token)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

async function projectView(project: ProjectIdentity): Promise<CodingWorkerCatalog['projects'][number] | null> {
  try {
    if (await realpath(project.path) !== project.path) return null
    const info = await stat(project.path, { bigint: true })
    if (!info.isDirectory()) return null
    const revision = createHash('sha256').update(JSON.stringify([
      project.id, project.path, project.name, String(info.dev), String(info.ino),
    ])).digest('hex')
    return { id: project.id, name: project.name, revision }
  } catch (_error) {
    // A removed or inaccessible project cannot accept work.
    return null
  }
}

/** Owns one Host generation's worker receipts and the current native pair lease. */
export class CodingWorkers {
  private readonly host: CodingWorkerHostId
  private readonly lifetime = new AbortController()
  private pair: PairLease | undefined
  private readonly retiredPairs = new Set<CodingWorkerPair['id']>()
  private readonly inbound = new Map<CodingWorkerRequestId, InboundWorker>()
  private readonly challenges = new Map<CodingWorkerRequestId, CodingWorkerApproval['challenge']>()
  private readonly outgoing = new Map<CodingWorkerRequestId, PairedRequest>()
  private readonly botRequests = new Map<string, { args: string; result: Promise<CodingWorkerSettlement> }>()
  private readonly chatResults = new Map<string, CodingWorkerSettlement>()
  private catalogCache: { readonly expires: number; readonly value: Promise<CodingWorkerCatalog> } | undefined

  /**
   * @param ctx - Host that owns all project, Session, and model resolution.
   * @param role - fixed role of this Host in the native pairing.
   */
  constructor(private readonly ctx: Context, role: CodingWorkerHostId['role']) {
    this.host = { role, id: codingWorkerWire.id.parse(randomUUID()) }
  }

  /** Revoke pending pair requests and stop Host-owned observation. */
  dispose(): void {
    this.revokePair()
    this.lifetime.abort()
  }

  private revokePair(): void {
    const lease = this.pair
    this.pair = undefined
    if (lease === undefined) return
    this.challenges.clear()
    this.retiredPairs.add(lease.pair.id)
    clearTimeout(lease.timer)
    lease.lifetime.abort()
  }

  private paired(id: CodingWorkerPair['id']): PairLease {
    const lease = this.pair
    if (lease === undefined || lease.pair.id !== id) throw new Error('The paired Host disconnected.')
    return lease
  }

  private sync(pair: CodingWorkerPair): { pending: CodingWorkerRequestId[] } {
    if (!sameHost(pair.host, this.host) || pair.peer.host.role === this.host.role) {
      throw new Error('The pairing does not identify this Host and its counterpart.')
    }
    if (this.retiredPairs.has(pair.id)) throw new Error('The pairing has been revoked.')
    if (this.pair?.pair.id === pair.id && (this.pair.pair.key !== pair.key || !sameHost(this.pair.pair.peer.host, pair.peer.host))) {
      throw new Error('Pair identity already in use.')
    }
    if (this.pair !== undefined && (this.pair.pair.id !== pair.id || !sameHost(this.pair.pair.peer.host, pair.peer.host))) {
      this.revokePair()
    }
    const current = this.pair
    clearTimeout(current?.timer)
    const timer = setTimeout(() => { this.revokePair() }, PAIR_LEASE_MS)
    timer.unref()
    this.pair = { pair, lifetime: current?.lifetime ?? new AbortController(), timer }
    return { pending: [...this.outgoing.keys()] }
  }

  private project(id: CodingWorkerCatalog['projects'][number]['id']): ProjectIdentity | undefined {
    const workspace = this.ctx.sessionController.worktreeProjects().find(candidate => String(candidate.id) === id)
    return workspace === undefined ? undefined : { ...workspace, id }
  }

  private async buildCatalog(): Promise<CodingWorkerCatalog> {
    const { sessionController } = this.ctx
    const signal = this.lifetime.signal
    const models = await sessionController.modelCatalog()
    const projects: CodingWorkerCatalog['projects'] = []
    for (const workspace of sessionController.worktreeProjects()) {
      signal.throwIfAborted()
      const id = codingWorkerWire.workspaceId.safeParse(workspace.id)
      if (!id.success || !await sessionController.canCreateWorktree(workspace.id, signal)) continue
      const project = await projectView({ id: id.data, path: workspace.path, name: workspace.name })
      if (project !== null) projects.push(project)
    }
    const catalog = models
    return {
      host: this.host,
      projects,
      models: catalog.groups.flatMap(group => group.models.map(entry => ({
        provider: group.id, model: entry.id, name: entry.name, runtime: group.name,
      }))),
      defaultModel: { provider: catalog.default.provider, model: catalog.default.model },
    }
  }

  private catalog(): Promise<CodingWorkerCatalog> {
    if (this.catalogCache !== undefined && Date.now() < this.catalogCache.expires) return this.catalogCache.value
    const value = this.buildCatalog()
    this.catalogCache = { expires: Date.now() + CATALOG_MS, value }
    return value
  }

  private async inventory(signal: AbortSignal): Promise<CodingWorkerInventory> {
    const [catalog, sessions] = await Promise.all([
      this.catalog(), this.ctx.sessionController.list({}, signal),
    ])
    const results = new Map([...this.inbound.values()].flatMap(entry => entry.result === null
      ? [] : [[entry.result.sessionId, entry.result.status] as const]))
    return {
      ...catalog,
      workers: sessions.items.flatMap((session) => {
        const checkout = session.worktree
        const address = { host: this.host, sessionId: session.sessionId }
        if (checkout?.workerLabel === undefined || !codingWorkerWire.address.safeParse(address).success) return []
        const model = session.projections?.values.modelSelection
        const selection = model?.lastUsed ?? model?.next
        return [{
          host: this.host, sessionId: session.sessionId,
          branch: checkout.branch, worktree: basename(checkout.path), label: checkout.workerLabel,
          project: catalog.projects.find(item => item.id === String(checkout.workspaceId))?.name ?? basename(checkout.repositoryRoot),
          model: selection == null ? null : { provider: selection.provider, model: selection.model },
          status: session.running ? 'running' : results.has(session.sessionId) && results.get(session.sessionId) !== 'completed'
            ? 'failed' : session.blank ? 'starting' : 'idle',
        }]
      }),
    }
  }

  private prepare(id: CodingWorkerRequestId): CodingWorkerApproval['challenge'] {
    const now = Date.now()
    for (const [key, challenge] of this.challenges) {
      if (challenge.expires <= now) this.challenges.delete(key)
    }
    const existing = this.challenges.get(id)
    if (existing !== undefined) return existing
    if (this.challenges.size >= MAX_PENDING) throw new Error('The destination worker queue is full.')
    const challenge = codingWorkerWire.challenge.parse({ nonce: randomUUID(), expires: now + CHALLENGE_MS })
    this.challenges.set(id, challenge)
    return challenge
  }

  private start(launch: CodingWorkerLaunch | CodingWorkerApproval, request: AbortSignal): Promise<CodingWorkerReceipt> {
    if (!sameHost(launch.spec.host, this.host)) throw new Error('The worker target Host changed.')
    let admission = AbortSignal.any([this.lifetime.signal, request])
    if ('source' in launch) {
      const lease = this.paired(launch.pair)
      if (!sameHost(lease.pair.peer.host, launch.source.host)) throw new Error('The worker source Host changed.')
      const { approval, ...delegation } = launch
      const expected = approvalSignature(delegation, lease.pair.key)
      if (!timingSafeEqual(Buffer.from(approval, 'hex'), Buffer.from(expected, 'hex'))) {
        throw new Error('Approval does not match this coding-worker launch.')
      }
      admission = AbortSignal.any([admission, lease.lifetime.signal])
    }
    const previous = this.inbound.get(launch.id)
    if (previous !== undefined) {
      if (JSON.stringify(previous.launch) !== JSON.stringify(launch)) throw new Error('Worker request identity already used.')
      return previous.receipt
    }
    const confirm = (): void => {
      if ('source' in launch) {
        request.throwIfAborted()
        const challenge = this.challenges.get(launch.id)
        if (challenge?.nonce !== launch.challenge.nonce || challenge.expires !== launch.challenge.expires
          || challenge.expires <= Date.now()) throw new Error('The worker admission challenge expired or changed.')
        this.challenges.delete(launch.id)
      }
    }
    if (this.inbound.size >= MAX_REQUESTS) throw new Error('The Host worker receipt limit was reached.')
    let admitted = false
    const receipt = this.create(launch, admission, this.lifetime.signal, confirm, () => { admitted = true })
    const entry: InboundWorker = { launch, receipt, result: null }
    this.inbound.set(launch.id, entry)
    void receipt.catch(() => {
      if (this.inbound.get(launch.id) === entry && !admitted) this.inbound.delete(launch.id)
    })
    return entry.receipt
  }

  private async create(
    launch: CodingWorkerLaunch, signal: AbortSignal, hostSignal: AbortSignal,
    confirm: () => void, markAdmitted: () => void,
  ): Promise<CodingWorkerReceipt> {
    const { spec } = launch
    const id = brandString<NonNullable<SessionCreateRequest['workspaceId']>>(spec.project.id)
    const admit = async (): Promise<void> => {
      const project = this.project(spec.project.id)
      if (project === undefined) throw new Error('The registered worker project is unavailable.')
      const revision = await projectView(project)
      const current = this.project(spec.project.id)
      if (revision?.revision !== spec.project.revision || revision.name !== spec.project.name
        || current?.path !== project.path || current.name !== project.name) {
        throw new Error('The registered worker project changed.')
      }
      signal.throwIfAborted()
    }
    await admit()
    // The admission callback is the final transient check; publication uses the Host lifetime after it passes.
    const created = await this.ctx.sessionController.createCodingWorker(
      id, spec.label, spec.model, hostSignal, async () => {
        await admit()
        confirm()
        markAdmitted()
      },
    )
    const worker = this.ctx.agents.get(created.sessionId)
    if (worker === undefined || created.worktree === undefined) throw new Error('The worker Agent is unavailable.')
    const receipt = { host: this.host, sessionId: created.sessionId, label: spec.label, branch: created.worktree.branch }
    if (signal.aborted) {
      this.recordResult(launch.id, {
        ...receipt, status: 'canceled', summary: 'Worker creation was canceled before its first turn.',
      })
      return receipt
    }
    void runWorkerTask(this.ctx, worker, spec.task, hostSignal).then(
      (result) => { this.recordResult(launch.id, { ...receipt, ...result }) },
      () => { this.recordResult(launch.id, { ...receipt, status: 'error', summary: 'The worker could not submit the task.' }) },
    )
    return receipt
  }

  private recordResult(id: CodingWorkerRequestId, result: CodingWorkerOutcome): void {
    const worker = this.inbound.get(id)
    if (worker !== undefined) worker.result = result
  }

  /**
   * Obtain an exact approval and queue the immutable request for native admission.
   * @param source - exact private Bot and chat verified by the Bot service.
   * @param args - model-proposed target, model, label, and task.
   * @param approve - asks the existing owner approval surface about this immutable request.
   * @param stillOwner - revalidates the initiating chat after the owner answers.
   * @param signal - source Bot tool lifetime.
   * @param callKey - source turn and tool call identity for retry deduplication.
   * @returns the target's acknowledged first-turn result, or an explicit uncertain outcome.
   */
  delegate(
    source: Omit<CodingWorkerSource, 'host'>, args: Readonly<Record<string, unknown>>,
    approve: (reason: string, signal: AbortSignal) => Promise<boolean>,
    stillOwner: () => Promise<boolean>, signal: AbortSignal, callKey: string,
  ): Promise<CodingWorkerSettlement> {
    const key = JSON.stringify([source.sessionId, callKey])
    const input = JSON.stringify([source.botId, args])
    const previous = this.botRequests.get(key)
    if (previous !== undefined) {
      if (previous.args !== input) return Promise.reject(new Error('The Bot worker call identity already has a different request.'))
      return previous.result
    }
    if (this.botRequests.size >= MAX_REQUESTS) return Promise.reject(new Error('The Bot worker receipt limit was reached.'))
    const result = this.dispatchFromBot(source, args, approve, stillOwner, signal)
    this.botRequests.set(key, { args: input, result })
    return result
  }

  private async dispatchFromBot(
    source: Omit<CodingWorkerSource, 'host'>, args: Readonly<Record<string, unknown>>,
    approve: (reason: string, signal: AbortSignal) => Promise<boolean>,
    stillOwner: () => Promise<boolean>, signal: AbortSignal,
  ): Promise<CodingWorkerSettlement> {
    const lease = this.pair
    if (lease === undefined) throw new Error('The other paired Host is disconnected.')
    const { peer } = lease.pair
    const projects = peer.projects.filter(item => item.name === args.targetWorkspace || item.id === args.targetWorkspace)
    const project = projects.length === 1 ? projects[0] : undefined
    if (project === undefined) {
      throw new Error('Use one registered project on the other Host: ' + JSON.stringify(peer.projects.map(({ id, name }) => ({ id, name }))))
    }
    const requested = args.provider === undefined && args.model === undefined
      ? peer.defaultModel : { provider: args.provider, model: args.model }
    const model = peer.models.find(item => item.provider === requested?.provider && item.model === requested?.model)
    if (model === undefined) {
      throw new Error('Select an available model on the other Host: ' + JSON.stringify(peer.models))
    }
    const launch = codingWorkerWire.delegated.parse({
      id: randomUUID(), pair: lease.pair.id, source: { ...source, host: this.host },
      spec: { host: peer.host, project, model: { provider: model.provider, model: model.model }, label: args.label, task: args.task },
    })
    const hostLabel = (host: CodingWorkerHostId): string => host.role === 'mac' ? 'This Mac' : 'Cloud'
    const reason = [
      'Launch a coding worker on the other paired Host?',
      'Source Host: ' + hostLabel(launch.source.host) + ' (' + launch.source.host.id + ')',
      'Bot: ' + JSON.stringify(launch.source.botId),
      'Source chat: ' + JSON.stringify(launch.source.sessionId),
      'Target Host: ' + hostLabel(launch.spec.host) + ' (' + launch.spec.host.id + ')',
      'Registered project: ' + JSON.stringify(project.name) + ' (' + project.id + ')',
      'Model: ' + JSON.stringify(model.provider) + ' / ' + JSON.stringify(model.model),
      'Worker: ' + JSON.stringify(launch.spec.label),
      'Task:', launch.spec.task,
    ].join('\n')
    const live = AbortSignal.any([signal, lease.lifetime.signal])
    if (!await approve(reason, live)) throw new Error('The paired worker launch was not approved.')
    if (!await stillOwner()) throw new Error('The originating owner Bot chat changed.')
    live.throwIfAborted()
    if (this.outgoing.size >= MAX_PENDING) throw new Error('The paired worker queue is full.')
    const done = Promise.withResolvers<CodingWorkerSettlement>()
    const pending: PairedRequest = {
      launch, stillOwner, signal: live, resolve: done.resolve, taken: false,
    }
    this.outgoing.set(launch.id, pending)
    const abort = (): void => {
      done.resolve(pending.taken
        ? { state: 'unconfirmed', ...(pending.receipt === undefined ? {} : { receipt: pending.receipt }) }
        : { state: 'failed' })
    }
    live.addEventListener('abort', abort, { once: true })
    try {
      const settled = await done.promise
      this.chatResults.set(source.sessionId, settled)
      return settled
    } finally {
      live.removeEventListener('abort', abort)
      this.outgoing.delete(launch.id)
    }
  }

  private async dispatch(command: CodingWorkerOperation, signal: AbortSignal): Promise<unknown> {
    this.lifetime.signal.throwIfAborted()
    switch (command.op) {
      case 'catalog': return this.catalog()
      case 'inventory': return this.inventory(signal)
      case 'sync': return this.sync(command.pair)
      case 'disconnect': {
        if (this.pair?.pair.id === command.pair) this.revokePair()
        else this.retiredPairs.add(command.pair)
        return { disconnected: true }
      }
      case 'prepare': {
        this.paired(command.pair)
        return this.prepare(command.id)
      }
      case 'authorize': {
        const lease = this.paired(command.pair)
        const pending = this.outgoing.get(command.id)
        if (pending === undefined || pending.launch.pair !== command.pair || pending.signal.aborted) return null
        if (!await pending.stillOwner()) {
          pending.resolve({ state: 'failed' })
          return null
        }
        if (pending.signal.aborted || signal.aborted) return null
        const launch = { ...pending.launch, challenge: command.challenge }
        pending.taken = true
        return { ...launch, approval: approvalSignature(launch, lease.pair.key) }
      }
      case 'launch': return this.start(command.launch, signal)
      case 'admit': return this.start(command.launch, signal)
      case 'ack': {
        this.paired(command.pair)
        const pending = this.outgoing.get(command.id)
        if (pending?.taken !== true || pending.launch.pair !== command.pair || pending.signal.aborted
          || !sameHost(command.receipt.host, pending.launch.spec.host)
          || command.receipt.label !== pending.launch.spec.label
          || (pending.receipt !== undefined && JSON.stringify(pending.receipt) !== JSON.stringify(command.receipt))) {
          return { accepted: false }
        }
        pending.receipt = command.receipt
        return { accepted: true }
      }
      case 'result': {
        if (!sameHost(command.host, this.host)) throw new Error('The worker Host changed.')
        const entry = this.inbound.get(command.id)
        if (entry === undefined) throw new Error('The worker request is no longer known.')
        return { result: entry.result }
      }
      case 'settle': {
        this.paired(command.pair)
        const pending = this.outgoing.get(command.id)
        const result = command.settlement.state === 'finished' ? command.settlement.result
          : command.settlement.state === 'unconfirmed' ? command.settlement.receipt : undefined
        if (pending?.taken !== true || pending.launch.pair !== command.pair || pending.signal.aborted
          || (result !== undefined && (!sameHost(result.host, pending.launch.spec.host)
            || pending.receipt?.sessionId !== result.sessionId || pending.receipt.branch !== result.branch
            || pending.receipt.label !== result.label))) return { accepted: false }
        pending.resolve(command.settlement)
        return { accepted: true }
      }
      case 'open': {
        if (!sameHost(command.address.host, this.host)) return { allowed: false }
        const inventory = await this.inventory(signal)
        return { allowed: inventory.workers.some(worker => worker.sessionId === command.address.sessionId) }
      }
    }
  }

  /**
   * Create authenticated owner routes for native admission and per-chat result delivery.
   * @param token - existing process launch token, retained only by the two native endpoints.
   * @param isOwnerChat - verifies that a result belongs to an active private Bot.
   * @returns the exact Fetch routes, behind the operator-cookie gate.
   */
  routes(token: string, isOwnerChat: (id: string) => Promise<boolean>): readonly ConnectionFetchRoute[] {
    return [{
      path: CODING_WORKER_NATIVE_PATH, methods: ['POST'], requestBody: 'streaming',
      fetch: async (request) => {
        if (!nativeAuthorized(request, token)) return response({ error: 'native-pair-required' }, 403)
        try {
          const parsed = codingWorkerWire.operation.safeParse(await readBody(request))
          if (!parsed.success) return response({ error: 'invalid-worker-request' }, 400)
          return response(await this.dispatch(parsed.data, request.signal))
        } catch (_error) {
          // The authenticated wire reports classifications without environment details.
          return response({ error: 'worker-request-rejected' }, 409)
        }
      },
    }, {
      path: CODING_WORKER_CHAT_PATH, methods: ['POST'], requestBody: 'streaming',
      fetch: async (request) => {
        if (request.headers.get('content-type') !== 'application/json') return response(null, 415)
        try {
          const body: unknown = await readBody(request)
          if (typeof body !== 'object' || body === null || !('sessionId' in body)
            || typeof body.sessionId !== 'string' || !await isOwnerChat(body.sessionId)) return response(null, 404)
          return response(this.chatResults.get(body.sessionId) ?? null)
        } catch (_error) {
          return response(null, 400)
        }
      },
    }]
  }
}
