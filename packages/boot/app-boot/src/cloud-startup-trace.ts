/** Opt-in Cloud Web startup CPU sampling with bounded, path-free output. */

import { performance } from 'node:perf_hooks'
import { isAbsolute, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const TRACE_ENVIRONMENT = 'YH_CLOUD_STARTUP_TRACE'
const SAMPLE_INTERVAL_MICROSECONDS = 10_000
const MAX_TOP_PACKAGES = 8
const INSTALL_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const SAFE_PACKAGE_SEGMENT = '[a-z0-9][a-z0-9._-]{0,63}'
const FIRST_PARTY_PACKAGE = new RegExp(
  `^(packages/${SAFE_PACKAGE_SEGMENT}/${SAFE_PACKAGE_SEGMENT}|apps/${SAFE_PACKAGE_SEGMENT}|vendor/${SAFE_PACKAGE_SEGMENT})(?:/|$)`, 'u',
)

/** Coarse launcher phases retained in the emitted startup summary. */
export type CloudStartupTracePhase = 'proxy' | 'compose' | 'boot' | 'ready'

interface CpuProfileCallFrame {
  url?: string | undefined
  functionName?: string | undefined
}

interface CpuProfileNode {
  id: number
  callFrame?: CpuProfileCallFrame | undefined
  hitCount?: number | undefined
}

/** The subset of the inspector CPU profile consumed before all raw data is dropped. */
export interface CloudStartupCpuProfile {
  /** Profile nodes retained only while package totals are calculated. */
  nodes: readonly CpuProfileNode[]
  /** Top-node ids for each CPU sample. */
  samples?: readonly number[] | undefined
  /** Sample durations in microseconds. */
  timeDeltas?: readonly number[] | undefined
}

/** A safe package aggregate with no source path or function identity. */
export interface CloudStartupPackageSummary {
  /** Canonical package-root label. */
  name: string
  /** Aggregate sampled CPU duration. */
  milliseconds: number
}

/** Bounded summary derived from a raw profile while it remains in memory. */
export interface CloudStartupCpuSummary {
  /** Largest package aggregates, limited to eight entries. */
  packages: readonly CloudStartupPackageSummary[]
}

/** Minimal in-process inspector session used by the trace and deterministic tests. */
export interface CloudStartupProfilerSession {
  /** Attach this session to the current Node isolate. */
  connect(): void
  /** Detach this session from the current Node isolate. */
  disconnect(): void
  /** Send one profiler command. */
  post(
    method: 'Profiler.enable' | 'Profiler.disable' | 'Profiler.start' | 'Profiler.stop' | 'Profiler.setSamplingInterval',
    params?: { interval: number },
  ): Promise<{ profile: CloudStartupCpuProfile } | undefined>
}

/** Internal construction seams kept injectable so diagnostic failure paths are testable. */
export interface CloudStartupTraceOptions {
  /** Test-only session factory; production dynamically imports the in-process inspector. */
  sessionFactory?: () => Promise<CloudStartupProfilerSession>
  /** Test-only output sink; production writes one safe line to local stdout. */
  write?: (text: string) => void
  /** Test-only platform override. */
  platform?: NodeJS.Platform
  /** Test-only environment override. */
  environment?: NodeJS.ProcessEnv
}

/**
 * Enable tracing only for an opted-in Linux Web profile.
 * @param profile - launcher profile name.
 * @param platform - platform of the running Host.
 * @param environment - Host launch environment containing the opt-in.
 * @returns whether this Host should collect a startup trace.
 */
export function cloudStartupTraceEnabled(
  profile: string,
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return profile === 'web' && platform === 'linux' && environment[TRACE_ENVIRONMENT] === '1'
}

/**
 * Convert one inspector URL into a stable package-root label.
 *
 * The returned value is deliberately a fixed path category. It never includes the
 * machine-specific prefix, query, function name, or source line from the profile.
 * @param url - File URL, native path, or runtime source URL in the inspector call frame.
 * @returns a package name or a fixed category for an unattributed frame.
 */
export function canonicalStartupPackageName(url: string | undefined): string {
  if (url === undefined) return 'external'
  if (url.startsWith('node:') || url.startsWith('internal/')) return 'node-internal'

  let path = url
  if (url.startsWith('file://')) {
    try {
      path = fileURLToPath(url)
    } catch {
      return 'external'
    }
  }
  path = path.replaceAll('\\', '/')

  let relativePath: string
  try {
    relativePath = relative(INSTALL_ROOT, path).replaceAll('\\', '/')
  } catch {
    return 'external'
  }
  if (isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith('../')) return 'external'

  const firstParty = relativePath.match(FIRST_PARTY_PACKAGE)
  if (firstParty?.[1] !== undefined) return firstParty[1]

  const nodeModules = path.match(/(?:^|\/)node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)(?:\/|$)/u)
  if (nodeModules?.[1] !== undefined && /^[A-Za-z0-9@._/-]{1,128}$/u.test(nodeModules[1])) {
    return `node_modules/${nodeModules[1]}`
  }
  return 'external'
}

function sampleCategory(frame: CpuProfileCallFrame | undefined): string {
  if (frame?.functionName === '(idle)') return 'idle'
  if (frame?.functionName === '(garbage collector)') return 'garbage-collection'
  return canonicalStartupPackageName(frame?.url)
}

/**
 * Discard raw call frames and retain at most the eight largest package totals.
 * @param profile - sampled calls and their durations from the inspector.
 * @returns package timing totals without raw call frames.
 */
export function summarizeCloudStartupCpuProfile(profile: CloudStartupCpuProfile): CloudStartupCpuSummary {
  const nodes = new Map<number, CpuProfileNode>()
  for (const node of profile.nodes) {
    if (Number.isSafeInteger(node.id)) nodes.set(node.id, node)
  }

  const totals = new Map<string, number>()
  const samples = profile.samples
  if (samples !== undefined) {
    for (const [index, id] of samples.entries()) {
      const node = nodes.get(id)
      const name = sampleCategory(node?.callFrame)
      const duration = profile.timeDeltas?.[index] ?? 0
      totals.set(name, (totals.get(name) ?? 0) + Math.max(0, duration) / 1_000)
    }
  } else {
    for (const node of nodes.values()) {
      const name = sampleCategory(node.callFrame)
      totals.set(name, (totals.get(name) ?? 0) + Math.max(0, node.hitCount ?? 0))
    }
  }

  const packages = [...totals.entries()]
    .map(([name, milliseconds]) => ({ name, milliseconds: Math.round(milliseconds) }))
    .sort((left, right) => right.milliseconds - left.milliseconds || left.name.localeCompare(right.name))
    .slice(0, MAX_TOP_PACKAGES)
  return { packages }
}

/** A launcher-owned CPU trace handle that never propagates diagnostic failures. */
export interface CloudStartupTrace {
  /** Begin sampling when the strict Cloud Web/Linux/environment selector matches. */
  start(): Promise<void>
  /** Close the current launcher phase without observing plugin internals. */
  mark(phase: CloudStartupTracePhase): void
  /** Stop, summarize, disconnect, and emit the bounded local summary. */
  finish(): Promise<void>
}

/**
 * Create an opt-in startup trace. Ordinary profiles do not import the inspector
 * implementation or perform any additional work beyond this selector check.
 * @param profile - selected launcher profile.
 * @param options - injectable platform, environment, inspector, and output for tests.
 * @returns a failure-contained startup trace handle.
 */
export function createCloudStartupTrace(
  profile: string,
  options: CloudStartupTraceOptions = {},
): CloudStartupTrace {
  const enabled = cloudStartupTraceEnabled(
    profile,
    options.platform,
    options.environment,
  )
  const write = options.write ?? ((text: string) => { process.stdout.write(text) })
  const phaseDurations = new Map<CloudStartupTracePhase, number>()
  const startedAt = performance.now()
  let phaseStartedAt = startedAt
  let currentPhase: CloudStartupTracePhase | undefined
  let session: CloudStartupProfilerSession | undefined
  let sampling = false
  let started = false
  let finished = false

  const stopInspector = async (): Promise<CloudStartupCpuProfile | undefined> => {
    if (session === undefined) return undefined
    let profile: CloudStartupCpuProfile | undefined
    try {
      if (started) {
        const result = await session.post('Profiler.stop')
        if (result !== undefined) profile = result.profile
      }
    } catch {
      // Diagnostics are strictly best effort; startup and shutdown own the error.
    } finally {
      if (sampling) {
        try { await session.post('Profiler.disable') } catch { /* best effort */ }
      }
      try { session.disconnect() } catch { /* best effort */ }
      session = undefined
      sampling = false
      started = false
    }
    return profile
  }

  return {
    async start(): Promise<void> {
      if (!enabled || session !== undefined || finished) return
      try {
        session = options.sessionFactory === undefined
          ? await createDefaultSession()
          : await options.sessionFactory()
        session.connect()
        await session.post('Profiler.enable')
        sampling = true
        await session.post('Profiler.setSamplingInterval', { interval: SAMPLE_INTERVAL_MICROSECONDS })
        await session.post('Profiler.start')
        started = true
      } catch {
        await stopInspector()
      }
    },
    mark(phase: CloudStartupTracePhase): void {
      if (!enabled || finished) return
      const now = performance.now()
      if (currentPhase !== undefined) {
        phaseDurations.set(currentPhase, Math.max(0, now - phaseStartedAt))
      }
      currentPhase = phase
      phaseStartedAt = now
    },
    async finish(): Promise<void> {
      if (!enabled || finished) return
      finished = true
      const now = performance.now()
      if (currentPhase !== undefined) {
        phaseDurations.set(currentPhase, Math.max(0, now - phaseStartedAt))
      }
      try {
        let profile: CloudStartupCpuProfile | undefined
        try { profile = await stopInspector() } catch { /* best effort */ }
        let summary: CloudStartupCpuSummary = { packages: [] }
        try {
          if (profile !== undefined) summary = summarizeCloudStartupCpuProfile(profile)
        } catch { /* best effort */ }
        const phases = [...phaseDurations.entries()]
          .map(([name, milliseconds]) => `${name}=${String(Math.round(milliseconds))}ms`)
          .join(',') || 'none'
        const packages = summary.packages
          .map(({ name, milliseconds }) => `${name}=${String(milliseconds)}ms`)
          .join(',') || 'none'
        write(`yharness: cloud startup trace total=${String(Math.round(Math.max(0, now - startedAt)))}ms phases=${phases} top=${packages}\n`)
      } catch {
        // A closed or redirected stdout must never change profile behavior.
      }
    },
  }
}

async function createDefaultSession(): Promise<CloudStartupProfilerSession> {
  const inspector = await import('node:inspector/promises')
  const session = new inspector.Session()
  return {
    connect: () => { session.connect() },
    disconnect: () => { session.disconnect() },
    post: (method, params) => {
      if (method === 'Profiler.stop') {
        return session.post(method).then(result => ({ profile: result.profile }))
      }
      if (method === 'Profiler.setSamplingInterval') return session.post(method, params).then(() => undefined)
      return session.post(method).then(() => undefined)
    },
  }
}
