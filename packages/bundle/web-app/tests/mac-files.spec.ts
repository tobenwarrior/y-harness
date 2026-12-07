import { Context } from '@yharness/cordis'
import { HostConnectionService, SHARED_BOTS_PATH } from '@yharness/client-connection'
import { describe, expect, it, vi } from 'vitest'
import { BrowserAuth } from '../../../client/connection/src/browser-auth.ts'
import {
  MacFilesClientError,
  MacFilesRelay,
  MacFilesRelayClient,
  macFilesApproval,
  macFilesChatStatusRoute,
  macFilesPresetAllowed,
  macFilesStatusMessage,
  macFilesRoutes,
} from '../src/mac-files.ts'

const SCOPE_A = 'a'.repeat(32)

function post(path: string, body: Record<string, unknown>): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function route(path: string, routes = macFilesRoutes(new MacFilesRelay())) {
  const found = routes.find(candidate => candidate.path === path)
  if (found === undefined) throw new Error(`missing route ${path}`)
  return found
}

describe('Mac files relay', () => {
  it('asks through the chat approval seam only for a new folder grant', () => {
    expect(macFilesApproval({ name: 'read', arguments: { action: 'request_folder' } })).toBeUndefined()
    expect(macFilesApproval({ name: 'mac_files', arguments: { action: 'search' } })).toBeUndefined()
    expect(macFilesApproval({ name: 'mac_files', arguments: { action: 'request_folder' } })).toMatchObject({
      kind: 'ask',
      reason: expect.stringContaining('read-only') as string,
    })
  })

  it('registers only private POST routes on the shared authenticated API channel', () => {
    const routes = macFilesRoutes(new MacFilesRelay())
    expect(routes.map(item => item.path)).toEqual([
      '/api/mac-files/next',
      '/api/mac-files/result',
      '/api/mac-files/closed',
    ])
    expect(routes.every(item => item.methods.length === 1 && item.methods[0] === 'POST')).toBe(true)
  })

  it('reports only the requested eligible chat’s folder state', async () => {
    const status = vi.fn().mockResolvedValue({ granted: true, readOnly: true, folder: 'Project Notes' })
    const client = { status }
    const entry = macFilesChatStatusRoute(id => id === 'owner-chat' ? client : undefined)
    const address = 'http://127.0.0.1' + entry.path
    expect((await entry.fetch(new Request(address))).status).toBe(400)
    expect((await entry.fetch(new Request(address + '?session=unavailable-chat'))).status).toBe(404)
    expect(status).not.toHaveBeenCalled()
    const result = await entry.fetch(new Request(address + '?session=owner-chat'))
    expect(await result.json()).toEqual({ online: true, folder: 'Project Notes' })
    status.mockRejectedValueOnce(new MacFilesClientError('offline', 'relay unavailable'))
    expect(await (await entry.fetch(new Request(address + '?session=owner-chat'))).json())
      .toEqual({ online: false, folder: null })
  })

  it('drops a status result after the chat loses eligibility', async () => {
    const deferred = Promise.withResolvers<{ granted: boolean; readOnly: true; folder: string }>()
    const client = { status: () => deferred.promise }
    let eligible = true
    const entry = macFilesChatStatusRoute(() => eligible ? client : undefined)
    const response = entry.fetch(new Request(`http://127.0.0.1${entry.path}?session=owner-chat`))
    eligible = false
    deferred.resolve({ granted: true, readOnly: true, folder: 'Former scope' })
    expect((await response).status).toBe(404)
  })

  it('relays one pending scoped operation and its result', async () => {
    const relay = new MacFilesRelay({ offlineWaitMs: 100, longPollMs: 1_000 })
    const routes = macFilesRoutes(relay)
    const client = new MacFilesRelayClient(relay, SCOPE_A)
    const search = client.search('launch', AbortSignal.timeout(2_000))
    const nextResponse = await route('/api/mac-files/next', routes).fetch(post('/api/mac-files/next', {}))
    const next = await nextResponse.json() as {
      relayId: string
      request: { id: string; scope: string; operation: string; payload: Record<string, unknown> }
    }
    expect(next.relayId).toBe(relay.id)
    expect(next.request).toMatchObject({
      scope: SCOPE_A,
      operation: 'search',
      payload: { query: 'launch' },
    })

    const result = await route('/api/mac-files/result', routes).fetch(post('/api/mac-files/result', {
      id: next.request.id,
      ok: true,
      value: {
        folder: '/Users/test/FakeVault',
        query: 'launch',
        matches: [{ path: 'Projects/Northstar.md', line: 3, text: 'fake launch' }],
        filesScanned: 1,
        truncated: false,
      },
    }))
    expect(result.status).toBe(200)
    await expect(search).resolves.toMatchObject({
      folder: '/Users/test/FakeVault',
      matches: [{ path: 'Projects/Northstar.md' }],
    })
  })

  it('reports offline when no Desktop poller has appeared', async () => {
    const relay = new MacFilesRelay({ offlineWaitMs: 20 })
    await expect(relay.request(SCOPE_A, 'status', {}, AbortSignal.timeout(1_000), 1_000)).rejects.toMatchObject({
      code: 'offline',
    })
  })

  it('accepts a bounded read result larger than the poll body', async () => {
    const relay = new MacFilesRelay({ offlineWaitMs: 1_000, longPollMs: 1_000 })
    const routes = macFilesRoutes(relay)
    const pending = relay.request(SCOPE_A, 'read', { path: 'Welcome.md' }, AbortSignal.timeout(2_000), 2_000)
    const nextResponse = await route('/api/mac-files/next', routes).fetch(post('/api/mac-files/next', {}))
    const next = await nextResponse.json() as { request: { id: string } }
    const value = {
      folder: '/Users/test/FakeVault',
      path: 'Welcome.md',
      offset: 1,
      lines: [{ number: 1, text: 'x'.repeat(70_000) }],
      totalLines: 1,
      truncated: false,
    }
    const result = await route('/api/mac-files/result', routes).fetch(post('/api/mac-files/result', {
      id: next.request.id,
      ok: true,
      value,
    }))
    expect(result.status).toBe(200)
    await expect(pending).resolves.toMatchObject({ path: 'Welcome.md', totalLines: 1 })
  })

  it('rejects pending work when the Desktop reports its channel closed', async () => {
    const relay = new MacFilesRelay({ offlineWaitMs: 1_000 })
    const pending = relay.request(SCOPE_A, 'read', { path: 'Welcome.md' }, AbortSignal.timeout(2_000), 2_000)
    const response = await route('/api/mac-files/closed', macFilesRoutes(relay)).fetch(post('/api/mac-files/closed', {}))
    expect(response.status).toBe(200)
    await expect(pending).rejects.toMatchObject({ code: 'offline' })
  })

  it('queues a scoped revoke when a folder request is cancelled', async () => {
    const relay = new MacFilesRelay({ offlineWaitMs: 1_000, longPollMs: 1_000 })
    const client = new MacFilesRelayClient(relay, SCOPE_A)
    await expect(client.grant(AbortSignal.timeout(10), 'test')).rejects.toMatchObject({ code: 'cancelled' })
    const next = await relay.takeNext(AbortSignal.timeout(1_000))
    expect(next?.request).toMatchObject({ scope: SCOPE_A, operation: 'revoke' })
  })

  it('is admitted only on the owner /api channel, never the shared-Bot channel', async () => {
    const ctx = new Context()
    const auth = Object.create(BrowserAuth.prototype) as BrowserAuth
    Object.defineProperty(auth, 'isAuthenticated', { value: () => false })
    let connection: HostConnectionService | undefined
    const fiber = ctx.plugin((pluginCtx) => {
      connection = new HostConnectionService(pluginCtx, [], auth)
    })
    await fiber.await()
    const service = connection as HostConnectionService
    for (const item of macFilesRoutes(new MacFilesRelay())) service.fetch.register(item)
    expect(service.admit({ headers: { host: '127.0.0.1' } })).toEqual({ rejection: 401 })
    expect(macFilesRoutes(new MacFilesRelay()).every(item => item.path.startsWith('/api/mac-files/'))).toBe(true)
    expect(SHARED_BOTS_PATH).toBe('/shared-bots')
    await fiber.dispose()
  })

  it('distinguishes offline, no grant, and an active grant', () => {
    expect(macFilesStatusMessage({ granted: false, readOnly: true }, false)).toContain('Mac is offline')
    expect(macFilesStatusMessage({ granted: false, readOnly: true }, true)).toContain('No Mac folder is granted')
    expect(macFilesStatusMessage({ granted: true, readOnly: true, folder: '/Users/test/Notes' }, true))
      .toContain('/Users/test/Notes')
  })

  it('grants the tool only to operator presets, never a shared Bot', () => {
    expect(macFilesPresetAllowed('standard')).toBe(true)
    expect(macFilesPresetAllowed('cordis')).toBe(true)
    expect(macFilesPresetAllowed('ptc')).toBe(true)
    expect(macFilesPresetAllowed('shared-bot')).toBe(false)
    expect(macFilesPresetAllowed(undefined)).toBe(false)
  })

  it('rejects a result that does not own the active operation', async () => {
    const relay = new MacFilesRelay({ offlineWaitMs: 1_000, longPollMs: 1_000 })
    const routes = macFilesRoutes(relay)
    const pending = relay.request(SCOPE_A, 'status', {}, AbortSignal.timeout(2_000), 2_000)
    const nextResponse = await route('/api/mac-files/next', routes).fetch(post('/api/mac-files/next', {}))
    const next = await nextResponse.json() as { request: { id: string } }
    const wrong = await route('/api/mac-files/result', routes).fetch(post('/api/mac-files/result', {
      id: 'wrong',
      ok: true,
      value: { granted: false, readOnly: true },
    }))
    expect(wrong.status).toBe(409)
    const accepted = await route('/api/mac-files/result', routes).fetch(post('/api/mac-files/result', {
      id: next.request.id,
      ok: true,
      value: { granted: false, readOnly: true },
    }))
    expect(accepted.status).toBe(200)
    await expect(pending).resolves.toEqual({ granted: false, readOnly: true })
  })
})
