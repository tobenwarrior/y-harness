/** Process-lifetime Cloud work admission installed by the Web profile launcher. */

import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AppReady } from '@yharness/cmdline'
import type { Context } from '@yharness/cordis'
import type { LaunchEnvironmentSnapshot } from '@yharness/launch-environment'
import { followCloudAdmissionBroker } from './admission-connection.ts'
import { CloudAdmissionHost, type CloudAdmissionIdentity } from './admission-host.ts'
import { CloudWorkAdmission } from './work-admission.ts'

declare module '@yharness/cordis' {
  interface Context {
    /** Initial registration with the owner broker, or false if the process stops first. */
    cloudAdmissionReady?: Promise<boolean>
  }
}

/**
 * Close work at process startup and register after the application has settled.
 * @param ctx The launcher's root context owning the connection and local hold.
 * @param ready The launcher's successful startup signal.
 * @param identity The verified release and systemd process identity.
 */
export function mountManagedAdmission(ctx: Context, ready: AppReady, identity: CloudAdmissionIdentity): void {
  ctx.effect(() => {
    const admission = new CloudWorkAdmission(ctx, true)
    const host = new CloudAdmissionHost(identity, signal => admission.tryHold(signal), () => admission.openStartup())
    const stopping = new AbortController()
    const registration = Promise.withResolvers<boolean>()
    ctx.provide('cloudAdmissionReady', registration.promise)
    let connection: Promise<void> | undefined
    const disposeReady = ready.onReady(() => {
      connection = followCloudAdmissionBroker(host, stopping.signal, (error) => {
        ctx.logger.warn('Cloud update admission connection interrupted: %s', String(error))
      }, () => registration.resolve(true))
    })
    return async () => {
      disposeReady()
      registration.resolve(false)
      stopping.abort()
      await connection
    }
  }, 'cloud-admission: process delivery hold')
}

/**
 * Install the startup work hold for the verified systemd Web release before loading its plugin tree.
 * @param ctx The root launch context that owns the process lifetime.
 * @param ready Commits only after the tree is available for broker commands.
 * @param environment The immutable inherited systemd launch metadata.
 */
export function prepareManagedCloudAdmission(ctx: Context, ready: AppReady, environment: LaunchEnvironmentSnapshot): void {
  const invocation = environment.getFrom('INVOCATION_ID', ['process'])?.value
  const root = fileURLToPath(new URL('../../..', import.meta.url))
  const release = basename(root)
  const uid = process.getuid?.()
  if (uid === undefined || uid === 0 || invocation === undefined || !/^[a-f0-9]{32}$/u.test(invocation)
    || dirname(root) !== '/opt/yharness-cloud' || !/^release-[a-z0-9][a-z0-9-]{0,95}$/u.test(release)) {
    throw new Error('Cloud update admission requires the installed systemd release identity')
  }
  mountManagedAdmission(ctx, ready, { release, process: { uid, pid: String(process.pid), invocation } })
}
