/** Shared Y Harness capability guidance for interactive Web and Desktop Agents. */
import type { Context } from '@yharness/cordis'
import type { AssembleContext } from '@yharness/system-prompt'
import { capabilityGuidance } from '@yharness/system-prompt'

/**
 * Decide whether one prompt scope is a private interactive owner Code chat.
 * Bot, shared, delegated, and subagent scopes never receive owner handoffs.
 * @param scope - prompt assembly scope.
 * @returns whether owner-only in-app handoffs apply.
 */
function ownerInteractive(scope: AssembleContext['scope']): boolean {
  const agent = scope as {
    readonly id?: unknown
    readonly session?: { readonly header?: {
      readonly agentPreset?: string
      readonly origin?: string
      readonly delegationDepth?: number
    } }
  } | undefined
  const id = typeof agent?.id === 'string' ? agent.id : ''
  const header = agent?.session?.header
  return id.length > 0
    && !id.startsWith('bot-session-') && !id.startsWith('shared-session-')
    && header?.agentPreset !== 'paper-desk' && header?.agentPreset !== 'shared-bot'
    && header?.origin !== 'subagent' && (header?.delegationDepth ?? 0) === 0
}

/**
 * Install the capability guide in the Web profile only. Headless, SDK, raw,
 * and ACP compositions do not mount this bundle, and a complete persona section
 * still replaces the assembled prompt.
 * @param ctx - Web Agent context carrying tools and system prompt.
 */
export function installCapabilityGuide(ctx: Context): void {
  ctx.systemPrompt.section({
    name: 'app:capability-guide',
    order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK') + 10,
    text: ({ scope }) => capabilityGuidance(
      ctx.tools.schemas(scope).map(tool => tool.name),
      { ownerInteractive: ownerInteractive(scope) },
    ),
  })
}

export { ownerInteractive }
