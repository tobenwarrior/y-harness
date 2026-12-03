import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  canonicalStartupPackageName,
  cloudStartupTraceEnabled,
  createCloudStartupTrace,
  summarizeCloudStartupCpuProfile,
  type CloudStartupCpuProfile,
  type CloudStartupProfilerSession,
} from '../src/cloud-startup-trace.ts'

const installRoot = fileURLToPath(new URL('../../../../', import.meta.url))

function fakeSession(
  profile: CloudStartupCpuProfile,
  failMethod?: string,
): { session: CloudStartupProfilerSession; calls: string[] } {
  const calls: string[] = []
  const post = vi.fn(async (method: string): Promise<{ profile: CloudStartupCpuProfile } | undefined> => {
    calls.push(method)
    if (method === failMethod) throw new Error('diagnostic failure')
    if (method === 'Profiler.stop') return { profile }
  })
  return {
    session: {
      connect: vi.fn(),
      disconnect: vi.fn(),
      post: post as CloudStartupProfilerSession['post'],
    },
    calls,
  }
}

describe('Cloud Web startup CPU trace', () => {
  it('enables only for the Linux Web opt-in environment', () => {
    expect(cloudStartupTraceEnabled('web', 'linux', { YH_CLOUD_STARTUP_TRACE: '1' })).toBe(true)
    expect(cloudStartupTraceEnabled('web', 'darwin', { YH_CLOUD_STARTUP_TRACE: '1' })).toBe(false)
    expect(cloudStartupTraceEnabled('headless', 'linux', { YH_CLOUD_STARTUP_TRACE: '1' })).toBe(false)
    expect(cloudStartupTraceEnabled('web', 'linux', { YH_CLOUD_STARTUP_TRACE: '0' })).toBe(false)
  })

  it('discards raw paths and function identity before aggregating package roots', () => {
    const rawPath = join(installRoot, 'packages', 'boot', 'app-boot', 'private-secret-token', 'index.ts')
    const url = pathToFileURL(rawPath).href
    const summary = summarizeCloudStartupCpuProfile({
      nodes: [
        { id: 1, callFrame: { url } },
        { id: 2, callFrame: { url: 'node:internal/modules/esm/loader' } },
        { id: 3, callFrame: { url: 'file:///outside/private-secret-token.ts' } },
        { id: 4, callFrame: { functionName: '(idle)', url: '' } },
      ],
      samples: [1, 1, 2, 3, 4],
      timeDeltas: [10_000, 20_000, 30_000, 40_000, 60_000],
    })

    expect(summary.packages).toEqual([
      { name: 'idle', milliseconds: 60 },
      { name: 'external', milliseconds: 40 },
      { name: 'node-internal', milliseconds: 30 },
      { name: 'packages/boot/app-boot', milliseconds: 30 },
    ])
    expect(JSON.stringify(summary)).not.toContain('private-secret-token')
    expect(canonicalStartupPackageName(url)).toBe('packages/boot/app-boot')
  })

  it('caps package output and cleans up when stopping the inspector fails', async () => {
    const profile: CloudStartupCpuProfile = {
      nodes: Array.from({ length: 10 }, (_, index) => ({
        id: index + 1,
        callFrame: { url: pathToFileURL(join(installRoot, `packages/group/pkg-${index}/index.ts`)).href },
      })),
      samples: Array.from({ length: 10 }, (_, index) => index + 1),
      timeDeltas: Array.from({ length: 10 }, () => 10_000),
    }
    const failed = fakeSession(profile, 'Profiler.stop')
    const output = vi.fn<(text: string) => void>()
    const trace = createCloudStartupTrace('web', {
      platform: 'linux', environment: { YH_CLOUD_STARTUP_TRACE: '1' },
      sessionFactory: async () => failed.session, write: output,
    })

    await trace.start()
    trace.mark('compose')
    await expect(trace.finish()).resolves.toBeUndefined()
    await trace.finish()

    expect(failed.calls).toEqual([
      'Profiler.enable', 'Profiler.setSamplingInterval', 'Profiler.start',
      'Profiler.stop', 'Profiler.disable',
    ])
    expect(failed.session.disconnect).toHaveBeenCalledOnce()
    expect(output).toHaveBeenCalledOnce()
    expect(output.mock.calls[0]![0]).toMatch(/^yharness: cloud startup trace total=\d+ms phases=compose=\d+ms top=none\n$/u)
  })

  it('disconnects after a start failure without changing the caller outcome', async () => {
    const failed = fakeSession({ nodes: [] }, 'Profiler.start')
    const output = vi.fn<(text: string) => void>()
    const trace = createCloudStartupTrace('web', {
      platform: 'linux', environment: { YH_CLOUD_STARTUP_TRACE: '1' },
      sessionFactory: async () => failed.session, write: output,
    })

    await expect(trace.start()).resolves.toBeUndefined()
    await expect(trace.finish()).resolves.toBeUndefined()
    expect(failed.session.disconnect).toHaveBeenCalledOnce()
    expect(output).toHaveBeenCalledOnce()
  })
})
