import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@yharness/cordis'
import { describe, expect, it, vi } from 'vitest'
import { CodingWorkers } from '../src/coding-workers.ts'
import { CODING_WORKER_NATIVE_PATH, codingWorkerWire } from '../src/coding-worker-wire.ts'

const TOKEN = 'worker-token'
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222'
const SESSION_ID = 'session-33333333-3333-4333-8333-333333333333'
const MODEL = { provider: 'codex', model: 'codex-mini' }

type WorkerCreated = {
  readonly sessionId: string
  readonly worktree: {
    readonly path: string
    readonly branch: string
    readonly repositoryRoot: string
    readonly baseCommit: string
  }
}

type CreateCodingWorker = (
  workspaceId: string, label: string, model: typeof MODEL, signal: AbortSignal, admit: () => Promise<void>,
) => Promise<WorkerCreated>

async function fixture() {
  const projectPath = await realpath(await mkdtemp(join(tmpdir(), 'yh-coding-workers-')))
  const worker = {
    session: { snapshotEvents: () => [] },
    followup: vi.fn(),
    whenIdle: vi.fn(async () => {}),
  }
  const createCodingWorker = vi.fn<CreateCodingWorker>(async () => ({
    sessionId: SESSION_ID,
    worktree: {
      path: join(projectPath, 'worker'), branch: 'yh/session/worker', repositoryRoot: projectPath,
      baseCommit: 'base',
    },
  }))
  const sessionController = {
    worktreeProjects: () => [{ id: WORKSPACE_ID, path: projectPath, name: 'Project' }],
    canCreateWorktree: vi.fn(async () => true),
    modelCatalog: vi.fn(async () => ({
      default: MODEL, routableProviders: ['codex'],
      groups: [{ id: 'codex', name: 'Codex', models: [{ id: MODEL.model, name: 'Codex Mini' }] }], failures: [],
    })),
    createCodingWorker,
  }
  const ctx = new Context()
  ctx.provide('sessionController', sessionController as never)
  ctx.provide('agents', { get: vi.fn(() => worker) } as never)
  const codingWorkers = new CodingWorkers(ctx, 'mac')
  const route = codingWorkers.routes(TOKEN, async () => true).find(item => item.path === CODING_WORKER_NATIVE_PATH)
  if (route === undefined) throw new Error('native coding-worker route is missing')
  const close = async (): Promise<void> => {
    codingWorkers.dispose()
    await rm(projectPath, { recursive: true, force: true })
  }
  const catalogResponse = await route.fetch(new Request('http://localhost' + CODING_WORKER_NATIVE_PATH, {
    method: 'POST', headers: { authorization: 'Bearer ' + TOKEN }, body: JSON.stringify({ op: 'catalog' }),
  }))
  const catalog = codingWorkerWire.catalog.parse(await catalogResponse.json())
  return { route, createCodingWorker, worker, host: catalog.host, project: catalog.projects[0]!, close }
}

function launch(
  host: ReturnType<typeof codingWorkerWire.catalog.parse>['host'],
  project: ReturnType<typeof codingWorkerWire.catalog.parse>['projects'][number],
) {
  return codingWorkerWire.launch.parse({
    id: '44444444-4444-4444-8444-444444444444',
    spec: {
      host,
      project,
      model: MODEL, label: 'Worker', task: 'Run the focused test.',
    },
  })
}

function request(value: unknown, signal?: AbortSignal): Request {
  return new Request('http://localhost' + CODING_WORKER_NATIVE_PATH, {
    method: 'POST', headers: { authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify({ op: 'launch', launch: value }), signal: signal ?? null,
  })
}

function resultRequest(id: string, host: ReturnType<typeof codingWorkerWire.catalog.parse>['host']): Request {
  return new Request('http://localhost' + CODING_WORKER_NATIVE_PATH, {
    method: 'POST', headers: { authorization: 'Bearer ' + TOKEN }, body: JSON.stringify({ op: 'result', id, host }),
  })
}

describe('coding worker admission lifecycle', () => {
  it('allows the exact request id to retry after pre-commit creation failure', async () => {
    const fixtureValue = await fixture()
    try {
      fixtureValue.createCodingWorker.mockRejectedValueOnce(new Error('temporary worktree failure'))
      const first = await fixtureValue.route.fetch(request(launch(fixtureValue.host, fixtureValue.project)))
      expect(first.status).toBe(409)

      const second = await fixtureValue.route.fetch(request(launch(fixtureValue.host, fixtureValue.project)))
      expect(second.status).toBe(200)
      expect(await second.json()).toMatchObject({ sessionId: SESSION_ID, branch: 'yh/session/worker' })
      expect(fixtureValue.createCodingWorker).toHaveBeenCalledTimes(2)
    } finally {
      await fixtureValue.close()
    }
  })

  it('returns the committed receipt and records cancellation before the first turn', async () => {
    const fixtureValue = await fixture()
    const controller = new AbortController()
    try {
      fixtureValue.createCodingWorker.mockImplementationOnce(async (_workspaceId, _label, _model, _signal, admit) => {
        await admit()
        controller.abort()
        return {
          sessionId: SESSION_ID,
          worktree: {
            path: join(tmpdir(), 'worker'), branch: 'yh/session/worker', repositoryRoot: tmpdir(), baseCommit: 'base',
          },
        }
      })
      const response = await fixtureValue.route.fetch(request(launch(fixtureValue.host, fixtureValue.project), controller.signal))
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ sessionId: SESSION_ID, branch: 'yh/session/worker' })
      expect(fixtureValue.worker.followup).not.toHaveBeenCalled()
      const result = await fixtureValue.route.fetch(resultRequest('44444444-4444-4444-8444-444444444444', fixtureValue.host))
      expect(result.status).toBe(200)
      expect(await result.json()).toMatchObject({ result: { status: 'canceled' } })
    } finally {
      await fixtureValue.close()
    }
  })

  it('does not retry an exact request after admission has begun', async () => {
    const fixtureValue = await fixture()
    try {
      fixtureValue.createCodingWorker.mockImplementationOnce(async (_workspaceId, _label, _model, _signal, admit) => {
        await admit()
        throw new Error('uncertain publication failure')
      })
      const workerLaunch = launch(fixtureValue.host, fixtureValue.project)
      const first = await fixtureValue.route.fetch(request(workerLaunch))
      expect(first.status).toBe(409)

      const second = await fixtureValue.route.fetch(request(workerLaunch))
      expect(second.status).toBe(409)
      expect(fixtureValue.createCodingWorker).toHaveBeenCalledTimes(1)
    } finally {
      await fixtureValue.close()
    }
  })
})
