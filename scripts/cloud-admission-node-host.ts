/** Run the real CloudAdmissionHost against a fixture broker. */

import { appendFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { CloudAdmissionHost } from '../apps/cli/src/cloud-admission/admission-host.ts'

const socket = process.env.YH_CLOUD_ADMISSION_TEST_SOCKET
const eventsFile = process.env.YH_CLOUD_ADMISSION_TEST_EVENTS
const releaseName = process.env.YH_CLOUD_ADMISSION_TEST_RELEASE
const invocation = process.env.YH_CLOUD_ADMISSION_TEST_INVOCATION
const uid = Number(process.env.YH_CLOUD_ADMISSION_TEST_UID)

if (socket === undefined || eventsFile === undefined || releaseName === undefined
  || invocation === undefined || !Number.isSafeInteger(uid) || uid <= 0) {
  throw new Error('Cloud admission fixture environment is incomplete')
}

const mark = (event: string): void => {
  appendFileSync(eventsFile, `${event}\n`, { encoding: 'utf8', mode: 0o600 })
}

const identity = {
  release: releaseName,
  process: { uid, pid: String(process.pid), invocation },
}
const stop = new AbortController()
process.once('SIGINT', () => { stop.abort() })
process.once('SIGTERM', () => { stop.abort() })

const host = new CloudAdmissionHost(
  identity,
  async (signal) => {
    signal.throwIfAborted()
    mark('held')
    return async () => { mark('released') }
  },
  async () => { mark('opened') },
)

await host.run(createConnection(socket), stop.signal, () => { mark('registered') })
mark('stopped')
