import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@yharness/cordis'
import { startCloudStartupLoaderTrace } from '../src/cloud-startup-loader-trace.ts'

interface EntryFixture {
  options: { name: string }
  _initTask?: Promise<void>
  fiber?: { inertia?: Promise<void> }
}

function loader(entries: EntryFixture[]): Context['loader'] {
  return { entries: () => entries } as Context['loader']
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Cloud loader startup trace', () => {
  it('reports deterministic longest pending package intervals and filters names', () => {
    vi.useFakeTimers()
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const pending = new Promise<void>(() => {})
    const entries = [
      ...Array.from({ length: 70 }, (_, index) => ({
        options: { name: `@yharness/package-${String(index).padStart(2, '0')}` },
        _initTask: pending,
      })),
      { options: { name: '@yharness/package-0' }, fiber: { inertia: pending } },
      { options: { name: '@yharness/idle' } },
      { options: { name: '@yharness/with/path' }, _initTask: pending },
      { options: { name: '/var/lib/yharness/secret-token' }, _initTask: pending },
      { options: { name: '@other/private' }, _initTask: pending },
    ]
    const trace = startCloudStartupLoaderTrace(loader(entries))

    now = 2_500
    vi.advanceTimersByTime(2_500)
    const first = trace.finish()

    expect(first).toBe(
      'yharness cloud loader trace total=2500ms top=@yharness/package-00=2500ms,@yharness/package-01=2500ms,@yharness/package-02=2500ms,@yharness/package-03=2500ms,@yharness/package-04=2500ms,@yharness/package-05=2500ms,@yharness/package-06=2500ms,@yharness/package-07=2500ms',
    )
    expect(first).not.toContain('secret-token')
    expect(trace.finish()).toBe(first)
  })

  it('tracks both import and inertia work, closes intervals, and disposes its timer', () => {
    vi.useFakeTimers()
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const importEntry: EntryFixture = { options: { name: '@yharness/import' }, _initTask: new Promise(() => {}) }
    const inertiaEntry: EntryFixture = { options: { name: '@yharness/inertia' }, fiber: { inertia: new Promise(() => {}) } }
    const entries = [importEntry, inertiaEntry]
    const trace = startCloudStartupLoaderTrace(loader(entries))

    now = 1_250
    vi.advanceTimersByTime(1_250)
    entries.splice(0, 1)
    now = 2_000
    vi.advanceTimersByTime(750)
    expect(trace.finish()).toBe(
      'yharness cloud loader trace total=2000ms top=@yharness/import=2000ms,@yharness/inertia=2000ms',
    )

    const disposed = startCloudStartupLoaderTrace(loader([importEntry]))
    disposed.dispose()
    now = 5_000
    vi.advanceTimersByTime(3_000)
    expect(disposed.finish()).toBe('yharness cloud loader trace total=3000ms top=none')
  })
})
