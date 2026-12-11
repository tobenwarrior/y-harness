/** Report Mac folder access through the owner chat's existing tool. */

import { randomUUID } from 'node:crypto'
import { ApiSessionNotFound } from '@yharness/api-session-controller'
import type { ConnectionFetchRoute } from '@yharness/client-connection'
import type { Context } from '@yharness/cordis'
import { ToolCallId } from '@yharness/llm/brand'
import { SessionId, type SessionHeader } from '@yharness/session'
import { NATIVE_MAC_FILES_TOOL } from './native-mac-files.ts'

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
}

function isPrivateRoot(header: SessionHeader, sharedPreset: string): boolean {
  return header.origin !== 'subagent' && (header.delegationDepth ?? 0) === 0 && header.agentPreset !== sharedPreset
}

async function resumePrivateRoot(ctx: Context, sessionId: SessionId, sharedPreset: string, signal: AbortSignal): Promise<boolean> {
  const controller = ctx.get('sessionController')
  if (controller === undefined || ctx.get('workspaceRegistry')?.archivedSessionIds.includes(sessionId) === true) return false
  try {
    const header = await controller.inspectMetadata(sessionId, signal)
    if (!isPrivateRoot(header, sharedPreset) || signal.aborted) return false
  } catch (error: unknown) {
    if (error instanceof ApiSessionNotFound) return false
    throw error
  }
  const result = await controller.resolveAgent(sessionId, signal)
  return 'agent' in result
}

/**
 * Report only the Mac connection and the current root chat's approved folder label.
 * A retained chat may resume its Agent to perform the status operation.
 * @param ctx - Cloud Host with Session metadata, Agent, and tool services.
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
      if (agents === undefined || tools === undefined) return json({ error: 'not-found' }, 404)
      const eligibleAgent = () => {
        const agent = agents.get(sessionId)
        if (agent === undefined || !isPrivateRoot(agent.session.header, sharedPreset)
          || tools.get(NATIVE_MAC_FILES_TOOL, agent) === undefined) return undefined
        return agent
      }
      if (agents.get(sessionId) === undefined && !await resumePrivateRoot(ctx, sessionId, sharedPreset, request.signal)) {
        return json({ error: 'not-found' }, 404)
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
