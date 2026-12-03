import { afterEach, describe, expect, it, vi } from 'vitest'
import { MacCloudComputerRelay, type MacCloudComputerRelayService } from '../src/mac-cloud-computer-relay.ts'

const ORIGIN = 'http://127.0.0.1:4321'
const COOKIE = 'dsh-auth-test=1'

interface Call {
  readonly path: string
  readonly init: RequestInit | undefined
}

const relays: MacCloudComputerRelay[] = []

afterEach(() => {
  for (const relay of relays.splice(0)) relay.detach()
})

function response(value: unknown, status = 200): Response {
  return Response.json(value, { status })
}

function idle(): Response {
  return new Response(null, { status: 204 })
}

async function eventually(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 100 && !predicate(); index += 1) {
    await new Promise<void>(resolve => setTimeout(resolve, 0))
  }
  expect(predicate()).toBe(true)
}

function bodyOf(call: Call): string {
  return typeof call.init?.body === 'string' ? call.init.body : ''
}

function parsedBody(call: Call): Record<string, unknown> {
  const value: unknown = JSON.parse(bodyOf(call))
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected an object body.')
  return value as Record<string, unknown>
}

function service(overrides: Partial<MacCloudComputerRelayService> = {}): MacCloudComputerRelayService {
  return {
    handle: vi.fn(async () => ({ handled: true })),
    revoke: vi.fn(),
    ...overrides,
  }
}

function relay(fetch: typeof globalThis.fetch, native = service()): { relay: MacCloudComputerRelay; native: MacCloudComputerRelayService } {
  const instance = new MacCloudComputerRelay(native, { fetch, retryMs: 0 })
  relays.push(instance)
  return { relay: instance, native }
}

describe('Mac Cloud Computer relay', () => {
  it('admits before dispatching and posts only the sanitized result', async () => {
    const calls: Call[] = []
    const next = [response({ relayId: 'relay-1', request: {
      id: 'request-1', scope: 'chat-scope', operation: 'request', payload: { kind: 'status' },
    } }), idle()]
    const handle = vi.fn<MacCloudComputerRelayService['handle']>(async (scope, payload) => ({ scope, payload }))
    const native = service({ handle })
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push({ path: new URL(url).pathname, init })
      if (url.endsWith('/next')) return next.shift() ?? idle()
      if (url.endsWith('/admit')) return response({ ok: true })
      if (url.endsWith('/result')) return response({ ok: true })
      return response({ ok: true })
    }
    const { relay: instance } = relay(fakeFetch, native)
    const controller = new AbortController()
    instance.startRelay(ORIGIN, COOKIE, controller.signal)
    await eventually(() => calls.some(call => call.path.endsWith('/result')))
    controller.abort()

    const actionCalls = calls.filter(call => ['/api/mac-computer/next', '/api/mac-computer/admit', '/api/mac-computer/result']
      .includes(call.path))
    expect(actionCalls.slice(0, 3).map(call => call.path)).toEqual([
      '/api/mac-computer/next', '/api/mac-computer/admit', '/api/mac-computer/result',
    ])
    expect(actionCalls.every(call => call.init?.headers && (call.init.headers as Record<string, string>).cookie === COOKIE)).toBe(true)
    expect(parsedBody(actionCalls[1]!)).toEqual({ id: 'request-1' })
    expect(parsedBody(actionCalls[2]!)).toEqual({ id: 'request-1', ok: true, value: {
      scope: 'chat-scope', payload: { kind: 'status' },
    } })
    expect(handle).toHaveBeenCalledExactlyOnceWith('chat-scope', { kind: 'status' }, expect.any(AbortSignal))
  })

  it('does not post a detached command result after native work settles', async () => {
    const calls: Call[] = []
    let release!: (value: unknown) => void
    const handle = vi.fn<MacCloudComputerRelayService['handle']>((_scope, _payload, _signal) =>
      new Promise((resolve) => { release = resolve }))
    const revoke = vi.fn()
    const native = service({ handle, revoke })
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push({ path: new URL(url).pathname, init })
      if (url.endsWith('/next')) return response({ relayId: 'relay-1', request: {
        id: 'request-1', scope: 'chat-scope', operation: 'request', payload: {},
      } })
      if (url.endsWith('/admit')) return response({ ok: true })
      return response({ ok: true })
    }
    const { relay: instance } = relay(fakeFetch, native)
    instance.startRelay(ORIGIN, COOKIE, new AbortController().signal)
    await eventually(() => calls.some(call => call.path.endsWith('/admit')))
    const revocations = revoke.mock.calls.length
    instance.detach()
    expect(revoke.mock.calls.length).toBeGreaterThan(revocations)
    release({ late: true })
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(calls.some(call => call.path.endsWith('/result'))).toBe(false)
  })

  it('revokes on a relay identity change and never retries a failed admission', async () => {
    const calls: Call[] = []
    const handle = vi.fn<MacCloudComputerRelayService['handle']>(async () => ({ handled: true }))
    const revoke = vi.fn()
    const native = service({ handle, revoke })
    let nextCount = 0
    let admitCount = 0
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push({ path: new URL(url).pathname, init })
      if (url.endsWith('/next')) {
        nextCount += 1
        if (nextCount === 1) return response({ relayId: 'relay-1', request: {
          id: 'request-1', scope: 'chat-scope', operation: 'request', payload: {},
        } })
        if (nextCount === 2) return response({ relayId: 'relay-2', request: null })
        if (nextCount === 3) return response({ relayId: 'relay-2', request: {
          id: 'request-2', scope: 'chat-scope', operation: 'request', payload: { kind: 'status' },
        } })
        return idle()
      }
      if (url.endsWith('/admit')) {
        admitCount += 1
        return admitCount === 1 ? response({ error: 'stale' }, 409) : response({ ok: true })
      }
      return response({ ok: true })
    }
    const { relay: instance } = relay(fakeFetch, native)
    const controller = new AbortController()
    instance.startRelay(ORIGIN, COOKIE, controller.signal)
    await eventually(() => calls.filter(call => call.path.endsWith('/next')).length >= 3)
    controller.abort()
    const admittedIds = calls.filter(call => call.path.endsWith('/admit')).map(call => parsedBody(call).id)
    expect(admittedIds.filter(id => id === 'request-1')).toHaveLength(1)
    expect(handle).toHaveBeenCalledExactlyOnceWith('chat-scope', { kind: 'status' }, expect.any(AbortSignal))
    expect(revoke).toHaveBeenCalled()
  })

  it('sanitizes thrown service values before result delivery', async () => {
    const handle = vi.fn<MacCloudComputerRelayService['handle']>(async () => { throw { secret: 'must-not-leak' } })
    const native = service({ handle })
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/next')) return response({ relayId: 'relay-1', request: {
        id: 'request-1', scope: 'chat-scope', operation: 'request', payload: {},
      } })
      if (url.endsWith('/admit')) return response({ ok: true })
      return response({ ok: true })
    }
    const observed: string[] = []
    const wrapped: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/result') && typeof init?.body === 'string') observed.push(init.body)
      return fakeFetch(input, init)
    }
    const { relay: instance } = relay(wrapped, native)
    const controller = new AbortController()
    instance.startRelay(ORIGIN, COOKIE, controller.signal)
    await eventually(() => observed.length > 0)
    controller.abort()
    const posted = JSON.parse(observed[0]!) as { readonly error?: unknown }
    expect(posted.error).toEqual({ code: 'internal', message: 'The Mac Computer could not complete the request.' })
    expect(JSON.stringify(posted)).not.toContain('must-not-leak')
  })

  it('closes a failed result and continues with a later request without replaying it', async () => {
    const calls: Call[] = []
    const handle = vi.fn<MacCloudComputerRelayService['handle']>(async (scope, payload) => ({ scope, payload }))
    const revoke = vi.fn()
    const native = service({ handle, revoke })
    let nextCount = 0
    let resultCount = 0
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push({ path: new URL(url).pathname, init })
      if (url.endsWith('/next')) {
        nextCount += 1
        if (nextCount === 1) return response({ relayId: 'relay-1', request: {
          id: 'request-1', scope: 'chat-scope', operation: 'request', payload: { kind: 'observe' },
        } })
        if (nextCount === 2) return response({ relayId: 'relay-1', request: {
          id: 'request-2', scope: 'chat-scope', operation: 'request', payload: { kind: 'status' },
        } })
        return idle()
      }
      if (url.endsWith('/result')) {
        resultCount += 1
        return resultCount === 1 ? response({ error: 'offline' }, 503) : response({ ok: true })
      }
      return response({ ok: true })
    }
    const { relay: instance } = relay(fakeFetch, native)
    const controller = new AbortController()
    instance.startRelay(ORIGIN, COOKIE, controller.signal)
    await eventually(() => handle.mock.calls.length === 2)
    controller.abort()
    expect(handle).toHaveBeenCalledTimes(2)
    expect(calls.filter(call => call.path.endsWith('/closed')).length).toBeGreaterThan(0)
    expect(revoke).toHaveBeenCalled()
  })

  it('rejects non-loopback or non-HTTP origins before opening the relay', () => {
    const revoke = vi.fn()
    const native = service({ revoke })
    const fakeFetch = vi.fn<typeof fetch>(async () => response({ relayId: 'relay-1', request: null }))
    const { relay: instance } = relay(fakeFetch, native)
    instance.startRelay('https://example.com', COOKIE, new AbortController().signal)
    expect(fakeFetch).not.toHaveBeenCalled()
    expect(revoke).toHaveBeenCalledTimes(1)
  })
})
