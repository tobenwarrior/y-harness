import type { ModelSelection } from '@yharness/api-session-controller/types'
import type { ISessions, SessionCreateOptions } from '@yharness/api-session-controller/client'
import type { RemoteResult } from '@yharness/typert-protocol'
import { RemoteError } from '@yharness/typert-protocol'
import type {
  ModelComparisonFailure,
  ModelComparisonLaunchResult,
  ModelComparisonRunner,
} from './slots.ts'

/** Options accepted by the Client session creator for one isolated comparison. */
export type ModelComparisonSessionCreateOptions = Required<Pick<SessionCreateOptions, 'cwd' | 'modelSelection' | 'worktree'>>

/** Session creation and retention operations used by the comparison coordinator. */
export type ModelComparisonSessions = Pick<ISessions, 'create' | 'using'>

/** Immutable draft captured before a comparison starts. */
export interface ModelComparisonDraft {
  readonly text: string
  /** Attachments are rejected by this first coordinator until they can be copied safely. */
  readonly attachmentCount: number
  /** Structured editor references are rejected until their source metadata can be copied safely. */
  readonly referenceCount: number
}

/** Inputs owned by the model picker composition, not by the visual picker. */
export interface ModelComparisonCoordinatorOptions {
  readonly sessions: ModelComparisonSessions
  readonly readCwd: () => string | undefined
  readonly readDraft: () => ModelComparisonDraft
  readonly messages: ModelComparisonMessages
}

/** Localized refusal copy supplied by the composition that owns the picker. */
export interface ModelComparisonMessages {
  readonly emptyPrompt: string
  readonly attachments: string
  readonly references: string
  readonly workspace: string
  readonly minimumModels: string
}

/**
 * Build the same-prompt comparison runner used by the composer model seat.
 * @param options - draft reader, Session client, and localized errors.
 * @returns the command that launches isolated comparisons.
 */
export function createModelComparisonRunner(
  options: ModelComparisonCoordinatorOptions,
): ModelComparisonRunner {
  return async (selections): Promise<RemoteResult<ModelComparisonLaunchResult>> => {
    const draft = options.readDraft()
    const text = draft.text
    if (text.trim() === '') return refusal(options.messages.emptyPrompt)
    if (draft.attachmentCount > 0) {
      return refusal(options.messages.attachments)
    }
    if (draft.referenceCount > 0) {
      return refusal(options.messages.references)
    }
    const cwd = options.readCwd()?.trim()
    if (cwd === undefined || cwd === '') return refusal(options.messages.workspace)

    const unique = new Map<string, ModelSelection>()
    for (const selection of selections) {
      const key = JSON.stringify([selection.provider, selection.model])
      if (!unique.has(key)) unique.set(key, selection)
    }
    if (unique.size < 2) return refusal(options.messages.minimumModels)

    const launches = [...unique.values()].map(async (selection, index) => {
      try {
        const sessionId = await options.sessions.create({
          cwd,
          modelSelection: selection,
          worktree: { label: `model-comparison-${index + 1}` },
        })
        await options.sessions.using(
          sessionId,
          { source: 'controllerOperation' },
          async (reference) => {
            await reference.ready
            const result = await reference.binding.session.prompt(
              [{ type: 'text', text }],
              'queue',
            )
            if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
          },
        )
        return { selection }
      } catch (error) {
        return {
          failure: {
            selection,
            message: error instanceof Error ? error.message : String(error),
          } satisfies ModelComparisonFailure,
        }
      }
    })
    const results = await Promise.all(launches)
    return {
      ok: true,
      value: {
        launched: results.flatMap(result => 'selection' in result ? [result.selection] : []),
        failures: results.flatMap(result => 'failure' in result ? [result.failure] : []),
      },
    }
  }
}

function refusal(message: string): RemoteResult<ModelComparisonLaunchResult> {
  return {
    ok: false,
    error: new RemoteError('gateway/bad-request', message, {}),
  }
}
