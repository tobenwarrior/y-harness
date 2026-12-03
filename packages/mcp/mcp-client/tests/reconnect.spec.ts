/**
 * Tests for the mcp-client connection supervisor: crash-driven reconnection
 * with bounded backoff, generation-safe tool re-registration, the failure
 * cap, the stability-window budget reset, and disposal stopping reconnection.
 * Isolated file so vi.mock of the MCP SDK doesn't pollute other test suites.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client'
import { Context } from '@yharness/cordis'
import SystemPrompt from '@yharness/system-prompt'
import ToolRuntime from '@yharness/tools'
import McpResources from '@yharness/mcp-resources'
import { ToolCallId } from '@yharness/llm'
import { credentialRef } from '@yharness/credentials'
import { GITHUB_MCP_URL } from '@yharness/github-app-auth'
import type { Config } from '@yharness/mcp-client'
import type { McpActionCatalog } from '@yharness/mcp-client/src/action-catalog.ts'

// ---- Mock MCP SDK ----

// vi.mock factories are hoisted above every import/const, so the mock fns and
// class must be created inside vi.hoisted to exist when the factories run.
const {
  mockConnect, mockClose, mockListTools, mockCallTool, mockPing, mockSetNotificationHandler,
  mockStdioClose, MockClient, instances,
} = vi.hoisted(() => {
  const mockConnect = vi.fn<() => Promise<void>>()
  const mockClose = vi.fn<() => Promise<void>>()
  const mockStdioClose = vi.fn<() => Promise<void>>()
  const mockListTools = vi.fn<(_params?: Record<string, unknown>) => Promise<unknown>>()
  const mockCallTool = vi.fn<(
    _params?: Record<string, unknown>, _options?: unknown,
  ) => Promise<unknown>>()
  const mockPing = vi.fn<(_options?: unknown) => Promise<unknown>>()
  const mockSetNotificationHandler = vi.fn()
  class MockClient {
    transport: object | undefined = {}
    onclose: (() => void) | undefined
    onerror: ((error: Error) => void) | undefined
    connect = mockConnect
    close = mockClose
    getServerCapabilities = () => ({ tools: {} })
    getInstructions(): string | undefined { return undefined }
    listResources = async () => ({ resources: [] })
    listTools = mockListTools
    callTool = mockCallTool
    ping = mockPing
    constructor(_info: unknown, options: { listChanged: { tools: { onChanged: () => void } } }) {
      instances.push(this)
      mockSetNotificationHandler('notifications/tools/list_changed', options.listChanged.tools.onChanged)
    }
  }
  const instances: MockClient[] = []
  return {
    mockConnect, mockClose, mockListTools, mockCallTool, mockPing, mockSetNotificationHandler, mockStdioClose, MockClient, instances,
  }
})

vi.mock('@modelcontextprotocol/client', async importOriginal => ({
  ...await importOriginal<typeof import('@modelcontextprotocol/client')>(),
  Client: MockClient,
  StreamableHTTPClientTransport: vi.fn(),
}))

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(function () { return { close: mockStdioClose } }),
}))

// vi.mock is hoisted above static imports, so the modules under test see the
// mocked SDK even through a static import.
import { apply } from '@yharness/mcp-client/src/index.ts'
import { RECONNECT_DEFAULTS, resolveDisabledTools, resolveReconnectPolicy, startConnection } from '@yharness/mcp-client/src/connection.ts'
import { SESSION_EXPIRED_MESSAGE } from '@yharness/mcp-client/src/diagnostic.ts'

// ---- Helpers ----

const testToolSignal = new AbortController().signal

async function mountRegistry(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  return ctx
}

function sleep(ms: number): Promise<void> {
  // Annotated binding (not withResolvers<void>()): the tests lint layer runs
  // no-invalid-void-type with default options, which rejects the explicit
  // type argument in call position but accepts the inferred form.
  const gate: PromiseWithResolvers<void> = Promise.withResolvers()
  setTimeout(gate.resolve, ms)
  return gate.promise
}

/** Capture the supervisor's logger lines by level on one context. */
function captureLogs(ctx: Context): { warns: string[]; errors: string[]; infos: string[] } {
  const warns: string[] = []
  const errors: string[] = []
  const infos: string[] = []
  ctx.logger.warn = ((message: unknown) => { warns.push(String(message)) }) as typeof ctx.logger.warn
  ctx.logger.error = ((message: unknown) => { errors.push(String(message)) }) as typeof ctx.logger.error
  ctx.logger.info = ((message: unknown) => { infos.push(String(message)) }) as typeof ctx.logger.info
  return { warns, errors, infos }
}

function stdioConfig(reconnect?: Config['reconnect']): Config {
  return {
    transport: 'stdio',
    serverName: 'srv',
    command: 'echo',
    args: [],
    env: {},
    cwd: '',
    toolCallTimeoutMs: 60_000,
    failOnStartupError: false,
    ...reconnect === undefined ? {} : { reconnect },
  }
}

function bearerConfig(reconnect?: Config['reconnect']): Config {
  return {
    transport: 'streamable-http',
    serverName: 'srv',
    url: 'https://connector.example.test/mcp',
    headers: {},
    bearerTokenRef: 'MCP_TOKEN',
    toolCallTimeoutMs: 60_000,
    failOnStartupError: false,
    ...reconnect === undefined ? {} : { reconnect },
  }
}

function httpConfig(reconnect?: Config['reconnect']): Config {
  return {
    transport: 'streamable-http',
    serverName: 'srv',
    url: 'https://connector.example.test/mcp',
    headers: {},
    toolCallTimeoutMs: 60_000,
    failOnStartupError: false,
    ...reconnect === undefined ? {} : { reconnect },
  }
}

function githubAppConfig(reconnect?: Config['reconnect']): Config {
  return {
    transport: 'streamable-http',
    serverName: 'github-app',
    url: GITHUB_MCP_URL,
    headers: {},
    githubAppAuthorization: true,
    toolCallTimeoutMs: 60_000,
    failOnStartupError: false,
    ...reconnect === undefined ? {} : { reconnect },
  }
}

/** The tool list the mock server advertises after a successful (re)connect. */
function listing(...names: string[]): { tools: { name: string; inputSchema: { type: string } }[]; nextCursor: undefined } {
  return {
    tools: names.map(name => ({ name, inputSchema: { type: 'object' } })),
    nextCursor: undefined,
  }
}

let callSeq = 0
function nextCallId(): ToolCallId {
  return ToolCallId(`reconnect-${++callSeq}`)
}

function markLoaderEntry(ctx: Context, id: string): void {
  Object.defineProperty(ctx.fiber, 'entry', { configurable: true, value: { id } })
}

function catalogs(ctx: Context): McpActionCatalog[] {
  const result: McpActionCatalog[] = []
  ctx.emit('mcp/actions/catalog', (catalog) => { result.push(catalog) })
  return result
}

// ---- Tests ----

describe('reconnect supervisor', () => {
  let ctx: Context

  beforeEach(async () => {
    vi.clearAllMocks()
    instances.length = 0
    mockConnect.mockResolvedValue(undefined)
    mockClose.mockImplementation(function (this: { onclose?: () => void }) {
      this.onclose?.()
      return Promise.resolve()
    })
    mockStdioClose.mockResolvedValue(undefined)
    mockListTools.mockResolvedValue(listing('remote'))
    mockCallTool.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] })
    mockPing.mockResolvedValue({})
    ctx = await mountRegistry()
  })

  it('applies disabled raw names on discovery and reconnect', async () => {
    mockListTools.mockResolvedValueOnce(listing('remote', 'keep'))
    mockListTools.mockResolvedValue(listing('remote', 'after-reconnect'))
    const config = stdioConfig({ initialDelayMs: 1, maxDelayMs: 2, maxAttempts: 2 })
    config.disabledTools = ['remote']
    const handle = startConnection(ctx, config, resolveReconnectPolicy(config.reconnect, 'reconnect'))
    try {
      await handle.ready
      expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
      expect(ctx.tools.get('mcp__srv__keep')).toBeDefined()

      instances[0]!.onclose?.()
      await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__after-reconnect')).toBeDefined() })
      expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
    } finally {
      await handle.dispose()
    }
  })

  it('publishes exact discovered actions for an unscoped loader entry', async () => {
    markLoaderEntry(ctx, 'profile:connectors/mcp-srv')
    mockListTools.mockResolvedValueOnce({
      tools: [
        { name: 'records.read:recent', description: 'Read recent records', inputSchema: { type: 'object' } },
        { name: 'tools with spaces', inputSchema: { type: 'object' } },
        { name: 'admin.reset', description: 'Reset records', inputSchema: { type: 'object' } },
      ],
      nextCursor: undefined,
    })
    const config = stdioConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 2 })
    config.disabledTools = ['admin.reset']
    await apply(ctx, config)
    try {
      expect(catalogs(ctx)).toEqual([{
        serverName: 'srv',
        entryId: 'profile:connectors/mcp-srv',
        connected: true,
        actions: [
          { name: 'records.read:recent', description: 'Read recent records', enabled: true },
          { name: 'tools with spaces', enabled: true },
          { name: 'admin.reset', description: 'Reset records', enabled: false },
        ],
      }])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('marks a catalog stale during reconnect and replaces it after admitted discovery', async () => {
    markLoaderEntry(ctx, 'profile:connectors/mcp-srv')
    mockListTools.mockResolvedValueOnce(listing('before-reconnect'))
    mockListTools.mockResolvedValue(listing('after-reconnect'))
    const config = stdioConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 2 })
    await apply(ctx, config)
    try {
      expect(catalogs(ctx)[0]).toMatchObject({ connected: true, actions: [{ name: 'before-reconnect', enabled: true }] })

      instances[0]!.onclose?.()
      expect(catalogs(ctx)[0]).toMatchObject({ connected: false, actions: [{ name: 'before-reconnect', enabled: true }] })
      await vi.waitFor(() => {
        expect(catalogs(ctx)[0]).toMatchObject({ connected: true, actions: [{ name: 'after-reconnect', enabled: true }] })
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('marks a catalog disconnected when disposal cancels the connection', async () => {
    markLoaderEntry(ctx, 'profile:connectors/mcp-srv')
    const handle = startConnection(ctx, stdioConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
    try {
      await handle.ready
      expect(handle.actionCatalog()).toMatchObject({ connected: true, actions: [{ name: 'remote', enabled: true }] })
      await handle.dispose()
      expect(handle.actionCatalog()).toMatchObject({ connected: false, actions: [{ name: 'remote', enabled: true }] })
    } finally {
      await handle.dispose()
    }
  })

  it('does not replace a good catalog when registration of a new generation collides', async () => {
    markLoaderEntry(ctx, 'profile:connectors/mcp-srv')
    mockListTools.mockResolvedValueOnce(listing('remote'))
    mockListTools.mockResolvedValue(listing('remote', 'squatter'))
    const foreignDispose = ctx.tools.register({
      name: 'mcp__srv__squatter',
      description: 'Foreign squatter',
      parameters: { type: 'object' },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value as string }],
      },
      execute: async () => 'foreign',
    })
    await apply(ctx, stdioConfig())
    try {
      expect(catalogs(ctx)[0]).toMatchObject({ connected: true, actions: [{ name: 'remote', enabled: true }] })

      const handler = mockSetNotificationHandler.mock.calls[0]![1] as () => void
      handler()
      await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__squatter')?.description).toBe('Foreign squatter') })
      expect(catalogs(ctx)[0]).toMatchObject({
        connected: true,
        actions: [{ name: 'remote', enabled: true }],
      })
    } finally {
      foreignDispose()
      await ctx.fiber.dispose()
    }
  })

  it('keeps all-disabled discovery visible without registering a dispatchable tool', async () => {
    markLoaderEntry(ctx, 'profile:connectors/mcp-srv')
    mockListTools.mockResolvedValueOnce(listing('remote', 'admin.reset'))
    const config = stdioConfig()
    config.disabledTools = ['remote', 'admin.reset']
    await apply(ctx, config)
    try {
      expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
      expect(ctx.tools.get('mcp__srv__admin_reset')).toBeUndefined()
      expect(catalogs(ctx)[0]).toMatchObject({
        connected: true,
        actions: [
          { name: 'remote', enabled: false },
          { name: 'admin.reset', enabled: false },
        ],
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects an empty programmatic disabled raw name before connecting', () => {
    const config = stdioConfig()
    config.disabledTools = ['']
    expect(() => startConnection(ctx, config, resolveReconnectPolicy(undefined, 'reconnect')))
      .toThrow('disabledTools[0] must be a non-empty MCP tool name')
    expect(mockConnect).not.toHaveBeenCalled()
  })

  it('rejects malformed disabled tool lists without restricting valid raw names', () => {
    expect(resolveDisabledTools(['admin.reset', 'tools with spaces'], 'mcp-client(srv).disabledTools'))
      .toEqual(['admin.reset', 'tools with spaces'])
    expect(() => resolveDisabledTools({}, 'mcp-client(srv).disabledTools'))
      .toThrow('must be an array of MCP tool names')
    expect(() => resolveDisabledTools([1], 'mcp-client(srv).disabledTools'))
      .toThrow('must be an array of MCP tool names')
  })

  it('keeps instructions withdrawn when disposal interrupts initial discovery', async () => {
    const listingGate: PromiseWithResolvers<ReturnType<typeof listing>> = Promise.withResolvers()
    const instructionSpy = vi.spyOn(MockClient.prototype, 'getInstructions').mockReturnValue('Instructions after discovery.')
    mockListTools.mockImplementation(() => listingGate.promise)
    const handle = startConnection(ctx, stdioConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
    try {
      await vi.waitFor(() => { expect(mockListTools).toHaveBeenCalled() })
      const disposing = handle.dispose()
      listingGate.resolve(listing('remote'))
      await disposing
      expect(handle.instructions()).toBe('')
    } finally {
      instructionSpy.mockRestore()
      listingGate.resolve(listing('remote'))
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('rejects resource reads while a replacement connection is still negotiating', async () => {
    await ctx.plugin(McpResources)
    const config = stdioConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 2 })
    const handle = startConnection(ctx, config, resolveReconnectPolicy(config.reconnect, 'reconnect'))
    const reconnectGate: PromiseWithResolvers<void> = Promise.withResolvers()
    try {
      await handle.ready
      ctx.mcpResources.register('srv', handle.resources)
      mockConnect.mockImplementationOnce(() => reconnectGate.promise)
      instances[0]!.onclose?.()
      await vi.waitFor(() => { expect(instances).toHaveLength(2) })
      const result = await ctx.tools.execute({
        name: 'list_mcp_resources', arguments: { server: 'srv' },
        callId: nextCallId(), signal: testToolSignal,
      })
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result.content)).toContain('server is disconnected')
    } finally {
      reconnectGate.resolve()
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('reconnects after a transport close, re-syncs tools through the new generation, and serves calls', async () => {
    const { warns, infos } = captureLogs(ctx)
    await apply(ctx, stdioConfig({ initialDelayMs: 5, maxDelayMs: 40, maxAttempts: 5 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })
    expect(instances).toHaveLength(1)

    // The recovered server advertises a different list: the swap must neither
    // duplicate nor leak the pre-crash generation.
    mockListTools.mockResolvedValue(listing('revived'))
    instances[0]!.onclose?.()

    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__revived')).toBeDefined() })
    expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
    expect(instances).toHaveLength(2)
    expect(mockConnect).toHaveBeenCalledTimes(2)

    // Post-recovery calls execute through the re-registered definition.
    const result = await ctx.tools.execute({
      signal: testToolSignal,
      callId: nextCallId(), name: 'mcp__srv__revived', arguments: {},
    })
    expect(result.isError).toBe(false)

    // User-visible state: reconnecting and recovered are distinct lines.
    expect(warns.some(line => line.includes('reconnecting in 5ms (attempt 1/5)'))).toBe(true)
    expect(infos.some(line => line.includes('reconnected and re-synced tools'))).toBe(true)

    // A late close signal from the replaced generation is ignored.
    instances[0]!.onclose?.()
    await sleep(30)
    expect(instances).toHaveLength(2)
  })

  it('reconnects after an HTTP session rejection without replaying the failed call', async () => {
    const config = httpConfig({ initialDelayMs: 1, maxDelayMs: 2, maxAttempts: 2 })
    const handle = startConnection(ctx, config, resolveReconnectPolicy(config.reconnect, 'reconnect'))
    try {
      await handle.ready
      const generation = instances[0]!
      ;(generation.transport as { sessionId?: string }).sessionId = 'session-1'
      const rejection = new SdkHttpError(
        SdkErrorCode.ClientHttpNotImplemented,
        'MCP session not found',
        { status: 404, statusText: 'Not Found' },
      )
      mockCallTool.mockImplementationOnce(() => {
        generation.onerror?.(rejection)
        return Promise.reject(rejection)
      })

      const failed = await ctx.tools.execute({
        signal: testToolSignal,
        callId: nextCallId(),
        name: 'mcp__srv__remote',
        arguments: {},
      })
      expect(failed.isError).toBe(true)
      expect(JSON.stringify(failed.content)).toContain(SESSION_EXPIRED_MESSAGE)
      await vi.waitFor(() => { expect(instances).toHaveLength(2) })
      expect(mockCallTool).toHaveBeenCalledTimes(1)
      const recovered = await ctx.tools.execute({
        signal: testToolSignal,
        callId: nextCallId(),
        name: 'mcp__srv__remote',
        arguments: {},
      })
      expect(recovered.isError).toBe(false)
    } finally {
      await handle.dispose()
    }
  })

  it('checks a session with ping after an event-stream refusal', async () => {
    const config = httpConfig({ initialDelayMs: 1, maxDelayMs: 2, maxAttempts: 2 })
    const handle = startConnection(ctx, config, resolveReconnectPolicy(config.reconnect, 'reconnect'))
    try {
      await handle.ready
      const generation = instances[0]!
      ;(generation.transport as { sessionId?: string }).sessionId = 'session-1'
      const streamRefusal = new SdkHttpError(
        SdkErrorCode.ClientHttpFailedToOpenStream,
        'Failed to open SSE stream: Not Found',
        { status: 404, statusText: 'Not Found' },
      )
      const sessionRejection = new SdkHttpError(
        SdkErrorCode.ClientHttpNotImplemented,
        'MCP session not found',
        { status: 404, statusText: 'Not Found' },
      )
      mockPing.mockImplementationOnce(async () => {
        generation.onerror?.(sessionRejection)
        throw sessionRejection
      })
      generation.onerror?.(streamRefusal)
      expect(mockPing).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => { expect(instances).toHaveLength(2) })
    } finally {
      await handle.dispose()
    }
  })

  it('keeps the generation for an ordinary HTTP 400 request failure', async () => {
    const config = httpConfig({ initialDelayMs: 1, maxDelayMs: 2, maxAttempts: 2 })
    const handle = startConnection(ctx, config, resolveReconnectPolicy(config.reconnect, 'reconnect'))
    try {
      await handle.ready
      const generation = instances[0]!
      ;(generation.transport as { sessionId?: string }).sessionId = 'session-1'
      const ordinaryFailure = new SdkHttpError(
        SdkErrorCode.ClientHttpNotImplemented,
        'Error POSTing to endpoint: Bad Request: invalid JSON',
        { status: 400, statusText: 'Bad Request', text: 'Bad Request: invalid JSON' },
      )
      mockCallTool.mockImplementationOnce(() => {
        generation.onerror?.(ordinaryFailure)
        return Promise.reject(ordinaryFailure)
      })
      const failed = await ctx.tools.execute({
        signal: testToolSignal,
        callId: nextCallId(),
        name: 'mcp__srv__remote',
        arguments: {},
      })
      expect(failed.isError).toBe(true)
      await sleep(10)
      expect(instances).toHaveLength(1)
    } finally {
      await handle.dispose()
    }
  })

  it('rotates a configured bearer credential without a plugin reload', async () => {
    let token: string | undefined = 'first-token.fixture'
    ctx.provide('credentials', {
      resolve: async () => token === undefined ? undefined : { value: token, source: 'fixture' },
      describe: async () => ({ configured: token !== undefined, writable: true }),
    })
    await apply(ctx, bearerConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 2 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })
    expect(instances).toHaveLength(1)

    // Only the exact configured reference triggers a replacement.
    ctx.emit('credentials/reference-updated', credentialRef('OTHER_TOKEN'))
    await sleep(10)
    expect(instances).toHaveLength(1)

    token = 'rotated-token.fixture'
    ctx.emit('credentials/reference-updated', credentialRef('MCP_TOKEN'))

    await vi.waitFor(() => {
      expect(instances).toHaveLength(2)
      expect(ctx.tools.get('mcp__srv__remote')).toBeDefined()
    })
    expect(mockConnect).toHaveBeenCalledTimes(2)
    expect(mockListTools).toHaveBeenCalledTimes(2)
    expect(mockClose).toHaveBeenCalledTimes(1)
  })

  it('reconnects only the exact loader connector requested by the Host', async () => {
    markLoaderEntry(ctx, 'profile:connectors/mcp-srv')
    await apply(ctx, stdioConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 2 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })
    expect(instances).toHaveLength(1)

    const settled: PromiseWithResolvers<void> = Promise.withResolvers()
    ctx.emit('mcp/actions/reconnect', {
      serverName: 'other',
      entryId: 'profile:connectors/mcp-srv',
      onSettled: () => {},
    })
    await sleep(10)
    expect(instances).toHaveLength(1)

    mockListTools.mockResolvedValue(listing('revived'))
    ctx.emit('mcp/actions/reconnect', {
      serverName: 'srv',
      entryId: 'profile:connectors/mcp-srv',
      onSettled: (next) => { void next.then(settled.resolve) },
    })
    await vi.waitFor(() => { expect(instances).toHaveLength(2) })
    await settled.promise
    expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
    expect(ctx.tools.get('mcp__srv__revived')).toBeDefined()
  })

  it('keeps an unauthenticated GitHub App connector idle without retry warnings', async () => {
    const { warns, errors } = captureLogs(ctx)
    markLoaderEntry(ctx, 'profile:connectors/github')
    const status = vi.fn<() => Promise<'connected' | 'needs-auth'>>().mockResolvedValue('needs-auth')
    const tokenFor = vi.fn<(endpoint: URL) => Promise<string | undefined>>()
    ctx.provide('githubAppAuth', { status, tokenFor })

    await apply(ctx, githubAppConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 1 }))
    await sleep(30)

    expect(status).toHaveBeenCalledTimes(1)
    expect(tokenFor).not.toHaveBeenCalled()
    expect(mockConnect).not.toHaveBeenCalled()
    expect(ctx.tools.get('mcp__github-app__remote')).toBeUndefined()
    expect(catalogs(ctx)).toEqual([{
      serverName: 'github-app',
      entryId: 'profile:connectors/github',
      authKind: 'github-app',
      connected: false,
      actions: [],
    }])
    expect(warns).toEqual([])
    expect(errors).toEqual([])
  })

  it('reconnects an idle GitHub App connector only after the provider event reports authorization', async () => {
    const status = vi.fn<() => Promise<'connected' | 'needs-auth'>>().mockResolvedValueOnce('needs-auth').mockResolvedValue('connected')
    const tokenFor = vi.fn<(endpoint: URL) => Promise<string | undefined>>().mockResolvedValue('github-token.fixture')
    ctx.provide('githubAppAuth', { status, tokenFor })

    await apply(ctx, githubAppConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 1 }))
    expect(mockConnect).not.toHaveBeenCalled()

    ctx.emit('github-app-auth/connection-changed')
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__github-app__remote')).toBeDefined() })

    expect(mockConnect).toHaveBeenCalledTimes(1)
    expect(status).toHaveBeenCalledTimes(3)
    expect(tokenFor).not.toHaveBeenCalled()
  })

  it('reports a missing GitHub App service as a configuration failure', async () => {
    const { warns } = captureLogs(ctx)
    markLoaderEntry(ctx, 'profile:connectors/github')
    const handle = startConnection(ctx, githubAppConfig({ enabled: false }), resolveReconnectPolicy({ enabled: false }, 'reconnect'))
    try {
      const outcome = await handle.ready
      expect(outcome.error).toBeInstanceOf(Error)
      expect(warns.some(line => line.includes('githubAppAuthorization requires the host github-app-auth service'))).toBe(true)
      expect(mockConnect).not.toHaveBeenCalled()
      ctx.emit('github-app-auth/connection-changed')
      await sleep(5)
      const settled: PromiseWithResolvers<void> = Promise.withResolvers()
      ctx.emit('mcp/actions/reconnect', {
        serverName: 'github-app', entryId: 'profile:connectors/github',
        onSettled: (attempt) => { settled.resolve(attempt) },
      })
      await settled.promise
      expect(mockConnect).not.toHaveBeenCalled()
    } finally {
      await handle.dispose()
    }
  })

  it('keeps the connector idle when the provider status lookup fails during an auth event', async () => {
    const { warns } = captureLogs(ctx)
    const status = vi.fn<() => Promise<'connected' | 'needs-auth'>>().mockResolvedValueOnce('connected').mockRejectedValueOnce(new Error('fixture status failure'))
    const tokenFor = vi.fn<(endpoint: URL) => Promise<string | undefined>>().mockResolvedValue('github-token.fixture')
    ctx.provide('githubAppAuth', { status, tokenFor })

    await apply(ctx, githubAppConfig({ enabled: false }))
    ctx.emit('github-app-auth/connection-changed')
    await vi.waitFor(() => { expect(warns.some(line => line.includes('could not read GitHub App authorization status'))).toBe(true) })

    expect(mockConnect).toHaveBeenCalledTimes(1)
    expect(tokenFor).not.toHaveBeenCalled()
  })

  it('does not warn when a provider status lookup fails after disposal', async () => {
    const { warns } = captureLogs(ctx)
    const statusGate: PromiseWithResolvers<'connected' | 'needs-auth'> = Promise.withResolvers()
    const status = vi.fn<() => Promise<'connected' | 'needs-auth'>>()
      .mockResolvedValueOnce('connected')
      .mockReturnValueOnce(statusGate.promise)
    const tokenFor = vi.fn<(endpoint: URL) => Promise<string | undefined>>().mockResolvedValue('github-token.fixture')
    ctx.provide('githubAppAuth', { status, tokenFor })

    const handle = startConnection(ctx, githubAppConfig({ enabled: false }), resolveReconnectPolicy({ enabled: false }, 'reconnect'))
    await handle.ready
    ctx.emit('github-app-auth/connection-changed')
    await vi.waitFor(() => { expect(status).toHaveBeenCalledTimes(2) })
    const disposing = handle.dispose()
    statusGate.reject(new Error('late status failure'))
    await disposing
    expect(warns.some(line => line.includes('could not read GitHub App authorization status'))).toBe(false)
    await ctx.fiber.dispose()
  })

  it('does not warn when the initial provider failure arrives after disposal', async () => {
    const { warns } = captureLogs(ctx)
    const statusGate: PromiseWithResolvers<'connected' | 'needs-auth'> = Promise.withResolvers()
    const status = vi.fn<() => Promise<'connected' | 'needs-auth'>>().mockReturnValue(statusGate.promise)
    const tokenFor = vi.fn<(endpoint: URL) => Promise<string | undefined>>()
    ctx.provide('githubAppAuth', { status, tokenFor })

    const handle = startConnection(ctx, githubAppConfig({ enabled: false }), resolveReconnectPolicy({ enabled: false }, 'reconnect'))
    const ready = handle.ready
    const disposing = handle.dispose()
    statusGate.reject(new Error('late provider failure'))
    expect((await ready).error).toBeInstanceOf(Error)
    await disposing
    expect(warns.some(line => line.includes('connection attempt failed'))).toBe(false)
    await ctx.fiber.dispose()
  })

  it('retains the first provider failure while later retries fail independently', async () => {
    const status = vi.fn<() => Promise<'connected' | 'needs-auth'>>().mockRejectedValue(new Error('provider unavailable'))
    const tokenFor = vi.fn<(endpoint: URL) => Promise<string | undefined>>()
    ctx.provide('githubAppAuth', { status, tokenFor })

    const handle = startConnection(ctx, githubAppConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 1 }), resolveReconnectPolicy({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 1 }, 'reconnect'))
    await handle.ready
    await vi.waitFor(() => { expect(status).toHaveBeenCalledTimes(2) })
    await handle.dispose()
    await ctx.fiber.dispose()
  })

  it('does not overlap a replacement when credentials change during connect setup', async () => {
    const entered: PromiseWithResolvers<void> = Promise.withResolvers()
    const release: PromiseWithResolvers<void> = Promise.withResolvers()
    const ref = credentialRef('MCP_TOKEN')
    let activeConnects = 0
    let overlapped = false
    ctx.provide('credentials', {
      resolve: async () => ({ value: 'synthetic-token.fixture', source: 'fixture' }),
      describe: async () => ({ configured: true, writable: true }),
    })
    mockConnect.mockImplementationOnce(async () => {
      activeConnects += 1
      overlapped ||= activeConnects > 1
      entered.resolve()
      ctx.emit('credentials/reference-updated', ref)
      await release.promise
      activeConnects -= 1
    })
    const handle = startConnection(ctx, bearerConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
    try {
      await entered.promise
      await sleep(20)
      expect(mockConnect).toHaveBeenCalledTimes(1)
      release.resolve()
      await vi.waitFor(() => { expect(mockConnect).toHaveBeenCalledTimes(2) })
      expect(overlapped).toBe(false)
    } finally {
      release.resolve()
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('retires an in-flight discovery before publishing its late result', async () => {
    let token: string | undefined = 'first-token.fixture'
    ctx.provide('credentials', {
      resolve: async () => token === undefined ? undefined : { value: token, source: 'fixture' },
      describe: async () => ({ configured: token !== undefined, writable: true }),
    })
    const listingGate: PromiseWithResolvers<ReturnType<typeof listing>> = Promise.withResolvers()
    mockListTools.mockImplementationOnce(() => listingGate.promise)
    const applying = apply(ctx, bearerConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 2 }))
    await vi.waitFor(() => { expect(mockListTools).toHaveBeenCalledTimes(1) })

    token = 'rotated-token.fixture'
    ctx.emit('credentials/reference-updated', credentialRef('MCP_TOKEN'))
    listingGate.resolve(listing('late'))
    await applying
    await vi.waitFor(() => {
      expect(instances).toHaveLength(2)
      expect(ctx.tools.get('mcp__srv__remote')).toBeDefined()
    })
    expect(ctx.tools.get('mcp__srv__late')).toBeUndefined()
    expect(mockListTools).toHaveBeenCalledTimes(2)
  })

  it('disposes a tool map that finishes registering after the generation retires', async () => {
    mockListTools.mockResolvedValueOnce(listing('first', 'second'))
    const originalRegister = ctx.tools.register.bind(ctx.tools)
    let registrations = 0
    let handle: ReturnType<typeof startConnection> | undefined
    const registerSpy = vi.spyOn(ctx.tools, 'register').mockImplementation((definition) => {
      const dispose = originalRegister(definition)
      registrations++
      if (registrations === 1) void handle?.dispose()
      return dispose
    })
    try {
      handle = startConnection(ctx, stdioConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
      await handle.ready
      await handle.dispose()
      expect(registrations).toBe(2)
      expect(ctx.tools.get('mcp__srv__first')).toBeUndefined()
      expect(ctx.tools.get('mcp__srv__second')).toBeUndefined()
    } finally {
      registerSpy.mockRestore()
      await handle?.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('revokes a bearer credential immediately and stays disconnected until it is re-added', async () => {
    let token: string | undefined = 'first-token.fixture'
    ctx.provide('credentials', {
      resolve: async () => token === undefined ? undefined : { value: token, source: 'fixture' },
      describe: async () => ({ configured: token !== undefined, writable: true }),
    })
    await apply(ctx, bearerConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 2 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    token = undefined
    ctx.emit('credentials/reference-updated', credentialRef('MCP_TOKEN'))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined() })
    await sleep(30)
    expect(instances).toHaveLength(1)
    expect(mockConnect).toHaveBeenCalledTimes(1)
    expect(mockListTools).toHaveBeenCalledTimes(1)

    token = 're-added-token.fixture'
    ctx.emit('credentials/reference-updated', credentialRef('MCP_TOKEN'))
    await vi.waitFor(() => {
      expect(instances).toHaveLength(2)
      expect(ctx.tools.get('mcp__srv__remote')).toBeDefined()
    })
    expect(mockConnect).toHaveBeenCalledTimes(2)
  })

  it('resets an exhausted retry budget when a bearer credential is re-added', async () => {
    let token: string | undefined = 'first-token.fixture'
    ctx.provide('credentials', {
      resolve: async () => token === undefined ? undefined : { value: token, source: 'fixture' },
      describe: async () => ({ configured: token !== undefined, writable: true }),
    })
    await apply(ctx, bearerConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 1 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    mockConnect.mockRejectedValue(new Error('server gone'))
    instances[0]!.onclose?.()
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined() })
    expect(instances).toHaveLength(2)
    expect(mockConnect).toHaveBeenCalledTimes(2)

    mockConnect.mockResolvedValue(undefined)
    token = 'recovered-token.fixture'
    ctx.emit('credentials/reference-updated', credentialRef('MCP_TOKEN'))
    await vi.waitFor(() => {
      expect(instances).toHaveLength(3)
      expect(ctx.tools.get('mcp__srv__remote')).toBeDefined()
    })
    expect(mockConnect).toHaveBeenCalledTimes(3)
  })

  it('closes the retired transport before reconnecting after back-to-back credential changes', async () => {
    ctx.provide('credentials', {
      resolve: async () => ({ value: 'synthetic-token.fixture', source: 'fixture' }),
      describe: async () => ({ configured: true, writable: true }),
    })
    const handle = startConnection(ctx, bearerConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
    const release: PromiseWithResolvers<void> = Promise.withResolvers()
    try {
      await handle.ready
      mockClose.mockImplementation(async function (this: { onclose?: () => void }) {
        await release.promise
        this.onclose?.()
      })
      const ref = credentialRef('MCP_TOKEN')
      ctx.emit('credentials/reference-updated', ref)
      ctx.emit('credentials/reference-updated', ref)
      await vi.waitFor(() => { expect(mockClose).toHaveBeenCalledTimes(1) })
      expect(instances).toHaveLength(1)
      release.resolve()
      await vi.waitFor(() => { expect(instances).toHaveLength(2) })
    } finally {
      release.resolve()
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('discards a credential availability result that predates revocation', async () => {
    const available: PromiseWithResolvers<boolean> = Promise.withResolvers()
    const status = vi.fn<() => Promise<boolean>>().mockReturnValueOnce(available.promise).mockResolvedValue(false)
    ctx.provide('credentials', {
      resolve: async () => await status() ? { value: 'synthetic-token.fixture', source: 'fixture' } : undefined,
      describe: async () => ({ configured: await status(), writable: true }),
    })
    const handle = startConnection(ctx, bearerConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
    try {
      await handle.ready
      const ref = credentialRef('MCP_TOKEN')
      ctx.emit('credentials/reference-updated', ref)
      await vi.waitFor(() => { expect(status).toHaveBeenCalledTimes(1) })
      ctx.emit('credentials/reference-updated', ref)
      available.resolve(true)
      await vi.waitFor(() => { expect(status).toHaveBeenCalledTimes(2) })
      expect(mockConnect).toHaveBeenCalledTimes(1)
      expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
    } finally {
      available.resolve(false)
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('stays disconnected when the configured credential provider is unavailable', async () => {
    await apply(ctx, bearerConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 1 }))
    ctx.emit('credentials/reference-updated', credentialRef('MCP_TOKEN'))
    await sleep(30)
    expect(mockConnect).not.toHaveBeenCalled()
    expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
  })

  it('stays disconnected when resolving the changed credential fails', async () => {
    const { warns } = captureLogs(ctx)
    ctx.provide('credentials', {
      resolve: async () => ({ value: 'synthetic-token.fixture', source: 'fixture' }),
      describe: async () => { throw new Error('synthetic sensitive diagnostic') },
    })
    await apply(ctx, bearerConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 1 }))
    ctx.emit('credentials/reference-updated', credentialRef('MCP_TOKEN'))
    await vi.waitFor(() => {
      expect(warns.some(line => line.includes('could not read the bearer credential status'))).toBe(true)
    })
    expect(mockConnect).toHaveBeenCalledTimes(1)
    expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
    expect(warns.join(' ')).not.toContain('synthetic sensitive diagnostic')
  })

  it('silences a credential status failure after disposal begins', async () => {
    const { warns } = captureLogs(ctx)
    const entered = Promise.withResolvers<undefined>()
    const status = Promise.withResolvers<{ configured: boolean; writable: boolean }>()
    ctx.provide('credentials', {
      resolve: async () => ({ value: 'synthetic-token.fixture', source: 'fixture' }),
      describe: async () => {
        entered.resolve(undefined)
        return status.promise
      },
    })
    const handle = startConnection(ctx, bearerConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
    try {
      await handle.ready
      ctx.emit('credentials/reference-updated', credentialRef('MCP_TOKEN'))
      await entered.promise
      const disposal = handle.dispose()
      status.reject(new Error('credential provider stopped'))
      await disposal
      expect(mockConnect).toHaveBeenCalledTimes(1)
      expect(warns).toEqual([])
    } finally {
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('bounds a hanging credential status lookup during disposal', async () => {
    vi.useFakeTimers()
    const entered: PromiseWithResolvers<void> = Promise.withResolvers()
    const release: PromiseWithResolvers<{ configured: boolean; writable: boolean }> = Promise.withResolvers()
    const handle = (() => {
      ctx.provide('credentials', {
        resolve: async () => ({ value: 'synthetic-token.fixture', source: 'fixture' }),
        describe: async () => {
          entered.resolve()
          return release.promise
        },
      })
      return startConnection(ctx, bearerConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
    })()
    try {
      await handle.ready
      ctx.emit('credentials/reference-updated', credentialRef('MCP_TOKEN'))
      await entered.promise
      const disposing = handle.dispose()
      await vi.advanceTimersByTimeAsync(5_000)
      await disposing
      expect(mockConnect).toHaveBeenCalledTimes(1)
    } finally {
      release.resolve({ configured: true, writable: true })
      await handle.dispose()
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('warns and stays disconnected when credential status never responds', async () => {
    vi.useFakeTimers()
    const { warns } = captureLogs(ctx)
    const entered: PromiseWithResolvers<void> = Promise.withResolvers()
    const release: PromiseWithResolvers<{ configured: boolean; writable: boolean }> = Promise.withResolvers()
    ctx.provide('credentials', {
      resolve: async () => ({ value: 'synthetic-token.fixture', source: 'fixture' }),
      describe: async () => {
        entered.resolve()
        return release.promise
      },
    })
    const handle = startConnection(ctx, bearerConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
    try {
      await handle.ready
      ctx.emit('credentials/reference-updated', credentialRef('MCP_TOKEN'))
      await entered.promise
      await vi.advanceTimersByTimeAsync(5_000)
      expect(warns.some(line => line.includes('bearer credential status did not respond'))).toBe(true)
      expect(mockConnect).toHaveBeenCalledTimes(1)
    } finally {
      release.resolve({ configured: true, writable: true })
      await handle.dispose()
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('does not overlap a replacement when the retired transport never confirms close', async () => {
    vi.useFakeTimers()
    try {
      const { errors } = captureLogs(ctx)
      let token: string | undefined = 'first-token.fixture'
      ctx.provide('credentials', {
        resolve: async () => token === undefined ? undefined : { value: token, source: 'fixture' },
        describe: async () => ({ configured: token !== undefined, writable: true }),
      })
      const handle = startConnection(ctx, bearerConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
      await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })
      mockClose.mockResolvedValue(undefined)
      token = 'rotated-token.fixture'
      ctx.emit('credentials/reference-updated', credentialRef('MCP_TOKEN'))
      await vi.advanceTimersByTimeAsync(5_000)
      await vi.waitFor(() => {
        expect(errors.some(line => line.includes('staying disconnected to avoid overlapping generations'))).toBe(true)
      })
      expect(mockConnect).toHaveBeenCalledTimes(1)
      const disposing = handle.dispose()
      await vi.advanceTimersByTimeAsync(5_000)
      await disposing
      expect(mockClose).toHaveBeenCalledTimes(2)
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('retries a close that becomes unconfirmed while disposal is already waiting', async () => {
    vi.useFakeTimers()
    try {
      let token = 'first-token.fixture'
      ctx.provide('credentials', {
        resolve: async () => ({ value: token, source: 'fixture' }),
        describe: async () => ({ configured: true, writable: true }),
      })
      const handle = startConnection(ctx, bearerConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
      await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })
      mockClose.mockResolvedValue(undefined)
      token = 'rotated-token.fixture'
      ctx.emit('credentials/reference-updated', credentialRef('MCP_TOKEN'))
      const disposing = handle.dispose()
      await vi.advanceTimersByTimeAsync(5_000)
      await vi.advanceTimersByTimeAsync(5_000)
      await disposing
      expect(mockConnect).toHaveBeenCalledTimes(1)
      expect(mockClose).toHaveBeenCalledTimes(2)
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('does not reconnect after the owning plugin unloads', async () => {
    let token: string | undefined = 'first-token.fixture'
    ctx.provide('credentials', {
      resolve: async () => token === undefined ? undefined : { value: token, source: 'fixture' },
      describe: async () => ({ configured: token !== undefined, writable: true }),
    })
    await apply(ctx, bearerConfig())
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })
    await ctx.fiber.dispose()
    const connects = mockConnect.mock.calls.length
    token = 'after-unload.fixture'
    ctx.emit('credentials/reference-updated', credentialRef('MCP_TOKEN'))
    await sleep(30)
    expect(mockConnect).toHaveBeenCalledTimes(connects)
    expect(mockListTools).toHaveBeenCalledTimes(1)
  })

  it('stops at the failure cap, unregisters the tools, and reports final failure', async () => {
    const { warns, errors } = captureLogs(ctx)
    await apply(ctx, stdioConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 2 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    mockConnect.mockRejectedValue(new Error('server gone'))
    // A failing close on the failed attempt's cleanup must not break the loop.
    mockClose.mockImplementation(function (this: { onclose?: () => void }) {
      this.onclose?.()
      return Promise.reject(new Error('already closed'))
    })
    instances[0]!.onclose?.()

    await vi.waitFor(() => {
      expect(errors.some(line => line.includes('giving up after 2 consecutive failed reconnect attempts'))).toBe(true)
    })
    // Stale tools do not leak past final failure.
    expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
    // Initial connect + exactly maxAttempts reconnect attempts.
    expect(mockConnect).toHaveBeenCalledTimes(3)
    expect(warns.some(line => line.includes('connection attempt failed: Error: server gone'))).toBe(true)
    expect(warns.some(line => line.includes('connection failed; retrying in 4ms (attempt 2/2)'))).toBe(true)
    await sleep(30)
    expect(mockConnect).toHaveBeenCalledTimes(3)
  })

  it('gives up behind an in-flight re-sync and removes the generation it publishes', async () => {
    const { errors } = captureLogs(ctx)
    await apply(ctx, stdioConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 1 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    const gate: PromiseWithResolvers<unknown> = Promise.withResolvers()
    mockListTools.mockImplementation(() => gate.promise)
    const handler = mockSetNotificationHandler.mock.calls[0]![1] as () => void
    handler()
    await vi.waitFor(() => { expect(mockListTools).toHaveBeenCalledTimes(2) })

    mockConnect.mockRejectedValue(new Error('server gone'))
    instances[0]!.onclose?.()
    await vi.waitFor(() => {
      expect(errors.some(line => line.includes('giving up after 1 consecutive failed reconnect attempts'))).toBe(true)
    })

    gate.resolve(listing('late'))
    await vi.waitFor(() => {
      expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
      expect(ctx.tools.get('mcp__srv__late')).toBeUndefined()
    })
    expect(mockConnect).toHaveBeenCalledTimes(2)
  })

  it('does not start a replacement until a failed generation reports that it closed', async () => {
    const { warns } = captureLogs(ctx)
    mockConnect.mockRejectedValueOnce(new Error('initialize failed'))
    // Model the SDK's fire-and-forget close after initialize fails: the
    // harness's second close call returns, but the child has not exited yet.
    mockClose.mockResolvedValue(undefined)

    const applying = apply(ctx, stdioConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 2 }))
    await vi.waitFor(() => { expect(mockClose).toHaveBeenCalled() })
    await sleep(30)
    expect(instances).toHaveLength(1)

    instances[0]!.onclose?.()
    await applying
    await vi.waitFor(() => { expect(instances).toHaveLength(2) })
    expect(warns.some(line => line.includes('connection failed; retrying in 2ms (attempt 1/2)'))).toBe(true)
  })

  it('stops reconnecting when a failed generation never reports that it closed', async () => {
    vi.useFakeTimers()
    try {
      const { errors } = captureLogs(ctx)
      mockConnect.mockRejectedValue(new Error('initialize failed'))
      mockClose.mockResolvedValue(undefined)

      const handle = startConnection(ctx, stdioConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 2 }), resolveReconnectPolicy(undefined, 'reconnect'))
      await vi.advanceTimersByTimeAsync(5_000)
      await handle.ready

      expect(instances).toHaveLength(1)
      expect(errors.some(line => line.includes('reconnect stopped to avoid overlapping server processes'))).toBe(true)
      const disposing = handle.dispose()
      await vi.advanceTimersByTimeAsync(5_000)
      await disposing
      expect(mockClose).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('suppresses retry reporting when disposal owns a pending connect rejection', async () => {
    const { warns } = captureLogs(ctx)
    const gate: PromiseWithResolvers<void> = Promise.withResolvers()
    mockConnect.mockImplementation(() => gate.promise)
    const handle = startConnection(ctx, stdioConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
    await vi.waitFor(() => { expect(instances).toHaveLength(1) })

    const disposing = handle.dispose()
    gate.reject(new Error('disposed connect'))
    await disposing
    await handle.ready

    expect(warns.some(line => line.includes('connection attempt failed'))).toBe(false)
    expect(instances).toHaveLength(1)
  })

  it('stops reconnecting when disposal overlaps failed-generation cleanup', async () => {
    vi.useFakeTimers()
    const entered: PromiseWithResolvers<void> = Promise.withResolvers()
    const closed: PromiseWithResolvers<void> = Promise.withResolvers()
    const { warns } = captureLogs(ctx)
    mockConnect.mockRejectedValue(new Error('initialize failed'))
    mockClose.mockImplementation(async function (this: { onclose?: () => void }) {
      entered.resolve()
      await closed.promise
      this.onclose?.()
    })
    const handle = startConnection(ctx, stdioConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
    try {
      await entered.promise
      expect(warns.some(line => line.includes('connection attempt failed'))).toBe(true)
      const disposing = handle.dispose()
      closed.resolve()
      await disposing
      await handle.ready
      await vi.runAllTimersAsync()
      expect(instances).toHaveLength(1)
      expect(mockListTools).not.toHaveBeenCalled()
      expect(warns.some(line => line.includes('retrying'))).toBe(false)
    } finally {
      closed.resolve()
      await handle.dispose()
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['connect', 'discovery'] as const)('bounds disposal during %s when the transport never reports closure', async (phase) => {
    vi.useFakeTimers()
    try {
      const { errors } = captureLogs(ctx)
      const gate: PromiseWithResolvers<void> = Promise.withResolvers()
      if (phase === 'connect') mockConnect.mockImplementation(() => gate.promise)
      else mockListTools.mockImplementation(() => gate.promise.then(() => listing('late')))
      mockClose.mockResolvedValue(undefined)
      const handle = startConnection(ctx, stdioConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
      await vi.advanceTimersByTimeAsync(0)

      const disposing = handle.dispose()
      await vi.advanceTimersByTimeAsync(5_000)
      gate.resolve()
      await vi.advanceTimersByTimeAsync(5_000)
      await disposing

      expect(mockListTools).toHaveBeenCalledTimes(phase === 'connect' ? 0 : 1)
      expect(ctx.tools.get('mcp__srv__late')).toBeUndefined()
      expect(errors.some(line => line.includes('server shutdown may be incomplete'))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes a transport that attaches after disposal starts', async () => {
    const gate: PromiseWithResolvers<void> = Promise.withResolvers()
    mockConnect.mockImplementation(function (this: { transport: object | undefined }) {
      this.transport = undefined
      return gate.promise.then(() => { this.transport = {} })
    })
    const handle = startConnection(ctx, stdioConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
    const disposing = handle.dispose()
    gate.resolve()
    await disposing
    expect(mockClose).toHaveBeenCalledTimes(1)
    expect(mockListTools).not.toHaveBeenCalled()
  })

  it('checks closure after an unattached transport close fails', async () => {
    mockStdioClose.mockRejectedValueOnce(new Error('transport already closed'))
    const handle = startConnection(ctx, stdioConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
    await handle.ready
    instances[0]!.transport = undefined
    await handle.dispose()
    expect(mockStdioClose).toHaveBeenCalledTimes(1)
  })

  it('discards a queued tool refresh when disposal starts before it runs', async () => {
    const handle = startConnection(ctx, stdioConfig(), resolveReconnectPolicy(undefined, 'reconnect'))
    await handle.ready
    const notify = mockSetNotificationHandler.mock.calls[0]![1] as () => void
    notify()
    await handle.dispose()
    expect(mockListTools).toHaveBeenCalledTimes(1)
    expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
  })

  it('dispose during the backoff wait cancels the pending reconnect', async () => {
    await apply(ctx, stdioConfig({ initialDelayMs: 60_000, maxDelayMs: 60_000, maxAttempts: 5 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    instances[0]!.onclose?.()
    // Now waiting out a 60s backoff; disposal must return promptly anyway.
    await ctx.fiber.dispose()
    await sleep(30)
    expect(mockConnect).toHaveBeenCalledTimes(1)
    expect(instances).toHaveLength(1)
  })

  it('a transport close after dispose schedules nothing', async () => {
    const fiber = ctx.plugin({ name: 'mcp-client', inject: ['tools'], apply }, stdioConfig())
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    await fiber.dispose()
    expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()

    // The disposer's client.close() fires onclose in the real SDK.
    instances[0]!.onclose?.()
    await sleep(30)
    expect(instances).toHaveLength(1)
    expect(mockConnect).toHaveBeenCalledTimes(1)
  })

  it('reconnect disabled keeps the registered tools and reports manual recovery', async () => {
    const { errors } = captureLogs(ctx)
    await apply(ctx, stdioConfig({ enabled: false }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    instances[0]!.onclose?.()
    await sleep(30)
    expect(mockConnect).toHaveBeenCalledTimes(1)
    // Pre-reconnect contract: the generation stays registered until disposal.
    expect(ctx.tools.get('mcp__srv__remote')).toBeDefined()
    expect(errors.some(line => line.includes('connection lost and reconnect is disabled'))).toBe(true)
  })
  it('reconnect disabled after a failed initial connect reports no registered tools', async () => {
    const { errors } = captureLogs(ctx)
    mockConnect.mockRejectedValue(new Error('refused'))
    await apply(ctx, stdioConfig({ enabled: false }))
    await sleep(30)
    expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
    expect(errors.some(line => line.includes('connection failed and reconnect is disabled'))).toBe(true)
    expect(errors.some(line => line.includes('no tools were registered'))).toBe(true)
  })

  it('an uptime past the stability window resets the attempt budget', async () => {
    const { errors } = captureLogs(ctx)
    await apply(ctx, stdioConfig({ initialDelayMs: 2, maxDelayMs: 30, maxAttempts: 1 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    instances[0]!.onclose?.()
    await vi.waitFor(() => { expect(instances).toHaveLength(2) })
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    // Outlive the stability window (= maxDelayMs), then crash again: the
    // budget restarts at attempt 1 instead of exceeding maxAttempts.
    await sleep(40)
    instances[1]!.onclose?.()
    await vi.waitFor(() => { expect(instances).toHaveLength(3) })
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })
    expect(errors).toHaveLength(0)
  })

  it('a crash loop with briefly successful connects still exhausts the cap', async () => {
    const { errors } = captureLogs(ctx)
    await apply(ctx, stdioConfig({ initialDelayMs: 2, maxDelayMs: 10_000, maxAttempts: 1 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    // Crash, recover (attempt 1 of 1), crash again well inside the stability
    // window: the successful connect must not launder the budget.
    instances[0]!.onclose?.()
    await vi.waitFor(() => { expect(instances).toHaveLength(2) })
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })
    instances[1]!.onclose?.()

    await vi.waitFor(() => {
      expect(errors.some(line => line.includes('giving up after 1 consecutive failed reconnect attempts'))).toBe(true)
    })
    expect(instances).toHaveLength(2)
    expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
  })

  it('a connect rejection racing its own transport close schedules exactly one retry per attempt', async () => {
    const { errors } = captureLogs(ctx)
    await apply(ctx, stdioConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 3 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    // Each reconnect attempt sees the stdio transport die (onclose) AND its
    // connect() reject — the real SDK emits both for a spawn failure.
    mockConnect.mockImplementation(async () => {
      instances.at(-1)!.onclose?.()
      throw new Error('spawn failed')
    })
    instances[0]!.onclose?.()

    await vi.waitFor(() => {
      expect(errors.some(line => line.includes('giving up after 3 consecutive failed reconnect attempts'))).toBe(true)
    })
    // Initial generation + exactly one generation per budgeted attempt: a
    // double-scheduled retry would create more.
    expect(instances).toHaveLength(4)
    expect(errors.filter(line => line.includes('giving up')).length).toBe(1)
  })

  it('a transport that closes during a resolving connect registers nothing from the dead generation', async () => {
    await apply(ctx, stdioConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 2 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })
    expect(mockListTools).toHaveBeenCalledTimes(1)

    mockConnect.mockImplementation(async () => {
      instances.at(-1)!.onclose?.()
    })
    instances[0]!.onclose?.()

    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined() })
    // The dead generations never reached tool discovery.
    expect(mockListTools).toHaveBeenCalledTimes(1)
  })

  it('dispose during an in-flight initial sync quiesces without leaking tools', async () => {
    const fiber = ctx.plugin({ name: 'mcp-client', inject: ['tools'], apply }, stdioConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 5 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    // Block the reconnect attempt's tool discovery until after dispose starts.
    const gate: PromiseWithResolvers<unknown> = Promise.withResolvers()
    mockListTools.mockImplementation(() => gate.promise)
    instances[0]!.onclose?.()
    await vi.waitFor(() => { expect(mockListTools).toHaveBeenCalledTimes(2) })

    const disposing = fiber.dispose()
    await sleep(10)
    gate.resolve(listing('late'))
    await disposing

    // The late sync's swap ran, then disposal unregistered its result: no
    // generation survives the plugin.
    expect(ctx.tools.get('mcp__srv__remote')).toBeUndefined()
    expect(ctx.tools.get('mcp__srv__late')).toBeUndefined()
  })

  it('a re-sync failing because dispose closed the transport stays silent', async () => {
    const { errors } = captureLogs(ctx)
    const fiber = ctx.plugin({ name: 'mcp-client', inject: ['tools'], apply }, stdioConfig())
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    const gate: PromiseWithResolvers<unknown> = Promise.withResolvers()
    mockListTools.mockImplementation(() => gate.promise)
    const handler = mockSetNotificationHandler.mock.calls[0]![1] as () => void
    handler()
    await vi.waitFor(() => { expect(mockListTools).toHaveBeenCalledTimes(2) })

    const disposing = fiber.dispose()
    await sleep(10)
    gate.reject(new Error('Connection closed'))
    await disposing

    expect(errors.some(line => line.includes('tool re-sync failed'))).toBe(false)
  })

  it('a stale notification handler from a replaced generation is ignored', async () => {
    await apply(ctx, stdioConfig({ initialDelayMs: 2, maxDelayMs: 8, maxAttempts: 5 }))
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })

    instances[0]!.onclose?.()
    await vi.waitFor(() => { expect(instances).toHaveLength(2) })
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__remote')).toBeDefined() })
    const listCalls = mockListTools.mock.calls.length

    const staleHandler = mockSetNotificationHandler.mock.calls[0]![1] as () => void
    staleHandler()
    expect(mockListTools).toHaveBeenCalledTimes(listCalls)
  })
})

// ---- Policy resolution ----

describe('resolveReconnectPolicy', () => {
  const path = 'mcp-client(srv): reconnect'

  it('resolves omission to the defaults, frozen', () => {
    const policy = resolveReconnectPolicy(undefined, path)
    expect(policy).toEqual(RECONNECT_DEFAULTS)
    expect(Object.isFrozen(policy)).toBe(true)
  })

  it('keeps explicit values', () => {
    expect(resolveReconnectPolicy(
      { enabled: false, initialDelayMs: 1, maxDelayMs: 2, maxAttempts: 7 },
      path,
    )).toEqual({ enabled: false, initialDelayMs: 1, maxDelayMs: 2, maxAttempts: 7 })
  })

  it('rejects unknown keys', () => {
    expect(() => resolveReconnectPolicy({ jitterRatio: 0.5 } as never, path))
      .toThrow(/reconnect\.jitterRatio is not a reconnect option/)
  })

  it('rejects out-of-range delays', () => {
    expect(() => resolveReconnectPolicy({ initialDelayMs: 0 }, path)).toThrow(/initialDelayMs must be a positive finite number/)
    expect(() => resolveReconnectPolicy({ initialDelayMs: Number.POSITIVE_INFINITY }, path)).toThrow(/initialDelayMs/)
    expect(() => resolveReconnectPolicy({ maxDelayMs: -1 }, path)).toThrow(/maxDelayMs must be a positive finite number/)
  })

  it('rejects an initial delay above the ceiling', () => {
    expect(() => resolveReconnectPolicy({ initialDelayMs: 100, maxDelayMs: 5 }, path))
      .toThrow(/initialDelayMs must be less than or equal to maxDelayMs/)
  })

  it('rejects non-positive-integer attempt caps', () => {
    expect(() => resolveReconnectPolicy({ maxAttempts: 0 }, path)).toThrow(/maxAttempts must be a positive integer/)
    expect(() => resolveReconnectPolicy({ maxAttempts: 1.5 }, path)).toThrow(/maxAttempts must be a positive integer/)
  })

  it('apply fails loud at load on a misconfigured reconnect', async () => {
    const ctx = await mountRegistry()
    await expect(apply(ctx, stdioConfig({ initialDelayMs: 100, maxDelayMs: 5 })))
      .rejects.toThrow(/initialDelayMs must be less than or equal to maxDelayMs/)
  })
})
