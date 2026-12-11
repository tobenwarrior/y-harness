import type { Agent } from '@yharness/agent'
import { Context } from '@yharness/cordis'
import { ToolCallId } from '@yharness/llm'
import { createScope } from '@yharness/scope'
import { SessionId } from '@yharness/session'
import SystemPrompt from '@yharness/system-prompt'
import ToolRuntime from '@yharness/tools'
import { expect, it, vi } from 'vitest'
import { installMacCloudComputerTool, MAC_CLOUD_COMPUTER_TOOL } from '../src/mac-cloud-computer-tool.ts'

const signal = new AbortController().signal

function agentFixture(name: string): Agent {
  const id = SessionId(name)
  return { id, session: { id } } as Agent
}

it('keeps all actions bound to their private Agent and blocks them if its preset changes', async () => {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const first = agentFixture('first-chat')
  const second = agentFixture('second-chat')
  const request = vi.fn(async (_scope: string, _payload: unknown, _signal: AbortSignal) => ({
    status: { granted: false, screenRecording: true, accessibility: true },
  }))
  let eligible = true
  await ctx.plugin(Object.assign((inner: Context) => {
    for (const agent of [first, second]) {
      const scope = createScope(inner, agent)
      installMacCloudComputerTool(scope.ctx, agent, { request }, () => eligible)
    }
  }, { inject: ['tools'] }))

  const status = (agent: Agent, callId: string) => ctx.tools.execute({
    name: MAC_CLOUD_COMPUTER_TOOL, callId: ToolCallId(callId), agent, signal, arguments: { action: 'status' },
  })
  try {
    await expect(status(first, 'first-status')).resolves.toMatchObject({ isError: false })
    await expect(status(second, 'second-status')).resolves.toMatchObject({ isError: false })
    await expect(status(first, 'first-again')).resolves.toMatchObject({ isError: false })
    expect(request.mock.calls[0]?.[0]).toBe(request.mock.calls[2]?.[0])
    expect(request.mock.calls[0]?.[0]).not.toBe(request.mock.calls[1]?.[0])
    expect(request.mock.calls[0]?.[1]).toEqual({ kind: 'status' })

    eligible = false
    await expect(status(first, 'first-denied')).resolves.toMatchObject({ isError: true })
    expect(request).toHaveBeenCalledTimes(3)
  } finally {
    await ctx.fiber.dispose()
  }
})
