/** Composer model selection injection and inline label extension. */
import type { RemoteResult } from '@yharness/typert-protocol'
import type { ModelSelection } from '@yharness/api-remotes/client'
import type { ModelCatalogModel, ModelProviderGroup } from '@yharness/api-session-controller/types'
import type { SnapshotStore } from '@yharness/client-store'
import type { ModelDirectoryState } from './directory.ts'

/** Catalog data for a model name inside the composer's existing controls. */
export interface ModelLabelOwner {
  /** Provider identity and localized display name; contains no connection configuration. */
  provider: Pick<ModelProviderGroup, 'id' | 'name'>
  /** The exact provider's model catalog entry. */
  model: ModelCatalogModel
  /** Trigger caption, root-menu current value, or selectable model row. */
  placement: 'trigger' | 'menu' | 'option'
  /** Whether this provider/model pair is the current selection. */
  selected: boolean
}

/** One model launch that could not be created during a comparison run. */
export interface ModelComparisonFailure {
  /** The explicit route that the caller attempted to launch. */
  readonly selection: ModelSelection
  /** Plain-language failure detail suitable for a transient operation notice. */
  readonly message: string
}

/** Per-model launch outcomes returned by a comparison coordinator. */
export interface ModelComparisonLaunchResult {
  /** Sessions created and configured for the selected routes. */
  readonly launched: readonly ModelSelection[]
  /** Routes that were not launched; successful routes remain usable. */
  readonly failures: readonly ModelComparisonFailure[]
}

/**
 * Launch the current composer draft once per selected model.
 *
 * The coordinator owns draft serialization, isolated Session/worktree creation,
 * and explicit per-Session model configuration. The model picker only supplies
 * the selected routes, so it never changes the current Session's model or the
 * server-wide default while a comparison is starting.
 */
export type ModelComparisonRunner = (
  selections: readonly ModelSelection[],
) => Promise<RemoteResult<ModelComparisonLaunchResult> | undefined>

declare module '@yharness/client-ui-slots' {
  interface SlotMap {
    /**
     * Non-interactive inline model label; selection controls remain owner-managed.
     * Without a contribution, the composer displays the catalog name.
     * @example
     * return {
     *   inject: ['slots'],
     *   apply(ctx) {
     *     ctx.slots.inject('conversation.input.model.label', () => ctx.slots.register(
     *       { name: 'conversation.input.model.label' },
     *       ({ provider, model }) => React.createElement('span', { title: provider.name }, model.name),
     *     ))
     *   },
     * }
     */
    'conversation.input.model.label': {
      kind: 'single'
      scope: 'session'
      inline: true
      owner: ModelLabelOwner
    }
  }
}

/** Injected business face of the composer model seat. */
export interface ModelSelectInjected {
  /** Whether this session supports Agent-bound model inspection and selection. */
  available: boolean
  /** The session's shared directory store (same instance the /model popup reads). */
  directory: SnapshotStore<ModelDirectoryState>
  /** Ensure the shared advisory catalog is loaded (errors land on the store). */
  load: () => void
  /**
   * Select a complete provider/model/reasoning selection.
   * @param selection - model selection and optional adapter-owned effort.
   * @returns the Host outcome, or undefined when this Session cannot select a model.
   */
  select: (selection: ModelSelection) => Promise<RemoteResult<void> | undefined>
  /**
   * Optional same-prompt comparison launcher. When present, Shift-clicking two
   * or more model rows exposes a comparison action; normal clicks keep the
   * single-model behavior unchanged.
   */
  runComparison?: ModelComparisonRunner
}
