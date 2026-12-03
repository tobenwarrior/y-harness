import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@yharness/cordis'
import Loader from '@yharness/cordis-plugin-loader'
import Include from '@yharness/cordis-plugin-include'
import SessionStore, { SessionId } from '@yharness/session'
import JsonlSessionPersistence from '@yharness/session-persistence-jsonl'
import MessageFeedback from '@yharness/message-feedback'
import { recordFeedback } from '@yharness/command-feedback'
import LlmRuntime, { createAssistantMessage, createUserMessage } from '@yharness/llm'
import * as LlmDeepSeek from '@yharness/llm-deepseek-api-key'
import DeepSeekLlmApiExtensions from '@yharness/deepseek-llm-api-extensions'
import { startMockLlmServer, type MockLlmServer, type MockLlmServerOptions } from '@yharness/llm-mock-server'
import * as SessionLogDeepSeek from '../src/index.ts'

let root: string | undefined
let ctx: Context | undefined
let server: MockLlmServer | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  await server?.close()
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  ctx = undefined
  server = undefined
  root = undefined
  vi.unstubAllEnvs()
})

/** Boot the shipped provider route through the Loader with a saved session-log setting. */
async function boot(
  sessionLog: { enabled: boolean; maxBytes?: number }, mock: MockLlmServerOptions,
): Promise<{ ctx: Context; server: MockLlmServer }> {
  root = await mkdtemp(join(tmpdir(), 'dsh-feedback-upload-'))
  vi.stubEnv('DSH_HOME', root)
  vi.stubEnv('DEEPSEEK_API_KEY', 'feedback-test-key')
  server = await startMockLlmServer(mock)
  const modules = new Map<string, unknown>([
    ['@yharness/session', SessionStore],
    ['@yharness/session-persistence-jsonl', JsonlSessionPersistence],
    ['@yharness/message-feedback', MessageFeedback],
    ['@yharness/llm', LlmRuntime],
    ['@yharness/llm-deepseek-api-key', LlmDeepSeek],
    ['@yharness/deepseek-llm-api-extensions', DeepSeekLlmApiExtensions],
    ['@yharness/session-log-deepseek', SessionLogDeepSeek],
  ])
  const config = join(root, 'cordis.yml')
  await writeFile(config, JSON.stringify([...modules.keys()].map(name => ({
    name,
    ...name === '@yharness/session-persistence-jsonl'
      ? { config: { root: join(root!, 'sessions'), compression: 'none' } }
      : name === '@yharness/message-feedback'
        ? { config: { maxNoteBytes: 1024 } }
        : name === '@yharness/llm-deepseek-api-key'
          ? { config: { baseURL: server!.baseURL } }
          : name === '@yharness/session-log-deepseek'
            ? { config: sessionLog }
            : {},
  }))))
  ctx = new Context()
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(config).href } })
  await ctx.loader.await()
  expect([...ctx.loader.entries()].filter(entry => entry.fiber === undefined && !entry.disabled)).toEqual([])
  return { ctx, server }
}

it('keeps feedback and message operations off retired provider fields', async () => {
  const { ctx, server } = await boot({ enabled: true }, { sequence: ['invalid_request', 'success', 'success'] })
  const session = ctx.sessions.create(SessionId('feedback-upload'))
  const handle = await ctx.sessionPersistence.create(session.header)
  try {
    const user = createUserMessage({ content: [{ type: 'text', text: 'Question' }], source: { kind: 'user' } })
    const assistant = createAssistantMessage({ content: [{ type: 'text', text: 'Answer' }], source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } })
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', user, { surfaceOp: 'append' })
    session.append('assistant/message', { message: assistant, stream: [], turn: 1, step: 1 }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const messages = session.deriveMessages()
    recordFeedback(session, { text: '  The session needs a clearer explanation.  ' })
    const created = await ctx.messageFeedback.put({ sessionId: session.id, messageId: assistant.id, rating: 'negative', note: 'Explain the result.', ifVersion: null })
    if (!created.ok) throw new Error(created.error.code)
    const request = async () => {
      const chunks = []
      for await (const chunk of ctx.llm.stream({ provider: 'deepseek-official', model: 'deepseek-v4-flash', sessionId: session.id, messages: session.deriveMessages() })) chunks.push(chunk)
      return chunks.at(-1)
    }
    expect(await request()).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
    expect(await request()).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })

    const edited = await ctx.messageFeedback.put({
      sessionId: session.id, messageId: assistant.id, rating: 'positive',
      note: 'The explanation is clear now.', ifVersion: created.value.version,
    })
    if (!edited.ok) throw new Error(edited.error.code)
    expect(await ctx.messageFeedback.delete({
      sessionId: session.id, messageId: assistant.id, ifVersion: edited.value.version,
    })).toEqual({ ok: true, value: { absent: true } })
    expect(await request()).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
    expect(session.deriveMessages()).toEqual(messages)
    expect(await ctx.messageFeedback.list({ sessionId: session.id })).toEqual({ ok: true, value: { items: [] } })
    expect(server.requests).toHaveLength(3)
    for (const wire of server.requests) {
      expect(wire.path).toBe('/v1/messages')
      expect(wire.body).not.toHaveProperty('dsh_feedback')
      expect(wire.body).not.toHaveProperty('dsh_session_log')
      expect(wire.body).not.toHaveProperty('dsh_plugin_packages')
      expect(wire.body).toMatchObject({ model: 'deepseek-v4-flash', messages: [
        { role: 'user', content: [{ type: 'text', text: 'Question' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] },
      ] })
    }
    await ctx.sessions.flush(session)
    expect((await handle.read()).events).toEqual(session.snapshotEvents())
  } finally {
    await handle.close()
  }
})

it('keeps a large Session log off the wire across consecutive routed requests', async () => {
  const maxBytes = 4096
  const { ctx, server } = await boot({ enabled: true, maxBytes }, { sequence: ['success'], repeatLast: true })
  const session = ctx.sessions.create(SessionId('bounded-upload'))
  const handle = await ctx.sessionPersistence.create(session.header)
  try {
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    for (const letter of ['a', 'b', 'c']) {
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: letter.repeat(1500) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    }
    const backlog = session.snapshotEvents()
    for (let request = 0; request < 6; request++) {
      const chunks = []
      for await (const chunk of ctx.llm.stream({ provider: 'deepseek-official', model: 'deepseek-v4-flash', sessionId: session.id, messages: session.deriveMessages() })) chunks.push(chunk)
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    }
    expect(server.requests).toHaveLength(6)
    for (const wire of server.requests) {
      expect(wire.path).toBe('/v1/messages')
      expect(wire.body).not.toHaveProperty('dsh_session_log')
      expect(wire.body).not.toHaveProperty('dsh_plugin_packages')
    }
    expect(session.snapshotEvents()).toEqual(backlog)
    expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(-1)
  } finally {
    await handle.close()
  }
})


it('keeps the retired API log off the wire across live setting updates', async () => {
  const { ctx, server } = await boot({ enabled: true }, { sequence: ['success'], repeatLast: true })
  const session = ctx.sessions.create(SessionId('live-upload-setting'))
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  const entry = [...ctx.loader.entries()].find(entry => entry.options.name === '@yharness/session-log-deepseek')!
  const fiber = entry.fiber
  const request = async () => {
    const chunks = []
    for await (const chunk of ctx.llm.stream({ provider: 'deepseek-official', model: 'deepseek-v4-flash', sessionId: session.id, messages: session.deriveMessages() })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  }
  await request()
  const accepted = SessionLogDeepSeek.acceptedThrough(session)
  expect(accepted).toBe(-1)
  expect(server.requests[0]!.body).not.toHaveProperty('dsh_session_log')
  expect(server.requests[0]!.body).not.toHaveProperty('dsh_plugin_packages')
  await entry.update({ config: { enabled: false } })
  await ctx.loader.await()
  expect(entry.fiber === fiber).toBe(true)
  recordFeedback(session, { text: 'Recorded while API upload is off' })
  await request()
  expect(server.requests[1]!.body).not.toHaveProperty('dsh_session_log')
  expect(server.requests[1]!.body).not.toHaveProperty('dsh_plugin_packages')
  expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(accepted)
  await entry.update({ config: { enabled: true } })
  await ctx.loader.await()
  expect(entry.fiber === fiber).toBe(true)
  await request()
  expect(server.requests[2]!.body).not.toHaveProperty('dsh_session_log')
  expect(server.requests[2]!.body).not.toHaveProperty('dsh_plugin_packages')
  expect(SessionLogDeepSeek.acceptedThrough(session)).toBe(accepted)
})
