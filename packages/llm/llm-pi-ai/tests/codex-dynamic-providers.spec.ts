/** Native tool lifecycle routing with Web and Bot providers mounted together. */
import { describe, expect, it, vi } from 'vitest'
import { SessionId } from '@yharness/session'
import {
  composeCodexDynamicToolProviders,
  type CodexDynamicTool,
  type CodexDynamicToolEvent,
  type CodexDynamicToolObserver,
  type CodexDynamicToolProvider,
  type CodexDynamicToolProviderExtension,
} from '../src/codex-backend.ts'

const codingSessionId = SessionId('cloud-coding')
const botSessionId = SessionId('cloud-bot')

function event(name: string, sessionId: SessionId): CodexDynamicToolEvent {
  return { phase: 'started', name, sessionId, callId: 'call', threadId: 'thread', turnId: 'turn', arguments: {} }
}

function tool(name: string): CodexDynamicTool {
  return {
    name,
    description: name,
    inputSchema: { type: 'object' },
    execute: async () => ({ success: true, contentItems: [] }),
  }
}

describe('native Codex dynamic providers', () => {
  it('exposes and replays the Mac action only for its coding chat and keeps Bot actions working', async () => {
    const botEvent = event('list_bots', botSessionId)
    const macEvent = event('mac_files', codingSessionId)
    const observeBot = vi.fn<CodexDynamicToolObserver>()
    const observeMac = vi.fn<CodexDynamicToolObserver>()
    const primary: CodexDynamicToolProvider = {
      resolve: request => request.sessionId === botSessionId ? [tool(botEvent.name)] : [],
      replay: request => request.sessionId === botSessionId ? [botEvent] : [],
      observe: observeBot,
    }
    const mac: CodexDynamicToolProviderExtension = {
      resolve: request => request.sessionId === codingSessionId ? [tool(macEvent.name)] : [],
      replay: request => request.sessionId === codingSessionId ? [macEvent] : [],
      owns: name => name === macEvent.name,
      observe: observeMac,
    }
    const provider = composeCodexDynamicToolProviders(primary, [mac])!
    const coding = { provider: 'codex-backend', model: 'native', messages: [], sessionId: codingSessionId }
    const bot = { ...coding, sessionId: botSessionId }

    expect((await provider.resolve(coding)).map(action => action.name)).toEqual(['mac_files'])
    expect((await provider.resolve(bot)).map(action => action.name)).toEqual(['list_bots'])
    await provider.observe?.(macEvent)
    await provider.observe?.(botEvent)
    expect(observeMac.mock.calls).toEqual([[macEvent]])
    expect(observeBot.mock.calls).toEqual([[botEvent]])
    expect(await provider.replay?.(coding)).toEqual([macEvent])
    expect(await provider.replay?.(bot)).toEqual([botEvent])
  })

  it('rejects lifecycle records when no registered provider can persist them', async () => {
    expect(composeCodexDynamicToolProviders(undefined)).toBeUndefined()
    const provider = composeCodexDynamicToolProviders({ resolve: () => [] })
    await expect(provider?.observe?.(event('mac_files', codingSessionId))).rejects.toThrow('no durable observer')
  })
})
