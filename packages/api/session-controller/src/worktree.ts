/** Host-only worktree lifecycle used by explicit Session creation requests. */

import { resolve } from 'node:path'
import type { Context } from '@yharness/cordis'
import type {} from '@yharness/subprocess'
import {
  canForkIntoWorktree, createForkWorktree, GitRunner, removeForkWorktree, resolveGit,
  type WorktreeOutcome,
  type WorktreeRemoval,
} from '@yharness/workspace-changes'

/** A worktree that this Session Controller created and therefore owns. */
export type SessionWorktreeCreated = Extract<WorktreeOutcome, { readonly kind: 'created' }>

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
  ): Promise<WorktreeOutcome>
  /** Remove a child checkout created by this manager before Session publication. */
  remove(worktree: SessionWorktreeCreated, signal: AbortSignal): Promise<WorktreeRemoval>
}

interface WorkspaceChangesWorktreeCapability {
  createWorktreeManager?(worktreesRoot: string): SessionWorktreeManager
}

/**
 * Resolve the existing workspace-changes worktree manager when that service is mounted.
 * @param ctx - Host context carrying the optional workspace-changes service.
 * @param worktreesRoot - private parent directory for child checkouts.
 * @returns the shared manager, or undefined when the service is not mounted.
 */
export function workspaceChangesWorktreeManager(ctx: Context, worktreesRoot: string): SessionWorktreeManager | undefined {
  const capability = ctx.get('workspaceChanges') as WorkspaceChangesWorktreeCapability | undefined
  return capability?.createWorktreeManager?.(worktreesRoot)
}

/** Bounds applied to one git command during Session worktree materialization. */
const SESSION_WORKTREE_GIT_LIMITS = Object.freeze({
  timeoutMs: 30_000,
  outputMaxBytes: 8 * 1024 * 1024,
})

/**
 * Create the production worktree manager.
 *
 * Git resolution and subprocess lookup stay lazy so deployments and unit
 * harnesses that do not request isolation do not need a subprocess provider.
 * @param ctx - Host context carrying the optional subprocess provider.
 * @param worktreesRoot - private parent directory for Session child checkouts.
 * @returns the worktree lifecycle implementation.
 */
export function createSessionWorktreeManager(ctx: Context, worktreesRoot: string): SessionWorktreeManager {
  const root = resolve(worktreesRoot)
  let provider: { readonly context: Context; executable?: string } | undefined
  ctx.inject(['subprocess'], (context) => {
    context.effect(() => {
      const active = { context }
      provider = active
      return () => {
        if (provider === active) provider = undefined
      }
    })
  })

  const gitRunner = async (signal: AbortSignal): Promise<GitRunner | undefined> => {
    const active = provider
    if (active === undefined) return undefined
    if (active.executable === undefined) {
      try {
        const resolved = await resolveGit(active.context, signal)
        if (resolved === null) return undefined
        active.executable = resolved
      } catch (error) {
        signal.throwIfAborted()
        ctx.logger.debug('Could not resolve Git for Session isolation: %s', String(error))
        return undefined
      }
    }
    if (provider !== active) return undefined
    return new GitRunner(active.context.subprocess, active.executable, SESSION_WORKTREE_GIT_LIMITS)
  }

  return {
    async canCreate(sourceDir, signal): Promise<boolean> {
      const git = await gitRunner(signal)
      return git !== undefined && await canForkIntoWorktree(git, sourceDir, signal)
    },
    async create(sourceDir, label, suffix, signal): Promise<WorktreeOutcome> {
      const git = await gitRunner(signal)
      if (git === undefined) {
        return {
          kind: 'refused',
          reason: 'filesystem',
          detail: 'the Host subprocess provider could not resolve git',
        }
      }
      return createForkWorktree(git, {
        sourceDir,
        label,
        suffix,
        branchPrefix: 'yh/session',
        worktreesRoot: root,
        signal,
      })
    },
    async remove(worktree, signal): Promise<WorktreeRemoval> {
      const git = await gitRunner(signal)
      if (git === undefined) {
        return {
          kind: 'failed',
          exitCode: null,
          stderr: 'the Host subprocess provider could not resolve git',
        }
      }
      return removeForkWorktree(git, worktree.repositoryRoot, worktree.path, worktree.branch, signal)
    },
  }
}
