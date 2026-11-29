/** Resolve and preflight the repository a code-map service is allowed to read. */

import { realpathSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { isAbsolute, relative } from 'node:path'

const GIT_PREFLIGHT_TIMEOUT_MS = 5_000
const MAX_GIT_OUTPUT_BYTES = 4_096

/** Whether a canonical path is the workspace or one of its descendants. */
function isInside(candidate: string, workspace: string): boolean {
  const child = relative(workspace, candidate)
  return child === '' || (!child.startsWith('..') && !isAbsolute(child))
}

/** Canonicalize one configured directory without following a non-directory target. */
function canonicalDirectory(path: string, label: string): string {
  if (!isAbsolute(path)) throw new Error(`code-map ${label} must be an absolute path`)
  try {
    const stats = statSync(path)
    if (!stats.isDirectory()) throw new Error(`code-map ${label} is not a directory`)
    return realpathSync(path)
  } catch (error: unknown) {
    if (error instanceof Error && error.message.startsWith('code-map ')) throw error
    throw new Error(`code-map ${label} is unavailable`)
  }
}

/**
 * Confirm a directory is a Git repository without changing Git trust settings.
 *
 * `--no-optional-locks` and `GIT_OPTIONAL_LOCKS=0` keep this read-only even when
 * Git would otherwise refresh an index. The result must resolve to the selected
 * directory or a repository parent inside the permitted workspace.
 * @param candidate - canonical directory to inspect.
 * @param workspace - canonical sandbox workspace root.
 * @returns the canonical Git work-tree root.
 */
function gitRoot(candidate: string, workspace: string): string {
  const result = spawnSync(
    'git',
    ['--no-optional-locks', '-C', candidate, 'rev-parse', '--show-toplevel'],
    {
      encoding: 'utf8',
      timeout: GIT_PREFLIGHT_TIMEOUT_MS,
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        SystemRoot: process.env.SystemRoot,
        USERPROFILE: process.env.USERPROFILE,
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
      },
    },
  )
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`code-map repository is not a readable Git work tree: ${candidate}`)
  }
  const output = result.stdout.trim()
  if (!isAbsolute(output)) throw new Error('code-map Git returned an invalid repository root')
  let root: string
  try {
    root = realpathSync(output)
  } catch {
    throw new Error('code-map Git returned an unavailable repository root')
  }
  if (!isInside(root, workspace)) throw new Error('code-map repository is outside the workspace')
  return root
}

/**
 * Resolve the configured Code Map repository inside the active workspace.
 *
 * A configured path is required to be absolute and contained by the sandbox
 * workspace. The current workspace is used when no explicit path is supplied.
 * @param workspaceRoot - sandbox workspace boundary.
 * @param mapRepository - optional repository path selected by deployment config.
 * @returns the canonical Git work-tree root.
 * @throws when either path is invalid, outside the workspace, or not Git-backed.
 */
export function resolveMapRoot(workspaceRoot: string, mapRepository?: string): string {
  const workspace = canonicalDirectory(workspaceRoot, 'workspace root')
  const requested = mapRepository ?? workspace
  const candidate = canonicalDirectory(requested, 'repository')
  if (!isInside(candidate, workspace)) throw new Error('code-map repository is outside the workspace')
  return gitRoot(candidate, workspace)
}
