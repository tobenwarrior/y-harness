/** Browser coverage for starting a coding Session in a real isolated Git checkout. */

import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { launchWebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage } from './support.ts'

it('starts an isolated worktree from the workspace and displays its branch', async () => {
  const scaffold = await launchWebScaffold({})
  const workspace = 'workspace'
  const workspaceCwd = join(scaffold.workspaceCwd, workspace)
  try {
    await mkdir(workspaceCwd)
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', [
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args,
    ], { cwd, encoding: 'utf8' }).trim()
    git(workspaceCwd, 'init', '-q', '-b', 'main')
    await writeFile(join(workspaceCwd, 'note.txt'), 'initial checkout\n')
    git(workspaceCwd, 'add', 'note.txt')
    git(workspaceCwd, 'commit', '-q', '-m', 'seed')

    const browser = await chromium.launch()
    try {
      const page = await newEnglishPage(browser)
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await connectFreshWorkspace(page, scaffold.workspaceCwd, workspace)
      const sidebar = page.getByRole('tree', { name: 'Sessions' })
      const row = sidebar.getByText(workspace, { exact: true }).first()
        .locator('xpath=ancestor::*[@role="treeitem"][1]')
      await row.hover()
      await row.getByRole('button', { name: `New session in ${workspace}` }).click()
      await page.getByRole('menuitem', { name: 'New isolated worktree' }).click({ timeout: 4_000 })

      const worktrees = (): string[] => git(workspaceCwd, 'worktree', 'list', '--porcelain')
        .split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length))
      await expect.poll(() => worktrees().length).toBe(2)
      const isolated = worktrees()[1]!
      expect(git(workspaceCwd, 'branch', '--show-current')).toBe('main')
      const branch = git(isolated, 'branch', '--show-current')
      expect(branch).toBeTruthy()
      expect(branch).not.toBe('main')
      await sidebar.getByText(branch, { exact: true }).waitFor()

      await writeFile(join(isolated, 'note.txt'), 'isolated edit\n')
      expect(await readFile(join(workspaceCwd, 'note.txt'), 'utf8')).toBe('initial checkout\n')
      expect(git(workspaceCwd, 'status', '--porcelain')).toBe('')
      expect(git(isolated, 'status', '--porcelain')).toContain('M note.txt')
    } finally {
      await browser.close()
    }
  } finally {
    await scaffold.close()
  }
})
