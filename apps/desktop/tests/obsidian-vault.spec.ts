import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { en, formatDesktopMessage } from '../src/locale.ts'
import { chooseMacFolder, discoverObsidianVault, type MacFolderChoiceContext } from '../src/obsidian-vault.ts'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-obsidian-vault', import.meta.url))
const SCOPE_A = 'a'.repeat(32)
const roots: string[] = []

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-obsidian-vault-'))
  roots.push(root)
  return root
}

async function vault(root: string, name = 'FakeVault'): Promise<string> {
  const path = join(root, name)
  await cp(FIXTURE, path, { recursive: true })
  return realpath(path)
}

function options(root: string, conventionPath: string): { configFile: string; conventionPath: string } {
  return { configFile: join(root, 'obsidian.json'), conventionPath }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('Obsidian vault discovery', () => {
  it('offers the canonical Documents/memory convention vault', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    await expect(discoverObsidianVault(options(root, folder))).resolves.toEqual({
      state: 'ready',
      vault: { path: folder, source: 'convention' },
    })
  })

  it('falls back to a validated local Obsidian vault list', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root, 'ConfiguredVault')
    await writeFile(join(root, 'obsidian.json'), JSON.stringify({
      vaults: { a: { path: folder, open: true, ts: 1 } },
    }))
    await expect(discoverObsidianVault(options(root, join(root, 'Missing')))).resolves.toEqual({
      state: 'ready',
      vault: { path: folder, source: 'config' },
    })
  })

  it('reports a missing vault without opening it', async () => {
    const root = await temporaryRoot()
    await expect(discoverObsidianVault(options(root, join(root, 'Missing')))).resolves.toEqual({
      state: 'unavailable',
      problem: 'not-found',
    })
  })

  it('reports an invalid local vault list when no conventional vault exists', async () => {
    const root = await temporaryRoot()
    await writeFile(join(root, 'obsidian.json'), '{not-json')
    await expect(discoverObsidianVault(options(root, join(root, 'Missing')))).resolves.toEqual({
      state: 'unavailable',
      problem: 'config-invalid',
    })
  })

  it('rejects a folder without Obsidian configuration', async () => {
    const root = await temporaryRoot()
    const folder = join(root, 'PlainFolder')
    await mkdir(folder)
    await expect(discoverObsidianVault(options(root, folder))).resolves.toEqual({
      state: 'unavailable',
      problem: 'not-vault',
    })
  })

  it('rejects a file at the conventional vault path', async () => {
    const root = await temporaryRoot()
    const file = join(root, 'NotAFolder')
    await writeFile(file, 'not a vault\n')
    await expect(discoverObsidianVault(options(root, file))).resolves.toEqual({
      state: 'unavailable',
      problem: 'not-directory',
    })
  })
})

describe('Mac folder choice', () => {
  const context: MacFolderChoiceContext = { scope: SCOPE_A, purpose: 'fixture purpose' }

  it('uses the validated vault without opening the folder picker', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const discovery = await discoverObsidianVault(options(root, folder))
    const chooseVault = vi.fn(async () => 'vault' as const)
    const chooseManual = vi.fn(async () => 'manual' as const)
    const pickFolder = vi.fn(async () => join(root, 'Manual'))
    await expect(chooseMacFolder(discovery, context, { chooseVault, chooseManual, pickFolder }))
      .resolves.toBe(folder)
    expect(chooseVault).toHaveBeenCalledWith({ path: folder, source: 'convention' }, context)
    expect(chooseManual).not.toHaveBeenCalled()
    expect(pickFolder).not.toHaveBeenCalled()
  })

  it('opens the manual picker after Choose Another Folder', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const manual = join(root, 'Manual')
    await mkdir(manual)
    const discovery = await discoverObsidianVault(options(root, folder))
    await expect(chooseMacFolder(discovery, context, {
      chooseVault: async () => 'manual',
      chooseManual: async () => 'cancel',
      pickFolder: async () => manual,
    })).resolves.toBe(manual)
  })

  it('returns no folder when the vault choice is cancelled', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const discovery = await discoverObsidianVault(options(root, folder))
    const pickFolder = vi.fn(async () => join(root, 'Manual'))
    await expect(chooseMacFolder(discovery, context, {
      chooseVault: async () => 'cancel',
      chooseManual: async () => 'manual',
      pickFolder,
    })).resolves.toBeUndefined()
    expect(pickFolder).not.toHaveBeenCalled()
  })

  it('explains a missing vault and keeps the manual folder fallback', async () => {
    const root = await temporaryRoot()
    const manual = join(root, 'Manual')
    await mkdir(manual)
    const discovery = await discoverObsidianVault(options(root, join(root, 'Missing')))
    const chooseManual = vi.fn(async () => 'manual' as const)
    const pickFolder = vi.fn(async () => manual)
    await expect(chooseMacFolder(discovery, context, {
      chooseVault: async () => 'vault',
      chooseManual,
      pickFolder,
    })).resolves.toBe(manual)
    expect(chooseManual).toHaveBeenCalledWith('not-found', context)
    expect(pickFolder).toHaveBeenCalledOnce()
  })

  it('returns no folder when the missing-vault fallback is cancelled', async () => {
    const root = await temporaryRoot()
    const discovery = await discoverObsidianVault(options(root, join(root, 'Missing')))
    const pickFolder = vi.fn(async () => join(root, 'Manual'))
    await expect(chooseMacFolder(discovery, context, {
      chooseVault: async () => 'vault',
      chooseManual: async () => 'cancel',
      pickFolder,
    })).resolves.toBeUndefined()
    expect(pickFolder).not.toHaveBeenCalled()
  })
})

describe('native approval copy', () => {
  const folder = '/Users/test/ObsidianVault'
  const scope = SCOPE_A

  it('shows the exact vault path, Cloud chat scope, and read-only grant', () => {
    const detail = formatDesktopMessage(en.macFilesObsidianDetail, {
      folder,
      purpose: '',
      scope,
      source: en.macFilesObsidianSourceConvention,
    })
    expect(detail).toContain(folder)
    expect(detail).toContain(scope)
    expect(detail).toContain('search and read text files')
    expect(detail).toContain('cannot modify files')
    expect(detail).toContain('cannot choose or authorize a Mac path')
  })

  it('shows the exact canonical folder and scope in the final confirmation', () => {
    const detail = formatDesktopMessage(en.macFilesConfirmDetail, { folder, scope })
    expect(detail).toContain(folder)
    expect(detail).toContain(scope)
    expect(detail).toContain('search and read text files')
    expect(detail).toContain('This folder was selected on this Mac')
  })
})
