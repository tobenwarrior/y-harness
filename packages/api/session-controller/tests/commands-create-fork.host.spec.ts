import { Context } from '@yharness/cordis'
import AgentRegistry from '@yharness/agent'
import type { Agent, AgentHandle, CreateAgentOptions } from '@yharness/agent'
import type {} from '@yharness/agent-preset-registry'
import { createUserMessage } from '@yharness/llm'
import SessionStore, { SessionId } from '@yharness/session'
import { RemoteError } from '@yharness/typert-protocol'
import type { Workspace, WorkspaceId } from '@yharness/workspace'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ApiSessionAgentController,
  ApiSessionCwdConflict,
} from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import type { SessionWorktreeManager } from '../src/worktree.ts'
import { installSessionReadTestServices, testSessionPersistence } from './test-remote.ts'

const testDirectories = new Set<string>()

afterEach(() => {
  for (const directory of testDirectories) rmSync(directory, { recursive: true, force: true })
  testDirectories.clear()
})

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'yh-session-worktree-test-'))
  testDirectories.add(directory)
  return realpathSync(directory)
}

async function expectFailure(operation: Promise<unknown>, code: string): Promise<void> {
  await expect(operation).rejects.toMatchObject({ code })
}

function controllerAgents(overrides: object = {}): ApiSessionAgentController {
  return {
    ensureSession: () => Promise.resolve(),
    composeAgent: () => Promise.resolve({ setup: () => {} }),
    presetForSession: () => undefined,
    presetForObservation: () => undefined,
    ...overrides,
  } as unknown as ApiSessionAgentController
}

async function baseContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  installSessionReadTestServices(ctx)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
    saveSelection: () => Promise.resolve(),
  } as never)
  return ctx
}

describe('Session creation failures', () => {
  it('mints an identity with the default cwd when no explicit target is supplied', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
    const ensureSession = vi.fn((sessionId: SessionId, cwd: string) => {
      const session = ctx.sessions.create(sessionId, { meta: { cwd } })
      return Promise.resolve({ id: sessionId, session } as Agent)
    })
    const controller = new SessionCommandController(
      ctx,
      controllerAgents({ ensureSession }),
      '/default-workspace',
    )

    const created = await controller.create({})

    expect(created.sessionId).toMatch(/^session-/)
    expect(created).not.toHaveProperty('agentPreset')
    expect(ensureSession).toHaveBeenCalledWith(
      created.sessionId,
      '/default-workspace',
      false,
      undefined,
      undefined,
    )
    await ctx.fiber.dispose()
  })

  it('maps missing Workspaces and attachment failures', async () => {
    const missing = await baseContext()
    missing.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
    const missingController = new SessionCommandController(
      missing,
      controllerAgents(),
      '/default',
    )
    await expectFailure(missingController.create({
      workspaceId: 'missing' as WorkspaceId,
    }), 'workspace/not-found')
    await missing.fiber.dispose()

    const failed = await baseContext()
    const workspace = {
      id: 'workspace-1' as WorkspaceId,
      path: '/workspace',
      attachSession: () => Promise.reject(new Error('read-only workspace')),
    } as unknown as Workspace
    failed.provide('workspaceRegistry', {
      get: () => workspace,
      list: () => [workspace],
    } as never)
    const failedController = new SessionCommandController(
      failed,
      controllerAgents(),
      '/default',
    )
    await expectFailure(failedController.create({
      sessionId: SessionId('workspace-session'),
      workspaceId: workspace.id,
    }), 'session/workspace-attach-failed')
    await failed.fiber.dispose()
  })

  it.each([
    {
      error: new RemoteError(
        'agent-preset/invalid',
        'agent-presets: preset "broken" failed to mount: invalid composition',
        { agentPreset: 'broken', reason: 'invalid composition' },
      ),
      code: 'agent-preset/invalid',
    },
    {
      error: new ApiSessionCwdConflict(SessionId('cwd-less'), '/requested', undefined),
      code: 'session/conflict',
    },
    {
      error: new ApiSessionCwdConflict(SessionId('wrong-cwd'), '/requested', '/stored'),
      code: 'session/conflict',
    },
    {
      error: Object.assign(new Error('writer already held'), { name: 'SessionAlreadyOwnedError' }),
      code: 'session/writer-held',
    },
    {
      error: new Error('factory unavailable'),
      code: 'gateway/internal',
    },
  ])('maps $code creation failures', async ({ error, code }) => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
    const controller = new SessionCommandController(
      ctx,
      controllerAgents({ ensureSession: () => Promise.reject(error) }),
      '/default',
    )

    await expectFailure(controller.create({
      sessionId: SessionId('failed-create'), cwd: '/requested',
    }), code)
    await ctx.fiber.dispose()
  })

  it('rejects contradictory create targets', async () => {
    const ctx = await baseContext()
    const controller = new SessionCommandController(ctx, controllerAgents(), '/default')

    await expectFailure(controller.create({
      workspaceId: 'workspace-1' as WorkspaceId,
      cwd: '/workspace',
    }), 'gateway/bad-request')
    await ctx.fiber.dispose()
  })

  it('passes an explicit model route to a new Session without reading the global default', async () => {
    const ctx = await baseContext()
    const currentSelection = vi.spyOn(ctx.agentDefaultModel, 'currentSelection')
    ctx.provide('llm', {
      listProviders: () => [{ id: 'explicit-provider', name: 'Explicit' }],
      listModels: () => Promise.resolve([{ id: 'explicit-model', name: 'Explicit Model' }]),
      resolveCallConfig: (config: Record<string, unknown>) => Promise.resolve(config),
    } as never)
    ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
    const ensureSession = vi.fn((sessionId: SessionId, cwd: string) => {
      const session = ctx.sessions.create(sessionId, { meta: { cwd } })
      return Promise.resolve({ id: sessionId, session } as Agent)
    })
    const controller = new SessionCommandController(
      ctx,
      controllerAgents({ ensureSession }),
      '/default-workspace',
    )

    const created = await controller.create({
      cwd: '/requested',
      modelSelection: { provider: 'explicit-provider', model: 'explicit-model' },
    })

    expect(created.modelSelection).toEqual({ provider: 'explicit-provider', model: 'explicit-model' })
    expect(ensureSession).toHaveBeenCalledWith(
      created.sessionId,
      '/requested',
      false,
      undefined,
      undefined,
      { provider: 'explicit-provider', model: 'explicit-model' },
    )
    expect(currentSelection).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('rejects an explicit route when adopting an existing Session id', async () => {
    const ctx = await baseContext()
    const controller = new SessionCommandController(ctx, controllerAgents(), '/default')

    await expectFailure(controller.create({
      sessionId: SessionId('existing'),
      modelSelection: { provider: 'provider', model: 'model' },
    }), 'gateway/bad-request')
    await ctx.fiber.dispose()
  })

  it('creates an isolated worktree and uses its path without attaching the source workspace', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
    const sourceDirectory = temporaryDirectory()
    const checkoutDirectory = temporaryDirectory()
    const worktree = {
      kind: 'created' as const,
      path: checkoutDirectory,
      branch: 'dsh/fork/fix-route-session',
      repositoryRoot: sourceDirectory,
      baseCommit: '0123456789abcdef',
    }
    const worktrees: SessionWorktreeManager = {
      create: vi.fn(async () => worktree),
      remove: vi.fn(async () => ({ kind: 'removed' as const })),
    }
    const ensureSession = vi.fn((sessionId: SessionId, cwd: string) => {
      const session = ctx.sessions.create(sessionId, { meta: { cwd } })
      return Promise.resolve({ id: sessionId, session } as Agent)
    })
    const controller = new SessionCommandController(
      ctx,
      controllerAgents({ ensureSession }),
      '/default',
      worktrees,
    )

    const created = await controller.create({ cwd: sourceDirectory, worktree: { label: 'Fix route' } })

    expect(created.worktree).toEqual({
      path: worktree.path,
      branch: worktree.branch,
      repositoryRoot: worktree.repositoryRoot,
      baseCommit: worktree.baseCommit,
    })
    expect(created.worktree).not.toHaveProperty('kind')
    expect(worktrees.create).toHaveBeenCalledWith(
      sourceDirectory,
      'Fix route',
      created.sessionId.slice('session-'.length),
      expect.any(AbortSignal),
    )
    expect(ensureSession).toHaveBeenCalledWith(
      created.sessionId,
      checkoutDirectory,
      false,
      undefined,
      undefined,
      undefined,
      created.worktree,
    )
    expect(worktrees.remove).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('links an isolated worker to an ordinary parent Session without subagent ownership', async () => {
    const ctx = await baseContext()
    const sourceDirectory = temporaryDirectory()
    const sourceWorkspace = { id: 'bot-project' as WorkspaceId, path: sourceDirectory }
    ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [sourceWorkspace] } as never)
    const checkoutDirectory = temporaryDirectory()
    const worktree = {
      kind: 'created' as const,
      path: checkoutDirectory,
      branch: 'yh/session/worker-session',
      repositoryRoot: sourceDirectory,
      baseCommit: '0123456789abcdef',
    }
    const worktrees: SessionWorktreeManager = {
      create: vi.fn(async () => worktree),
      remove: vi.fn(async () => ({ kind: 'removed' as const })),
    }
    const parentSessionId = SessionId('bot-parent')
    ctx.provide('sessionWorkerOwner', {
      ownerForSession: vi.fn(async (sessionId: SessionId) => (
        sessionId === parentSessionId ? { botId: 'bot-1', cwd: sourceDirectory } : undefined
      )),
    })
    const ensureSession = vi.fn((sessionId: SessionId, cwd: string) => {
      const session = ctx.sessions.create(sessionId, { meta: { cwd } })
      return Promise.resolve({ id: sessionId, session } as Agent)
    })
    const controller = new SessionCommandController(
      ctx,
      controllerAgents({ ensureSession }),
      '/default',
      worktrees,
    )

    const created = await controller.create({
      cwd: sourceDirectory,
      worktree: {
        label: 'worker-session',
        workerBotId: 'bot-1',
        workerParentSessionId: parentSessionId,
      },
    })

    expect(ensureSession).toHaveBeenCalledWith(
      created.sessionId,
      checkoutDirectory,
      false,
      undefined,
      undefined,
      undefined,
      created.worktree,
    )
    expect(created.sessionId).not.toBe(parentSessionId)
    expect(created.worktree).toMatchObject({ workerBotId: 'bot-1', workerLabel: 'worker-session', workspaceId: sourceWorkspace.id })
    expect(ctx.sessions.get(created.sessionId)?.header.parentSession).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('rejects an unvalidated Bot worker claim before creating a checkout', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
    const sourceDirectory = temporaryDirectory()
    const worktrees: SessionWorktreeManager = {
      create: vi.fn(),
      remove: vi.fn(async () => ({ kind: 'removed' as const })),
    }
    ctx.provide('sessionWorkerOwner', {
      ownerForSession: vi.fn(async () => undefined),
    })
    const controller = new SessionCommandController(
      ctx,
      controllerAgents(),
      '/default',
      worktrees,
    )

    await expectFailure(controller.create({
      cwd: sourceDirectory,
      worktree: {
        label: 'unowned-worker',
        workerBotId: 'bot-1',
        workerParentSessionId: SessionId('not-a-bot-session'),
      },
    }), 'session/worktree-unavailable')
    expect(worktrees.create).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('preserves a selected workspace subdirectory inside the isolated checkout', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
    const sourceDirectory = temporaryDirectory()
    const selectedDirectory = join(sourceDirectory, 'packages', 'web')
    mkdirSync(selectedDirectory, { recursive: true })
    const checkoutDirectory = temporaryDirectory()
    const checkoutSelectedDirectory = join(checkoutDirectory, 'packages', 'web')
    mkdirSync(checkoutSelectedDirectory, { recursive: true })
    const worktree = {
      kind: 'created' as const,
      path: checkoutDirectory,
      branch: 'yh/session/web-session',
      repositoryRoot: sourceDirectory,
      baseCommit: '0123456789abcdef',
    }
    const worktrees: SessionWorktreeManager = {
      create: vi.fn(async () => worktree),
      remove: vi.fn(async () => ({ kind: 'removed' as const })),
    }
    const ensureSession = vi.fn((sessionId: SessionId, cwd: string) => {
      const session = ctx.sessions.create(sessionId, { meta: { cwd } })
      return Promise.resolve({ id: sessionId, session } as Agent)
    })
    const controller = new SessionCommandController(
      ctx,
      controllerAgents({ ensureSession }),
      '/default',
      worktrees,
    )

    const created = await controller.create({
      cwd: selectedDirectory,
      worktree: { label: 'Web session' },
    })

    expect(created.worktree?.path).toBe(checkoutSelectedDirectory)
    expect(worktrees.create).toHaveBeenCalledWith(
      selectedDirectory,
      'Web session',
      created.sessionId.slice('session-'.length),
      expect.any(AbortSignal),
    )
    expect(ensureSession).toHaveBeenCalledWith(
      created.sessionId,
      checkoutSelectedDirectory,
      false,
      undefined,
      undefined,
      undefined,
      created.worktree,
    )
    await ctx.fiber.dispose()
  })

  it('refuses a missing source before materializing a worktree', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
    const sourceDirectory = temporaryDirectory()
    const worktrees: SessionWorktreeManager = {
      create: vi.fn(async () => {
        throw new Error('should not be called')
      }),
      remove: vi.fn(async () => ({ kind: 'removed' as const })),
    }
    const controller = new SessionCommandController(
      ctx,
      controllerAgents(),
      '/default',
      worktrees,
    )

    await expectFailure(
      controller.create({
        cwd: join(sourceDirectory, 'missing'),
        worktree: { label: 'Missing source' },
      }),
      'session/worktree-unavailable',
    )
    expect(worktrees.create).not.toHaveBeenCalled()
    expect(worktrees.remove).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('refuses an escaped source and removes only the created worktree', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
    const repositoryRoot = temporaryDirectory()
    const outsideDirectory = temporaryDirectory()
    const checkoutDirectory = temporaryDirectory()
    const worktree = {
      kind: 'created' as const,
      path: checkoutDirectory,
      branch: 'yh/session/escaped-session',
      repositoryRoot,
      baseCommit: '0123456789abcdef',
    }
    const worktrees: SessionWorktreeManager = {
      create: vi.fn(async () => worktree),
      remove: vi.fn(async () => ({ kind: 'removed' as const })),
    }
    const ensureSession = vi.fn()
    const controller = new SessionCommandController(
      ctx,
      controllerAgents({ ensureSession }),
      '/default',
      worktrees,
    )

    await expectFailure(
      controller.create({ cwd: outsideDirectory, worktree: { label: 'Escaped source' } }),
      'session/worktree-unavailable',
    )
    expect(worktrees.remove).toHaveBeenCalledWith(worktree, expect.any(AbortSignal))
    expect(ensureSession).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('removes only the new worktree when Agent creation fails', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
    const sourceDirectory = temporaryDirectory()
    const checkoutDirectory = temporaryDirectory()
    const worktree = {
      kind: 'created' as const,
      path: checkoutDirectory,
      branch: 'dsh/fork/failing-session',
      repositoryRoot: sourceDirectory,
      baseCommit: 'fedcba9876543210',
    }
    const worktrees: SessionWorktreeManager = {
      create: vi.fn(async () => worktree),
      remove: vi.fn(async () => ({ kind: 'removed' as const })),
    }
    const controller = new SessionCommandController(
      ctx,
      controllerAgents({ ensureSession: () => Promise.reject(new Error('factory unavailable')) }),
      '/default',
      worktrees,
    )

    await expectFailure(
      controller.create({ cwd: sourceDirectory, worktree: { label: 'Failing session' } }),
      'gateway/internal',
    )
    expect(worktrees.remove).toHaveBeenCalledWith(worktree, expect.any(AbortSignal))
    await ctx.fiber.dispose()
  })

  it('persists the source Workspace identity in the worktree result', async () => {
    const ctx = await baseContext()
    const sourceDirectory = temporaryDirectory()
    const checkoutDirectory = temporaryDirectory()
    const workspace = {
      id: 'workspace-source' as WorkspaceId,
      path: sourceDirectory,
      attachSession: vi.fn(),
    } as unknown as Workspace
    ctx.provide('workspaceRegistry', { get: () => workspace, list: () => [workspace] } as never)
    const worktree = {
      kind: 'created' as const,
      path: checkoutDirectory,
      branch: 'yh/session/source-session',
      repositoryRoot: sourceDirectory,
      baseCommit: '0123456789abcdef',
    }
    const worktrees: SessionWorktreeManager = {
      create: vi.fn(async () => worktree),
      remove: vi.fn(async () => ({ kind: 'removed' as const })),
    }
    const ensureSession = vi.fn((sessionId: SessionId, cwd: string) => {
      const session = ctx.sessions.create(sessionId, { meta: { cwd } })
      return Promise.resolve({ id: sessionId, session } as Agent)
    })
    const controller = new SessionCommandController(
      ctx,
      controllerAgents({ ensureSession }),
      '/default',
      worktrees,
    )

    const created = await controller.create({ workspaceId: workspace.id, worktree: { label: 'Source session' } })

    expect(created.worktree).toEqual({
      path: worktree.path,
      branch: worktree.branch,
      repositoryRoot: worktree.repositoryRoot,
      baseCommit: worktree.baseCommit,
      workspaceId: workspace.id,
    })
    expect(created.worktree).not.toHaveProperty('kind')
    expect(worktrees.create).toHaveBeenCalledWith(
      sourceDirectory,
      'Source session',
      expect.stringMatching(/^[0-9a-f-]+$/u),
      expect.any(AbortSignal),
    )
    expect(ensureSession).toHaveBeenCalledWith(
      created.sessionId,
      worktree.path,
      false,
      undefined,
      undefined,
      undefined,
      {
        path: worktree.path,
        branch: worktree.branch,
        repositoryRoot: worktree.repositoryRoot,
        baseCommit: worktree.baseCommit,
        workspaceId: workspace.id,
      },
    )
    expect(workspace.attachSession).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('maps worktree refusal and rejects explicit-id adoption', async () => {
    const refused = await baseContext()
    refused.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
    const sourceDirectory = temporaryDirectory()
    const refusedWorktrees: SessionWorktreeManager = {
      create: vi.fn(async () => ({
        kind: 'refused' as const,
        reason: 'not-a-repository' as const,
        detail: '/not-a-repository',
      })),
      remove: vi.fn(async () => ({ kind: 'removed' as const })),
    }
    const refusedController = new SessionCommandController(
      refused,
      controllerAgents(),
      '/default',
      refusedWorktrees,
    )
    await expectFailure(
      refusedController.create({ cwd: sourceDirectory, worktree: { label: 'No repo' } }),
      'session/worktree-unavailable',
    )
    await refused.fiber.dispose()

    const explicit = await baseContext()
    const explicitController = new SessionCommandController(
      explicit,
      controllerAgents(),
      '/default',
      refusedWorktrees,
    )
    await expectFailure(
      explicitController.create({
        sessionId: SessionId('existing'),
        worktree: { label: 'Cannot adopt' },
      }),
      'gateway/bad-request',
    )
    await explicit.fiber.dispose()
  })

})

function completedSession(
  ctx: Context,
  id: string,
  cwd?: string,
  lineage: { parentSession?: SessionId; origin?: 'subagent' } = {},
) {
  const session = ctx.sessions.create(SessionId(id), {
    meta: { ...(cwd === undefined ? {} : { cwd }), ...lineage },
  })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'work' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return session
}

function resolvedHandle(ctx: Context, sessionId: SessionId): AgentHandle {
  return {
    agent: { id: sessionId, status: 'idle', ctx } as Agent,
    dispose: () => Promise.resolve(),
  }
}

describe('Session fork failures', () => {
  it('maps missing cold sources with and without persistence', async () => {
    const withoutPersistence = await baseContext()
    withoutPersistence.provide('workspaceRegistry', { list: () => [] } as never)
    const unavailableController = new SessionCommandController(
      withoutPersistence, controllerAgents(), '/default',
    )
    await expectFailure(unavailableController.fork({
      sessionId: SessionId('missing'),
    }), 'session/not-found')
    await withoutPersistence.fiber.dispose()

    const missing = await baseContext()
    missing.provide('workspaceRegistry', { list: () => [] } as never)
    missing.provide('sessionPersistence', testSessionPersistence(missing, {
      list: () => Promise.resolve([]),
      inspect: vi.fn(),
    }) as never)
    const missingController = new SessionCommandController(missing, controllerAgents(), '/default')
    await expectFailure(missingController.fork({
      sessionId: SessionId('missing'),
    }), 'session/not-found')
    await missing.fiber.dispose()
  })

  it('maps an observation failure to an internal fork error', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { list: () => [] } as never)
    vi.spyOn(ctx.sessionQuery, 'observeSession').mockRejectedValue(new Error('storage offline'))
    const controller = new SessionCommandController(ctx, controllerAgents(), '/default')

    await expectFailure(controller.fork({ sessionId: SessionId('unreadable') }), 'gateway/internal')
    await ctx.fiber.dispose()
  })

  it('rejects a Session with no completed turn', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { list: () => [] } as never)
    const source = ctx.sessions.create(SessionId('empty-source'))
    const controller = new SessionCommandController(ctx, controllerAgents(), '/default')

    await expectFailure(controller.fork({ sessionId: source.id }), 'session/fork-unavailable')
    await expect(controller.fork({ sessionId: source.id, atSeq: 0 })).rejects.toMatchObject({
      code: 'session/fork-unavailable',
      message: 'event 0 does not exist in session "empty-source" (last seq: none)',
    })
    await ctx.fiber.dispose()
  })

  it('maps lineage lookup and Agent creation failures', async () => {
    const lineage = await baseContext()
    lineage.provide('workspaceRegistry', { list: () => [] } as never)
    vi.spyOn(lineage.sessionQuery, 'traceSession')
      .mockRejectedValue(new Error('lineage unavailable'))
    const child = completedSession(lineage, 'subagent-source', '/workspace', {
      parentSession: SessionId('parent'),
      origin: 'subagent',
    })
    const lineageController = new SessionCommandController(lineage, controllerAgents(), '/default')
    await expectFailure(lineageController.fork({ sessionId: child.id }), 'gateway/internal')
    await lineage.fiber.dispose()

    const creation = await baseContext()
    creation.provide('workspaceRegistry', { list: () => [] } as never)
    const source = completedSession(creation, 'creation-source', '/workspace')
    vi.spyOn(creation.agents, 'create').mockRejectedValue(new Error('factory failed'))
    const creationController = new SessionCommandController(creation, controllerAgents(), '/default')
    await expectFailure(creationController.fork({ sessionId: source.id }), 'gateway/internal')
    await creation.fiber.dispose()
  })

  it('omits absent cwd and preset metadata before reporting Workspace attachment failure', async () => {
    const ctx = await baseContext()
    const source = completedSession(ctx, 'workspace-source')
    const workspace = {
      id: 'workspace-1' as WorkspaceId,
      sessionIds: [source.id],
      attachSession: () => Promise.reject(new Error('workspace write failed')),
    } as unknown as Workspace
    ctx.provide('workspaceRegistry', { list: () => [workspace] } as never)
    const create = vi.spyOn(ctx.agents, 'create').mockImplementation(
      (options: CreateAgentOptions) => Promise.resolve(resolvedHandle(ctx, options.sessionId)),
    )
    const controller = new SessionCommandController(ctx, controllerAgents(), '/default')

    await expectFailure(controller.fork({ sessionId: source.id }), 'session/workspace-attach-failed')
    const options = create.mock.calls[0]?.[0]
    if (options === undefined) throw new Error('Agent creation was not attempted')
    expect(options.meta).not.toHaveProperty('cwd')
    expect(options.meta).not.toHaveProperty('agentPreset')
    await ctx.fiber.dispose()
  })

  it('carries the composed Agent preset into the child metadata', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { list: () => [] } as never)
    const source = completedSession(ctx, 'preset-source', '/workspace')
    const create = vi.spyOn(ctx.agents, 'create').mockImplementation(
      (options: CreateAgentOptions) => Promise.resolve(resolvedHandle(ctx, options.sessionId)),
    )
    const controller = new SessionCommandController(ctx, controllerAgents({
      composeAgent: () => Promise.resolve({ agentPreset: 'minimal', setup: () => {} }),
    }), '/default')

    const forked = await controller.fork({ sessionId: source.id })
    expect(forked.sessionId).toMatch(/^session-/)
    const options = create.mock.calls[0]?.[0]
    if (options === undefined) throw new Error('Agent creation was not attempted')
    expect(options.meta?.agentPreset).toBe('minimal')
    await ctx.fiber.dispose()
  })
})
