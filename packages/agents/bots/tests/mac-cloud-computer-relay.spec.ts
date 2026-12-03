import { describe, expect, it } from 'vitest'
import { MAC_CLOUD_COMPUTER_RELAY_RESULT_BYTES, MacCloudComputerRelay, macCloudComputerRoutes } from '../src/mac-cloud-computer-relay.ts'

const SCOPE = 'scope-' + 'a'.repeat(26)

function post(path: string, body: unknown): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function route(path: string, routes: ReturnType<typeof macCloudComputerRoutes>): ReturnType<typeof macCloudComputerRoutes>[number] {
  const found = routes.find(candidate => candidate.path === path)
  if (found === undefined) throw new Error(`missing route ${path}`)
  return found
}

describe('Mac Computer Cloud relay', () => {
  it('registers the owner-authenticated POST transport and validates scope before queueing', async () => {
    const relay = new MacCloudComputerRelay({ offlineWaitMs: 10, longPollMs: 1 })
    const routes = macCloudComputerRoutes(relay)
    expect(routes.map(item => item.path)).toEqual([
      '/api/mac-computer/next',
      '/api/mac-computer/admit',
      '/api/mac-computer/result',
      '/api/mac-computer/closed',
    ])
    expect(routes.every(item => item.methods.length === 1 && item.methods[0] === 'POST')).toBe(true)
    await expect(relay.request('short', { kind: 'status' }, new AbortController().signal)).rejects.toMatchObject({ code: 'protocol' })
    const idleResponse = await route('/api/mac-computer/next', routes).fetch(post('/api/mac-computer/next', {}))
    expect(idleResponse.status).toBe(204)
  })

  it('requires admission and accepts one result exactly once', async () => {
    const relay = new MacCloudComputerRelay({ offlineWaitMs: 1_000, longPollMs: 1_000 })
    const routes = macCloudComputerRoutes(relay)
    const pending = relay.request(SCOPE, { kind: 'observe' }, AbortSignal.timeout(2_000))
    const nextResponse = await route('/api/mac-computer/next', routes).fetch(post('/api/mac-computer/next', {}))
    const next = await nextResponse.json() as {
      relayId: string
      request: {
        id: string
        scope: string
        operation: string
        payload: unknown
      }
    }
    expect(next.relayId).toBe(relay.id)
    expect(next.request).toMatchObject({ scope: SCOPE, operation: 'request', payload: { kind: 'observe' } })

    const beforeAdmission = await route('/api/mac-computer/result', routes).fetch(post('/api/mac-computer/result', {
      id: next.request.id, ok: true, value: { ignored: true },
    }))
    expect(beforeAdmission.status).toBe(409)
    const wrongAdmission = await route('/api/mac-computer/admit', routes).fetch(post('/api/mac-computer/admit', { id: 'stale' }))
    expect(wrongAdmission.status).toBe(409)
    const admission = await route('/api/mac-computer/admit', routes).fetch(post('/api/mac-computer/admit', { id: next.request.id }))
    expect(admission.status).toBe(200)
    const duplicateAdmission = await route('/api/mac-computer/admit', routes).fetch(post('/api/mac-computer/admit', { id: next.request.id }))
    expect(duplicateAdmission.status).toBe(409)

    const result = await route('/api/mac-computer/result', routes).fetch(post('/api/mac-computer/result', {
      id: next.request.id, ok: true, value: { granted: true },
    }))
    expect(result.status).toBe(200)
    await expect(pending).resolves.toEqual({ granted: true })
    const duplicateResult = await route('/api/mac-computer/result', routes).fetch(post('/api/mac-computer/result', {
      id: next.request.id, ok: true, value: { granted: true },
    }))
    expect(duplicateResult.status).toBe(409)
  })

  it('does not let overlapping long polls overwrite the active operation', async () => {
    const relay = new MacCloudComputerRelay({ offlineWaitMs: 1_000, longPollMs: 1_000 })
    const routes = macCloudComputerRoutes(relay)
    const firstPoll = route('/api/mac-computer/next', routes).fetch(post('/api/mac-computer/next', {}))
    const secondPoll = route('/api/mac-computer/next', routes).fetch(post('/api/mac-computer/next', {}))
    const firstController = new AbortController()
    const secondController = new AbortController()
    const firstRequest = relay.request(SCOPE, { kind: 'observe' }, firstController.signal)
    const secondRequest = relay.request(SCOPE, { kind: 'status' }, secondController.signal)
    const responses = await Promise.all([firstPoll, secondPoll])
    expect(responses.map(response => response.status)).toEqual([200, 409])
    const next = await responses[0]?.json() as { request: { id: string } }
    const admission = await route('/api/mac-computer/admit', routes).fetch(post('/api/mac-computer/admit', { id: next.request.id }))
    expect(admission.status).toBe(200)
    const result = await route('/api/mac-computer/result', routes).fetch(post('/api/mac-computer/result', {
      id: next.request.id, ok: true, value: 'first',
    }))
    expect(result.status).toBe(200)
    await expect(firstRequest).resolves.toBe('first')
    secondController.abort()
    await expect(secondRequest).rejects.toMatchObject({ code: 'cancelled' })
  })

  it('removes an aborted queued operation and reports offline when no poller appears', async () => {
    const relay = new MacCloudComputerRelay({ offlineWaitMs: 10, longPollMs: 1_000, requestTimeoutMs: 1_000 })
    const controller = new AbortController()
    const cancelled = relay.request(SCOPE, { kind: 'click' }, controller.signal)
    controller.abort()
    await expect(cancelled).rejects.toMatchObject({ code: 'cancelled' })
    const idleResponse = await macCloudComputerRoutes(relay)[0]?.fetch(post('/api/mac-computer/next', {}))
    expect(idleResponse?.status).toBe(204)

    const offline = relay.request(SCOPE, { kind: 'status' }, AbortSignal.timeout(1_000))
    await expect(offline).rejects.toMatchObject({ code: 'offline' })
  })

  it('expires a delivered operation at its overall deadline before admission', async () => {
    const relay = new MacCloudComputerRelay({ offlineWaitMs: 1_000, longPollMs: 1_000, requestTimeoutMs: 10 })
    const routes = macCloudComputerRoutes(relay)
    const pending = relay.request(SCOPE, { kind: 'observe' }, AbortSignal.timeout(1_000))
    const nextResponse = await route('/api/mac-computer/next', routes).fetch(post('/api/mac-computer/next', {}))
    const next = await nextResponse.json() as { request: { id: string } }
    await expect(pending).rejects.toMatchObject({ code: 'offline' })
    const staleAdmission = await route('/api/mac-computer/admit', routes).fetch(post('/api/mac-computer/admit', { id: next.request.id }))
    expect(staleAdmission.status).toBe(409)
  })

  it('rejects an oversized result body before native completion', async () => {
    const relay = new MacCloudComputerRelay({ offlineWaitMs: 1_000, longPollMs: 1_000, requestTimeoutMs: 2_000 })
    const routes = macCloudComputerRoutes(relay)
    const pending = relay.request(SCOPE, { kind: 'text', text: 'hello' }, AbortSignal.timeout(3_000))
    const nextResponse = await route('/api/mac-computer/next', routes).fetch(post('/api/mac-computer/next', {}))
    const next = await nextResponse.json() as { request: { id: string } }
    const admission = await route('/api/mac-computer/admit', routes).fetch(post('/api/mac-computer/admit', { id: next.request.id }))
    expect(admission.status).toBe(200)
    const oversized = await route('/api/mac-computer/result', routes).fetch(post('/api/mac-computer/result', {
      id: next.request.id, ok: true, value: 'x'.repeat(MAC_CLOUD_COMPUTER_RELAY_RESULT_BYTES),
    }))
    expect(oversized.status).toBe(400)
    const accepted = await route('/api/mac-computer/result', routes).fetch(post('/api/mac-computer/result', {
      id: next.request.id, ok: true, value: 'done',
    }))
    expect(accepted.status).toBe(200)
    await expect(pending).resolves.toBe('done')
  })

  it('cancels pending work when the native channel closes', async () => {
    const relay = new MacCloudComputerRelay({ offlineWaitMs: 1_000, longPollMs: 1_000 })
    const routes = macCloudComputerRoutes(relay)
    const pending = relay.request(SCOPE, { kind: 'request_control' }, AbortSignal.timeout(2_000))
    const malformed = await route('/api/mac-computer/closed', routes).fetch(new Request('http://127.0.0.1/api/mac-computer/closed', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{',
    }))
    expect(malformed.status).toBe(400)
    const response = await route('/api/mac-computer/closed', routes).fetch(post('/api/mac-computer/closed', {}))
    expect(response.status).toBe(200)
    await expect(pending).rejects.toMatchObject({ code: 'offline' })
  })
})
