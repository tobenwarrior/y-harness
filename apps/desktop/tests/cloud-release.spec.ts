import { describe, expect, it, vi } from 'vitest'
import {
  activateAutoCloudRelease, activateCloudRelease, inspectAutoCloudRelease, inspectCloudRelease, type CloudReleaseRun,
} from '../src/cloud-release.ts'

const SHA = 'a'.repeat(64)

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

  it('rejects an unsafe target before invoking transport', async () => {
    const fixture = transport('{"state":"empty"}')
    await expect(inspectCloudRelease('cloud;fixture', undefined, fixture.run)).rejects.toThrow('Invalid Cloud SSH target')
    expect(fixture.run).not.toHaveBeenCalled()
  })
})

describe('Cloud automatic release helper protocol', () => {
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
