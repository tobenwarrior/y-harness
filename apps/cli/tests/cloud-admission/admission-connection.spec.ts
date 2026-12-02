import { Duplex, PassThrough } from 'node:stream'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@yharness/cordis'
import AgentRegistry from '@yharness/agent'
import { followCloudAdmissionBroker } from '../../src/cloud-admission/admission-connection.ts'
import { CloudAdmissionHost } from '../../src/cloud-admission/admission-host.ts'
import { mountManagedAdmission } from '../../src/cloud-admission/managed-admission.ts'

const { stat, connect } = vi.hoisted(() => ({ stat: vi.fn(), connect: vi.fn() }))
vi.mock('node:fs/promises', () => ({ lstat: stat }))
vi.mock('node:net', () => ({ createConnection: connect }))

const endpoint = '/run/yharness-cloud-admission-host.sock'
const identity = { release: 'release-old', process: { uid: 501, pid: '42', invocation: '1'.repeat(32) } }
const directory = { uid: 0, mode: 0o755, isDirectory: () => true }
const verifiedSocket = { uid: 0, mode: 0o660, isSocket: () => true }

afterEach(() => {
  vi.clearAllMocks()
  vi.useRealTimers()
})

function connection() {
  const input = new PassThrough()
  const output = new PassThrough()
  const socket = Duplex.from({ readable: input, writable: output })
  output.resume()
  return { socket, input }
}

function brokerFrame(state: 'open' | 'registered'): Buffer {
  const body = Buffer.from(JSON.stringify({ version: 1, state }))
  const frame = Buffer.alloc(4 + body.length)
  frame.writeUInt32BE(body.length)
  body.copy(frame, 4)
  return frame
}

it('refuses to dial a socket that is not in a root-controlled directory', async () => {
  stat.mockResolvedValueOnce({ ...directory, mode: 0o775 }).mockResolvedValueOnce(verifiedSocket)
  const abort = new AbortController()
  const disconnected = vi.fn(() => { abort.abort() })
  await followCloudAdmissionBroker(new CloudAdmissionHost(identity, async () => undefined), abort.signal, disconnected)
  expect(disconnected).toHaveBeenCalledOnce()
  expect(connect).not.toHaveBeenCalled()
})

it('reconnects after a verified broker disconnects and waits for registration on each stream', async () => {
  vi.useFakeTimers()
  stat.mockImplementation(async (path: string) => path === '/run' ? directory : verifiedSocket)
  const first = connection()
  const second = connection()
  connect.mockReturnValueOnce(first.socket).mockReturnValueOnce(second.socket)
  const abort = new AbortController()
  const disconnected = vi.fn()
  const registered = vi.fn()
  const done = followCloudAdmissionBroker(new CloudAdmissionHost(identity, async () => undefined), abort.signal, disconnected, registered)
  try {
    await vi.waitFor(() => expect(connect).toHaveBeenCalledWith(endpoint))
    first.input.write(brokerFrame('open'))
    await vi.advanceTimersByTimeAsync(0)
    expect(registered).not.toHaveBeenCalled()
    first.input.write(brokerFrame('registered'))
    await vi.waitFor(() => expect(registered).toHaveBeenCalledOnce())
    first.input.end()
    await vi.waitFor(() => expect(disconnected).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
    expect(registered).toHaveBeenCalledOnce()
    second.input.write(Buffer.concat([brokerFrame('open'), brokerFrame('registered')]))
    await vi.waitFor(() => expect(registered).toHaveBeenCalledTimes(2))
  } finally {
    abort.abort()
    await done
  }
})

it('disconnects when a trusted socket never completes registration', async () => {
  vi.useFakeTimers()
  stat.mockImplementation(async (path: string) => path === '/run' ? directory : verifiedSocket)
  const stalled = connection()
  connect.mockReturnValueOnce(stalled.socket)
  const abort = new AbortController()
  const disconnected = vi.fn(() => { abort.abort() })
  const registered = vi.fn()
  const done = followCloudAdmissionBroker(new CloudAdmissionHost(identity, async () => undefined), abort.signal, disconnected, registered)
  await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
  await vi.advanceTimersByTimeAsync(5_000)
  await done
  expect(disconnected).toHaveBeenCalledWith(new Error('Cloud admission registration timed out'))
  expect(stalled.socket.destroyed).toBe(true)
  expect(registered).not.toHaveBeenCalled()
})

it('closes application work before the tree settles and opens it only on broker authorization', async () => {
  stat.mockImplementation(async (path: string) => path === '/run' ? directory : verifiedSocket)
  const broker = connection()
  connect.mockReturnValueOnce(broker.socket)
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  let startupFinished: (() => void) | undefined
  const disposeReady = vi.fn()
  mountManagedAdmission(ctx, { onReady: (listener) => {
    startupFinished = listener
    return disposeReady
  } }, identity)
  const setDeliveryHeld = vi.fn(async (_held: boolean) => {})
  await ctx.plugin(AgentRegistry)
  ctx.provide('schedule', { setDeliveryHeld })
  expect(() => ctx.agents.beginHostWork()).toThrow('Host update is in progress')
  expect(connect).not.toHaveBeenCalled()

  startupFinished?.()
  await expect.poll(() => connect.mock.calls.length).toBe(1)
  expect(() => ctx.agents.beginHostWork()).toThrow('Host update is in progress')
  broker.input.write(brokerFrame('open'))
  let ready = false
  void ctx.cloudAdmissionReady?.then((registered) => { ready = registered })
  await Promise.resolve()
  expect(ready).toBe(false)
  expect(setDeliveryHeld).not.toHaveBeenCalled()
  expect(() => ctx.agents.beginHostWork()).toThrow('Host update is in progress')
  broker.input.write(brokerFrame('registered'))
  await expect.poll(() => ready).toBe(true)
  await expect.poll(() => setDeliveryHeld.mock.calls).toEqual([[false]])
  ctx.agents.beginHostWork()[Symbol.dispose]()

  await ctx.fiber.dispose()
  expect(disposeReady).toHaveBeenCalledOnce()
  expect(broker.socket.destroyed).toBe(true)
})
