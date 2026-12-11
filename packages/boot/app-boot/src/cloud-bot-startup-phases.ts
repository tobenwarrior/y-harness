/** Prevent unrelated in-memory log messages from reaching the Cloud startup trace. */

const BOT_PHASES = new Set([
  'initialized',
  'agent-setup',
  'canceled-delivery-recovery',
  'event-routine-admission-recovery',
  'event-routine-recovery',
  'event-routine-result-recovery',
  'memory-replay',
  'group-reconciliation',
])

/**
 * Select the newest exact timing message for each known Bot startup phase.
 * @param records - the profile's in-memory Cordis log records.
 * @returns bounded, path-free messages for the local startup trace.
 */
export function cloudBotStartupPhases(
  records: readonly { readonly type: string; readonly args: readonly unknown[] }[],
): readonly string[] {
  const phases = new Map<string, string>()
  for (const { type, args } of records) {
    const [message] = args
    if (type !== 'info' || args.length !== 1 || typeof message !== 'string') continue
    const match = /^bots: cloud startup phase ([a-z-]{1,40}) [0-9]{1,8}ms$/u.exec(message)
    const phase = match?.[1]
    if (phase !== undefined && match?.[0] === message && BOT_PHASES.has(phase)) phases.set(phase, message)
  }
  return [...phases.values()]
}
