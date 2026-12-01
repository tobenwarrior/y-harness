/** Optional Git worktree facts presented by the Workspace browser. */

import type { WorkspaceId } from '@yharness/api-workspace-controller/client'
import type { SessionNode } from './tree.ts'

/** Git worktree facts that are safe to show in a Session's hover card. */
export interface SessionWorktreeView {
  /** Branch checked out in the isolated worktree. */
  readonly branch: string
  /** Absolute worktree directory, when the Host can provide it. */
  readonly path?: string
  /** Number of files currently changed relative to the worktree base. */
  readonly changedFiles: number
  /** Workspace selected when the isolated Session was created, when known. */
  readonly workspaceId?: WorkspaceId
}

/** A Session row with the optional worktree projection supplied by the Host. */
export type SessionNodeWithWorktree = SessionNode & {
  readonly worktree?: SessionWorktreeView
}

/** Read optional worktree facts without making ordinary rows depend on them. */
export function worktreeOf(node: SessionNode): SessionWorktreeView | undefined {
  return (node as SessionNodeWithWorktree).worktree
}
