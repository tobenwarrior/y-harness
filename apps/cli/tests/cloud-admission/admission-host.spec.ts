import { Duplex, PassThrough } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { CloudAdmissionHost } from '../../src/cloud-admission/admission-host.ts'

const identity = { release: 'release-old', process: { uid: 501, pid: '42', invocation: '1'.repeat(32) } }
const offer = { base: identity.release, release: 'release-new', sha256: 'b'.repeat(64) }
const lease = 'hold-token-000001'
const requestId = 'request-id-00001'
const registered = { version: 1, state: 'registered' }

function frame(message: object): Buffer {
  const payload = Buffer.from(JSON.stringify(message))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(payload.length)
  return Buffer.concat([header, payload])
}

function exchange(host: CloudAdmissionHost) {
  const inbound = new PassThrough()
  const outbound = new PassThrough()
  const socket = Duplex.from({ readable: inbound, writable: outbound })
  onTestFinished(() => { socket.destroy() })
  const abort = new AbortController()
  const done = host.run(socket, abort.signal)
  void done.catch(() => {})
  const replies: unknown[] = []
  outbound.on('data', (chunk: Buffer) => {
    replies.push(JSON.parse(chunk.toString('utf8', 4)))
  })
  return {
    abort, done, replies,
    command: (data: object) => inbound.write(frame(data)),
    input: inbound,
  }
}

it('carries the exact existing hold across broker reconnect and releases it once', async () => {
  const release = vi.fn(async () => {})
  const tryHold = vi.fn(async () => release)
  const host = new CloudAdmissionHost(identity, tryHold)
  const first = exchange(host)
  await expect.poll(() => first.replies[0]).toEqual({ version: 1, kind: 'host', action: 'register', ...identity })
  const registration = frame({ version: 1, state: 'open' })
  first.input.write(registration.subarray(0, 2))
  first.input.write(registration.subarray(2))
  first.command(registered)
  first.command({ version: 1, kind: 'broker-command', action: 'quiesce', requestId, offer, lease,
    expiresAt: Math.floor(Date.now() / 1_000) + 20 })
  await expect.poll(() => first.replies[2]).toEqual({ version: 1, kind: 'host-reply', action: 'quiesced',
    requestId, lease, process: identity.process })
  first.abort.abort()
  await first.done
  expect(release).not.toHaveBeenCalled()

  const second = exchange(host)
  second.command({ version: 1, state: 'hold', lease, offer })
  second.command(registered)
  second.command({ version: 1, kind: 'broker-command', action: 'open', requestId, offer, lease,
    activeRelease: identity.release })
  await expect.poll(() => second.replies[2]).toEqual({ version: 1, kind: 'host-reply', action: 'opened',
    requestId, lease, process: identity.process })
  expect(release).toHaveBeenCalledOnce()
  expect(tryHold).toHaveBeenCalledOnce()
  second.abort.abort()
  await second.done
})

it('rejects an open for the wrong offer and keeps work held until authoritative registration', async () => {
  const release = vi.fn(async () => {})
  const host = new CloudAdmissionHost(identity, async () => release)
  const first = exchange(host)
  first.command({ version: 1, state: 'open' })
  first.command(registered)
  first.command({ version: 1, kind: 'broker-command', action: 'quiesce', requestId, offer, lease,
    expiresAt: Math.floor(Date.now() / 1_000) + 20 })
  await expect.poll(() => first.replies).toHaveLength(3)
  first.command({ version: 1, kind: 'broker-command', action: 'open', requestId, lease,
    offer: { ...offer, sha256: 'd'.repeat(64) }, activeRelease: identity.release })
  await expect(first.done).rejects.toThrow('Cloud admission release does not match')
  expect(release).not.toHaveBeenCalled()

  const second = exchange(host)
  second.command({ version: 1, state: 'open' })
  second.command(registered)
  await expect.poll(() => release.mock.calls.length).toBe(1)
  second.abort.abort()
  await second.done
})

it('rejects an oversized frame before attempting to hold any work', async () => {
  const tryHold = vi.fn(async () => undefined)
  const connection = exchange(new CloudAdmissionHost(identity, tryHold))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(4097)
  connection.input.write(header)
  await expect(connection.done).rejects.toThrow('Invalid Cloud admission frame size')
  expect(tryHold).not.toHaveBeenCalled()
})

it('acknowledges a candidate only after the exact startup hold is acquired', async () => {
  const candidate = { ...identity, release: offer.release }
  const draining = Promise.withResolvers<() => Promise<void>>()
  const release = vi.fn(async () => {})
  const tryHold = vi.fn(async () => draining.promise)
  const connection = exchange(new CloudAdmissionHost(candidate, tryHold))
  connection.command({ version: 1, state: 'hold', lease, offer })
  await expect.poll(() => tryHold.mock.calls.length).toBe(1)
  expect(connection.replies).toHaveLength(1)
  draining.resolve(release)
  await expect.poll(() => connection.replies[1]).toEqual({
    version: 1, kind: 'host-ready', state: 'hold', lease, process: candidate.process,
  })
  connection.command(registered)
  connection.command({ version: 1, kind: 'broker-command', action: 'open', requestId, offer, lease,
    activeRelease: candidate.release })
  await expect.poll(() => connection.replies[2]).toMatchObject({ action: 'opened' })
  expect(release).toHaveBeenCalledOnce()
  connection.abort.abort()
  await connection.done
})

it('reports work in progress or an expired reservation without taking a hold', async () => {
  const tryHold = vi.fn(async () => undefined)
  const connection = exchange(new CloudAdmissionHost(identity, tryHold))
  connection.command({ version: 1, state: 'open' })
  connection.command(registered)
  await expect.poll(() => connection.replies[1]).toEqual({
    version: 1, kind: 'host-ready', state: 'open', process: identity.process,
  })
  connection.command({ version: 1, kind: 'broker-command', action: 'quiesce', requestId, offer, lease, expiresAt: 0 })
  await expect.poll(() => connection.replies[2]).toMatchObject({ action: 'busy' })
  expect(tryHold).not.toHaveBeenCalled()
  connection.command({ version: 1, kind: 'broker-command', action: 'quiesce', requestId, offer, lease,
    expiresAt: Math.floor(Date.now() / 1_000) + 20 })
  await expect.poll(() => connection.replies[3]).toMatchObject({ action: 'busy' })
  expect(tryHold).toHaveBeenCalledOnce()
  connection.abort.abort()
  await connection.done
})

it('unwinds an expired hold even if a long drain returns after the deadline', async () => {
  const start = Date.now()
  const now = vi.spyOn(Date, 'now').mockReturnValue(start)
  onTestFinished(() => { now.mockRestore() })
  const draining = Promise.withResolvers<() => Promise<void>>()
  const release = vi.fn(async () => {})
  const tryHold = vi.fn(async () => draining.promise)
  const connection = exchange(new CloudAdmissionHost(identity, tryHold))
  const expiresAt = Math.floor(start / 1_000) + 20
  connection.command({ version: 1, state: 'open' })
  connection.command(registered)
  connection.command({ version: 1, kind: 'broker-command', action: 'quiesce', requestId, offer, lease, expiresAt })
  await expect.poll(() => tryHold.mock.calls.length).toBe(1)
  now.mockReturnValue(expiresAt * 1_000)
  draining.resolve(release)
  await expect.poll(() => connection.replies[2]).toMatchObject({ action: 'busy' })
  expect(release).toHaveBeenCalledOnce()
  connection.abort.abort()
  await connection.done
})
