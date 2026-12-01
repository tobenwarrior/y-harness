import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  activateAutoCloudRelease, activateCloudRelease, inspectAutoCloudRelease, inspectCloudRelease, inspectCloudReleaseStage,
  type CloudReleaseRun,
} from '../src/cloud-release.ts'

const SHA = 'a'.repeat(64)
const execFile = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ execFile }))

function transport(output: string): { run: CloudReleaseRun; calls: string[] } {
  const calls: string[] = []
  const run: CloudReleaseRun = vi.fn(async (_target, request, _signal, _timeout) => {
    calls.push(request)
    return output
  })
  return { run, calls }
}

describe('Cloud release helper protocol', () => {
  it('accepts a single ready response with a bounded release id and digest', async () => {
    const fixture = transport(JSON.stringify({ state: 'ready', release: 'code-map-fix-1', sha256: SHA }) + '\n')
    await expect(inspectCloudRelease('cloud-fixture', undefined, fixture.run)).resolves.toEqual({
      state: 'ready', release: 'code-map-fix-1', sha256: SHA,
    })
    expect(fixture.calls).toEqual(['{"action":"inspect"}'])
  })

  it('accepts an empty response', async () => {
    const fixture = transport('{"state":"empty"}\n')
    await expect(inspectCloudRelease('cloud-fixture', undefined, fixture.run)).resolves.toEqual({ state: 'empty' })
  })

  it('rejects helper output containing more than one JSON line', async () => {
    const fixture = transport('{"state":"empty"}\n{"state":"empty"}\n')
    await expect(inspectCloudRelease('cloud-fixture', undefined, fixture.run)).rejects.toThrow('invalid response')
  })

  it('rechecks the exact approved release in the activation result', async () => {
    const fixture = transport(JSON.stringify({ state: 'active', release: 'code-map-fix-1', sha256: SHA }))
    await expect(activateCloudRelease('cloud-fixture', 'code-map-fix-1', SHA, undefined, fixture.run)).resolves.toEqual({
      state: 'active', release: 'code-map-fix-1', sha256: SHA,
    })
    expect(fixture.calls).toEqual([`{"action":"activate","release":"code-map-fix-1","sha256":"${SHA}"}`])
  })

  it('rejects a changed activation result', async () => {
    const fixture = transport(JSON.stringify({ state: 'active', release: 'other', sha256: SHA }))
    await expect(activateCloudRelease('cloud-fixture', 'code-map-fix-1', SHA, undefined, fixture.run))
      .rejects.toThrow('changed the approved target')
  })

  it.each([activateCloudRelease, activateAutoCloudRelease])('leaves the server time to sign in and roll back', async (activate) => {
    const execute = vi.fn<CloudReleaseRun>(async () => JSON.stringify({ state: 'active', release: 'release-test', sha256: SHA }))
    await activate('cloud-fixture', 'release-test', SHA, undefined, execute)
    const waitMs = execute.mock.calls[0]?.[3] ?? 0
    expect(waitMs).toBeGreaterThan(470_000)
  })

  it('keeps the activation connection alive while Cloud is restarting', async () => {
    execFile.mockImplementationOnce((_file: string, _args: string[], _options: object, done: (error: null, output: string) => void) => {
      queueMicrotask(() => done(null, JSON.stringify({ state: 'active', release: 'release-test', sha256: SHA })))
      return { stdin: new PassThrough() }
    })
    await activateAutoCloudRelease('cloud-fixture', 'release-test', SHA)
    expect(execFile.mock.lastCall?.[1]).toEqual(expect.arrayContaining([
      'ServerAliveInterval=15', 'ServerAliveCountMax=2',
    ]))
  })

  it('rejects an unsafe target before invoking transport', async () => {
    const fixture = transport('{"state":"empty"}')
    await expect(inspectCloudRelease('cloud;fixture', undefined, fixture.run)).rejects.toThrow('Invalid Cloud SSH target')
    expect(fixture.run).not.toHaveBeenCalled()
  })
})

describe('Cloud automatic release helper protocol', () => {
  it('accepts the optional GitHub quota wait state', async () => {
    const retryAt = 1_800_000_123
    const fixture = transport(JSON.stringify({ state: 'waiting', reason: 'github-rate-limit', retryAt }))
    await expect(inspectCloudReleaseStage('cloud-fixture', undefined, fixture.run)).resolves.toEqual({
      state: 'waiting', reason: 'github-rate-limit', retryAt,
    })
    expect(fixture.calls).toEqual(['{"action":"inspect-stage"}'])
  })

  it('accepts an empty optional stage response for older or idle watchers', async () => {
    const fixture = transport('{"state":"empty"}')
    await expect(inspectCloudReleaseStage('cloud-fixture', undefined, fixture.run)).resolves.toEqual({ state: 'empty' })
  })

  it('accepts a staging rejection for a deployment-owned package', async () => {
    const rejection = { state: 'rejected', reason: 'deployment-owned-package' }
    const fixture = transport(JSON.stringify(rejection))
    await expect(inspectCloudReleaseStage('cloud-fixture', undefined, fixture.run)).resolves.toEqual(rejection)
  })

  it.each([
    { state: 'rejected', reason: 'other' },
    { state: 'rejected', reason: 'deployment-owned-package', path: '/etc/example' },
    { state: 'waiting', reason: 'github-rate-limit', retryAt: 0 },
    { state: 'waiting', reason: 'other', retryAt: 1_800_000_123 },
    { state: 'waiting', reason: 'github-rate-limit', retryAt: 1.5 },
    { state: 'waiting', reason: 'github-rate-limit', retryAt: '1' },
  ])('rejects an invalid optional stage response %#', async (response) => {
    const fixture = transport(JSON.stringify(response))
    await expect(inspectCloudReleaseStage('cloud-fixture', undefined, fixture.run)).rejects.toThrow('invalid response')
  })

  it('uses the exact automatic inspection and activation actions', async () => {
    const inspect = transport(JSON.stringify({ state: 'ready', release: 'release-auto', sha256: SHA }))
    await expect(inspectAutoCloudRelease('cloud-fixture', undefined, inspect.run))
      .resolves.toEqual({ state: 'ready', release: 'release-auto', sha256: SHA })
    expect(inspect.calls).toEqual(['{"action":"inspect-auto"}'])

    const activate = transport(JSON.stringify({ state: 'active', release: 'release-auto', sha256: SHA }))
    await expect(activateAutoCloudRelease('cloud-fixture', 'release-auto', SHA, undefined, activate.run))
      .resolves.toEqual({ state: 'active', release: 'release-auto', sha256: SHA })
    expect(activate.calls).toEqual([
      `{"action":"activate-auto","release":"release-auto","sha256":"${SHA}"}`,
    ])
  })

  it('rejects a changed automatic activation result', async () => {
    const fixture = transport(JSON.stringify({ state: 'active', release: 'other', sha256: SHA }))
    await expect(activateAutoCloudRelease('cloud-fixture', 'release-auto', SHA, undefined, fixture.run))
      .rejects.toThrow('changed the approved target')
  })
})
