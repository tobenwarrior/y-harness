/** Expose the approved Cloud chat's Mac Computer tool to native Codex. */

import type { ImageAttachmentRef } from '@yharness/attachment'
import type { Context } from '@yharness/cordis'
import { ToolCallId } from '@yharness/llm/brand'
import type { SessionId } from '@yharness/session'
import type { BotNativeToolEvent, BotNativeToolProvider, BotNativeToolResult } from './native-tools.ts'
import { MAC_CLOUD_COMPUTER_TOOL } from './mac-cloud-computer-tool.ts'

interface MacComputerNativeResult extends BotNativeToolResult {
  readonly image?: ImageAttachmentRef
}

interface MacComputerNativeEvent extends Omit<BotNativeToolEvent, 'sessionId' | 'result'> {
  readonly sessionId: SessionId
  readonly result?: MacComputerNativeResult
}

declare module '@yharness/session/types' {
  interface SessionEventMap {
    /** One native Mac Computer action in its originating chat. Images use durable attachment references. */
    'mac-computer/native-tool': MacComputerNativeEvent
  }
}

/**
 * Reuse the operator's Mac Computer tool and preserve its native action history.
 * @param ctx - Cloud Host context carrying tools and chat persistence.
 * @returns native access to the live chat's scoped tool.
 */
export function createMacComputerNativeToolProvider(ctx: Context): BotNativeToolProvider {
  const binding = (sessionId: SessionId | undefined) => {
    if (sessionId === undefined) return undefined
    const agent = ctx.get('agents')?.get(sessionId)
    const tools = ctx.get('tools')
    if (agent === undefined || tools === undefined || agent.session.header.agentPreset === 'shared-bot') return undefined
    const tool = tools.get(MAC_CLOUD_COMPUTER_TOOL, agent)
    return tool === undefined ? undefined : { agent, tool, tools }
  }

  return {
    resolve: (request) => {
      if (request.purpose !== undefined) return Promise.resolve([])
      const scoped = binding(request.sessionId)
      if (scoped === undefined) return Promise.resolve([])
      const { agent, tool, tools } = scoped
      return Promise.resolve([{
        name: MAC_CLOUD_COMPUTER_TOOL,
        description: tool.description,
        inputSchema: tool.parameters,
        execute: async (args, call): Promise<MacComputerNativeResult> => {
          if (call.sessionId !== agent.session.id || binding(call.sessionId)?.agent !== agent || call.signal.aborted) {
            return { success: false, contentItems: [{ type: 'inputText', text: 'Mac control is unavailable for this chat.' }] }
          }
          const result = await tools.execute({
            name: MAC_CLOUD_COMPUTER_TOOL, agent, callId: ToolCallId(call.callId), arguments: args, signal: call.signal,
          })
          const image = result.content.find(block => block.type === 'image')?.attachment
          return {
            success: !result.isError,
            contentItems: result.content.flatMap(block => block.type === 'text' ? [{ type: 'inputText', text: block.text }] : []),
            ...(image === undefined ? {} : { image }),
          }
        },
      }])
    },
    observe: async (event) => {
      const sessions = ctx.get('sessions')
      const session = event.sessionId === undefined ? undefined : sessions?.get(event.sessionId)
      if (event.name !== MAC_CLOUD_COMPUTER_TOOL || sessions === undefined || session === undefined) {
        throw new Error('Mac Computer actions require a live session.')
      }
      const { phase, name, callId, threadId, turnId, arguments: args, result } = event
      session.append('mac-computer/native-tool', {
        phase, name, callId, threadId, turnId, sessionId: session.id, arguments: args,
        ...(result === undefined ? {} : { result }),
      }, { ignorable: true })
      if (!await sessions.flush(session)) throw new Error('Mac Computer actions require a durable session log.')
    },
    replay: async (request) => {
      if (request.purpose !== undefined) return []
      const scoped = binding(request.sessionId)
      if (scoped === undefined) return []
      const { id } = scoped.agent.session
      const inspection = await ctx.get('sessionController')?.inspect(id)
      return inspection?.events.flatMap(event =>
        event.type === 'mac-computer/native-tool' && event.data.sessionId === id ? [event.data] : []) ?? []
    },
  }
}
