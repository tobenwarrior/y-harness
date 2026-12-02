/** Process-lifetime Cloud work admission installed by the Web profile launcher. */

import type { AppReady } from '@yharness/cmdline'
import type { Context } from '@yharness/cordis'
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
