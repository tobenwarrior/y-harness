/** Host-only worktree types and the optional workspace-changes lookup. */

import type { Context } from '@yharness/cordis'

/** Why a worktree could not be created. */
export type SessionWorktreeRefusalReason =
  | 'not-a-repository'
  | 'invalid-label'
  | 'already-exists'
  | 'filesystem'

/** Result of one Session worktree creation attempt. */
export type SessionWorktreeOutcome =
  | {
    readonly kind: 'created'
    readonly path: string
    readonly branch: string
    readonly repositoryRoot: string
    readonly baseCommit: string
  }
  | { readonly kind: 'refused'; readonly reason: SessionWorktreeRefusalReason; readonly detail: string }
  | {
    readonly kind: 'failed'
    readonly stage: 'rev-parse' | 'head' | 'worktree-add'
    readonly exitCode: number | null
    readonly stderr: string
  }

/** A worktree that this Session Controller created and therefore owns. */
export type SessionWorktreeCreated = Extract<SessionWorktreeOutcome, { readonly kind: 'created' }>

/** Result of removing one Session worktree. */
export type SessionWorktreeRemoval =
  | { readonly kind: 'removed' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'failed'; readonly exitCode: number | null; readonly stderr: string }

/** Git worktree operations available to Session creation. */
export interface SessionWorktreeManager {
  /**
   * Check for a Git repository with a commit without creating a checkout.
   * @param sourceDir - registered project's directory.
   * @param signal - cancellation for Git discovery.
   * @returns whether the directory can host a new worktree.
   */
  canCreate?(sourceDir: string, signal: AbortSignal): Promise<boolean>
  /** Create an isolated child checkout for a new Session. */
  create(
    sourceDir: string,
    label: string,
    suffix: string,
    signal: AbortSignal,
  ): Promise<SessionWorktreeOutcome>
  /** Remove a child checkout created by this manager before Session publication. */
  remove(worktree: SessionWorktreeCreated, signal: AbortSignal): Promise<SessionWorktreeRemoval>
}

/** A fixed manager used by tests or a lazy provider lookup used by production. */
export type SessionWorktreeSource = SessionWorktreeManager | (() => SessionWorktreeManager | undefined)

/** Narrow optional capability exposed by the existing workspace-changes Cordis service. */
interface WorkspaceChangesWorktreeCapability {
  createWorktreeManager?(worktreesRoot: string): SessionWorktreeManager
}

/**
 * Resolve the optional worktree capability lazily from the registered provider.
 * The lookup runs for each Session create so a provider mounted after the
 * Session Controller remains usable without a package dependency or restart.
 * @param ctx - Host context carrying the optional workspace-changes service.
 * @param worktreesRoot - private parent directory for child checkouts.
 * @returns a resolver suitable for Session command construction.
 */
export function sessionWorktreeManager(
  ctx: Context,
  worktreesRoot: string,
): () => SessionWorktreeManager | undefined {
  return () => {
    const capability = ctx.get('workspaceChanges') as WorkspaceChangesWorktreeCapability | undefined
    return capability?.createWorktreeManager?.(worktreesRoot)
  }
}
