/** Reconnect a Linux Cloud Host to the locally installed deployment broker. */

import { lstat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import type { CloudAdmissionHost } from './admission-host.ts'

const SOCKET_DIRECTORY = '/run'
const HOST_SOCKET = '/run/yharness-cloud-admission-host.sock'
const REGISTRATION_TIMEOUT_MS = 5_000
const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 10_000

async function verifyEndpoint(): Promise<void> {
  const [directory, socket] = await Promise.all([lstat(SOCKET_DIRECTORY), lstat(HOST_SOCKET)])
  if (!directory.isDirectory() || directory.uid !== 0 || (directory.mode & 0o022) !== 0
    || !socket.isSocket() || socket.uid !== 0 || (socket.mode & 0o007) !== 0) {
    throw new Error('Cloud admission socket is not owned by the trusted broker')
  }
}

/**
 * Follow the root-owned broker socket across restarts, rechecking ownership before each connection.
 * @param host Process-lifetime broker registration and current workload hold.
 * @param signal Host shutdown cancels both registration and reconnect delays.
 * @param disconnected Receives the first connection failure in each disconnected interval.
 * @param registered Called once per connection after the registration hold is reconciled.
 * @returns When Host shutdown stops the connection loop.
 */
export async function followCloudAdmissionBroker(
  host: CloudAdmissionHost,
  signal: AbortSignal,
  disconnected: (error: unknown) => void,
  registered?: () => void,
): Promise<void> {
  let retry = FIRST_RETRY_MS
  let reported = false
  while (!signal.aborted) {
    try {
      await verifyEndpoint()
      signal.throwIfAborted()
      const handshake = new AbortController()
      const deadline = setTimeout(() => { handshake.abort() }, REGISTRATION_TIMEOUT_MS)
      deadline.unref()
      try {
        const connection = createConnection(HOST_SOCKET)
        await host.run(connection, AbortSignal.any([signal, handshake.signal]), () => {
          clearTimeout(deadline)
          reported = false
          retry = FIRST_RETRY_MS
          registered?.()
        })
      } finally {
        clearTimeout(deadline)
      }
      if (handshake.signal.aborted) throw new Error('Cloud admission registration timed out')
      if (!signal.aborted) throw new Error('Cloud admission broker disconnected')
    } catch (error: unknown) {
      if (!signal.aborted && !reported) {
        reported = true
        disconnected(error)
      }
    }
    if (signal.aborted) return
    try {
      await wait(retry, undefined, { signal })
    } catch (error: unknown) {
      if (!signal.aborted) throw error
      return
    }
    retry = Math.min(retry * 2, MAX_RETRY_MS)
  }
}
