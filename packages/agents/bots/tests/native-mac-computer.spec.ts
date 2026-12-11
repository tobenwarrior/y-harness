import { AttachmentId } from '@yharness/attachment'
import { Context } from '@yharness/cordis'
import { SessionId } from '@yharness/session'
import { expect, it, vi } from 'vitest'
import { MAC_CLOUD_COMPUTER_TOOL } from '../src/mac-cloud-computer-tool.ts'
import { createMacComputerNativeToolProvider } from '../src/native-mac-computer.ts'

it('returns a screenshot reference to the native model and logs it only in the calling chat', async () => {
  const ctx = new Context()
  const id = SessionId('private-chat')
  const session = { id, header: { agentPreset: 'standard' }, append: vi.fn() }
  const agent = { session }
  const image = { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), bytes: 10, width: 2, height: 3, mediaType: 'image/jpeg' }
  const execute = vi.fn(async () => ({
    isError: false,
    content: [{ type: 'text', text: 'Mac display' }, { type: 'image', attachment: image }],
  }))
  const sessions = { get: vi.fn(shown => shown === id ? session : undefined), flush: vi.fn(async () => true) }
  const agents = { get: vi.fn(shown => shown === id ? agent : undefined) }
  const tools = { get: vi.fn(() => ({ description: 'Mac screen', parameters: {} })), execute }
  ctx.provide('sessions', sessions as never)
  ctx.provide('agents', agents as never)
  ctx.provide('tools', tools as never)
  const native = createMacComputerNativeToolProvider(ctx)
  const [tool] = await native.resolve({ sessionId: id })
  if (tool === undefined) throw new Error('Missing private Mac Computer tool')
  const call = {
    sessionId: id, callId: 'capture', threadId: 'thread', turnId: 'turn', signal: new AbortController().signal,
    requestApproval: vi.fn(async () => true), approvalPolicy: 'on-request' as const,
  }
  const args = { action: 'observe' }
  const result = await tool.execute(args, call)
  expect(result).toEqual({ success: true, contentItems: [{ type: 'inputText', text: 'Mac display' }], image })
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({ name: MAC_CLOUD_COMPUTER_TOOL, agent, arguments: args }))
  await native.observe({ ...call, phase: 'settled', name: MAC_CLOUD_COMPUTER_TOOL, arguments: args, result })
  expect(session.append).toHaveBeenCalledWith('mac-computer/native-tool', {
    phase: 'settled', name: MAC_CLOUD_COMPUTER_TOOL, callId: 'capture', threadId: 'thread', turnId: 'turn',
    sessionId: id, arguments: args, result,
  }, { ignorable: true })
  expect(sessions.flush).toHaveBeenCalledWith(session)
  await expect(tool.execute(args, { ...call, sessionId: SessionId('other-chat') })).resolves.toMatchObject({ success: false })
  expect(execute).toHaveBeenCalledTimes(1)
  session.header.agentPreset = 'shared-bot'
  await expect(native.resolve({ sessionId: id })).resolves.toEqual([])
  await ctx.fiber.dispose()
})
