/** Resolve official packaged native agent entry points without weakening provider verification. */
import { readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import type { NativeTerminalAgent, TerminalShell } from './types.ts'

/** Package resolver and file access used to discover the installed native agent payload. */
export interface NativeAgentPackageRuntime {
  /** Resolve a manifest from the runtime that ships the native agent. */
  readonly resolvePackage: (specifier: string) => string
  /** Resolve an optional platform package from its direct SDK/package manifest. */
  readonly resolveFrom: (parent: string, specifier: string) => string
  /** Read and parse one package manifest. */
  readonly readPackage: (path: string, signal: AbortSignal) => Promise<unknown>
  /** Canonicalize one installed payload path. */
  readonly realpath: (path: string) => Promise<string>
}

const claudeSdk = createRequire(new URL('../../../subagent/subagent-claude-code/package.json', import.meta.url))
const codexSdk = createRequire(new URL('../../../llm/llm-pi-ai/package.json', import.meta.url))
const packageRuntime: NativeAgentPackageRuntime = {
  resolvePackage: specifier => (specifier === '@anthropic-ai/claude-agent-sdk' ? claudeSdk : codexSdk).resolve(specifier),
  resolveFrom: (parent, specifier) => createRequire(parent).resolve(specifier),
  readPackage: async (path, signal) => {
    const source = await readFile(path, { encoding: 'utf8', signal })
    const manifest: unknown = JSON.parse(source)
    return manifest
  },
  realpath,
}

/**
 * Resolve a platform payload already installed with this release.
 *
 * The caller still passes the returned executable through the target subprocess provider before
 * spawning it. A missing optional package returns undefined so the original PATH error remains
 * visible; an installed package with a missing payload fails closed instead.
 * @param agent - native agent selected by the Host.
 * @param signal - cancellation for package discovery.
 * @param runtime - package and filesystem access, injectable for deterministic tests.
 * @returns a verified-by-caller launch profile, or undefined when this release has no payload.
 */
export async function resolvePackagedNativeAgent(
  agent: NativeTerminalAgent, signal: AbortSignal, runtime: NativeAgentPackageRuntime = packageRuntime,
): Promise<TerminalShell | undefined> {
  signal.throwIfAborted()
  if (agent === 'claude') return resolvePackagedClaude(signal, runtime)
  return resolvePackagedCodex(signal, runtime)
}

async function resolvePackagedClaude(signal: AbortSignal, runtime: NativeAgentPackageRuntime): Promise<TerminalShell | undefined> {
  const sdkEntry = resolveManifest(runtime, '@anthropic-ai/claude-agent-sdk')
  if (sdkEntry === undefined) return undefined
  const platform = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`
  const candidates = process.platform === 'linux' ? [platform, `${platform}-musl`] : [platform]
  for (const candidate of candidates) {
    const manifest = resolveManifest(runtime, `${candidate}/package.json`, specifier => runtime.resolveFrom(sdkEntry, specifier))
    if (manifest === undefined) continue
    const path = await resolvePayload(runtime, resolve(dirname(manifest), 'claude'), 'Claude Code', signal)
    return { path, name: 'Claude Code', args: [] }
  }
  return undefined
}

async function resolvePackagedCodex(signal: AbortSignal, runtime: NativeAgentPackageRuntime): Promise<TerminalShell | undefined> {
  const packageManifest = resolveManifest(runtime, '@openai/codex/package.json')
  if (packageManifest === undefined) return undefined
  const platform = resolveManifest(runtime, `@openai/codex-${process.platform}-${process.arch}/package.json`, specifier => runtime.resolveFrom(packageManifest, specifier))
  if (platform === undefined) return undefined
  const manifest = await runtime.readPackage(packageManifest, signal)
  const bin = codexBin(manifest)
  const wrapper = await resolvePayload(runtime, resolve(dirname(packageManifest), bin), 'Codex', signal)
  return { path: process.execPath, name: 'Codex', args: [wrapper] }
}

function resolveManifest(
  runtime: NativeAgentPackageRuntime, specifier: string, resolvePackage = runtime.resolvePackage,
): string | undefined {
  try {
    return resolvePackage(specifier)
  } catch (error) {
    if (isMissingModule(error)) return undefined
    throw error
  }
}

async function resolvePayload(runtime: NativeAgentPackageRuntime, path: string, name: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  try {
    const resolved = await runtime.realpath(path)
    signal.throwIfAborted()
    return resolved
  } catch (error) {
    if (isMissingFile(error)) throw new Error(`Packaged ${name} executable is missing`, { cause: error })
    throw error
  }
}

function codexBin(manifest: unknown): string {
  if (!isRecord(manifest)) throw new Error('Packaged Codex manifest is invalid')
  const bin = manifest.bin
  if (typeof bin === 'string') return bin
  if (isRecord(bin) && typeof bin.codex === 'string') return bin.codex
  throw new Error('Packaged Codex manifest does not declare its CLI entry point')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isMissingModule(error: unknown): boolean {
  return isRecord(error) && error.code === 'MODULE_NOT_FOUND'
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT'
}
