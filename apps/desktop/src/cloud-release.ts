/** Owner-approved Cloud release inspection and activation over the saved SSH target. */

import { execFile } from 'node:child_process'
import type { ExecFileOptions } from 'node:child_process'
import { isCloudTarget } from './cloud-connection.ts'

const SSH = '/usr/bin/ssh'
const SUDO = '/usr/bin/sudo'
const HELPER = '/usr/local/sbin/yharness-release'
const COMMAND_TIMEOUT_MS = 15_000
// The server reserves separate readiness time for the candidate and its rollback.
const ACTIVATION_TIMEOUT_MS = 9 * 60_000
const MAX_OUTPUT = 16 * 1024
const RELEASE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u
const SHA256 = /^[a-f0-9]{64}$/u

/** A release available for activation, or the absence of a staged release. */
export type CloudReleaseInspection =
  | { readonly state: 'ready'; readonly release: string; readonly sha256: string }
  | { readonly state: 'empty' }

/** The status of a Cloud watcher that has no staged candidate available. */
export type CloudReleaseStageInspection =
  | { readonly state: 'empty' }
  | { readonly state: 'waiting'; readonly reason: 'github-rate-limit'; readonly retryAt: number }
  | { readonly state: 'rejected'; readonly reason: 'deployment-owned-package' }

/** The helper's response after a successful activation. */
export interface CloudReleaseActivation {
  readonly state: 'active'
  readonly release: string
  readonly sha256: string
}

/** Internal transport seam used by tests without invoking OpenSSH. */
export type CloudReleaseRun = (
  target: string, request: string, signal: AbortSignal, timeoutMs: number,
) => Promise<string>

function validRelease(value: unknown): value is string {
  return typeof value === 'string' && RELEASE.test(value)
}

function validSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256.test(value)
}

function parseResponse(output: string): Record<string, unknown> {
  const [line, extra] = output.trim().split(/\r?\n/u)
  if (line === undefined || extra !== undefined) throw new Error('Cloud release helper returned an invalid response')
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch (_invalid) { throw new Error('Cloud release helper returned an invalid response') }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Cloud release helper returned an invalid response')
  }
  return parsed as Record<string, unknown>
}

function parseInspection(parsed: Record<string, unknown>): CloudReleaseInspection {
  if (parsed.state === 'empty' && Object.keys(parsed).length === 1) return { state: 'empty' }
  if (parsed.state === 'ready' && Object.keys(parsed).length === 3
    && validRelease(parsed.release) && validSha256(parsed.sha256)) {
    return { state: 'ready', release: parsed.release, sha256: parsed.sha256 }
  }
  throw new Error('Cloud release helper returned an invalid response')
}

function parseStageInspection(parsed: Record<string, unknown>): CloudReleaseStageInspection {
  if (parsed.state === 'empty' && Object.keys(parsed).length === 1) return { state: 'empty' }
  if (parsed.state === 'rejected' && Object.keys(parsed).length === 2 && parsed.reason === 'deployment-owned-package') {
    return { state: 'rejected', reason: 'deployment-owned-package' }
  }
  if (parsed.state === 'waiting' && Object.keys(parsed).length === 3
    && parsed.reason === 'github-rate-limit'
    && typeof parsed.retryAt === 'number' && Number.isSafeInteger(parsed.retryAt) && parsed.retryAt > 0) {
    return { state: 'waiting', reason: 'github-rate-limit', retryAt: parsed.retryAt }
  }
  throw new Error('Cloud release helper returned an invalid response')
}

function parseActivation(parsed: Record<string, unknown>): CloudReleaseActivation {
  if (parsed.state === 'active' && Object.keys(parsed).length === 3
    && validRelease(parsed.release) && validSha256(parsed.sha256)) {
    return { state: 'active', release: parsed.release, sha256: parsed.sha256 }
  }
  throw new Error('Cloud release helper returned an invalid response')
}

function sshRun(target: string, request: string, signal: AbortSignal, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = execFile(SSH, [
        '-a', '-x', '-T',
        '-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes',
        '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
        '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
        '-o', 'PermitLocalCommand=no', '-o', 'RequestTTY=no',
        '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
        '-o', 'StrictHostKeyChecking=yes', '--', target, SUDO, '-n', '--', HELPER, 'desktop-client',
      ], {
        signal,
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT,
        encoding: 'utf8',
      } as ExecFileOptions & { encoding: 'utf8' }, (error, stdout) => {
        if (error !== null) reject(new Error('Cloud release operation failed'))
        else resolve(stdout)
      })
    } catch {
      reject(new Error('Cloud release operation failed'))
      return
    }
    child.stdin?.once('error', () => { reject(new Error('Cloud release operation failed')) })
    child.stdin?.end(request + '\n', 'utf8')
  })
}

async function run(
  target: string, request: Record<string, unknown>, signal: AbortSignal,
  timeoutMs: number, execute: CloudReleaseRun,
): Promise<Record<string, unknown>> {
  if (!isCloudTarget(target)) throw new Error('Invalid Cloud SSH target')
  signal.throwIfAborted()
  const output = await execute(target, JSON.stringify(request), signal, timeoutMs)
  return parseResponse(output)
}

/**
 * Inspect the staged Cloud release for one validated SSH destination.
 * @param target - saved SSH alias or user/host destination.
 * @param signal - cancellation for the bounded owner operation.
 * @param execute - optional transport seam for tests.
 * @returns the staged release metadata, or `empty`.
 */
export async function inspectCloudRelease(
  target: string, signal: AbortSignal = new AbortController().signal, execute: CloudReleaseRun = sshRun,
): Promise<CloudReleaseInspection> {
  const parsed = await run(target, { action: 'inspect' }, signal, COMMAND_TIMEOUT_MS, execute)
  return parseInspection(parsed)
}

/**
 * Activate one exact staged Cloud release after an owner has approved it.
 * @param target - saved SSH alias or user/host destination.
 * @param release - exact release identifier returned by inspection.
 * @param sha256 - exact artifact digest returned by inspection.
 * @param signal - cancellation for the bounded health-checked activation.
 * @param execute - optional transport seam for tests.
 * @returns the active release metadata.
 */
export async function activateCloudRelease(
  target: string, release: string, sha256: string,
  signal: AbortSignal = new AbortController().signal, execute: CloudReleaseRun = sshRun,
): Promise<CloudReleaseActivation> {
  if (!isCloudTarget(target) || !validRelease(release) || !validSha256(sha256)) {
    throw new Error('Invalid Cloud release target')
  }
  const parsed = await run(target, { action: 'activate', release, sha256 }, signal, ACTIVATION_TIMEOUT_MS, execute)
  const active = parseActivation(parsed)
  if (active.release !== release || active.sha256 !== sha256) {
    throw new Error('Cloud release activation changed the approved target')
  }
  return active
}

/**
 * Inspect only a candidate that the Cloud watcher marked trusted for automatic
 * deployment. An older helper rejects the unknown action; callers treat that as
 * no automatic candidate and leave the manual path intact.
 * @param target - saved Cloud SSH destination.
 * @param signal - caller cancellation.
 * @param execute - transport seam.
 * @returns the same ready/empty shape as the manual inspection.
 */
export async function inspectAutoCloudRelease(
  target: string, signal: AbortSignal = new AbortController().signal, execute: CloudReleaseRun = sshRun,
): Promise<CloudReleaseInspection> {
  const parsed = await run(target, { action: 'inspect-auto' }, signal, COMMAND_TIMEOUT_MS, execute)
  return parseInspection(parsed)
}

/**
 * Inspect the Cloud staging pipeline for an optional wait reason. Older helpers
 * reject this action; automatic deployment treats that rejection as an absent
 * status and continues with the existing trusted-candidate action.
 * @param target - saved Cloud SSH destination.
 * @param signal - caller cancellation.
 * @param execute - transport seam.
 * @returns an empty stage, a bounded GitHub quota wait, or a deployment-owned package conflict.
 */
export async function inspectCloudReleaseStage(
  target: string, signal: AbortSignal = new AbortController().signal, execute: CloudReleaseRun = sshRun,
): Promise<CloudReleaseStageInspection> {
  const parsed = await run(target, { action: 'inspect-stage' }, signal, COMMAND_TIMEOUT_MS, execute)
  return parseStageInspection(parsed)
}

/**
 * Activate only the exact candidate the trusted helper returned for automatic
 * deployment. The helper rechecks its own trust receipt; an old helper rejects
 * the unknown action and the caller leaves the pending release for manual review.
 * @param target - saved Cloud SSH destination.
 * @param release - exact inspected release id.
 * @param sha256 - exact inspected artifact digest.
 * @param signal - caller cancellation.
 * @param execute - transport seam.
 * @returns the exact active identity.
 */
export async function activateAutoCloudRelease(
  target: string, release: string, sha256: string,
  signal: AbortSignal = new AbortController().signal, execute: CloudReleaseRun = sshRun,
): Promise<CloudReleaseActivation> {
  if (!validRelease(release) || !validSha256(sha256)) throw new Error('Invalid Cloud release identity')
  const parsed = await run(target, { action: 'activate-auto', release, sha256 }, signal, ACTIVATION_TIMEOUT_MS, execute)
  const active = parseActivation(parsed)
  if (active.release !== release || active.sha256 !== sha256) {
    throw new Error('Cloud release activation changed the approved target')
  }
  return active
}
