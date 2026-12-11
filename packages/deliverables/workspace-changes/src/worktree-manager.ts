/** Host worktree lifecycle shared by Session creation and workspace change recording. */

import { resolve } from 'node:path'
import type { Context } from '@yharness/cordis'
import type {} from '@yharness/subprocess'
import { GitRunner } from './git.ts'
import { canForkIntoWorktree, createForkWorktree, removeForkWorktree } from './worktree-fork.ts'
import type { WorkspaceWorktreeManager } from './types.ts'

/** Bounds applied to one git command during Session worktree materialization. */
const SESSION_WORKTREE_GIT_LIMITS = Object.freeze({
  timeoutMs: 30_000,
  outputMaxBytes: 8 * 1024 * 1024,
})

/** Resolves an executable for one subprocess-backed git lifecycle. */
export type GitResolver = (ctx: Context, signal: AbortSignal) => Promise<string | null>

/**
 * Create the production worktree manager.
 *
 * Git resolution stays lazy so a Host that only records workspace changes does not
 * need to resolve git until a Session explicitly requests isolation.
 * @param ctx - Host context carrying the subprocess provider.
 * @param worktreesRoot - private parent directory for child checkouts.
 * @param resolveGit - executable resolver used by the workspace-changes provider.
 * @returns the worktree lifecycle implementation.
 */
export function createWorkspaceWorktreeManager(
  ctx: Context,
  worktreesRoot: string,
  resolveGit: GitResolver,
): WorkspaceWorktreeManager {
  const root = resolve(worktreesRoot)
  let executable: string | undefined

  const gitRunner = async (signal: AbortSignal): Promise<GitRunner | undefined> => {
    if (executable === undefined) {
      try {
        executable = (await resolveGit(ctx, signal)) ?? undefined
      } catch (error) {
        signal.throwIfAborted()
        ctx.logger.debug('Could not resolve Git for Session isolation: %s', String(error))
        return undefined
      }
    }
    if (executable === undefined) return undefined
    return new GitRunner(ctx.subprocess, executable, SESSION_WORKTREE_GIT_LIMITS)
  }

  return {
    async canCreate(sourceDir, signal) {
      const git = await gitRunner(signal)
      return git !== undefined && await canForkIntoWorktree(git, sourceDir, signal)
    },
    async create(sourceDir, label, suffix, signal) {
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
    async remove(worktree, signal) {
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
