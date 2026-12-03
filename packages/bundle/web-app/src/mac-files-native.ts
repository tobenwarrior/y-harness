/** Expose the chat's read-only Mac folder tool to native Codex turns. */
import type {} from '@yharness/agent'
import type {} from '@yharness/api-session-controller'
import type {} from '@yharness/bots'
import type { Context } from '@yharness/cordis'
import { ToolCallId } from '@yharness/llm/brand'
import type { CodexDynamicToolEvent, CodexDynamicToolProviderExtension, CodexDynamicToolResult } from '@yharness/llm-pi-ai'
import type { SessionId } from '@yharness/session'
import type {} from '@yharness/tools'
import { macFilesPresetAllowed } from './mac-files.ts'

const TOOL_NAME = 'mac_files'

/** One admitted or settled Mac folder action owned by its persisted chat. */
interface NativeMacFilesEvent extends Omit<CodexDynamicToolEvent, 'sessionId' | 'result'> {
  readonly sessionId: SessionId
  readonly result?: Omit<CodexDynamicToolResult, 'image'>
}

declare module '@yharness/session/types' {
  interface SessionEventMap {
    /** Native Codex Mac folder action in the calling chat. Replaying it does not issue another Mac request. */
    'mac-files/native-tool': NativeMacFilesEvent
  }
}

/**
 * Reuse the registered chat tool, including its relay scope and approval gates.
 * @param ctx - Cloud Host context owning the live sessions and tools.
 * @returns the native action provider for eligible coding chats.
 */
export function createMacFilesNativeToolProvider(ctx: Context): CodexDynamicToolProviderExtension {
  const binding = async (sessionId: SessionId | undefined) => {
    if (sessionId === undefined) return undefined
    const agent = ctx.get('agents')?.get(sessionId)
    const tools = ctx.get('tools')
    if (agent === undefined || tools === undefined) return undefined
    const preset = ctx.get('agentPresets')?.composedPreset(agent.ctx)
    if (preset === 'ptc' || !macFilesPresetAllowed(preset)) return undefined
    if (agent.session.header.agentPreset === 'shared-bot'
      || await ctx.get('bots')?.ownerBotForSession(sessionId) !== undefined) return undefined
    if (ctx.get('agents')?.get(sessionId) !== agent) return undefined
    const tool = tools.get(TOOL_NAME, agent)
    return tool === undefined ? undefined : { agent, tool, tools }
  }

  return {
    owns: name => name === TOOL_NAME,
    resolve: async (request) => {
      if (request.purpose !== undefined) return []
      const scoped = await binding(request.sessionId)
      if (scoped === undefined) return []
      const { agent, tool, tools } = scoped
      return [{
        name: TOOL_NAME,
        description: tool.description,
        inputSchema: tool.parameters,
        execute: async (args, call) => {
          if (call.sessionId !== agent.session.id || (await binding(call.sessionId))?.agent !== agent || call.signal.aborted) {
            return { success: false, contentItems: [{ type: 'inputText', text: 'Mac folder access is unavailable for this chat.' }] }
          }
          const result = await tools.execute({
            name: TOOL_NAME, agent, callId: ToolCallId(call.callId), arguments: args, signal: call.signal,
          })
          return {
            success: !result.isError,
            contentItems: result.content.flatMap(block => block.type === 'text' ? [{ type: 'inputText', text: block.text }] : []),
          }
        },
      }]
    },
    observe: async (event) => {
      const sessions = ctx.get('sessions')
      const session = event.sessionId === undefined ? undefined : sessions?.get(event.sessionId)
      if (event.name !== TOOL_NAME || sessions === undefined || session === undefined) throw new Error('Mac folder actions require a live session.')
      const { phase, name, callId, threadId, turnId, arguments: args, result } = event
      session.append('mac-files/native-tool', {
        phase, name, callId, threadId, turnId, sessionId: session.id, arguments: args,
        ...(result === undefined ? {} : { result: { success: result.success, contentItems: result.contentItems } }),
      }, { ignorable: true })
      if (!await sessions.flush(session)) throw new Error('Mac folder actions require a durable session log.')
    },
    replay: async (request) => {
      if (request.purpose !== undefined) return []
      const scoped = await binding(request.sessionId)
      if (scoped === undefined) return []
      const { id } = scoped.agent.session
      const inspection = await ctx.get('sessionController')?.inspect(id)
      return inspection?.events.flatMap(event =>
        event.type === 'mac-files/native-tool' && event.data.sessionId === id ? [event.data] : []) ?? []
    },
  }
}
