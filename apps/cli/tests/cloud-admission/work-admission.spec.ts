import { Context } from '@yharness/cordis'
import AgentRegistry from '@yharness/agent'
import { expect, it, onTestFinished, vi } from 'vitest'
import { CloudWorkAdmission } from '../../src/cloud-admission/work-admission.ts'

async function harness(startupHeld = false) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(AgentRegistry)
  const setDeliveryHeld = vi.fn(async (_held: boolean) => {})
  const hasHostWork = vi.fn(() => false)
  ctx.provide('schedule', { setDeliveryHeld })
  ctx.provide('terminals', { hasHostWork })
  return { ctx, setDeliveryHeld, hasHostWork, admission: new CloudWorkAdmission(ctx, startupHeld) }
}

it('holds due reminders and new Agent work until the exact attempt releases', async () => {
  const { ctx, setDeliveryHeld, admission } = await harness()
  const first = await admission.tryHold(new AbortController().signal)
  expect(first).toBeTypeOf('function')
  expect(setDeliveryHeld.mock.calls).toEqual([[true]])
  expect(() => ctx.agents.beginHostWork()).toThrow('Host update is in progress')
  expect(await admission.tryHold(new AbortController().signal)).toBeUndefined()
  await first?.()
  const second = await admission.tryHold(new AbortController().signal)
  try {
    await first?.()
    expect(second).toBeTypeOf('function')
    expect(() => ctx.agents.beginHostWork()).toThrow('Host update is in progress')
    expect(setDeliveryHeld.mock.calls).toEqual([[true], [false], [true]])
  } finally { await second?.() }
  expect(setDeliveryHeld.mock.calls).toEqual([[true], [false], [true], [false]])
})

it('resumes scheduling when a running job or open terminal prevents the hold', async () => {
  const { ctx, setDeliveryHeld, hasHostWork, admission } = await harness()
  const job = ctx.agents.beginHostWork()
  try {
    expect(await admission.tryHold(new AbortController().signal)).toBeUndefined()
    expect(setDeliveryHeld.mock.calls).toEqual([[true], [false]])
  } finally { job[Symbol.dispose]() }
  hasHostWork.mockReturnValueOnce(true)
  expect(await admission.tryHold(new AbortController().signal)).toBeUndefined()
  expect(setDeliveryHeld.mock.calls).toEqual([[true], [false], [true], [false]])
  ctx.agents.beginHostWork()[Symbol.dispose]()
})

it('abandons the hold and re-arms reminders when the owner disconnects during drain', async () => {
  const { ctx, setDeliveryHeld, admission } = await harness()
  const drain = Promise.withResolvers<undefined>()
  setDeliveryHeld.mockImplementationOnce(async () => drain.promise)
  const owner = new AbortController()
  const pending = admission.tryHold(owner.signal)
  try {
    expect(await admission.tryHold(new AbortController().signal)).toBeUndefined()
    const reason = new Error('owner disconnected')
    owner.abort(reason)
    await expect(pending).rejects.toBe(reason)
    expect(setDeliveryHeld.mock.calls).toEqual([[true], [false]])
    ctx.agents.beginHostWork()[Symbol.dispose]()
  } finally { drain.resolve(undefined) }
})

it('closes work before a managed Host starts and retains the exact broker hold until open', async () => {
  const { ctx, setDeliveryHeld, admission } = await harness(true)
  expect(() => ctx.agents.beginHostWork()).toThrow('Host update is in progress')
  const release = await admission.tryHold(new AbortController().signal)
  expect(release).toBeTypeOf('function')
  await admission.openStartup()
  expect(setDeliveryHeld.mock.calls).toEqual([[true]])
  expect(() => ctx.agents.beginHostWork()).toThrow('Host update is in progress')
  await release?.()
  expect(setDeliveryHeld.mock.calls).toEqual([[true], [false]])
  ctx.agents.beginHostWork()[Symbol.dispose]()
})

it('re-arms reminders once when the broker opens a managed Host without a reservation', async () => {
  const { ctx, setDeliveryHeld, admission } = await harness(true)
  expect(() => ctx.agents.withoutInitiator(() => undefined)).toThrow('Host update is in progress')
  await admission.openStartup()
  await admission.openStartup()
  expect(setDeliveryHeld.mock.calls).toEqual([[false]])
  ctx.agents.beginHostWork()[Symbol.dispose]()
})
