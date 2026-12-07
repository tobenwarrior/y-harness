/** Report Mac folder access through the owner chat's existing tool. */

import { randomUUID } from 'node:crypto'
import type { ConnectionFetchRoute } from '@yharness/client-connection'
import type { Context } from '@yharness/cordis'
import { ToolCallId } from '@yharness/llm/brand'
import { SessionId } from '@yharness/session'
import { NATIVE_MAC_FILES_TOOL } from './native-mac-files.ts'

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
}

/**
 * Report only the Mac connection and the current root chat's approved folder label.
 * @param ctx - Cloud Host with the live Agent and tool registries.
 * @param sharedPreset - preset reserved for shared Bot chats.
 * @returns the owner-only route used by the Cloud desktop composer.
 */
export function macFilesChatStatusRoute(ctx: Context, sharedPreset: string): ConnectionFetchRoute {
  return {
    path: '/api/mac-files/chat-status',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const id = new URL(request.url).searchParams.get('session')
      if (id === null || id === '' || id.length > 256) return json({ error: 'invalid-request' }, 400)
      const sessionId = SessionId(id)
      const agents = ctx.get('agents')
      const tools = ctx.get('tools')
      if (tools === undefined) return json({ error: 'not-found' }, 404)
      const eligibleAgent = () => {
        const agent = agents?.get(sessionId)
        if (agent === undefined) return undefined
        const { agentPreset, delegationDepth, origin } = agent.session.header
        if (origin === 'subagent' || (delegationDepth ?? 0) !== 0
          || agentPreset === sharedPreset || tools.get(NATIVE_MAC_FILES_TOOL, agent) === undefined) return undefined
        return agent
      }
      const agent = eligibleAgent()
      if (agent === undefined) return json({ error: 'not-found' }, 404)
      const result = await tools.execute({
        agent,
        name: NATIVE_MAC_FILES_TOOL,
        callId: ToolCallId(randomUUID()),
        arguments: { action: 'status' },
        signal: request.signal,
      })
      if (request.signal.aborted || eligibleAgent() !== agent) {
        return json({ error: 'not-found' }, 404)
      }
      if (result.isError) return json({ error: 'status-unavailable' }, 503)
      const value = result.value
      if (typeof value !== 'object' || value === null || !('online' in value) || typeof value.online !== 'boolean') {
        return json({ error: 'status-unavailable' }, 503)
      }
      const folder = value.online && 'folder' in value && typeof value.folder === 'string' ? value.folder : null
      return json({ online: value.online, folder })
    },
  }
}
