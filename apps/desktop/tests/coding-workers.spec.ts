/** Paired worker admission over native HTTP, with a real Session and Git worktree on each fixture Host. */
import { randomUUID } from 'node:crypto'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { Context } from '@yharness/cordis'
import AgentRegistry from '@yharness/agent'
import AgentLoop from '@yharness/agent-loop'
import { brandString } from '@yharness/brand'
import LlmRuntime, { ToolCallId } from '@yharness/llm'
import SessionStore, { SessionId } from '@yharness/session'
import SessionProjectionRegistry from '@yharness/session-projection'
import LocalSubprocessRuntime from '@yharness/subprocess-local'
import SystemPrompt from '@yharness/system-prompt'
import ToolRuntime from '@yharness/tools'
import ApprovalService, { type ApprovalOutcome } from '@yharness/user-approval'
import type { WorkspaceId } from '@yharness/workspace'
import { afterEach, expect, it, vi } from 'vitest'
import { CodingWorkers } from '../../../packages/agents/bots/src/coding-workers.ts'
import {
  CODING_WORKER_CHAT_PATH, CODING_WORKER_NATIVE_PATH, codingWorkerLink, codingWorkerWire,
  type CodingWorkerLaunch, type CodingWorkerOperation, type CodingWorkerSettlement,
} from '../../../packages/agents/bots/src/coding-worker-wire.ts'
import { createSessionTestController } from '../../../packages/api/session-controller/tests/test-remote.ts'
import { BrowserAuth } from '../../../packages/client/connection/src/browser-auth.ts'
import { bridge } from '../../../packages/client/connection/src/http-bridge.ts'
import { HostConnectionService } from '../../../packages/client/connection/src/rpc-host.ts'
import { provideBrowserCredentials } from '../../../packages/client/connection/tests/browser-credentials.ts'
import { MockAdapter, textResponse } from '../../../packages/core/agent-loop/tests/mock-adapter.ts'
import { createWorkspaceWorktreeManager } from '../../../packages/deliverables/workspace-changes/src/worktree-manager.ts'
import { git, scratchDir } from '../../../packages/deliverables/workspace-changes/tests/support.ts'
import { DesktopCodingWorkers, codingWorkerEndpoint, workerLinkAddress, type CodingWorkerEndpoint } from '../src/coding-workers.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function createHost(role: 'mac' | 'cloud') {
  const root = await realpath(await scratchDir('yh-paired-workers-', cleanups))
  const projects = await Promise.all(['one', 'two'].map(async (suffix) => {
    const title = role + '-' + suffix
    const path = join(root, title)
    await mkdir(path)
    git(path, 'init', '-q', '-b', 'main')
    await writeFile(join(path, 'identity.txt'), title)
    git(path, 'add', 'identity.txt')
    git(path, 'commit', '-qm', 'Fixture')
    return { id: brandString<WorkspaceId>(randomUUID()), title, path }
  }))
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  const model = { provider: 'fixture-' + role, model: 'fixture-model' }
  const adapter = new MockAdapter(Array.from({ length: 4 }, () => textResponse(role + ' worker result')))
  vi.spyOn(adapter, 'providerInfo').mockReturnValue({ id: model.provider, name: role + ' fixture' })
  vi.spyOn(adapter, 'listModels').mockResolvedValue([{ provider: model.provider, id: model.model, name: model.model }])
  ctx.llm.registerAdapter([model.provider], adapter)
  ctx.provide('workspaceRegistry', {
    archivedSessionIds: [],
    list: () => projects,
    get: (id: WorkspaceId) => projects.find(project => project.id === id),
  } as never)
  const manager = createWorkspaceWorktreeManager(ctx, join(root, 'worktrees'), h => h.subprocess.resolveExecutable('git'))
  const createWorktree = vi.spyOn(manager, 'create')
  ctx.provide('workspaceChanges', { createWorktreeManager: () => manager } as never)
  const sessions = createSessionTestController(ctx, { cwd: root, defaultModelSelection: () => model })
  const createCodingWorker = sessions.createCodingWorker.bind(sessions)
  const createSession = vi.spyOn(sessions, 'createCodingWorker').mockImplementation(createCodingWorker)
  const worker = new CodingWorkers(ctx, role)
  const errors: unknown[] = []
  ctx.on('agent/error', ({ error }) => { errors.push(error) })
  const chat = SessionId(role + '-private-chat')
  const otherChat = SessionId(role + '-other-owner-chat')
  const botId = role + '-private-bot'
  const { agent } = await ctx.agents.create({ sessionId: chat, agentOptions: model, meta: { cwd: root } })
  agent.session.append('turn/start', { turn: 1 })
  provideBrowserCredentials(ctx)
  const auth = await BrowserAuth.create(ctx, ctx.credentials, 1)
  const connection = new HostConnectionService(ctx, [], auth)
  const token = new URL(auth.authenticatedUrl('http://127.0.0.1')).searchParams.get('token')!
  for (const route of worker.routes(token, id => Promise.resolve(id === chat || id === otherChat))) {
    connection.fetch.register(route)
  }
  const handler = connection.createSharedFetchHandler('/api')
  const lostReply = vi.fn()
  let dropAdmissionReply = false
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url?.startsWith('/?') === true) {
      connection.authorizeIndex(req, res)
      return
    }
    const reject = connection.requestRejection(req)
    if (reject !== undefined) {
      res.writeHead(reject).end()
      return
    }
    void bridge(req, res, {
      requestBodyMode: handler.requestBodyMode,
      async fetch(request) {
        const operation = dropAdmissionReply && new URL(request.url).pathname === CODING_WORKER_NATIVE_PATH
          ? codingWorkerWire.operation.parse(await request.clone().json()) : undefined
        const result = await handler.fetch(request)
        if (operation?.op === 'admit' && result.ok && dropAdmissionReply) {
          dropAdmissionReply = false
          lostReply(operation.launch.id)
          res.destroy()
        }
        return result
      },
    }).catch((error) => { res.destroy(error) })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  cleanups.push(async () => {
    worker.dispose()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => { if (error === undefined) resolve(); else reject(error) })
      server.closeAllConnections()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Missing fixture listener.')
  const origin = 'http://127.0.0.1:' + address.port
  const login = auth.authenticatedUrl(origin)
  const exchange = await fetch(login, { redirect: 'manual' })
  const cookie = exchange.headers.getSetCookie()[0]?.split(';', 1)[0]
  if (cookie === undefined) throw new Error('Missing fixture login cookie.')
  const endpoint = codingWorkerEndpoint({}, login, cookie, () => true)!
  const request = (path: string, body: object, headers: Record<string, string> = {}) => fetch(origin + path, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  })
  const approval = (decide: (reason: string) => Promise<ApprovalOutcome>) => ctx.on(
    'approval/request', req => decide(req.reason ?? ''),
  )
  const delegate = (
    targetWorkspace: string, task: string, callKey: string, signal = new AbortController().signal,
    stillOwner = () => Promise.resolve(true),
  ) => worker.delegate({ botId, sessionId: chat }, { targetWorkspace, label: task, task }, async (reason, approvalSignal) => (
    await ctx.approval.request({
      agent, toolName: 'run_bot_worker', reason, signal: approvalSignal, callId: ToolCallId(callKey),
    })
  ) === 'allowed-once', stillOwner, signal, callKey)
  const catalog = async () => codingWorkerWire.catalog.parse(await invoke(endpoint, { op: 'catalog' }))
  return {
    endpoint, token, request, catalog, projects, model, createWorktree, createSession, adapter, approval, delegate,
    chat, botId, otherChat, errors,
    dropNextAdmissionReply: () => { dropAdmissionReply = true }, lostReply,
  }
}

function invoke(endpoint: CodingWorkerEndpoint, command: CodingWorkerOperation) {
  return endpoint.invoke(command, new AbortController().signal)
}

async function pairHosts() {
  const mac = await createHost('mac')
  const cloud = await createHost('cloud')
  const endpoints: Record<'mac' | 'cloud', CodingWorkerEndpoint | undefined> = {
    mac: mac.endpoint, cloud: cloud.endpoint,
  }
  const synced = { mac: Promise.withResolvers<undefined>(), cloud: Promise.withResolvers<undefined>() }
  for (const role of ['mac', 'cloud'] as const) {
    const endpoint = endpoints[role]!
    endpoints[role] = {
      ...endpoint,
      async invoke(command, signal) {
        const result = await endpoint.invoke(command, signal)
        if (command.op === 'sync') synced[role].resolve(undefined)
        return result
      },
    }
  }
  const desktop = new DesktopCodingWorkers(role => endpoints[role])
  cleanups.push(() => { desktop.dispose(); return Promise.resolve() })
  const ready = Promise.all([synced.mac.promise, synced.cloud.promise])
  return { mac, cloud, desktop, endpoints, ready }
}

function worktreeCount(path: string): number {
  return git(path, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).length
}

it('launches a direct worker in a selected registered project on each Host and validates its chat address', async () => {
  const { mac, cloud, desktop, endpoints } = await pairHosts()
  const inventory = await desktop.inventory()
  for (const [fixture, catalog] of [[mac, inventory.mac!], [cloud, inventory.cloud!]] as const) {
    expect(catalog.projects.map(project => project.name)).toEqual(fixture.projects.map(project => project.title))
    const launch: CodingWorkerLaunch = {
      id: codingWorkerWire.requestId.parse(randomUUID()),
      spec: { host: catalog.host, project: catalog.projects[1]!, model: fixture.model, label: 'Direct', task: 'Direct task' },
    }
    const receipt = await desktop.launch(launch)
    expect(await desktop.launch(launch)).toEqual(receipt)
    expect(fixture.createWorktree).toHaveBeenCalledOnce()
    expect(fixture.createWorktree.mock.calls[0]?.[0]).toBe(fixture.projects[1]?.path)
    expect(worktreeCount(fixture.projects[0]!.path)).toBe(1)
    expect(worktreeCount(fixture.projects[1]!.path)).toBe(2)
    const { host, sessionId } = receipt
    expect(await desktop.validateAddress({ host, sessionId })).toEqual({ host, sessionId })
    await expect.poll(() => fixture.adapter.requests).toHaveLength(1)
    expect(fixture.adapter.requests[0]?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: [{ type: 'text', text: 'Direct task' }] }),
    ]))
    await expect(desktop.validateAddress({ host: { ...host, id: codingWorkerWire.id.parse(randomUUID()) }, sessionId }))
      .rejects.toThrow('unavailable')
  }
  endpoints.cloud = undefined
  desktop.connectionChanged()
  expect((await desktop.inventory()).cloud).toBeNull()
})

it('requires exact source approval and returns first-turn results to the initiating private chat in both directions', { timeout: 15_000 }, async () => {
  const { mac, cloud, desktop, ready } = await pairHosts()
  cloud.dropNextAdmissionReply()
  await ready
  const outcomes = await Promise.all([[mac, cloud], [cloud, mac]].map(async ([source, target]) => {
    if (source === undefined || target === undefined) throw new Error('Missing fixture Host.')
    const approved = Promise.withResolvers<ApprovalOutcome>()
    const asked = Promise.withResolvers<string>()
    source.approval((reason) => { asked.resolve(reason); return approved.promise })
    const project = target.projects[0]!
    const task = 'Inspect ' + project.title
    const result = source.delegate(project.title, task, 'allowed')
    const duplicate = source.delegate(project.title, task, 'allowed')
    expect(duplicate).toBe(result)
    const reason = await Promise.race([asked.promise, result.then(() => { throw new Error('Worker settled before approval.') })])
    expect(reason).toContain(source.chat)
    expect(reason).toContain(source.botId)
    const targetCatalog = await target.catalog()
    expect(reason).toContain(targetCatalog.host.id)
    expect(reason).toContain(project.id)
    expect(reason).toContain(target.model.provider)
    expect(reason.endsWith(task)).toBe(true)
    expect(target.createWorktree).not.toHaveBeenCalled()
    approved.resolve('allowed-once')
    const outcome: CodingWorkerSettlement = await result
    expect(outcome.state).toBe('finished')
    if (outcome.state !== 'finished') throw new Error('Target did not return a result.')
    expect(target.errors).toEqual([])
    const { host, sessionId } = outcome.result
    expect(outcome.result).toMatchObject({ host: targetCatalog.host, status: 'completed', summary: host.role + ' worker result' })
    expect(await desktop.validateAddress(workerLinkAddress('https://fixture.test', 'https://fixture.test' + codingWorkerLink(outcome.result))))
      .toEqual({ host, sessionId })
    expect(await (await source.request(CODING_WORKER_CHAT_PATH, { sessionId: source.chat })).json()).toEqual(outcome)
    expect(await (await source.request(CODING_WORKER_CHAT_PATH, { sessionId: source.otherChat })).json()).toBeNull()
    expect((await source.request(CODING_WORKER_CHAT_PATH, { sessionId: 'shared-chat' })).status).toBe(404)
    expect(target.createWorktree).toHaveBeenCalledOnce()
    expect(target.createWorktree.mock.calls[0]?.[0]).toBe(project.path)
    expect(target.adapter.requests).toHaveLength(1)
    expect(target.adapter.requests[0]?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: [{ type: 'text', text: task }] }),
    ]))
    return outcome
  }))
  expect(outcomes).toHaveLength(2)
  expect(cloud.lostReply).toHaveBeenCalledOnce()
})

it('rejects denial, foreign registrations, and unauthenticated native calls before creating a worktree', async () => {
  const { mac, cloud, desktop, ready } = await pairHosts()
  await ready
  for (const [source, target] of [[mac, cloud], [cloud, mac]] as const) {
    const answer = vi.fn(() => Promise.resolve<ApprovalOutcome>('rejected'))
    source.approval(answer)
    await expect(source.delegate(target.projects[0]!.title, 'Denied task', 'denied')).rejects.toThrow('not approved')
    await expect(source.delegate(source.projects[0]!.id, 'Wrong Host', 'wrong-host')).rejects.toThrow('registered project')
    expect(answer).toHaveBeenCalledOnce()
    const [local, remote] = await Promise.all([source.catalog(), target.catalog()])
    const launch = codingWorkerWire.launch.parse({
      id: randomUUID(), spec: { host: remote.host, project: local.projects[0], model: target.model, label: 'Wrong repo', task: 'Wrong repo' },
    })
    await expect(desktop.launch(launch)).rejects.toThrow('rejected')
    await expect(invoke(source.endpoint, { op: 'launch', launch })).rejects.toMatchObject({ status: 409 })
    expect((await target.request(CODING_WORKER_NATIVE_PATH, { op: 'launch', launch })).status).toBe(403)
    expect((await target.request(CODING_WORKER_NATIVE_PATH, { op: 'inventory' }, {
      authorization: 'Bearer ' + target.token, 'sec-fetch-site': 'same-origin',
    })).status).toBe(403)
    expect(target.createWorktree).not.toHaveBeenCalled()
  }
})

it('requires a live source approval after target preparation and fences an issued approval on target replacement', { timeout: 15_000 }, async () => {
  const { mac, cloud, desktop, endpoints, ready } = await pairHosts()
  const prepared = Promise.withResolvers<undefined>()
  const releasePrepare = Promise.withResolvers<undefined>()
  const authorized = Promise.withResolvers<Extract<CodingWorkerOperation, { op: 'admit' }>['launch']>()
  const releaseAuthorize = Promise.withResolvers<undefined>()
  const firstChecked = Promise.withResolvers<unknown>()
  const macEndpoint = endpoints.mac!
  const cloudEndpoint = endpoints.cloud!
  let revoked = false
  endpoints.cloud = {
    ...cloudEndpoint,
    async invoke(command, signal) {
      const result = await cloudEndpoint.invoke(command, signal)
      if (command.op === 'prepare' && !revoked) {
        prepared.resolve(undefined)
        await releasePrepare.promise
      }
      return result
    },
  }
  endpoints.mac = {
    ...macEndpoint,
    async invoke(command, signal) {
      const result = await macEndpoint.invoke(command, signal)
      if (command.op === 'authorize') {
        if (result === null) firstChecked.resolve(result)
        else {
          authorized.resolve(codingWorkerWire.approved.parse(result))
          await releaseAuthorize.promise
        }
      }
      return result
    },
  }
  mac.approval(() => Promise.resolve('allowed-once'))
  await ready
  const cancelled = new AbortController()
  const first = mac.delegate(cloud.projects[0]!.title, 'Revoked before authorize', 'revoked', cancelled.signal)
  await Promise.race([prepared.promise, first.then(() => { throw new Error('Worker settled before preparation.') })])
  revoked = true
  cancelled.abort()
  expect(await first).toEqual({ state: 'failed' })
  releasePrepare.resolve(undefined)
  expect(await firstChecked.promise).toBeNull()

  const second = mac.delegate(cloud.projects[1]!.title, 'Signed before target replacement', 'replaced')
  const launch = await Promise.race([authorized.promise, second.then(() => { throw new Error('Worker settled before authorization.') })])
  const tampered = { ...launch, spec: { ...launch.spec, task: 'Unapproved task' } }
  await expect(invoke(cloud.endpoint, { op: 'admit', launch: tampered })).rejects.toMatchObject({ status: 409 })
  endpoints.cloud = { ...cloudEndpoint, identity: {} }
  desktop.connectionChanged()
  expect(await second).toEqual({ state: 'unconfirmed' })
  await expect.poll(async () => {
    try {
      await invoke(cloud.endpoint, { op: 'prepare', id: launch.id, pair: launch.pair })
      return 'active'
    } catch (error) {
      return error
    }
  }).toMatchObject({ status: 409 })
  releaseAuthorize.resolve(undefined)
  await expect(invoke(cloud.endpoint, { op: 'admit', launch })).rejects.toMatchObject({ status: 409 })
  expect(cloud.createWorktree).not.toHaveBeenCalled()
})

it('does not create a worktree when the target changes during destination Session admission', { timeout: 15_000 }, async () => {
  const { mac, cloud, desktop, endpoints, ready } = await pairHosts()
  const entered = Promise.withResolvers<undefined>()
  const resume = Promise.withResolvers<undefined>()
  const original = cloud.createSession.getMockImplementation()
  if (original === undefined) throw new Error('Missing Session creation fixture.')
  cloud.createSession.mockImplementationOnce(async (...args) => {
    entered.resolve(undefined)
    await resume.promise
    return original(...args)
  })
  mac.approval(() => Promise.resolve('allowed-once'))
  await ready
  const result = mac.delegate(cloud.projects[1]!.title, 'Interrupted admission', 'interrupted')
  await Promise.race([entered.promise, result.then(() => { throw new Error('Worker settled before Session admission.') })])
  const sessionCreation = cloud.createSession.mock.results[0]?.value
  expect(cloud.createWorktree).not.toHaveBeenCalled()
  endpoints.cloud = undefined
  desktop.connectionChanged()
  try {
    expect(await result).toEqual({ state: 'unconfirmed' })
  } finally {
    resume.resolve(undefined)
  }
  await expect(sessionCreation).rejects.toThrow()
  expect(cloud.createWorktree).not.toHaveBeenCalled()
  expect(cloud.adapter.requests).toHaveLength(0)
})
