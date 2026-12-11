import { describe, expect, it, vi } from 'vitest'
import type { ModelSelection } from '@yharness/api-session-controller/types'
import type { SessionId } from '@yharness/session/types'
import type { ModelComparisonSessionCreateOptions, ModelComparisonSessions } from '../src/client/comparison.ts'
import { createModelComparisonRunner } from '../src/client/comparison.ts'

const sid = (value: string): SessionId => value as SessionId

const routes: readonly ModelSelection[] = [
  { provider: 'provider-a', model: 'model-a' },
  { provider: 'provider-b', model: 'model-b', reasoningEffort: 'high' },
]

function bench(options: {
  readonly create?: (selection: ModelSelection) => Promise<SessionId>
  readonly draft?: { readonly text: string; readonly attachmentCount: number; readonly referenceCount: number }
  readonly cwd?: string
} = {}) {
  const createCalls: Array<{
    readonly cwd: string
    readonly modelSelection: ModelSelection
    readonly worktree: { readonly label: string }
  }> = []
  const prompts: string[] = []
  const create = vi.fn(async (request: ModelComparisonSessionCreateOptions) => {
    createCalls.push(request)
    const failure = options.create?.(request.modelSelection)
    return failure === undefined ? sid(`comparison-${createCalls.length}`) : failure
  })
  const using = vi.fn(async (
    _sessionId: SessionId,
    _options: { readonly source: 'controllerOperation' },
    operation: (reference: never) => Promise<void>,
  ) => {
    await operation({
      ready: Promise.resolve(),
      binding: { session: { prompt: async (content: readonly { type: 'text'; text: string }[]) => {
        prompts.push(content[0]?.text ?? '')
        return { ok: true as const, value: { accepted: true as const } }
      } } },
    } as never)
  })
  const sessions = { create, using } as never as ModelComparisonSessions
  const runner = createModelComparisonRunner({
    sessions,
    readCwd: () => options.cwd === undefined && 'cwd' in options ? undefined : options.cwd ?? '/project',
    readDraft: () => options.draft ?? { text: 'keep this prompt', attachmentCount: 0, referenceCount: 0 },
    messages: {
      emptyPrompt: 'comparison needs a non-empty prompt',
      attachments: 'comparison does not support draft attachments yet',
      references: 'comparison does not support draft references yet',
      workspace: 'comparison needs a project workspace',
      minimumModels: 'comparison needs at least two models',
    },
  })
  return { runner, createCalls, prompts, create }
}

describe('model comparison coordinator', () => {
  it('creates isolated sessions with explicit routes and sends the captured draft', async () => {
    const b = bench()
    await expect(b.runner(routes)).resolves.toMatchObject({
      ok: true,
      value: { launched: routes, failures: [] },
    })
    expect(b.createCalls).toEqual([
      { cwd: '/project', modelSelection: routes[0], worktree: { label: 'model-comparison-1' } },
      { cwd: '/project', modelSelection: routes[1], worktree: { label: 'model-comparison-2' } },
    ])
    expect(b.prompts).toEqual(['keep this prompt', 'keep this prompt'])
  })

  it('keeps successes visible when one isolated launch fails', async () => {
    const b = bench({
      create: async selection => selection.model === 'model-b'
        ? Promise.reject(new Error('worktree unavailable'))
        : Promise.resolve(sid('success')),
    })
    await expect(b.runner(routes)).resolves.toMatchObject({
      ok: true,
      value: {
        launched: [routes[0]],
        failures: [{ selection: routes[1], message: 'worktree unavailable' }],
      },
    })
    expect(b.prompts).toEqual(['keep this prompt'])
  })

  it.each([
    ['empty prompt', { text: '   ', attachmentCount: 0, referenceCount: 0 }, '/project', 'comparison needs a non-empty prompt'],
    ['attachment-only prompt', { text: '', attachmentCount: 1, referenceCount: 0 }, '/project', 'comparison needs a non-empty prompt'],
    ['no project', { text: 'keep this prompt', attachmentCount: 0, referenceCount: 0 }, '', 'comparison needs a project workspace'],
    ['attachments with text', { text: 'keep this prompt', attachmentCount: 1, referenceCount: 0 }, '/project', 'comparison does not support draft attachments yet'],
    ['structured references', { text: 'keep this prompt', attachmentCount: 0, referenceCount: 1 }, '/project', 'comparison does not support draft references yet'],
  ] as const)('%s is refused without creating sessions', async (_name, draft, cwd, message) => {
    const b = bench({ draft, cwd })
    const result = await b.runner(routes)
    expect(result).toBeDefined()
    if (result === undefined || result.ok) return
    expect(result.error.message).toBe(message)
    expect(b.create).not.toHaveBeenCalled()
  })
})
