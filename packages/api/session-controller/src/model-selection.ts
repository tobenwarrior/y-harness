import type { ModelSelection as AgentModelSelection } from '@yharness/agent'
import { ReasoningEffortId, ServiceTierId } from '@yharness/llm'
import type { ModelSelection } from './types.ts'

/**
 * Convert an API model selection to the branded selection used by Agents.
 * @param selection - provider route received from the Session API.
 * @returns the equivalent Agent model selection.
 */
export function agentModelSelection(selection: ModelSelection): AgentModelSelection {
  return {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: ReasoningEffortId(selection.reasoningEffort) }),
    ...(selection.serviceTier === undefined
      ? {}
      : { serviceTier: ServiceTierId(selection.serviceTier) }),
  }
}
