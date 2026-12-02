/** Host-wide durable reminders and shared human/model management. */
import { createHash, randomUUID } from 'node:crypto'
import z from '@yharness/schemastery'
import { Context, Service } from '@yharness/cordis'
import { TypertRemoteService, Remote } from '@yharness/typert-protocol'
import type { Domain } from '@yharness/storage-domain'
import { delegationDepthOf } from '@yharness/subagent'
import type { SessionId } from '@yharness/session'
import type { SessionActivity } from '@yharness/workspace'
import { ScheduleRuntime } from './runtime.ts'
import { scheduleDomain, type ScheduleCreateOperation, type ScheduleTask } from './storage.ts'
import { deliveryHistoryPage } from './delivery-history.ts'
import { resolveScheduleUpdate } from './update.ts'
import {
  foldScheduleEvents, ScheduleInputError, ScheduleLogError, ScheduleId, createAfterScheduleRecord, createAtScheduleRecord,
  createEveryScheduleRecord, createDailyScheduleRecord, createWeeklyScheduleRecord, createCronScheduleRecord,
  isRecurringScheduleRecord, parseAtInput, parseDailyInput, parseWeeklyInput, parseCronInput, resolveRecurringOccurrence,
  scheduleTitle, scheduleView,
} from './domain.ts'
import type {
  DeliveryRetentionBounds, ScheduleCatalogEntry, ScheduleCreateRequest, ScheduleCreateOptions, ScheduleCreateResolution,
  ScheduleCreateReservation,
  ScheduleDeleteRequest, ScheduleDeleteResult, ScheduleDeliveryHistoryRequest, ScheduleDeliveryHistoryResult, ScheduleLifecycleRequest,
  ScheduleLifecycleView, ScheduleListRequest, SchedulePauseValue,
  ScheduleRecord,
  ScheduleId as ScheduleIdType, ScheduleResumeValue,
  ScheduleUpdateRequest, ScheduleUpdateResult, SubagentSessionError,
} from './types.ts'

export type * from './types.ts'
export { scheduleDomain } from './storage.ts'
export type { ScheduleTask } from './storage.ts'
export type { RecurringOccurrence } from './domain.ts'
export {
  SCHEDULE_CHANGE_VERSION,
  MIN_EVERY_INTERVAL_SECONDS,
  MAX_TITLE_LENGTH,
  REQUIRED_TITLE_MESSAGE,
  ScheduleId,
  ScheduleInputError,
  ScheduleLogError,
  canonicalizeCronExpression,
  createAfterScheduleRecord,
  createAtScheduleRecord,
  createEveryScheduleRecord,
  createDailyScheduleRecord,
  createWeeklyScheduleRecord,
  createCronScheduleRecord,
  decodeScheduleChange,
  decodeScheduleRecord,
  foldScheduleEvents,
  isRecurringScheduleRecord,
  normalizeWeekdays,
  parseAtInput,
  parseCronInput,
  parseWeeklyInput,
  renderReminderFraming,
  renderRecurringReminderBatchFraming,
  resolveEveryOccurrence,
  resolveDailyOccurrence,
  resolveWeeklyOccurrence,
  resolveCronOccurrence,
  resolveRecurringOccurrence,
  scheduleTitle,
  scheduleView,
  weeklyTime,
} from './domain.ts'


declare module '@yharness/cordis' {
  interface Context {
    /** Durable Host-wide reminder management. */
    schedule: ScheduleService
  }
}

/** Configuration for the Host Schedule domain. */
export interface Config {
  /**
   * Delivery-history window retained per task, in days; omission defaults to 30.
   * Pruning happens when an acknowledgment is appended, and `lastDelivery` is always retained.
   */
  deliveryHistoryDays?: number
  /**
   * Retained delivery records per task; omission defaults to 200. The older of this
   * cap and the window wins, and the newest records survive.
   */
  deliveryHistoryRecords?: number
  /** Advance active recurring reminders past occurrences missed before the Schedule service starts. Defaults to false. */
  skipMissedRecurringOnStartup?: boolean
}

/** Retained delivery-history window applied when the deployment states none. */
const DEFAULT_DELIVERY_HISTORY_DAYS = 30

/** Retained delivery-history record cap applied when the deployment states none. */
const DEFAULT_DELIVERY_HISTORY_RECORDS = 200

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  if (typeof value === 'object') {
    const objectValue = value as { readonly [key: string]: unknown }
    return `{${Object.keys(objectValue).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(objectValue[key])}`).join(',')}}`
  }
  return JSON.stringify(`[${typeof value}]`)
}

/** Reject a request that selects more than one reminder rule. */
function validateCreateSelector(request: ScheduleCreateRequest): void {
  if (Number(request.at !== undefined) + Number(request.after_seconds !== undefined)
    + Number(request.every_seconds !== undefined) + Number(request.daily !== undefined)
    + Number(request.weekly !== undefined) + Number(request.cron !== undefined) > 1) {
    throw new ScheduleInputError('invalid_selector', 'Exactly one reminder selector is required.')
  }
}

/** Reject an invalid Host retry identity. */
function validateIdempotencyKey(idempotencyKey: string): void {
  if (idempotencyKey.length === 0 || idempotencyKey.length > 256 || idempotencyKey.trim() !== idempotencyKey) {
    throw new ScheduleInputError('invalid_rule', 'idempotencyKey must be non-empty, trimmed, and at most 256 characters.')
  }
}

/** Normalize the title and fingerprint shared by Host create-operation methods. */
function createOperationInputs(
  request: ScheduleCreateRequest,
  idempotencyKey: string,
): { readonly title: string; readonly requestFingerprint: string } {
  validateCreateSelector(request)
  const title = scheduleTitle(request.title)
  validateIdempotencyKey(idempotencyKey)
  return { title, requestFingerprint: scheduleCreateFingerprint(request, title) }
}

/** Hash the normalized selector request stored with a Host retry identity. */
function scheduleCreateFingerprint(request: ScheduleCreateRequest, title: string): string {
  const canonical: Record<string, unknown> = { prompt: request.prompt.trim(), title }
  if (request.after_seconds !== undefined) canonical.after_seconds = request.after_seconds
  if (request.at !== undefined) canonical.at = new Date(parseAtInput(request.at)).toISOString()
  if (request.every_seconds !== undefined) canonical.every_seconds = request.every_seconds
  if (request.daily !== undefined) canonical.daily = parseDailyInput(request.daily)
  if (request.weekly !== undefined) {
    const weekly = parseWeeklyInput(request.weekly)
    canonical.weekly = { ...weekly, weekdays: [...weekly.weekdays] }
  }
  if (request.cron !== undefined) canonical.cron = parseCronInput(request.cron)
  return createHash('sha256').update(canonicalJson(canonical)).digest('hex')
}

function scheduleOperationKey(sessionId: SessionId, idempotencyKey: string): string {
  return createHash('sha256').update(String(sessionId)).update('\0').update(idempotencyKey).digest('hex')
}

function createOperation(
  sessionId: SessionId,
  idempotencyKey: string,
  requestFingerprint: string,
  status: ScheduleCreateOperation['status'],
  record?: ScheduleRecord,
): ScheduleCreateOperation {
  return {
    sessionId, idempotencyKey, requestFingerprint, status,
    ...(record === undefined ? {} : { record }),
  }
}

/** Add the durable lifecycle status to a management view without changing the record. */
function lifecycleView(record: ScheduleRecord, status: 'active' | 'paused'): ScheduleLifecycleView {
  return { ...scheduleView(record, Date.now()), status }
}

/** Storage writer needed by the Host-only create-operation helpers. */
interface CreateOperationWriter {
  put: (key: string, value: ScheduleCreateOperation) => Promise<unknown>
}

/** Reject a retry identity whose canonical request changed. */
function assertCreateFingerprint(
  operation: ScheduleCreateOperation | undefined,
  requestFingerprint: string,
): void {
  if (operation !== undefined && operation.requestFingerprint !== requestFingerprint) {
    throw new ScheduleInputError('invalid_rule', 'idempotencyKey was already used for a different reminder request.')
  }
}

/** Find a task for one Host create identity and reject a stored fingerprint conflict. */
function existingCreateTask(
  entries: Iterable<readonly [ScheduleIdType, ScheduleTask]>,
  sessionId: SessionId,
  idempotencyKey: string,
  requestFingerprint: string,
): readonly [ScheduleIdType, ScheduleTask] | undefined {
  const existing = [...entries].find(([, task]) => task.sessionId === sessionId && task.idempotencyKey === idempotencyKey)
  if (existing !== undefined && existing[1].requestFingerprint !== requestFingerprint) {
    throw new ScheduleInputError('invalid_rule', 'idempotencyKey was already used for a different reminder request.')
  }
  return existing
}

/** Persist one committed create-operation row after a task is found. */
async function commitCreateOperation(
  operations: CreateOperationWriter,
  operationKey: string,
  sessionId: SessionId,
  idempotencyKey: string,
  requestFingerprint: string,
  record: ScheduleRecord,
): Promise<void> {
  await operations.put(operationKey, createOperation(sessionId, idempotencyKey, requestFingerprint, 'committed', record))
}

/** Retire an existing create operation that has no committed task. */
async function resolveAbsentCreateOperation(
  operations: CreateOperationWriter,
  operationKey: string,
  operation: ScheduleCreateOperation,
  sessionId: SessionId,
  idempotencyKey: string,
): Promise<ScheduleCreateResolution> {
  if (operation.status === 'resolved_absent') return { status: 'absent' }
  await operations.put(operationKey, createOperation(sessionId, idempotencyKey, operation.requestFingerprint, 'resolved_absent'))
  return { status: 'absent' }
}

/**
 * Shared management service; reads, deletion, and timing edits never activate a Session.
 *
 * `sessionPersistence` is a load-order requirement rather than a directly called
 * service: a delivery commits only when `ctx.sessions.flush()` reports that a
 * `session/flush` listener participated, and the persistence backend providing this
 * service is the plugin that registers that listener.
 */
export class ScheduleService extends TypertRemoteService {
  static inject = ['agents', 'sessions', 'storageDomain', 'sessionController', 'sessionPersistence']

  static Config: z<Config> = z.object({
    deliveryHistoryDays: z.number().step(1).min(1).max(3650).default(DEFAULT_DELIVERY_HISTORY_DAYS),
    deliveryHistoryRecords: z.number().step(1).min(1).max(10_000).default(DEFAULT_DELIVERY_HISTORY_RECORDS),
    skipMissedRecurringOnStartup: z.boolean().default(false),
  })

  /** Resolved retention bounds shared with the runtime that appends acknowledgments. */
  private readonly retention: DeliveryRetentionBounds
  private readonly ready: Promise<Domain<typeof scheduleDomain>>
  private readonly initialized: PromiseLike<unknown>
  private chain: Promise<unknown> = Promise.resolve()
  private runtime: ScheduleRuntime | undefined
  private stopping = false

  /**
   * @param ctx - Host services owning storage, dispatch, and Session restoration.
   * @param config - Delivery retention and recurring startup policy.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'schedule')
    this.retention = {
      days: config.deliveryHistoryDays ?? DEFAULT_DELIVERY_HISTORY_DAYS,
      records: config.deliveryHistoryRecords ?? DEFAULT_DELIVERY_HISTORY_RECORDS,
    }
    this.ready = ctx.storageDomain.open(scheduleDomain).then(async (domain) => {
      for (const [key, task] of domain.table('tasks').entries()) {
        if (key !== task.record.id) {
          // The mismatch is the actionable failure; a rejecting close must not replace it.
          try {
            await domain.close()
          } catch (error: unknown) {
            ctx.logger.warn(`schedule: closing the domain after a key mismatch failed: ${String(error)}`)
          }
          throw new Error(`schedule: stored task key "${key}" differs from record id "${task.record.id}"`)
        }
      }
      return domain
    })
    this.initialized = ctx.effect(async () => {
      const domain = await this.ready
      const tasks = domain.table('tasks')
      try {
        // Approval cannot survive a Host restart. Retire reservations left by a
        // stopped native call before any retry can reconcile them.
        const operations = domain.table('create_operations')
        for (const [key, operation] of operations.entries()) {
          if (operation.status === 'reserved') await operations.put(key, { ...operation, status: 'resolved_absent' })
        }
        if (config.skipMissedRecurringOnStartup) {
          // An occurrence at the time the service starts can still run.
          const missedThrough = Date.now() - 1
          for (const [id, task] of tasks.entries()) {
            const { record } = task
            if (task.status !== 'active' || !isRecurringScheduleRecord(record) || Date.parse(record.scheduledAt) > missedThrough) continue
            const { occurrenceAt, nextScheduledAt } = resolveRecurringOccurrence(record, missedThrough)
            await tasks.put(id, {
              ...task,
              record: { ...record, scheduledAt: nextScheduledAt ?? occurrenceAt },
              status: nextScheduledAt === undefined ? 'inactive' : 'active',
            })
          }
        }
      } catch (error: unknown) {
        this.stopping = true
        await domain.close()
        throw error
      }
      let cleanup: () => Promise<void>
      try {
        cleanup = ctx.effect(() => async () => {
          this.stopping = true
          await this.runtime?.dispose()
          await this.chain // The chain contains failures after returning them to their callers.
          await domain.close()
        })
      } catch (error) {
        this.stopping = true
        await domain.close()
        throw error
      }
      this.runtime = new ScheduleRuntime(ctx,
        () => [...tasks.entries()].map(([, task]) => task),
        work => this.serialize(work),
        async (task) => {
          await tasks.put(task.record.id, task)
          this.emitChanged()
        },
        this.retention)
      this.runtime.requestDrive()
      return cleanup
    })
    ctx.on('session/created', (session) => {
      // Historical Schedule events remain readable but do not populate Host tasks.
      // A throwing `session/created` listener rolls the attach back, so an unreadable
      // legacy stream must warn here instead of blocking Session creation.
      let activeLegacy = 0
      try {
        // oxlint-disable-next-line typescript/no-deprecated -- Explicit warning for legacy Schedule history.
        activeLegacy = foldScheduleEvents(session.ownEvents()).active.length
      } catch (error: unknown) {
        /* v8 ignore next -- foldScheduleEvents normalizes every rejected stream to ScheduleLogError. */
        if (!(error instanceof ScheduleLogError)) throw error
        ctx.logger.warn(`schedule: Session "${session.id}" historical events could not be read (${error.message}); the legacy reminder is ignored.`)
        return
      }
      if (activeLegacy > 0) {
        ctx.logger.warn(`schedule: Session "${session.id}" contains legacy reminders; recreate active reminders with schedule_create.`)
      }
    }, { global: true })
    // Host tasks outlive their Session's Agent, so archive admission reads the
    // stored rows rather than a live runtime: an idle Session whose reminders
    // are still armed refuses the archive, and an archiving stop deletes those
    // rows instead of letting them deliver into a closed Session.
    ctx.effect(() => {
      const activity = ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
        const active = await this.list({ sessionId })
        const rest = await next()
        if (active.length === 0) return rest
        const own: SessionActivity = {
          kind: 'schedule',
          items: active.map(record => ({ id: record.id, label: record.title })),
        }
        return [own, ...rest]
      })
      const stop = ctx.on('workspace/session-stop', async ({ sessionId }) => {
        await this.stopSessionTasks(sessionId)
      })
      return () => {
        stop()
        activity()
      }
    }, 'schedule.archiveAdmission()')
  }

  async [Service.init](): Promise<void> {
    await this.initialized
  }

  /**
   * Hold dispatch during an installer handoff without modifying reminder records.
   * @param held - Hold dispatch when true or recompute the next delivery when false.
   * @returns When any delivery admitted before the hold has settled, or when dispatch resumes.
   */
  async setDeliveryHeld(held: boolean): Promise<void> {
    await this.initialized
    await this.runtime?.setDeliveryHeld(held)
  }

  /**
   * Create a reminder bound to the caller-selected Session without activating it.
   *
   * The request must supply a title; a missing, blank-after-trim, or over-long
   * title rejects with `invalid_prompt` instead of deriving one from the prompt.
   * A Session a delegated child owns rejects with `subagent_session`, because delivery
   * can never reach it: the child is one whose delegation depth is above zero.
   * The record is built from the clock reading inside the serialized queue, after
   * an idempotency lookup, so a retry that finds an existing task never allocates
   * a fresh task id or timing anchor. A reused key with a different canonical
   * request is rejected. Create-operation reconciliation and active listing use
   * the same FIFO, so a lost native result cannot be resolved against a stale
   * empty task set. Bot approval reserves its operation before the external
   * approval request; a reservation left by a stopped Host is retired on restart.
   * @param sessionId - Original Session receiving the reminder.
   * @param request - Validated tool selector, required title, and reminder content.
   * @param signal - Optional cancellation checked before reads and persistence, and after a committed write.
   * @param options - Optional operation-specific Host retry identity. A repeated key for this
   * Session returns the original record only when the canonical request matches.
   * @returns The durably stored schedule. Cancellation does not roll back an in-flight write.
   */
  async create(
    sessionId: SessionId,
    request: ScheduleCreateRequest,
    signal?: AbortSignal,
    options?: ScheduleCreateOptions,
  ): Promise<ScheduleRecord> {
    validateCreateSelector(request)
    const title = scheduleTitle(request.title)
    const idempotencyKey = options?.idempotencyKey
    if (idempotencyKey !== undefined) validateIdempotencyKey(idempotencyKey)
    const requestFingerprint = idempotencyKey === undefined ? undefined : scheduleCreateFingerprint(request, title)
    const initialStatus = options?.initialStatus ?? 'active'
    return this.serialize(async () => {
      const refusal = this.reminderTargetRefusal(sessionId)
      if (refusal !== undefined) throw new ScheduleInputError('subagent_session', refusal.message)
      const domain = await this.getDomain()
      signal?.throwIfAborted()
      if (idempotencyKey !== undefined) {
        const operationId = idempotencyKey
        const fingerprint = requestFingerprint
        if (fingerprint === undefined) throw new ScheduleLogError('A retry operation is missing its request fingerprint.')
        const tasks = domain.table('tasks')
        const operations = domain.table('create_operations')
        const operationKey = scheduleOperationKey(sessionId, operationId)
        const operation = operations.get(operationKey)
        if (operation !== undefined && operation.requestFingerprint !== fingerprint) {
          throw new ScheduleInputError('invalid_rule', 'idempotencyKey was already used for a different reminder request.')
        }
        if (operation?.status === 'committed') {
          const committed = operation.record
          if (committed === undefined) throw new ScheduleLogError('A committed create operation is missing its stored task record.')
          // Keep the read inside the serialized operation so cancellation after
          // an idempotent lookup remains observable even if the task was later deleted.
          const matching = [...tasks.entries()].find(([, task]) =>
            task.sessionId === sessionId && task.idempotencyKey === operationId)
          if (matching !== undefined && matching[1].requestFingerprint !== fingerprint) {
            throw new ScheduleLogError('A committed create operation conflicts with its stored task.')
          }
          signal?.throwIfAborted()
          return committed
        }
        const existing = [...tasks.entries()].find(([, task]) =>
          task.sessionId === sessionId && task.idempotencyKey === operationId)
        signal?.throwIfAborted()
        if (existing !== undefined) {
          if (existing[1].requestFingerprint !== fingerprint) {
            throw new ScheduleInputError('invalid_rule', 'idempotencyKey was already used for a different reminder request.')
          }
          await operations.put(operationKey, createOperation(
            sessionId, operationId, fingerprint, 'committed', existing[1].record,
          ))
          signal?.throwIfAborted()
          return existing[1].record
        }
        await operations.put(operationKey, createOperation(sessionId, operationId, fingerprint, 'pending'))
        signal?.throwIfAborted()
      }
      const id = ScheduleId(`schedule-${randomUUID()}`)
      const now = Date.now()
      let record: ScheduleRecord
      if (request.at !== undefined) {
        record = createAtScheduleRecord(id, request.prompt, request.at, now, title)
      }
      else if (request.after_seconds !== undefined) {
        record = createAfterScheduleRecord(id, request.prompt, request.after_seconds, now, title)
      }
      else if (request.every_seconds !== undefined) {
        record = createEveryScheduleRecord(id, request.prompt, request.every_seconds, now, title)
      }
      else if (request.daily !== undefined) record = createDailyScheduleRecord(id, request.prompt, request.daily, now, title)
      else if (request.weekly !== undefined) record = createWeeklyScheduleRecord(id, request.prompt, request.weekly, now, title)
      else if (request.cron !== undefined) record = createCronScheduleRecord(id, request.prompt, request.cron, now, title)
      else throw new ScheduleInputError('invalid_selector', 'Exactly one reminder selector is required.')
      await domain.table('tasks').put(id, {
        sessionId, record, status: initialStatus,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey, requestFingerprint }),
        deliveryHistory: { records: [], earlierRecordsUnavailable: false },
      })
      if (idempotencyKey !== undefined && requestFingerprint !== undefined) {
        await domain.table('create_operations').put(
          scheduleOperationKey(sessionId, idempotencyKey),
          createOperation(sessionId, idempotencyKey, requestFingerprint, 'committed', record),
        )
      }
      this.emitChanged()
      this.runtime?.requestDrive()
      signal?.throwIfAborted()
      return record
    })
  }

  /**
   * Reserve one Bot create operation before its external approval completes.
   *
   * A reservation is intentionally not a task: it only prevents another native
   * call from creating the same routine while approval is pending. Reservations
   * left by a stopped Host are retired during service initialization.
   * @param sessionId - Original Session receiving the reminder.
   * @param request - Validated tool selector, required title, and reminder content.
   * @param idempotencyKey - Operation identity retained across approval retries.
   * @param signal - Optional cancellation checked before reservation persistence.
   * @returns A new pending reservation or an already committed task.
   */
  async reserveCreate(
    sessionId: SessionId,
    request: ScheduleCreateRequest,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<ScheduleCreateReservation> {
    const { requestFingerprint } = createOperationInputs(request, idempotencyKey)
    return this.serialize(async () => {
      const refusal = this.reminderTargetRefusal(sessionId)
      if (refusal !== undefined) throw new ScheduleInputError('subagent_session', refusal.message)
      const domain = await this.getDomain()
      signal?.throwIfAborted()
      const operations = domain.table('create_operations')
      const tasks = domain.table('tasks')
      const operationKey = scheduleOperationKey(sessionId, idempotencyKey)
      const operation = operations.get(operationKey)
      assertCreateFingerprint(operation, requestFingerprint)
      if (operation?.status === 'committed') {
        const record = operation.record
        if (record === undefined) throw new ScheduleLogError('A committed create operation is missing its stored task record.')
        signal?.throwIfAborted()
        return { status: 'committed', record }
      }
      const existing = existingCreateTask(tasks.entries(), sessionId, idempotencyKey, requestFingerprint)
      if (existing !== undefined) {
        signal?.throwIfAborted()
        await commitCreateOperation(operations, operationKey, sessionId, idempotencyKey, requestFingerprint, existing[1].record)
        signal?.throwIfAborted()
        return { status: 'committed', record: existing[1].record }
      }
      await operations.put(operationKey, createOperation(sessionId, idempotencyKey, requestFingerprint, 'reserved'))
      // A reservation is durable even when cancellation arrives after its
      // write; the native caller releases it before returning cancellation.
      return { status: 'reserved' }
    })
  }

  /**
   * Retire a Bot create operation that was denied or cancelled before a task committed.
   *
   * A committed operation record always wins over retirement, so a cancellation
   * that arrived after the task write cannot erase or hide its durable receipt.
   * @param sessionId - Original Session receiving the reminder.
   * @param request - Validated tool selector, required title, and reminder content.
   * @param idempotencyKey - Operation identity retained across approval retries.
   * @returns The committed operation, a durable absent resolution, or unknown when no reservation exists.
   */
  async releaseCreate(
    sessionId: SessionId,
    request: ScheduleCreateRequest,
    idempotencyKey: string,
  ): Promise<ScheduleCreateResolution> {
    const { requestFingerprint } = createOperationInputs(request, idempotencyKey)
    return this.serialize(async () => {
      const domain = await this.getDomain()
      const operations = domain.table('create_operations')
      const tasks = domain.table('tasks')
      const operationKey = scheduleOperationKey(sessionId, idempotencyKey)
      const operation = operations.get(operationKey)
      assertCreateFingerprint(operation, requestFingerprint)
      const existing = existingCreateTask(tasks.entries(), sessionId, idempotencyKey, requestFingerprint)
      if (existing !== undefined) {
        await commitCreateOperation(operations, operationKey, sessionId, idempotencyKey, requestFingerprint, existing[1].record)
        return { status: 'committed', record: existing[1].record }
      }
      if (operation === undefined) return { status: 'unknown' }
      if (operation.status === 'committed') {
        const record = operation.record
        if (record === undefined) throw new ScheduleLogError('A committed create operation is missing its stored task record.')
        return { status: 'committed', record }
      }
      return resolveAbsentCreateOperation(operations, operationKey, operation, sessionId, idempotencyKey)
    })
  }

  /**
   * Resolve one Bot create operation after its native reply was lost.
   *
   * Resolution runs in the same FIFO as creation, so a list cannot observe an
   * empty task set while an earlier create is still committing. An operation
   * that has not reached Schedule remains unknown; a registered pending
   * operation with no task is durably marked absent, so later identical
   * requests can be intentional new operations instead of inheriting stale
   * uncertainty forever.
   *
   * @param sessionId - Original Session receiving the reminder.
   * @param request - Validated tool selector, required title, and reminder content.
   * @param idempotencyKey - Operation identity from the earlier native call.
   * @param signal - Optional cancellation checked before reads and resolution writes.
   * @returns The committed task, a durable absent resolution, or unknown when the operation was never registered.
   */
  async reconcileCreate(
    sessionId: SessionId,
    request: ScheduleCreateRequest,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<ScheduleCreateResolution> {
    const { requestFingerprint } = createOperationInputs(request, idempotencyKey)
    return this.serialize(async () => {
      const domain = await this.getDomain()
      signal?.throwIfAborted()
      const tasks = domain.table('tasks')
      const operations = domain.table('create_operations')
      const operationKey = scheduleOperationKey(sessionId, idempotencyKey)
      const operation = operations.get(operationKey)
      assertCreateFingerprint(operation, requestFingerprint)
      const committed = (record: ScheduleRecord): ScheduleCreateResolution => {
        return { status: 'committed', record }
      }
      if (operation?.status === 'committed') {
        const record = operation.record
        if (record === undefined) throw new ScheduleLogError('A committed create operation is missing its stored task record.')
        signal?.throwIfAborted()
        return committed(record)
      }
      const existing = existingCreateTask(tasks.entries(), sessionId, idempotencyKey, requestFingerprint)
      if (existing !== undefined) {
        signal?.throwIfAborted()
        await commitCreateOperation(operations, operationKey, sessionId, idempotencyKey, requestFingerprint, existing[1].record)
        return { status: 'committed', record: existing[1].record }
      }
      if (operation === undefined) return { status: 'unknown' }
      // A reservation belongs to a live approval request. It is retired only
      // after that request releases it or the Schedule service restarts.
      if (operation.status === 'reserved') return { status: 'unknown' }
      if (operation.status === 'resolved_absent') return { status: 'absent' }
      signal?.throwIfAborted()
      await operations.put(operationKey, createOperation(sessionId, idempotencyKey, requestFingerprint, 'resolved_absent'))
      return { status: 'absent' }
    })
  }

  /**
   * Read the selected Session's active tasks without resuming its Agent.
   * @param request - Session whose task list is requested.
   * @returns Persisted reminders in storage order.
   */
  @Remote('list')
  async list(request: ScheduleListRequest): Promise<ScheduleRecord[]> {
    return this.serialize(async () => {
      const domain = await this.getDomain()
      return [...domain.table('tasks').entries()]
        .filter(([, task]) => task.sessionId === request.sessionId && task.status === 'active')
        .map(([, task]) => task.record)
    })
  }

  /**
   * Read all active, paused, and inactive Host reminders with their original Session bindings.
   * A deleted reminder has no row, so it is absent here.
   * Does not activate Sessions or read Session history.
   * @returns Reminders ordered by scheduledAt ascending, then lexicographically by id.
   */
  @Remote('catalog')
  async catalog(): Promise<ScheduleCatalogEntry[]> {
    return this.serialize(async () => {
      const domain = await this.getDomain()
      return [...domain.table('tasks').entries()]
        .map(([, task]) => ({
          ...task.record, sessionId: task.sessionId, status: task.status,
          ...(task.lastDelivery === undefined ? {} : { lastDelivery: task.lastDelivery }),
        }))
        .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt) || a.id.localeCompare(b.id))
    })
  }

  /**
   * Read saved inbox deliveries without activating or reading the original Session.
   * The task's own row supplies its binding, so its records stay readable through this lookup.
   * @param request - Session binding, task identity, explicit limit, and optional exclusive message cursor.
   * @returns Newest-first deliveries in append order, or a task/cursor lookup failure.
   * @throws ScheduleInputError when limit is not a safe integer from 1 through 100.
   */
  @Remote('history')
  async history(request: ScheduleDeliveryHistoryRequest): Promise<ScheduleDeliveryHistoryResult> {
    if (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 100) {
      throw new ScheduleInputError('invalid_rule', 'Delivery history limit must be a safe integer from 1 through 100.')
    }
    const task = (await this.getDomain()).table('tasks').get(request.id)
    if (task === undefined || task.sessionId !== request.sessionId) {
      return { id: request.id, code: 'schedule_not_found' }
    }
    return deliveryHistoryPage(task, request, this.retention)
  }

  /**
   * Pause one active routine without deleting its target or saved delivery history.
   *
   * A repeated pause is idempotent and returns the paused view. Ended tasks remain
   * in the catalog but cannot be re-armed; a foreign Session never reveals the row.
   * @param request - Session binding and task identity.
   * @param signal - Cancellation checked before the lifecycle write.
   * @returns The paused view or a bounded lookup/ended result.
   */
  @Remote('pause')
  async pause(request: ScheduleLifecycleRequest, signal?: AbortSignal): Promise<SchedulePauseValue> {
    return this.serialize<SchedulePauseValue>(async () => {
      const refusal = this.reminderTargetRefusal(request.sessionId)
      if (refusal !== undefined) return refusal
      const tasks = (await this.getDomain()).table('tasks')
      signal?.throwIfAborted()
      const current = tasks.get(request.id)
      if (current === undefined || current.sessionId !== request.sessionId) {
        return { id: request.id, paused: false, code: 'schedule_not_found' }
      }
      if (current.status === 'inactive') return { id: request.id, paused: false, code: 'schedule_ended' }
      if (current.status === 'active') {
        await tasks.put(request.id, { ...current, status: 'paused' })
        this.emitChanged()
        this.runtime?.requestDrive()
      }
      return { ...lifecycleView(current.record, 'paused'), paused: true }
    })
  }

  /**
   * Resume one paused routine without changing its committed target.
   *
   * A repeated resume is idempotent. A recurring task whose target is already
   * overdue is picked up by the normal Host runtime after it is re-armed.
   * @param request - Session binding and task identity.
   * @param signal - Cancellation checked before the lifecycle write.
   * @returns The active view or a bounded lookup/ended result.
   */
  @Remote('resume')
  async resume(request: ScheduleLifecycleRequest, signal?: AbortSignal): Promise<ScheduleResumeValue> {
    return this.serialize<ScheduleResumeValue>(async () => {
      const refusal = this.reminderTargetRefusal(request.sessionId)
      if (refusal !== undefined) return refusal
      const tasks = (await this.getDomain()).table('tasks')
      signal?.throwIfAborted()
      const current = tasks.get(request.id)
      if (current === undefined || current.sessionId !== request.sessionId) {
        return { id: request.id, resumed: false, code: 'schedule_not_found' }
      }
      if (current.status === 'inactive') return { id: request.id, resumed: false, code: 'schedule_ended' }
      if (current.status === 'paused') {
        await tasks.put(request.id, { ...current, status: 'active' })
        this.emitChanged()
        this.runtime?.requestDrive()
      }
      return { ...lifecycleView(current.record, 'active'), resumed: true }
    })
  }

  /**
   * Delete one task belonging to the selected Session, leaving queued messages intact.
   *
   * The row is removed: the task no longer schedules, leaves `list` and `catalog`, and its
   * saved delivery records go with it. A task bound to a Session a delegated child owns
   * stays deletable even though creation and timing edits refuse that binding, so a task
   * stored before that rule existed remains removable.
   * @param request - Session and exact task identity.
   * @param signal - Optional cancellation checked before persistence begins, including after FIFO waits.
   * @returns Whether that Session owned a deleted task. Cancellation does not roll back an in-flight write.
   */
  @Remote('delete')
  async delete(request: ScheduleDeleteRequest, signal?: AbortSignal): Promise<ScheduleDeleteResult> {
    return this.serialize<ScheduleDeleteResult>(async () => {
      const tasks = (await this.getDomain()).table('tasks')
      signal?.throwIfAborted()
      const current = tasks.get(request.id)
      if (current === undefined || current.sessionId !== request.sessionId) {
        return { id: request.id, deleted: false, code: 'schedule_not_found' }
      }
      await tasks.delete(request.id)
      this.emitChanged()
      this.runtime?.requestDrive()
      return { id: request.id, deleted: true }
    })
  }

  /**
   * Update the name, instruction, and timing of an active or paused task within the original Session
   * binding without activating the Session or changing saved deliveries.
   *
   * Each supplied field replaces its stored value; an omitted field keeps it. A name or
   * instruction change alone does not reset the committed target. A Session a delegated
   * child owns returns the non-mutating `subagent_session` result, so an edit cannot
   * re-arm a task bound to a Session delivery can never reach, and the Web editor can
   * explain the refusal through the ordinary result it already renders.
   * @param request - Task binding, complete observed record, and any combination of timing, name, and instruction.
   * @param signal - Cancellation checked after domain readiness and FIFO waits, before persistence begins.
   * @returns The committed record, unchanged record for a no-op, or a non-mutating input/lookup/conflict/refusal result.
   * Storage and lifecycle failures reject; cancellation after a write starts does not roll it back.
   */
  @Remote('update')
  async update(request: ScheduleUpdateRequest, signal?: AbortSignal): Promise<ScheduleUpdateResult> {
    return this.serialize<ScheduleUpdateResult>(async () => {
      const refusal = this.reminderTargetRefusal(request.sessionId)
      if (refusal !== undefined) return refusal
      const tasks = (await this.getDomain()).table('tasks')
      signal?.throwIfAborted()
      const current = tasks.get(request.id)
      if (current === undefined || current.sessionId !== request.sessionId) {
        return { id: request.id, updated: false, code: 'schedule_not_found' }
      }
      if (current.status === 'inactive') return { id: request.id, updated: false, code: 'schedule_ended' }
      const result = resolveScheduleUpdate(current.record, request.expected, request.change, Date.now(), request)
      if (!('record' in result) || !result.updated) return result
      await tasks.put(request.id, { ...current, record: result.record })
      this.emitChanged()
      this.runtime?.requestDrive()
      return result
    })
  }

  /**
   * Dispatch one post-commit `schedule/changed` notification, containing
   * synchronous listener failures: every call site emits only after its durable
   * task write landed, so a throwing listener must not reject the caller or
   * skip the following `requestDrive()`.
   */
  private emitChanged(): void {
    try {
      this.ctx.emit('schedule/changed')
    } catch (error: unknown) {
      // Swallows synchronous observer exceptions only: emit dispatches
      // listeners inline and nothing else runs in the try. The event is a
      // notification, not a transaction participant.
      this.ctx.logger.warn(`schedule: schedule/changed listener failed: ${String(error)}`)
    }
  }

  private async getDomain(): Promise<Domain<typeof scheduleDomain>> {
    await this.initialized
    return this.ready
  }

  /**
   * Refuse a Session no delivery can reach because a delegated child owns it.
   *
   * Delivery resolves the bound Session through `ctx.sessionController.resolveAgent`,
   * which rejects the live Agent of a delegated child; a stored task for such a Session
   * would stay permanently overdue and retry on every drive. Both operations that can
   * arm a delivery read that same fact here instead of restating it: a delegated child
   * is one whose {@link delegationDepthOf} is above zero, the accounting the delegation
   * cap itself enforces, which survives a cold resume through the persisted header.
   * @param sessionId - Session the task would be bound to.
   * @returns The stable refusal for a delegated child's Session, or undefined when the Session is eligible.
   */
  private reminderTargetRefusal(sessionId: SessionId): SubagentSessionError | undefined {
    const agent = this.ctx.agents.get(sessionId)
    if (agent === undefined || delegationDepthOf(agent) === 0) return undefined
    return {
      code: 'subagent_session',
      message: 'This Session belongs to subagent routing, which never receives reminder delivery.',
    }
  }

  /**
   * Remove every active task stored for one Session, inside the queue the tools
   * use.
   *
   * Enumerating and deleting in one queue slot is what makes an archive stop
   * ordered behind a create whose write is still in flight: a stop that read the
   * table outside the queue could miss a row the create was about to commit and
   * leave an armed reminder behind. Re-entering the public `delete()` from here
   * would deadlock on this queue, so the rows are removed directly.
   * @param sessionId - Session whose active Host tasks must stop.
   */
  private async stopSessionTasks(sessionId: SessionId): Promise<void> {
    await this.serialize(async () => {
      const tasks = (await this.getDomain()).table('tasks')
      const active = [...tasks.entries()]
        .filter(([, task]) => task.sessionId === sessionId && task.status === 'active')
        .map(([, task]) => task.record.id)
      if (active.length === 0) return
      // One row per write: the domain table has no batch delete, and each row is
      // durable on its own, so a failure partway through leaves the rows already
      // removed committed. Observers hear about that change before the failure
      // reaches the caller, which still receives it.
      let removed = false
      let failure: Error | undefined
      for (const id of active) {
        try {
          await tasks.delete(id)
          removed = true
        } catch (error: unknown) {
          // Every row is attempted: the archive has already landed, so a row this
          // stop skipped would stay armed in a Session whose runtime then refuses
          // its model steps. A rejection reason that carries no Error still has to
          // report a failure, so it is wrapped before the first one is kept.
          failure ??= error instanceof Error ? error : new Error(`schedule stop failed: ${String(error)}`)
        }
      }
      if (removed) {
        this.emitChanged()
        this.runtime?.requestDrive()
      }
      if (failure !== undefined) throw failure
    })
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    if (this.stopping) return Promise.reject(new Error('Schedule service is stopping'))
    const pending = this.chain.then(work)
    this.chain = pending.catch(() => undefined) // Preserve FIFO progress after the caller receives the failure.
    return pending
  }
}

export default ScheduleService
