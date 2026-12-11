/** Update status the Host reports for the active Compound skills overlay. */
import { createSnapshotStore } from '@yharness/client-store'
import type { HostObservable } from '@yharness/client-ui-slots'

/** Browser-relative form of the Host route registered by `dsh-skill-compound`. */
export const UPDATE_ROUTE = 'api/skill-compound.update'

/** Browser-relative form of the Host route that applies a released update. */
export const APPLY_ROUTE = 'api/skill-compound.update.apply'

/** Read the cancellation bit through a helper so it remains a live check across awaits. */
function isAborted(request: AbortController): boolean {
  return request.signal.aborted
}

/** One reading of the active and upstream Compound skills revisions. */
export interface UpdateStatus {
  /** Version currently active in this Y Harness session. */
  readonly vendored: string
  /** Version the upstream repository publishes, when it could be read. */
  readonly upstream: string | null
  /** Whether a newer upstream revision is available. */
  readonly updateAvailable: boolean
  /** Upstream repository the comparison was made against. */
  readonly repository: string
  /** When the reading was taken, in epoch milliseconds. */
  readonly checkedAt: number | null
  /** Why the released version could not be compared, when it could not. */
  readonly error: string | null
  /** Managed reference the Host will use to recheck private GitHub access. */
  readonly githubCredentialRef?: string
}

/** Indicator state shared by the sidebar badge and the steps panel. */
export interface CompoundUpdateState {
  /** Reading progress of the Host route. */
  readonly phase: 'idle' | 'loading' | 'ready'
  /** Whether the steps panel is showing. */
  readonly open: boolean
  /** Latest reading, retained while a newer one is in flight. */
  readonly status: UpdateStatus | null
  /** Progress of the private overlay update the user asked for. */
  readonly apply: ApplyProgress
}

/** Progress of one in-app update. */
export interface ApplyProgress {
  /** Idle before the user asks; `done` means the verified overlay is active. */
  readonly phase: 'idle' | 'running' | 'done' | 'failed'
  /** Why the update did not apply, when it did not. */
  readonly error: string | null
  /** Version confirmed by a successful apply response. */
  readonly version?: string
}

/** What the Host route answers after one update attempt. */
interface ApplyOutcome {
  /** What the attempt did. */
  readonly status: 'updated' | 'up-to-date' | 'failed' | 'unavailable'
  /** Version the attempt applied, when it applied one. */
  readonly upstream: string | null
  /** Why the attempt did not apply, when it did not. */
  readonly error: string | null
}

/**
 * Validate one apply response before the indicator renders it.
 * @param value - parsed response body.
 * @returns whether the body is a complete apply outcome.
 */
export function isApplyOutcome(value: unknown): value is ApplyOutcome {
  if (typeof value !== 'object' || value === null) return false
  const outcome = value as Partial<Record<keyof ApplyOutcome, unknown>>
  return (outcome.status === 'updated' || outcome.status === 'up-to-date' || outcome.status === 'failed' || outcome.status === 'unavailable')
    && (typeof outcome.upstream === 'string' || outcome.upstream === null)
    && (typeof outcome.error === 'string' || outcome.error === null)
}

/** Data and callbacks the indicator registrations receive. */
export interface CompoundUpdateFace {
  /** Reading source the renderer binds as `useUpdate`. */
  readonly hooks: { readonly update: HostObservable<CompoundUpdateState> }
  /** Read the Host route again. */
  readonly refresh: () => void
  /** Open the update steps panel. */
  readonly show: () => void
  /** Close the update steps panel. */
  readonly hide: () => void
  /** Apply the verified upstream revision to the private overlay. */
  readonly apply: () => void
  /** Save a read-only GitHub token in the Host credential store. */
  readonly connectGitHub?: (ref: string, token: string) => Promise<boolean>
}

/**
 * Validate one route response before the indicator renders it.
 * @param value - parsed response body.
 * @returns whether the body is a complete update status.
 */
export function isUpdateStatus(value: unknown): value is UpdateStatus {
  if (typeof value !== 'object' || value === null) return false
  const status = value as Partial<Record<keyof UpdateStatus, unknown>>
  return typeof status.vendored === 'string'
    && (typeof status.upstream === 'string' || status.upstream === null)
    && typeof status.updateAvailable === 'boolean'
    && typeof status.repository === 'string'
    && (typeof status.checkedAt === 'number' || status.checkedAt === null)
    && (typeof status.error === 'string' || status.error === null)
    && (status.githubCredentialRef === undefined
      || typeof status.githubCredentialRef === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(status.githubCredentialRef))
}

/** Owns the indicator's reading state and its request lifetime. */
export class CompoundUpdateController {
  private readonly source = createSnapshotStore<CompoundUpdateState>({
    phase: 'idle', open: false, status: null, apply: { phase: 'idle', error: null },
  })
  private request: AbortController | undefined
  private applyRequest: AbortController | undefined
  private disposed = false

  /** @param writeCredential - write-only Host credential operation. */
  constructor(private readonly writeCredential?: (ref: string, token: string) => Promise<boolean>) {}

  private async connectGitHub(ref: string, token: string): Promise<boolean> {
    if (this.disposed || this.source.getSnapshot().status?.githubCredentialRef !== ref) return false
    if (await this.writeCredential?.(ref, token) !== true) return false
    if (this.disposed) return true
    await this.refresh()
    if (!this.disposed && this.source.getSnapshot().status?.updateAvailable === true) await this.applyUpdate()
    return true
  }

  /** Read the Host route, retaining the previous reading until it answers. */
  async refresh(): Promise<void> {
    this.request?.abort()
    const request = new AbortController()
    this.request = request
    this.patch({ phase: 'loading' })
    try {
      const response = await fetch(UPDATE_ROUTE, { signal: request.signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const value: unknown = await response.json()
      if (!isUpdateStatus(value)) throw new Error('the Host answered with an unrecognized status')
      // A superseded read must not publish over the reading that replaced it.
      if (request.signal.aborted) return
      const apply = this.source.getSnapshot().apply
      const completedUpdateIsStale = apply.phase === 'done'
        && apply.version !== undefined
        && value.error === null
        && (value.updateAvailable || value.vendored !== apply.version)
      this.patch({
        phase: 'ready',
        status: value,
        ...(completedUpdateIsStale ? { apply: { phase: 'idle', error: null } } : {}),
      })
    } catch (error: unknown) {
      if (request.signal.aborted) return
      this.patch({
        phase: 'ready',
        status: {
          vendored: this.source.getSnapshot().status?.vendored ?? '',
          upstream: null,
          updateAvailable: false,
          repository: '',
          checkedAt: null,
          error: error instanceof Error ? error.message : String(error),
        },
      })
    } finally {
      if (this.request === request) this.request = undefined
    }
  }

  /**
   * Apply a verified upstream revision to the private overlay.
   *
   * The active provider reads that overlay dynamically, so the update takes effect
   * in this session without rebuilding or restarting the managed application. A
   * host that cannot update or a failed attempt leaves the current revision active
   * and reports why.
   * @returns nothing; progress is published on the shared state.
   */
  async applyUpdate(): Promise<void> {
    if (this.source.getSnapshot().apply.phase === 'running') return
    const request = new AbortController()
    this.applyRequest = request
    this.patch({ apply: { phase: 'running', error: null } })
    try {
      const response = await fetch(APPLY_ROUTE, { method: 'POST', signal: request.signal })
      if (isAborted(request)) return
      const value: unknown = await response.json()
      if (isAborted(request)) return
      if (!isApplyOutcome(value)) throw new Error('the Host answered with an unrecognized outcome')
      if (value.status === 'updated' || value.status === 'up-to-date') {
        this.patch({ apply: {
          phase: 'done', error: null,
          ...value.upstream === null ? {} : { version: value.upstream },
        } })
        if (!isAborted(request)) void this.refresh()
        return
      }
      this.patch({ apply: { phase: 'failed', error: value.error ?? 'the update did not apply' } })
    } catch (error: unknown) {
      if (isAborted(request)) return
      this.patch({ apply: { phase: 'failed', error: error instanceof Error ? error.message : String(error) } })
    } finally {
      if (this.applyRequest === request) this.applyRequest = undefined
    }
  }

  /** Release the in-flight request; the fiber that owns this controller is going away. */
  dispose(): void {
    this.disposed = true
    this.request?.abort()
    this.request = undefined
    this.applyRequest?.abort()
    this.applyRequest = undefined
  }

  /**
   * Build the registration face.
   * @returns hooks and the deliberate user actions.
   */
  face(): CompoundUpdateFace {
    return {
      hooks: { update: this.source },
      refresh: () => { void this.refresh() },
      show: () => { this.patch({ open: true }); void this.refresh() },
      hide: () => { this.patch({ open: false }) },
      apply: () => { void this.applyUpdate() },
      ...this.writeCredential === undefined ? {} : { connectGitHub: (ref, token) => this.connectGitHub(ref, token) },
    }
  }

  private patch(change: Partial<CompoundUpdateState>): void {
    this.source.set({ ...this.source.getSnapshot(), ...change })
  }
}
