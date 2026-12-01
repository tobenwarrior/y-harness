import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@yharness/cordis'
import AgentRegistry from '@yharness/agent'
import type { Agent } from '@yharness/agent'
import { agentPresetProjectionDefinition } from '@yharness/agent-preset-registry'
import SessionStore, { SESSION_FORMAT_VERSION, SessionLogOffset, SessionId, SessionSeq } from '@yharness/session'
import type { SessionEvent, SessionHeader } from '@yharness/session'
import { SessionAlreadyOwnedError, SessionPersistenceRevision } from '@yharness/session-persistence'
import type { SessionObservation } from '@yharness/session-query'
import TypertRegistry from '@yharness/typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ApiSessionAgentController,
  ApiSessionCwdConflict,
  ApiSessionNotFound,
  ApiSessionSubagentOwnership,
  inspectApiSession,
  inspectApiSessionMetadata,
} from '../src/agent.ts'
import { installModelSelectionProjection } from '../src/model-selection-projection.ts'
import { installSessionReadTestServices, testSessionPersistence } from './test-remote.ts'

const roots: Context[] = []

/** Session cwd roots created per test, removed after their context settles. */
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function harness(): Promise<{ ctx: Context; agents: ApiSessionAgentController }> {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  installSessionReadTestServices(ctx)
  ctx.sessionProjections.register(agentPresetProjectionDefinition)
  installModelSelectionProjection(ctx)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
    saveSelection: () => Promise.resolve(),
  } as never)
  return { ctx, agents: new ApiSessionAgentController(ctx) }
}

function header(id: string, cwd: string | null = '/workspace'): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: 1,
    isSeeded: false,
    ...(cwd === null ? {} : { cwd }),
  }
}

function providePersistence(ctx: Context, persistence: Record<string, unknown>): () => void {
  return ctx.provide('sessionPersistence', testSessionPersistence(ctx, persistence) as never)
}

function agent(ctx: Context, meta: SessionHeader): Agent {
  const session = ctx.sessions.create(meta.id, { meta })
  return { id: meta.id, session, status: 'idle', ctx } as Agent
}

function unpublishedAgent(ctx: Context, meta: SessionHeader): Agent {
  return {
    id: meta.id,
    session: { id: meta.id, header: meta, events: [] },
    status: 'idle',
    ctx,
  } as unknown as Agent
}

describe('ApiSession identity failures', () => {
  it('describes cwd conflicts with and without a recorded cwd', () => {
    expect(new ApiSessionCwdConflict(SessionId('missing-cwd'), '/wanted', undefined).message)
      .toContain('records no cwd')
    expect(new ApiSessionCwdConflict(SessionId('wrong-cwd'), '/wanted', '/existing').message)
      .toContain('belongs to "/existing"')
  })

  it('maps absent and cwd-less point observations to not found', async () => {
    const ctx = new Context()
    roots.push(ctx)
    await ctx.plugin(SessionStore)
    installSessionReadTestServices(ctx)
    await expect(inspectApiSession(ctx, SessionId('missing')))
      .rejects.toBeInstanceOf(ApiSessionNotFound)

    const inspect = vi.fn(() => Promise.resolve(undefined))
    const stat = vi.fn(() => Promise.resolve(undefined))
    const disposeMissing = providePersistence(ctx, {
      list: () => Promise.resolve([]),
      stat,
      inspect,
    })
    await expect(inspectApiSession(ctx, SessionId('missing'))).rejects.toBeInstanceOf(ApiSessionNotFound)
    // Absence is decided by the stat preflight; the log itself is never opened.
    expect(stat).toHaveBeenCalledOnce()
    expect(inspect).not.toHaveBeenCalled()
    disposeMissing()

    const listed = header('cwd-less-catalog', null)
    const disposeListed = providePersistence(ctx, {
      list: () => Promise.resolve([listed]),
      inspect: () => Promise.resolve({ meta: listed, events: [] }),
    })
    await expect(inspectApiSession(ctx, listed.id)).rejects.toBeInstanceOf(ApiSessionNotFound)
    disposeListed()

    const catalog = header('cwd-less-inspect')
    const inspected = header('cwd-less-inspect', null)
    providePersistence(ctx, {
      list: () => Promise.resolve([catalog]),
      inspect: () => Promise.resolve({ meta: inspected, events: [] }),
    })
    await expect(inspectApiSession(ctx, catalog.id)).rejects.toBeInstanceOf(ApiSessionNotFound)
  })

  it('forwards an explicit inspection signal', async () => {
    const ctx = new Context()
    roots.push(ctx)
    await ctx.plugin(SessionStore)
    installSessionReadTestServices(ctx)
    const meta = header('signalled-inspection')
    const inspect = vi.fn(() => Promise.resolve({ meta, inheritedEventCount: SessionLogOffset(0), events: [] }))
    providePersistence(ctx, {
      list: () => Promise.resolve([meta]),
      inspect,
    })
    const signal = new AbortController().signal

    await expect(inspectApiSession(ctx, meta.id, signal)).resolves.toEqual({ meta, inheritedEventCount: SessionLogOffset(0), events: [] })
    expect(inspect).toHaveBeenCalledWith(meta.id, signal)
  })

  it('reads persisted identity metadata without opening the event log and maps an in-flight abort', async () => {
    const ctx = new Context()
    roots.push(ctx)
    await ctx.plugin(SessionStore)
    installSessionReadTestServices(ctx)
    const meta = header('metadata-only')
    const inspect = vi.fn(() => Promise.resolve({ meta, events: [] }))
    const stat = vi.fn((_sessionId: SessionId, options?: { readonly signal?: AbortSignal }) => {
      options?.signal?.throwIfAborted()
      return Promise.resolve({ header: meta, revision: SessionPersistenceRevision('metadata-only') })
    })
    ctx.provide('sessionPersistence', { stat } as never)
    await expect(inspectApiSessionMetadata(ctx, meta.id)).resolves.toEqual(meta)
    expect(stat).toHaveBeenCalledOnce()
    expect(inspect).not.toHaveBeenCalled()

    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    stat.mockImplementation(async (_sessionId, options) => {
      started.resolve(undefined)
      await release.promise
      options?.signal?.throwIfAborted()
      return { header: meta, revision: SessionPersistenceRevision('metadata-only-abort') }
    })
    const controller = new AbortController()
    const read = inspectApiSessionMetadata(ctx, meta.id, controller.signal)
    await started.promise
    controller.abort(new Error('metadata read cancelled'))
    release.resolve(undefined)
    await expect(read).rejects.toMatchObject({ code: 'SESSION_QUERY_ABORTED' })
  })
})

describe('ApiSession Agent lookup and recovery', () => {
  it('cancels an Agent published after a cold resume caller aborts', async () => {
    const { ctx, agents } = await harness()
    const meta = header('late-resume-abort')
    providePersistence(ctx, {
      list: () => Promise.resolve([meta]),
      inspect: () => Promise.resolve({ meta, events: [] }),
    })
    let releaseResume: (() => void) | undefined
    const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve })
    const cancel = vi.fn()
    const resumed = { ...unpublishedAgent(ctx, meta), cancel }
    const dispose = vi.fn(() => Promise.resolve())
    let resumeSignal: AbortSignal | undefined
    const resume = vi.spyOn(ctx.agents, 'resume').mockImplementation(async (options) => {
      resumeSignal = options.signal
      await resumeGate
      return { agent: resumed, dispose }
    })
    const controller = new AbortController()
    const pending = agents.resolveAgent(meta.id, controller.signal)
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledOnce() })
    controller.abort(new Error('shared authority revoked'))
    releaseResume?.()

    await expect(pending).resolves.toMatchObject({ error: { code: 'gateway/internal' } })
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({
      resumeSessionId: meta.id,
      signal: resumeSignal,
    }))
    expect(resumeSignal).toBeDefined()
    expect(resumeSignal).not.toBe(controller.signal)
    expect(cancel).toHaveBeenCalledWith({ kind: 'parent' })
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('keeps a concurrent cold-resume waiter independent when the first aborts', async () => {
    const { ctx, agents } = await harness()
    const meta = header('shared-resume-waiters')
    providePersistence(ctx, {
      list: () => Promise.resolve([meta]),
      inspect: () => Promise.resolve({ meta, events: [] }),
    })
    let releaseResume: (() => void) | undefined
    const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve })
    const cancel = vi.fn()
    const resumed = { ...unpublishedAgent(ctx, meta), cancel }
    let resumeSignal: AbortSignal | undefined
    const resume = vi.spyOn(ctx.agents, 'resume').mockImplementation(async (options) => {
      resumeSignal = options.signal
      await resumeGate
      return { agent: resumed, dispose: () => Promise.resolve() }
    })
    const first = new AbortController()
    const second = new AbortController()
    const firstPending = agents.resolveAgent(meta.id, first.signal)
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledOnce() })
    const secondPending = agents.resolveAgent(meta.id, second.signal)
    first.abort(new Error('first waiter cancelled'))

    await expect(firstPending).resolves.toMatchObject({ error: { code: 'gateway/internal' } })
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({
      resumeSessionId: meta.id,
      signal: resumeSignal,
    }))
    expect(resumeSignal).toBeDefined()
    expect(resumeSignal).not.toBe(first.signal)
    expect(resumeSignal).not.toBe(second.signal)
    expect(cancel).not.toHaveBeenCalled()
    releaseResume?.()
    await expect(secondPending).resolves.toEqual({ agent: resumed })
    expect(cancel).not.toHaveBeenCalled()
  })

  it('starts a fresh cold resume after the previous shared entry was aborted', async () => {
    const { ctx, agents } = await harness()
    const meta = header('fresh-resume-after-abort')
    providePersistence(ctx, {
      list: () => Promise.resolve([meta]),
      inspect: () => Promise.resolve({ meta, events: [] }),
    })
    const firstGate = Promise.withResolvers<undefined>()
    const secondGate = Promise.withResolvers<undefined>()
    const firstCancel = vi.fn()
    const first = { ...unpublishedAgent(ctx, meta), cancel: firstCancel }
    const second = unpublishedAgent(ctx, meta)
    let calls = 0
    const resumeSignals: AbortSignal[] = []
    const cleanupGate = Promise.withResolvers<undefined>()
    let cleanupWaits = 0
    vi.spyOn(ctx.agents, 'waitForResumeCleanup').mockImplementation(async (_sessionId, signal) => {
      cleanupWaits += 1
      if (cleanupWaits === 2) {
        await cleanupGate.promise
        signal?.throwIfAborted()
      }
    })
    const resume = vi.spyOn(ctx.agents, 'resume').mockImplementation(async (options) => {
      calls += 1
      if (options.signal !== undefined) resumeSignals.push(options.signal)
      if (calls === 1) {
        await firstGate.promise
        return { agent: first, dispose: () => Promise.resolve() }
      }
      await secondGate.promise
      return { agent: second, dispose: () => Promise.resolve() }
    })
    const controller = new AbortController()
    const firstPending = agents.resolveAgent(meta.id, controller.signal)
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledOnce() })
    controller.abort(new Error('first waiter cancelled'))
    await expect(firstPending).resolves.toMatchObject({ error: { code: 'gateway/internal' } })

    const secondPending = agents.resolveAgent(meta.id)
    await vi.waitFor(() => { expect(cleanupWaits).toBe(2) })
    expect(resume).toHaveBeenCalledOnce()
    cleanupGate.resolve(undefined)
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledTimes(2) })
    expect(resumeSignals[0]).not.toBe(resumeSignals[1])
    firstGate.resolve(undefined)
    secondGate.resolve(undefined)
    await expect(secondPending).resolves.toEqual({ agent: second })
    expect(firstCancel).toHaveBeenCalledWith({ kind: 'parent' })
  })

  it('does not return a live Agent when the caller aborts during publication lookup', async () => {
    const { ctx, agents } = await harness()
    const meta = header('publication-abort')
    providePersistence(ctx, {
      list: () => Promise.resolve([meta]),
      inspect: () => Promise.resolve({ meta, events: [] }),
    })
    const controller = new AbortController()
    const resumed = unpublishedAgent(ctx, meta)
    let lookups = 0
    vi.spyOn(ctx.agents, 'get').mockImplementation(() => {
      lookups += 1
      if (lookups === 2) {
        controller.abort(new Error('caller cancelled during publication'))
      }
      return undefined
    })
    vi.spyOn(ctx.agents, 'resume').mockResolvedValue({
      agent: resumed,
      dispose: () => Promise.resolve(),
    })

    await expect(agents.resolveAgent(meta.id, controller.signal)).resolves.toMatchObject({
      error: { code: 'gateway/internal' },
    })
  })

  it('resumes directly from a retained observation and rejects an invalid observed header', async () => {
    const { ctx, agents } = await harness()
    const meta = header('observed-resume')
    const resumed = unpublishedAgent(ctx, meta)
    const resume = vi.spyOn(ctx.agents, 'resume').mockResolvedValue({
      agent: resumed,
      dispose: () => Promise.resolve(),
    })
    const observed = {
      source: 'prepared',
      header: meta,
      events: [],
      cursor: -1,
      projections: { asOfSeq: -1, values: {} },
      retain: vi.fn(),
      [Symbol.dispose]: vi.fn(),
    } as unknown as SessionObservation

    await expect(agents.resolveObservedAgent(observed)).resolves.toEqual({ agent: resumed })
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: meta.id }))

    const invalid = {
      ...observed,
      header: header('observed-without-cwd', null),
    } as SessionObservation
    await expect(agents.resolveObservedAgent(invalid)).resolves.toMatchObject({
      error: { code: 'session/not-found' },
    })
  })

  it('projects live Agent contexts and maps missing cold identities through Typert lookup failures', async () => {
    const { ctx } = await harness()
    const live = agent(ctx, header('live'))
    await ctx.agents.register(live)
    providePersistence(ctx, {
      list: () => Promise.resolve([]),
      inspect: vi.fn(),
    })
    const host = ctx.typert.contexts.getHost('agent')
    if (host === undefined) throw new Error('Agent Context resolver was not registered')

    await expect(host.resolve(live.id)).resolves.toBe(live.ctx)
    await expect(host.resolve(SessionId('missing'))).rejects.toMatchObject({ code: 'session/not-found' })
  })

  it('returns raced ordinary Agents and ownership failures after resume throws', async () => {
    const ordinary = await harness()
    const ordinaryMeta = header('ordinary-race')
    providePersistence(ordinary.ctx, {
      list: () => Promise.resolve([ordinaryMeta]),
      inspect: () => Promise.resolve({ meta: ordinaryMeta, events: [] }),
    })
    const winner = agent(ordinary.ctx, ordinaryMeta)
    vi.spyOn(ordinary.ctx.agents, 'resume').mockImplementation(async () => {
      await ordinary.ctx.agents.register(winner)
      throw new Error('raced publication')
    })
    await expect(ordinary.agents.resolveAgent(ordinaryMeta.id)).resolves.toEqual({ agent: winner })

    const child = await harness()
    const childMeta = header('child-race')
    providePersistence(child.ctx, {
      list: () => Promise.resolve([childMeta]),
      inspect: () => Promise.resolve({ meta: childMeta, events: [] }),
    })
    vi.spyOn(child.ctx.agents, 'resume').mockImplementation(async () => {
      child.ctx.sessions.create(childMeta.id, {
        meta: { ...childMeta, parentSession: SessionId('parent'), origin: 'subagent' },
      })
      throw new Error('raced child publication')
    })
    await expect(child.agents.resolveAgent(childMeta.id)).resolves.toMatchObject({
      error: { code: 'session/agent-busy' },
    })
  })

  it('reports not-found and ordinary resume failures without fabricating an Agent', async () => {
    const missing = await harness()
    providePersistence(missing.ctx, {
      list: () => Promise.resolve([]),
      inspect: vi.fn(),
    })
    await expect(missing.agents.resolveAgent(SessionId('missing'))).resolves.toMatchObject({
      error: { code: 'session/not-found' },
    })

    const failed = await harness()
    const meta = header('failed')
    providePersistence(failed.ctx, {
      list: () => Promise.resolve([meta]),
      inspect: () => Promise.resolve({ meta, events: [] }),
    })
    vi.spyOn(failed.ctx.agents, 'resume').mockRejectedValue(new Error('factory unavailable'))
    await expect(failed.agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'gateway/internal', message: expect.stringContaining('factory unavailable') as string },
    })
  })

  it('identifies a held Session writer without classifying other resume failures as contention', async () => {
    const { ctx, agents } = await harness()
    const meta = header('owned-session')
    providePersistence(ctx, {
      list: () => Promise.resolve([meta]),
      inspect: () => Promise.resolve({ meta, events: [] }),
    })
    const resume = vi.spyOn(ctx.agents, 'resume').mockRejectedValue(new SessionAlreadyOwnedError(meta.id))
    await expect(agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'session/writer-held', details: { sessionId: meta.id } },
    })
    resume.mockRejectedValue(Object.assign(new Error('another module copy'), { name: 'SessionAlreadyOwnedError' }))
    await expect(agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'session/writer-held', details: { sessionId: meta.id } },
    })
    resume.mockRejectedValue(new Error('unrelated failure'))
    await expect(agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'gateway/internal' },
    })
  })

  it('retains resume diagnostics without a persistence service', async () => {
    const { ctx, agents } = await harness()
    const meta = header('memory-only-resume')
    ctx.sessions.create(meta.id, { meta })
    vi.spyOn(ctx.agents, 'resume').mockRejectedValue(new Error('factory unavailable'))
    await expect(agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'gateway/internal', message: expect.stringContaining('factory unavailable') as string },
    })
  })

  it('requires projected observations before activation', async () => {
    const { agents } = await harness()
    const meta = header('unprojected-observation')
    const observed = {
      source: 'prepared',
      header: meta,
      events: [],
      cursor: -1,
      retain: vi.fn(),
      [Symbol.dispose]: vi.fn(),
    } as unknown as SessionObservation

    expect(() => agents.presetForObservation(observed)).toThrow(
      'Agent activation requires a projected Session observation',
    )
  })
})

describe('ApiSession model selection', () => {
  it('requires the model-selection projection', async () => {
    const { ctx, agents } = await harness()
    const live = agent(ctx, header('missing-model-projection'))
    vi.spyOn(ctx.sessionProjections, 'stateOf').mockReturnValue(undefined)

    expect(() => agents.selectionFor(live)).toThrow('required modelSelection projection')
  })

  it('reads a reasoning-free request and consumes only the exact pending selection', async () => {
    const { ctx, agents } = await harness()
    const logged = agent(ctx, header('logged-model'))
    logged.session.append('request/header', {
      header: { config: { provider: 'logged-provider', model: 'logged-model' } },
      reason: 'initial',
    })
    expect(agents.selectionFor(logged).current).toEqual({
      provider: 'logged-provider',
      model: 'logged-model',
    })

    const pending = agent(ctx, header('pending-model'))
    const selection = agents.selectionFor(pending)
    agents.selectForNextRequest(pending, {
      provider: 'selected-provider',
      model: 'selected-model',
      reasoningEffort: 'high' as never,
    })
    expect(selection.current).toMatchObject({
      provider: 'selected-provider', model: 'selected-model', reasoningEffort: 'high',
    })
    expect(agents.consumeSelection(pending, 'other-provider', 'selected-model', 'high', undefined)).toBe(false)
    expect(agents.consumeSelection(pending, 'selected-provider', 'other-model', 'high', undefined)).toBe(false)
    expect(agents.consumeSelection(pending, 'selected-provider', 'selected-model', 'low', undefined)).toBe(false)
    expect(agents.consumeSelection(pending, 'selected-provider', 'selected-model', 'high', undefined)).toBe(true)
    expect(selection.current).toEqual({ provider: 'fixture', model: 'fixture-model' })

    const untouched = agent(ctx, header('uninstalled-model'))
    expect(agents.consumeSelection(untouched, 'fixture', 'fixture-model', undefined, undefined)).toBe(false)
  })
})

describe('ApiSession create or adoption', () => {
  it('installs a create-time route on the Session without reading the global default', async () => {
    const { ctx, agents } = await harness()
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-explicit-model-'))
    tempDirs.push(cwd)
    const meta = header('explicit-model-create', cwd)
    const created = agent(ctx, meta)
    const currentSelection = vi.spyOn(ctx.agentDefaultModel, 'currentSelection')
    const create = vi.spyOn(ctx.agents, 'create').mockResolvedValue({
      agent: created,
      dispose: () => Promise.resolve(),
    })

    await expect(agents.ensureSession(
      meta.id,
      cwd,
      false,
      undefined,
      undefined,
      { provider: 'explicit-provider', model: 'explicit-model', reasoningEffort: 'high', serviceTier: 'fast' },
    )).resolves.toBe(created)

    const options = create.mock.calls[0]?.[0]
    expect(options?.agentOptions).toEqual({
      provider: 'explicit-provider',
      model: 'explicit-model',
      reasoningEffort: 'high',
    })
    if (options?.setup === undefined) throw new Error('expected create-time Agent setup')
    await options.setup(ctx, created)
    expect(agents.selectionFor(created).current).toEqual({
      provider: 'explicit-provider',
      model: 'explicit-model',
      reasoningEffort: 'high',
      serviceTier: 'fast',
    })
    expect(created.session.eventAt(SessionSeq(0))).toMatchObject({
      type: 'model/selection',
      data: {
        provider: 'explicit-provider',
        model: 'explicit-model',
        reasoningEffort: 'high',
        serviceTier: 'fast',
      },
    })
    const reopened = {
      id: created.id,
      session: created.session,
      status: 'idle',
      ctx,
    } as Agent
    expect(agents.selectionFor(reopened).current).toEqual({
      provider: 'explicit-provider',
      model: 'explicit-model',
      reasoningEffort: 'high',
      serviceTier: 'fast',
    })
    expect(currentSelection).not.toHaveBeenCalled()
  })

  it('records create-time worktree facts before the Agent is published', async () => {
    const { ctx, agents } = await harness()
    const cwd = mkdtempSync(join(tmpdir(), 'yh-session-controller-worktree-'))
    tempDirs.push(cwd)
    const meta = header('worktree-create', cwd)
    const created = agent(ctx, meta)
    vi.spyOn(ctx.agents, 'create').mockResolvedValue({
      agent: created,
      dispose: () => Promise.resolve(),
    })
    const worktree = {
      path: '/worktrees/fix-route',
      branch: 'yh/session/fix-route-1234',
      repositoryRoot: '/workspace',
      baseCommit: '0123456789abcdef',
    }

    await expect(agents.ensureSession(
      meta.id,
      cwd,
      false,
      undefined,
      undefined,
      undefined,
      worktree,
    )).resolves.toBe(created)

    const options = vi.mocked(ctx.agents.create).mock.calls[0]?.[0]
    if (options?.setup === undefined) throw new Error('expected create-time Agent setup')
    await options.setup(ctx, created)
    expect(created.session.eventAt(SessionSeq(0))).toMatchObject({
      type: 'session/worktree',
      data: worktree,
      ignorable: true,
    })
  })

  it('shares one in-flight creation between concurrent callers', async () => {
    const { ctx, agents } = await harness()
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-concurrent-'))
    tempDirs.push(cwd)
    const meta = header('concurrent-create', cwd)
    const created = unpublishedAgent(ctx, meta)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const create = vi.spyOn(ctx.agents, 'create').mockImplementation(async () => {
      await gate
      return { agent: created, dispose: () => Promise.resolve() }
    })

    const first = agents.ensureSession(meta.id, cwd, false)
    const second = agents.ensureSession(meta.id, cwd, false)
    release()

    await expect(Promise.all([first, second])).resolves.toEqual([created, created])
    expect(create).toHaveBeenCalledOnce()
  })

  it('keeps concurrent creation waiters independent when the first aborts', async () => {
    const { ctx, agents } = await harness()
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-shared-create-'))
    tempDirs.push(cwd)
    const meta = header('shared-create-waiters', cwd)
    const cancel = vi.fn()
    const created = { ...unpublishedAgent(ctx, meta), cancel }
    const gate = Promise.withResolvers<undefined>()
    let createSignal: AbortSignal | undefined
    const create = vi.spyOn(ctx.agents, 'create').mockImplementation(async (options) => {
      createSignal = options.signal
      await gate.promise
      return { agent: created, dispose: () => Promise.resolve() }
    })
    const first = new AbortController()
    const second = new AbortController()
    const firstPending = agents.ensureSession(meta.id, cwd, false, undefined, first.signal)
    await vi.waitFor(() => { expect(create).toHaveBeenCalledOnce() })
    const secondPending = agents.ensureSession(meta.id, cwd, false, undefined, second.signal)
    first.abort(new Error('first creation waiter cancelled'))

    await expect(firstPending).rejects.toThrow('first creation waiter cancelled')
    expect(createSignal?.aborted).toBe(false)
    gate.resolve(undefined)
    await expect(secondPending).resolves.toBe(created)
    expect(cancel).not.toHaveBeenCalled()
  })

  it('starts a fresh creation after every prior waiter leaves an aborted entry', async () => {
    const { ctx, agents } = await harness()
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-fresh-create-'))
    tempDirs.push(cwd)
    const meta = header('fresh-create-after-abort', cwd)
    const firstGate = Promise.withResolvers<undefined>()
    const secondGate = Promise.withResolvers<undefined>()
    const firstIdle = Promise.withResolvers<undefined>()
    const firstCancel = vi.fn()
    const first = { ...unpublishedAgent(ctx, meta), cancel: firstCancel, whenIdle: vi.fn(() => firstIdle.promise) }
    const second = unpublishedAgent(ctx, meta)
    let calls = 0
    const create = vi.spyOn(ctx.agents, 'create').mockImplementation(async () => {
      calls += 1
      if (calls === 1) {
        await firstGate.promise
        return { agent: first, dispose: () => Promise.resolve() }
      }
      await secondGate.promise
      return { agent: second, dispose: () => Promise.resolve() }
    })
    const controller = new AbortController()
    const firstPending = agents.ensureSession(meta.id, cwd, false, undefined, controller.signal)
    await vi.waitFor(() => { expect(create).toHaveBeenCalledOnce() })
    controller.abort(new Error('all first creation waiters cancelled'))
    await expect(firstPending).rejects.toThrow('all first creation waiters cancelled')

    firstGate.resolve(undefined)
    await vi.waitFor(() => { expect(first.whenIdle).toHaveBeenCalledOnce() })
    const secondPending = agents.ensureSession(meta.id, cwd, false)
    await Promise.resolve()
    expect(create).toHaveBeenCalledOnce()
    firstIdle.resolve(undefined)
    await vi.waitFor(() => { expect(create).toHaveBeenCalledTimes(2) })
    secondGate.resolve(undefined)
    await expect(secondPending).resolves.toBe(second)
    expect(firstCancel).toHaveBeenCalledWith({ kind: 'parent' })
    expect(first.whenIdle).toHaveBeenCalledOnce()
  })

  it('forwards cancellation into a stalled fresh Agent creation', async () => {
    const { ctx, agents } = await harness()
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-cancelled-create-'))
    tempDirs.push(cwd)
    const meta = header('cancelled-create', cwd)
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const cancel = vi.fn()
    const created = { ...unpublishedAgent(ctx, meta), cancel }
    let createSignal: AbortSignal | undefined
    const create = vi.spyOn(ctx.agents, 'create').mockImplementation(async (options) => {
      createSignal = options.signal
      started.resolve(undefined)
      await release.promise
      return { agent: created, dispose: () => Promise.resolve() }
    })
    const controller = new AbortController()
    const pending = agents.ensureSession(meta.id, cwd, false, undefined, controller.signal)
    await started.promise
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ signal: createSignal }))
    controller.abort(new Error('caller cancelled fresh creation'))
    await expect(pending).rejects.toThrow('caller cancelled fresh creation')
    expect(createSignal?.aborted).toBe(true)
    release.resolve(undefined)
    await vi.waitFor(() => { expect(cancel).toHaveBeenCalledWith({ kind: 'parent' }) })
  })

  it('accepts a raced ordinary creation and rejects a raced attached child', async () => {
    const ordinary = await harness()
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-create-'))
    tempDirs.push(cwd)
    const ordinaryMeta = header('create-race', cwd)
    const winner = agent(ordinary.ctx, ordinaryMeta)
    vi.spyOn(ordinary.ctx.agents, 'create').mockImplementation(async () => {
      await ordinary.ctx.agents.register(winner)
      throw new Error('raced creation')
    })
    await expect(ordinary.agents.ensureSession(ordinaryMeta.id, cwd, false))
      .resolves.toBe(winner)

    const child = await harness()
    const childCwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-child-'))
    tempDirs.push(childCwd)
    const childId = SessionId('create-child-race')
    vi.spyOn(child.ctx.agents, 'create').mockImplementation(async () => {
      child.ctx.sessions.create(childId, {
        meta: { cwd: childCwd, parentSession: SessionId('parent'), origin: 'subagent' },
      })
      throw new Error('raced child creation')
    })
    await expect(child.agents.ensureSession(childId, childCwd, false))
      .rejects.toBeInstanceOf(ApiSessionSubagentOwnership)
  })

  it('validates ownership and cwd on the Agent returned by creation', async () => {
    const child = await harness()
    const childCwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-returned-child-'))
    tempDirs.push(childCwd)
    const childMeta = {
      ...header('returned-child', childCwd),
      parentSession: SessionId('parent'),
      origin: 'subagent' as const,
    }
    const childAgent = unpublishedAgent(child.ctx, childMeta)
    vi.spyOn(child.ctx.agents, 'create').mockResolvedValue({
      agent: childAgent,
      dispose: () => Promise.resolve(),
    })
    await expect(child.agents.ensureSession(childMeta.id, childCwd, false))
      .rejects.toBeInstanceOf(ApiSessionSubagentOwnership)

    const wrong = await harness()
    const requestedCwd = mkdtempSync(join(tmpdir(), 'dsh-session-controller-wrong-cwd-'))
    tempDirs.push(requestedCwd)
    const wrongAgent = unpublishedAgent(wrong.ctx, header('wrong-returned-cwd', '/other'))
    vi.spyOn(wrong.ctx.agents, 'create').mockResolvedValue({
      agent: wrongAgent,
      dispose: () => Promise.resolve(),
    })
    await expect(wrong.agents.ensureSession(wrongAgent.id, requestedCwd, false))
      .rejects.toBeInstanceOf(ApiSessionCwdConflict)
  })

  it('resumes a matching persisted identity and preserves its selected preset', async () => {
    const { ctx, agents } = await harness()
    const meta = { ...header('stored'), agentPreset: 'minimal' }
    const events = [{
      type: 'agent-preset/selected',
      seq: 0,
      time: 1,
      data: { agentPreset: 'minimal' },
    }] as SessionEvent[]
    providePersistence(ctx, {
      list: () => Promise.resolve([meta]),
      inspect: () => Promise.resolve({ meta, events }),
    })
    ctx.provide('agentPresets', {
      resolve: (id?: string) => Promise.resolve({ id: id ?? 'minimal' }),
      mount: () => Promise.resolve(),
    } as never)
    const resumed = {
      id: meta.id,
      session: {
        id: meta.id,
        header: meta,
        snapshotEvents: () => events,
        eventAt: (seq: number) => events[seq],
        seq: events.length,
      },
      status: 'idle',
      ctx,
    } as unknown as Agent
    const resume = vi.spyOn(ctx.agents, 'resume').mockResolvedValue({
      agent: resumed,
      dispose: () => Promise.resolve(),
    })

    await expect(agents.ensureSession(meta.id, '/workspace', true, 'minimal')).resolves.toBe(resumed)
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: meta.id }))
  })

  it('rejects an ownership race before resume and a persisted cwd conflict', async () => {
    const child = await harness()
    const childMeta = header('resume-child-race')
    providePersistence(child.ctx, {
      list: () => Promise.resolve([childMeta]),
      inspect: () => Promise.resolve({ meta: childMeta, events: [] }),
    })
    child.ctx.provide('agentPresets', {
      resolve: () => {
        child.ctx.sessions.create(childMeta.id, {
          meta: { ...childMeta, parentSession: SessionId('parent'), origin: 'subagent' },
        })
        return Promise.resolve({ id: 'standard' })
      },
      mount: () => Promise.resolve(),
    } as never)
    await expect(child.agents.resolveAgent(childMeta.id)).resolves.toMatchObject({
      error: { code: 'session/agent-busy' },
    })

    const conflict = await harness()
    const stored = header('stored-cwd-conflict', '/stored')
    providePersistence(conflict.ctx, {
      list: () => Promise.resolve([stored]),
      inspect: () => Promise.resolve({ meta: stored, events: [] }),
    })
    await expect(conflict.agents.ensureSession(stored.id, '/requested', true))
      .rejects.toBeInstanceOf(ApiSessionCwdConflict)
  })

  it('surfaces directory creation failure', async () => {
    const { agents } = await harness()
    const parent = mkdtempSync(join(tmpdir(), 'dsh-session-controller-file-'))
    tempDirs.push(parent)
    const file = join(parent, 'file')
    writeFileSync(file, 'not a directory')
    await expect(agents.ensureSession(SessionId('mkdir-failure'), join(file, 'child'), false))
      .rejects.toThrow('failed to ensure project directory')
  })
})
