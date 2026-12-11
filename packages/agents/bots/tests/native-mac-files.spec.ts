/** Native Codex Mac-folder actions reuse one approved session-scoped tool. */
import { ApiSessionNotFound } from '@yharness/api-session-controller'
import { Context } from '@yharness/cordis'
import type { GenerateOptions } from '@yharness/llm'
import { ToolCallId } from '@yharness/llm/brand'
import { SessionId } from '@yharness/session'
import type { ToolExecutionInput } from '@yharness/tools'
import { describe, expect, it, vi } from 'vitest'
import { macFilesChatStatusRoute } from '../src/mac-files-chat-status.ts'
import { createMacFilesNativeToolProvider } from '../src/native-mac-files.ts'
import type { BotNativeToolContext } from '../src/native-tools.ts'

const SESSION = SessionId('coding-session')
const OTHER_SESSION = SessionId('other-session')
const request: GenerateOptions = { provider: 'codex-backend', model: 'native', messages: [], sessionId: SESSION }

function fixture() {
  const header: { agentPreset: string; delegationDepth?: number; origin?: 'subagent' } = {
    agentPreset: 'standard',
    delegationDepth: 0,
  }
  const session = {
    id: SESSION,
    header,
    append: vi.fn(),
  }
  const agent = { id: SESSION, session, ctx: {} }
  let granted = false
  const execute = vi.fn(async (call: ToolExecutionInput) => {
    if (call.agent?.id === SESSION && call.callId === 'ordinary-call') granted = true
    return {
      isError: !granted,
      content: [{ type: 'text' as const, text: granted ? 'Read-only fixture note' : 'No Mac folder grant' }],
    }
  })
  const tool = {
    description: 'Read the approved Mac folder.',
    parameters: { type: 'object', properties: {} },
  }
  const tools = {
    get: vi.fn((name: string, owner: unknown) => name === 'mac_files' && owner === agent ? tool : undefined),
    execute,
  }
  const agents = { get: vi.fn((id: SessionId) => id === SESSION ? agent : undefined) }
  const sessions = {
    get: vi.fn((id: SessionId) => id === SESSION ? session : undefined),
    flush: vi.fn(async () => true),
  }
  const inspection = { events: [] as unknown[] }
  const inspect = vi.fn(async () => inspection)
  const inspectMetadata = vi.fn(async (id: SessionId) => {
    if (id !== SESSION) throw new ApiSessionNotFound('Missing session')
    return session.header
  })
  const resolveAgent = vi.fn(async () => {
    agents.get.mockImplementation(id => id === SESSION ? agent : undefined)
    return { agent }
  })
  const ownerBotForSession = vi.fn<() => Promise<{ id: string } | undefined>>(async () => undefined)
  const ctx = new Context()
  ctx.provide('agents', agents as never)
  ctx.provide('tools', tools as never)
  ctx.provide('sessions', sessions as never)
  ctx.provide('sessionController', { inspect, inspectMetadata, resolveAgent } as never)
  ctx.provide('bots', { ownerBotForSession } as never)
  return { ctx, session, agent, agents, execute, tools, sessions, inspection, inspect, resolveAgent, ownerBotForSession }
}

function nativeCall(sessionId: SessionId): BotNativeToolContext {
  return {
    sessionId,
    callId: 'native-call',
    threadId: 'native-thread',
    turnId: 'native-turn',
    signal: new AbortController().signal,
    approvalPolicy: 'on-request',
    requestApproval: vi.fn(async () => true),
  }
}

describe('native Mac files tool', () => {
  it('uses the same approved session tool for ordinary and native actions', async () => {
    const fixtureValue = fixture()
    const provider = createMacFilesNativeToolProvider(fixtureValue.ctx)

    await fixtureValue.tools.execute({
      name: 'mac_files', agent: fixtureValue.agent as never, callId: ToolCallId('ordinary-call'),
      arguments: { action: 'request_folder' }, signal: new AbortController().signal,
    })
    const [native] = await provider.resolve(request)
    if (native === undefined) throw new Error('native Mac files action was not registered')
    const args = { action: 'read', path: 'Welcome.md' }
    const result = await native.execute(args, nativeCall(SESSION))

    expect(result).toEqual({
      success: true,
      contentItems: [{ type: 'inputText', text: 'Read-only fixture note' }],
    })
    expect(fixtureValue.execute).toHaveBeenCalledTimes(2)
    expect(fixtureValue.execute.mock.calls[1]?.[0]).toMatchObject({
      name: 'mac_files', agent: fixtureValue.agent, arguments: args,
    })
  })

  it('denies other sessions, background requests, Bot-owned sessions, and excluded presets', async () => {
    const fixtureValue = fixture()
    const provider = createMacFilesNativeToolProvider(fixtureValue.ctx)
    const [native] = await provider.resolve(request)
    if (native === undefined) throw new Error('native Mac files action was not registered')

    const denied = await native.execute({}, nativeCall(OTHER_SESSION))
    expect(denied).toMatchObject({ success: false })
    expect(fixtureValue.execute).not.toHaveBeenCalled()
    expect(await provider.resolve({ ...request, purpose: 'session-title' })).toEqual([])

    fixtureValue.ownerBotForSession.mockResolvedValue({ id: 'bot-owner' })
    expect(await provider.resolve(request)).toEqual([])

    fixtureValue.ownerBotForSession.mockResolvedValue(undefined)
    fixtureValue.agent.session.header.agentPreset = 'ptc'
    expect(await provider.resolve(request)).toEqual([])
    fixtureValue.agent.session.header.agentPreset = 'shared-bot'
    expect(await provider.resolve(request)).toEqual([])
  })

  it('persists native actions and replays them from the same session log', async () => {
    const fixtureValue = fixture()
    const provider = createMacFilesNativeToolProvider(fixtureValue.ctx)
    const event = {
      phase: 'settled' as const,
      name: 'mac_files',
      callId: 'native-call',
      threadId: 'native-thread',
      turnId: 'native-turn',
      sessionId: SESSION,
      arguments: { action: 'status' },
      result: { success: true, contentItems: [{ type: 'inputText' as const, text: 'Mac folder is online.' }] },
    }
    const fromRuntime = { ...nativeCall(SESSION), ...event }
    await provider.observe(fromRuntime)
    expect(fixtureValue.session.append).toHaveBeenCalledWith('mac-files/native-tool', event, { ignorable: true })
    expect(fixtureValue.sessions.flush).toHaveBeenCalledWith(fixtureValue.session)

    fixtureValue.inspection.events = [
      { type: 'mac-files/native-tool', data: event },
      { type: 'mac-files/native-tool', data: { ...event, sessionId: OTHER_SESSION } },
    ]
    await expect(provider.replay(request)).resolves.toEqual([event])
    expect(fixtureValue.inspect).toHaveBeenCalledWith(SESSION)
    fixtureValue.sessions.flush.mockResolvedValue(false)
    await expect(provider.observe(event)).rejects.toThrow('require a durable session log')
  })
})

describe('Mac folder status in the Cloud composer', () => {
  const url = 'http://127.0.0.1/api/mac-files/chat-status'

  it('runs only the current root chat’s read-only status and projects only its folder label', async () => {
    const { ctx, agent, execute } = fixture()
    const run = macFilesChatStatusRoute(ctx, 'shared-bot').fetch
    execute.mockImplementationOnce(async () => ({
      isError: false, content: [],
      value: { action: 'status', online: true, folder: 'Project Notes', readOnly: true, lines: ['hidden'] },
    }))
    const result = await run(new Request(url + '?session=' + SESSION))
    expect(result.status).toBe(200)
    expect(await result.json()).toEqual({ online: true, folder: 'Project Notes' })
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ agent, arguments: { action: 'status' } }))
  })

  it('reports status for top-level coding sessions with omitted delegation depth', async () => {
    const { ctx, session, execute } = fixture()
    delete session.header.delegationDepth
    execute.mockImplementationOnce(async () => ({
      isError: false, content: [],
      value: { action: 'status', online: true, readOnly: true },
    }))
    const response = await macFilesChatStatusRoute(ctx, 'shared-bot').fetch(new Request(url + '?session=' + SESSION))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ online: true, folder: null })
  })

  it('checks Mac status for a persisted coding session before its first turn', async () => {
    const { ctx, agents, session, execute, resolveAgent } = fixture()
    agents.get.mockReturnValue(undefined)
    delete session.header.delegationDepth
    execute.mockImplementationOnce(async () => ({
      isError: false, content: [],
      value: { action: 'status', online: true, readOnly: true },
    }))
    const request = new Request(url + '?session=' + SESSION)
    const response = await macFilesChatStatusRoute(ctx, 'shared-bot').fetch(request)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ online: true, folder: null })
    expect(resolveAgent).toHaveBeenCalledWith(SESSION, request.signal)
  })

  it('does not resume missing, delegated, or shared sessions to check Mac status', async () => {
    const { ctx, agents, session, resolveAgent } = fixture()
    agents.get.mockReturnValue(undefined)
    const run = macFilesChatStatusRoute(ctx, 'shared-bot').fetch
    expect((await run(new Request(url + '?session=' + OTHER_SESSION))).status).toBe(404)
    session.header.origin = 'subagent'
    expect((await run(new Request(url + '?session=' + SESSION))).status).toBe(404)
    delete session.header.origin
    session.header.delegationDepth = 1
    expect((await run(new Request(url + '?session=' + SESSION))).status).toBe(404)
    delete session.header.delegationDepth
    session.header.agentPreset = 'shared-bot'
    expect((await run(new Request(url + '?session=' + SESSION))).status).toBe(404)
    expect(resolveAgent).not.toHaveBeenCalled()
  })

  it('keeps absent, delegated, and shared chats out of the owner route', async () => {
    const { ctx, session, execute } = fixture()
    const run = macFilesChatStatusRoute(ctx, 'shared-bot').fetch
    expect((await run(new Request(url))).status).toBe(400)
    expect((await run(new Request(url + '?session=' + OTHER_SESSION))).status).toBe(404)
    session.header.delegationDepth = 1
    expect((await run(new Request(url + '?session=' + SESSION))).status).toBe(404)
    delete session.header.delegationDepth
    session.header.origin = 'subagent'
    expect((await run(new Request(url + '?session=' + SESSION))).status).toBe(404)
    delete session.header.origin
    session.header.agentPreset = 'shared-bot'
    expect((await run(new Request(url + '?session=' + SESSION))).status).toBe(404)
    expect(execute).not.toHaveBeenCalled()
  })

  it('drops a status result if the chat loses access while the Mac responds', async () => {
    const { ctx, session, execute } = fixture()
    const run = macFilesChatStatusRoute(ctx, 'shared-bot').fetch
    execute.mockImplementationOnce(async () => {
      session.header.agentPreset = 'shared-bot'
      return { isError: false, content: [], value: { online: true, folder: 'Project Notes' } }
    })
    expect((await run(new Request(url + '?session=' + SESSION))).status).toBe(404)
  })
})
