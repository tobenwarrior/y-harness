/** Local workload admission for the operating system's Cloud release controller. */

import type { Context } from '@yharness/cordis'
import type {} from '@yharness/agent'
import type {} from '@yharness/schedule'
import type {} from '@yharness/terminal'

/** Reserve one Cloud deployment hold and unwind it if the local Host stays busy. */
export class CloudWorkAdmission {
  private claimed = false

  /** @param ctx The Web Host and its workload services. */
  constructor(private readonly ctx: Context) {}

  /**
   * Hold due reminders before checking Agent work, jobs, and open terminals.
   * @param signal Cancellation from the owner connection while acquiring the hold.
   * @returns The exact release operation, or undefined while the Host cannot stop safely.
   */
  async tryHold(signal: AbortSignal): Promise<(() => Promise<void>) | undefined> {
    signal.throwIfAborted()
    const agents = this.ctx.get('agents')
    if (this.claimed || agents === undefined) return undefined
    const schedule = this.ctx.get('schedule')
    this.claimed = true
    let releaseAgents: (() => void) | undefined
    let released = false
    const release = async (): Promise<void> => {
      if (released) return
      released = true
      releaseAgents?.()
      try { await schedule?.setDeliveryHeld(false) }
      finally { this.claimed = false }
    }
    const canceled = Promise.withResolvers<never>()
    const abort = (): void => { canceled.reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    let held = false
    try {
      await Promise.race([schedule?.setDeliveryHeld(true), canceled.promise])
      signal.throwIfAborted()
      releaseAgents = agents.tryHoldHostWork()
      if (releaseAgents === undefined || this.ctx.get('terminals')?.hasHostWork() === true) return undefined
      held = true
      return release
    } finally {
      signal.removeEventListener('abort', abort)
      if (!held) await release()
    }
  }
}
