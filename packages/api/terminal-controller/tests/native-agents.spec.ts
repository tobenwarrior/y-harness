/** Packaged Claude and Codex entry-point discovery remains optional and fail-closed. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolvePackagedNativeAgent, type NativeAgentPackageRuntime } from '../src/native-agents.ts'

const signal = (): AbortSignal => new AbortController().signal

afterEach(() => { vi.restoreAllMocks() })

function runtime(options: { readonly readPackage?: unknown; readonly missingPayload?: boolean } = {}): NativeAgentPackageRuntime {
  const resolvePackage = vi.fn<NativeAgentPackageRuntime['resolvePackage']>((specifier: string) => {
    if (specifier === '@anthropic-ai/claude-agent-sdk') return '/release/claude/sdk.mjs'
    if (specifier.endsWith('/package.json')) return `/release/${specifier.replaceAll('/', '_')}`
    throw Object.assign(new Error(`Missing package ${specifier}`), { code: 'MODULE_NOT_FOUND' })
  })
  const resolveFrom = vi.fn<NativeAgentPackageRuntime['resolveFrom']>((_parent: string, specifier: string) => `/release/${specifier.replaceAll('/', '_')}`)
  return {
    resolvePackage, resolveFrom,
    readPackage: vi.fn(async () => options.readPackage ?? { bin: { codex: 'bin/codex.js' } }),
    realpath: vi.fn(async (path: string) => {
      if (options.missingPayload === true) throw Object.assign(new Error('missing payload'), { code: 'ENOENT' })
      return path
    }),
  }
}

describe('resolvePackagedNativeAgent', () => {
  it('resolves the installed Claude platform binary', async () => {
    const result = await resolvePackagedNativeAgent('claude', signal(), runtime())
    expect(result).toMatchObject({ name: 'Claude Code', args: [] })
    expect(result?.path).toContain('/claude')
  })

  it('resolves Codex through the installed Node wrapper and platform payload', async () => {
    const result = await resolvePackagedNativeAgent('codex', signal(), runtime())
    expect(result).toMatchObject({ path: process.execPath, name: 'Codex' })
    expect(result?.args[0]).toContain('/bin/codex.js')
  })

  it('returns no fallback when the package tree has no matching platform payload', async () => {
    const missing = runtime()
    vi.mocked(missing.resolvePackage).mockImplementation((specifier: string) => {
      if (specifier === '@openai/codex/package.json') return '/release/codex/package.json'
      throw Object.assign(new Error(`Missing package ${specifier}`), { code: 'MODULE_NOT_FOUND' })
    })
    vi.mocked(missing.resolveFrom).mockImplementation((parent, specifier) => {
      throw Object.assign(new Error(`Missing package ${parent}:${specifier}`), { code: 'MODULE_NOT_FOUND' })
    })
    await expect(resolvePackagedNativeAgent('codex', signal(), missing)).resolves.toBeUndefined()
  })

  it('fails closed when an installed payload is incomplete', async () => {
    await expect(resolvePackagedNativeAgent('claude', signal(), runtime({ missingPayload: true })))
      .rejects.toThrow('Packaged Claude Code executable is missing')
  })

  it('rejects a malformed Codex manifest', async () => {
    await expect(resolvePackagedNativeAgent('codex', signal(), runtime({ readPackage: {} })))
      .rejects.toThrow('does not declare its CLI entry point')
  })
})
