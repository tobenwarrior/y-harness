/** One Host-generation model catalog shared by every Session selector. */

import type { Context as ClientContext } from '@yharness/cordis'
import type { ModelCatalog, ModelCatalogRequest, ModelSelection, ModelProviderGroup, SessionId } from '@yharness/api-remotes/client'
import { createSnapshotStore, type SnapshotStore } from '@yharness/client-store'

/** Observable lifecycle of the shared model catalog. */
export interface ModelCatalogState {
  value: ModelCatalog | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
}

/** Loads at most one model catalog per requested live Session and Host generation. */
export class ModelCatalogDirectory {
  /** Current shared catalog value and load lifecycle. */
  readonly store: SnapshotStore<ModelCatalogState> = createSnapshotStore({
    value: null,
    status: 'idle',
    error: null,
  })

  private readonly reasoning = new Map<string, ModelProviderGroup['models'][number]['reasoning']>()
  private readonly serviceTiers = new Map<string, ModelProviderGroup['models'][number]['serviceTiers']>()

  /**
   * Read the last advertised reasoning metadata, including unavailable models.
   * @param selection - provider and model whose effort is displayed.
   * @returns reasoning metadata observed during this Host generation.
   */
  reasoningFor(selection: ModelSelection): ModelProviderGroup['models'][number]['reasoning'] {
    return this.reasoning.get(JSON.stringify([selection.provider, selection.model]))
  }

  /**
   * Read the last advertised service-tier metadata, including unavailable models.
   * @param selection - provider and model whose speed is displayed.
   * @returns service-tier metadata observed during this Host generation.
   */
  serviceTiersFor(selection: ModelSelection): ModelProviderGroup['models'][number]['serviceTiers'] {
    return this.serviceTiers.get(JSON.stringify([selection.provider, selection.model]))
  }

  private generation = 0
  private inflight: Promise<ModelCatalog> | undefined
  private requestedSessionId: SessionId | undefined
  private loadedSessionId: SessionId | undefined

  /**
   * @param ctx - the providing plugin's context, whose `remote.session`
   * namespace carries the Host-generation catalog.
   */
  constructor(private readonly ctx: ClientContext) {}

  /**
   * Return the current generation's catalog for one live Session, sharing its
   * one in-flight load. Omitting the Session is reserved for global settings
   * surfaces that cannot run provider-owned live discovery.
   * @param sessionId - existing Session whose provider-owned catalog may be refreshed.
   * @returns the loaded global catalog.
   */
  load(sessionId?: SessionId): Promise<ModelCatalog> {
    if (this.requestedSessionId !== sessionId) {
      this.requestedSessionId = sessionId
      this.invalidate()
    }
    const state = this.store.getSnapshot()
    if (state.status === 'ready' && state.value !== null && this.loadedSessionId === sessionId) return Promise.resolve(state.value)
    if (this.inflight !== undefined) return this.inflight
    const generation = this.generation
    this.store.update((draft) => {
      draft.status = 'loading'
      draft.error = null
    })
    const request: ModelCatalogRequest = sessionId === undefined ? {} : { sessionId }
    const operation = sessionId === undefined
      ? this.ctx.remote.session.modelCatalog()
      : this.ctx.remote.session.modelCatalogForSession(request)
    const result = operation.then((response) => {
      if (!response.ok) {
        throw new Error(`${response.error.code}: ${response.error.message}`)
      }
      if (generation === this.generation) {
        for (const group of response.value.groups) {
          for (const model of group.models) {
            this.reasoning.set(JSON.stringify([group.id, model.id]), model.reasoning)
            this.serviceTiers.set(JSON.stringify([group.id, model.id]), model.serviceTiers)
          }
        }
        this.loadedSessionId = sessionId
        this.store.set({ value: response.value, status: 'ready', error: null })
      }
      return response.value
    }).catch((error: unknown) => {
      if (generation === this.generation) {
        this.store.update((draft) => {
          draft.status = 'error'
          draft.error = error instanceof Error ? error.message : String(error)
        })
      }
      throw error
    }).finally(() => {
      if (generation === this.generation && this.inflight === result) this.inflight = undefined
    })
    this.inflight = result
    return result
  }

  /**
   * Invalidate the loaded catalog; the next explicit menu read reloads it.
   * @param clear - whether values from the previous Host generation must be hidden.
   */
  private invalidate(clear = false): void {
    this.generation += 1
    this.inflight = undefined
    const value = clear ? null : this.store.getSnapshot().value
    this.store.set({ value, status: 'idle', error: null })
  }

  /** Invalidate and reload the catalog after a Host-side model input changes. */
  refresh(): void {
    this.invalidate()
    void this.load(this.requestedSessionId).catch(() => { /* the selector exposes the shared error */ })
  }

  /** Clear Host-specific values and load the replacement Host generation. */
  resetGeneration(): void {
    this.reasoning.clear()
    this.serviceTiers.clear()
    this.invalidate(true)
    void this.load(this.requestedSessionId).catch(() => { /* the selector exposes the shared error */ })
  }
}
