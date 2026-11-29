import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveMapRoot } from '../src/map-root.ts'

const run = promisify(execFile)
const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'dsh-map-root-'))
  temporaryDirectories.push(path)
  return path
}

async function gitRepository(parent: string, name: string): Promise<string> {
  const path = join(parent, name)
  await mkdir(path)
  await run('git', ['init', '--quiet', path])
  return resolve(path)
}

describe('resolveMapRoot', () => {
  it('resolves an explicitly selected repository inside the workspace', async () => {
    const workspace = await directory()
    const repository = await gitRepository(workspace, 'project')
    expect(resolveMapRoot(workspace, repository)).toBe(realpathSync(repository))
  })

  it('accepts the workspace itself when it is a Git repository', async () => {
    const workspace = await directory()
    await run('git', ['init', '--quiet', workspace])
    expect(resolveMapRoot(workspace)).toBe(realpathSync(workspace))
  })

  it('rejects a non-Git projects container before the map service starts', async () => {
    const workspace = await directory()
    await expect(() => resolveMapRoot(workspace)).toThrow('not a readable Git work tree')
  })

  it('rejects a repository outside the workspace boundary', async () => {
    const workspace = await directory()
    const outside = await directory()
    const repository = await gitRepository(outside, 'project')
    expect(() => resolveMapRoot(workspace, repository)).toThrow('outside the workspace')
  })

  it('requires an absolute configured repository path', async () => {
    const workspace = await directory()
    expect(() => resolveMapRoot(workspace, 'project')).toThrow('must be an absolute path')
  })
})
