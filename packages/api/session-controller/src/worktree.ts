/** Host-only worktree lifecycle used by explicit Session creation requests. */

import { resolve } from 'node:path'
import type { Context } from '@yharness/cordis'
import type {} from '@yharness/subprocess'
import {
  createForkWorktree, GitRunner, removeForkWorktree, resolveGit,
  type WorktreeOutcome,
  type WorktreeRemoval,
} from '@yharness/workspace-changes'

/** A worktree that this Session Controller created and therefore owns. */
export type SessionWorktreeCreated = Extract<WorktreeOutcome, { readonly kind: 'created' }>

/** Git worktree operations available to Session creation. */
export interface SessionWorktreeManager {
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
  let executable: string | undefined

  const gitRunner = async (signal: AbortSignal): Promise<GitRunner | undefined> => {
    const subprocess = ctx.get('subprocess')
    if (subprocess === undefined) return undefined
    if (executable === undefined) {
      try {
        const resolved = await resolveGit(ctx, signal)
        if (resolved === null) return undefined
        executable = resolved
      } catch {
        signal.throwIfAborted()
        return undefined
      }
    }
    return new GitRunner(subprocess, executable, SESSION_WORKTREE_GIT_LIMITS)
  }

  return {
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
