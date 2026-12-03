import { describe, expect, it, vi } from 'vitest'
import { MacCloudComputer, type MacCloudComputerOptions } from '../src/mac-cloud-computer.ts'

const scope = 'a'.repeat(32)
const otherScope = 'b'.repeat(32)
const sessionId = 'chat-session'

function fixture() {
  let now = 1_000
  const permissions = vi.fn(() => ({ screenRecording: true, accessibility: true }))
  const capture = vi.fn(async () => ({ jpeg: '/9j/fixture', width: 1_000, height: 800 }))
  const input = vi.fn()
  const confirm = vi.fn<MacCloudComputerOptions['confirm']>(async () => true)
  const computer = new MacCloudComputer({ permissions, capture, input, confirm, now: () => now })
  return {
    computer,
    permissions,
    capture,
    input,
    confirm,
    advance: (milliseconds: number) => { now += milliseconds },
  }
}

describe('Mac Cloud Computer', () => {
  it('reports permissions and prompts only for an explicit request_control', async () => {
    const { computer, confirm } = fixture()
    const signal = new AbortController().signal

    await expect(computer.handle(scope, { kind: 'status' }, signal)).resolves.toEqual({
      status: { granted: false, screenRecording: true, accessibility: true },
    })
    expect(confirm).not.toHaveBeenCalled()

    const result = await computer.handle(scope, {
      kind: 'request_control', sessionId, purpose: 'Open the settings panel',
    }, signal)
    expect(result.status).toMatchObject({ granted: true, screenRecording: true, accessibility: true, expiresAt: 601_000 })
    expect(confirm).toHaveBeenCalledExactlyOnceWith(scope, sessionId, 'Open the settings panel', expect.any(AbortSignal))
  })

  it('validates scope and request fields before calling the owner or native ports', async () => {
    const { computer, confirm, input } = fixture()
    const signal = new AbortController().signal
    await expect(computer.handle('../../etc', { kind: 'status' }, signal)).rejects.toThrow('scope')
    await expect(computer.handle(scope, { kind: 'request_control', sessionId: '../other' }, signal)).rejects.toThrow('session')
    await expect(computer.handle(scope, { kind: 'request_control', sessionId, purpose: 'x'.repeat(513) }, signal)).rejects.toThrow('purpose')
    await expect(computer.handle(scope, { kind: 'run_shell', command: 'touch /tmp/owned' }, signal)).rejects.toThrow()
    expect(confirm).not.toHaveBeenCalled()
    expect(input).not.toHaveBeenCalled()
  })

  it('keeps a grant scoped to one private chat and refuses a cross-chat release or observe', async () => {
    const { computer, capture } = fixture()
    await computer.handle(scope, { kind: 'request_control', sessionId }, new AbortController().signal)

    await expect(computer.handle(otherScope, { kind: 'observe' }, new AbortController().signal)).rejects.toThrow('first')
    await expect(computer.handle(otherScope, { kind: 'click', x: 1, y: 1, button: 1 }, new AbortController().signal))
      .rejects.toThrow('first')
    await expect(computer.handle(otherScope, { kind: 'release' }, new AbortController().signal)).resolves.toMatchObject({
      status: { granted: false },
    })
    expect(capture).not.toHaveBeenCalled()
    await expect(computer.handle(scope, { kind: 'status' }, new AbortController().signal)).resolves.toMatchObject({
      status: { granted: true },
    })
  })

  it('requires a recent observation before bounded input', async () => {
    const { computer, input, advance } = fixture()
    const signal = new AbortController().signal
    await computer.handle(scope, { kind: 'request_control', sessionId }, signal)
    await expect(computer.handle(scope, { kind: 'click', x: 1, y: 1, button: 1 }, signal)).rejects.toThrow('Observe')
    await computer.handle(scope, { kind: 'observe' }, signal)
    await computer.handle(scope, { kind: 'click', x: 1, y: 1, button: 1 }, signal)
    expect(input).toHaveBeenCalledExactlyOnceWith({ kind: 'click', x: 1, y: 1, button: 1 }, { width: 1_000, height: 800 })
    advance(30_000)
    await expect(computer.handle(scope, { kind: 'click', x: 1, y: 1, button: 1 }, signal)).rejects.toThrow('Observe')
    expect(input).toHaveBeenCalledTimes(1)
  })

  it('does not release a screenshot after revoke or request cancellation', async () => {
    const first = fixture()
    await first.computer.handle(scope, { kind: 'request_control', sessionId }, new AbortController().signal)
    let releaseCapture!: (frame: { jpeg: string; width: number; height: number }) => void
    first.capture.mockReturnValueOnce(new Promise((resolve) => { releaseCapture = resolve }))
    const observing = first.computer.handle(scope, { kind: 'observe' }, new AbortController().signal)
    await Promise.resolve()
    first.computer.revoke()
    releaseCapture({ jpeg: '/9j/stale', width: 1_000, height: 800 })
    await expect(observing).rejects.toThrow('ended')

    const second = fixture()
    await second.computer.handle(scope, { kind: 'request_control', sessionId }, new AbortController().signal)
    let releaseSecond!: (frame: { jpeg: string; width: number; height: number }) => void
    second.capture.mockReturnValueOnce(new Promise((resolve) => { releaseSecond = resolve }))
    const controller = new AbortController()
    const canceled = second.computer.handle(scope, { kind: 'observe' }, controller.signal)
    await Promise.resolve()
    controller.abort()
    releaseSecond({ jpeg: '/9j/canceled', width: 1_000, height: 800 })
    await expect(canceled).rejects.toThrow()
  })

  it('expires the grant at ten minutes, checks permissions, and notifies subscribers', async () => {
    vi.useFakeTimers()
    try {
      const { computer, permissions } = fixture()
      const updates: boolean[] = []
      const stop = computer.subscribe((status) => { updates.push(status.granted) })
      await computer.handle(scope, { kind: 'request_control', sessionId }, new AbortController().signal)
      expect(updates).toEqual([true])
      await vi.advanceTimersByTimeAsync(9 * 60_000)
      await expect(computer.handle(scope, { kind: 'status' }, new AbortController().signal)).resolves.toMatchObject({
        status: { granted: true },
      })
      await vi.advanceTimersByTimeAsync(60_000)
      await expect(computer.handle(scope, { kind: 'status' }, new AbortController().signal)).resolves.toMatchObject({
        status: { granted: false },
      })
      expect(updates).toEqual([true, false])

      await computer.handle(scope, { kind: 'request_control', sessionId }, new AbortController().signal)
      permissions.mockReturnValue({ screenRecording: false, accessibility: true })
      await expect(computer.handle(scope, { kind: 'status' }, new AbortController().signal)).resolves.toMatchObject({
        status: { granted: false, screenRecording: false },
      })
      expect(updates).toEqual([true, false, true, false])
      stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports the current status when an owner listener revokes during publication', async () => {
    const { computer } = fixture()
    computer.subscribe((status) => { if (status.granted) computer.revoke() })
    await expect(computer.handle(scope, { kind: 'request_control', sessionId }, new AbortController().signal)).resolves.toMatchObject({
      status: { granted: false },
    })
  })

  it('aborts a pending approval when the lifecycle revokes it', async () => {
    const { computer, confirm } = fixture()
    let allow!: (value: boolean) => void
    confirm.mockReturnValueOnce(new Promise((resolve) => { allow = resolve }))
    const requesting = computer.handle(scope, { kind: 'request_control', sessionId }, new AbortController().signal)
    await Promise.resolve()
    const approvalSignal = confirm.mock.calls[0]?.[3]
    computer.revoke(scope)
    expect(approvalSignal?.aborted).toBe(true)
    allow(true)
    await expect(requesting).resolves.toMatchObject({ status: { granted: false } })
  })
})
