import { performance } from 'node:perf_hooks'

/** How often the loader is sampled while Cloud startup is still in progress. */
const SAMPLE_INTERVAL_MS = 1_000
/** Maximum number of package labels retained for one sample. */
const MAX_ACTIVE_LABELS = 64
/** Maximum number of slow entries included in the returned summary. */
const MAX_SUMMARY_ENTRIES = 8
/** Loader names are reduced to package labels before they can reach the summary. */
const SAFE_PACKAGE_LABEL = /^@yharness\/[a-z0-9][a-z0-9-]{0,63}$/u

interface ActiveEntry {
  startedAt: number
}

interface LoaderEntryObservation {
  readonly options: { readonly name: string }
  readonly _initTask?: unknown
  readonly fiber?: { readonly inertia?: unknown } | undefined
}

/** Handle for a best-effort Cloud loader timing trace. */
export interface CloudStartupLoaderTrace {
  /** Stop sampling and return the one deterministic, path-free summary. */
  finish(): string
  /** Stop sampling without producing output. */
  dispose(): void
}

/**
 * Start a bounded sampler for pending Cordis Loader work.
 *
 * The caller decides whether Cloud startup tracing is enabled and owns writing
 * {@link CloudStartupLoaderTrace.finish}'s returned line to stdout or stderr.
 * This helper only reads the Loader's existing entries; it does not subscribe
 * to lifecycle events or retain task promises.
 *
 * @param loader - Loader whose entry imports and fiber transitions are sampled.
 * @returns a handle that can finish with a safe summary or dispose silently.
 */
export function startCloudStartupLoaderTrace(loader: { entries(): Iterable<LoaderEntryObservation> }): CloudStartupLoaderTrace {
  const startedAt = performance.now()
  const active = new Map<string, ActiveEntry>()
  const longest = new Map<string, number>()
  let timer: ReturnType<typeof setInterval> | undefined
  let stopped = false
  let summary: string | undefined

  const remember = (label: string, duration: number): void => {
    if (!longest.has(label) && longest.size >= MAX_ACTIVE_LABELS) return
    longest.set(label, Math.max(longest.get(label) ?? 0, Math.max(0, duration)))
  }

  const collect = (): void => {
    if (stopped) return
    const now = performance.now()
    const pending = new Set<string>()
    for (const entry of loader.entries()) {
      if (entry._initTask === undefined && entry.fiber?.inertia === undefined) continue
      const label = entry.options.name
      if (!SAFE_PACKAGE_LABEL.test(label) || pending.has(label)) continue
      if (!active.has(label) && active.size >= MAX_ACTIVE_LABELS) continue
      pending.add(label)
      const observation = active.get(label)
      if (observation === undefined) active.set(label, { startedAt: now })
      else remember(label, now - observation.startedAt)
    }
    for (const [label, observation] of active) {
      if (pending.has(label)) continue
      remember(label, now - observation.startedAt)
      active.delete(label)
    }
  }

  const sample = (): void => {
    try { collect() } catch (error: unknown) {
      // The Loader can be disposed while a sample is due.
      void error
    }
  }

  const stop = (): void => {
    if (stopped) return
    stopped = true
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }

  const finish = (): string => {
    if (summary !== undefined) return summary
    sample()
    const elapsed = Math.max(0, Math.round(performance.now() - startedAt))
    const entries = [...longest.entries()]
      .sort(([firstLabel, firstDuration], [secondLabel, secondDuration]) =>
        secondDuration - firstDuration || firstLabel.localeCompare(secondLabel))
      .slice(0, MAX_SUMMARY_ENTRIES)
      .map(([label, duration]) => `${label}=${String(Math.round(duration))}ms`)
    summary = `yharness cloud loader trace total=${String(elapsed)}ms top=${entries.join(',') || 'none'}`
    stop()
    return summary
  }

  sample()
  timer = setInterval(sample, SAMPLE_INTERVAL_MS)
  timer.unref()
  return { finish, dispose: stop }
}
