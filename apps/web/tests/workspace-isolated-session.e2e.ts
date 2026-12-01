/** Browser coverage for starting a coding Session in a real isolated Git checkout. */

import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { LlmAdapter, type GenerateOptions, type LlmModelInfo, type StreamChunk } from '@yharness/llm'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { launchWebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, writeComposerDraft } from './support.ts'

const PROVIDER = 'comparison-fixture'
const DRAFT = 'Compare two isolated model sessions.'
const EDIT = 'Edit a file in this isolated session.'

/** Two keyless routes share a pause so their live sidebar status can be observed. */
class ComparisonAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  readonly finish = Promise.withResolvers<undefined>()
  edit: (() => Promise<void>) | undefined

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return [
      { provider, id: 'compare-alpha', name: 'Compare Alpha' },
      { provider, id: 'compare-beta', name: 'Compare Beta' },
    ]
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.purpose === undefined) {
      const prompt = options.messages.findLast(message => message.role === 'user')
      if (prompt?.content.some(part => part.type === 'text' && part.text === EDIT)) {
        await this.edit?.()
      } else {
        this.requests.push(options)
        await this.finish.promise
      }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it('starts an isolated worktree and compares two models in separate sessions', async () => {
  const scaffold = await launchWebScaffold({ developerTools: true })
  const workspace = 'workspace'
  const workspaceCwd = join(scaffold.workspaceCwd, workspace)
  const adapter = new ComparisonAdapter()
  try {
    scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], adapter), 'comparison fixture routes')
    await scaffold.ctx.agentDefaultModel.saveSelection({ provider: PROVIDER, model: 'compare-alpha' })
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
      await row.getByRole('button', { name: `Workspace actions for ${workspace}` }).click()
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

      await page.reload({ waitUntil: 'load' })
      await sidebar.getByText(branch, { exact: true }).click()
      const composer = page.locator('[data-composer-input]').first()
      adapter.edit = () => writeFile(join(isolated, 'note.txt'), 'edited during the test turn\n')
      await writeComposerDraft(page, composer, EDIT)
      await composer.press('Enter')
      const change = page.locator('[data-changed-files]').getByRole('button', { name: /note\.txt/ })
      await change.click()
      await page.getByText('edited during the test turn', { exact: true }).waitFor()
      await writeComposerDraft(page, composer, DRAFT)
      const trigger = page.getByRole('button', { name: /^Select model/ })
      await trigger.click()
      await page.getByRole('menuitem', { name: /Model/ }).click()
      await page.getByRole('menuitemradio', { name: 'Compare Beta' }).click({ modifiers: ['Shift'] })
      await page.getByRole('button', { name: 'Run with 2 models' }).click()
      await expect.poll(() => adapter.requests.map(request => request.model).sort()).toEqual(['compare-alpha', 'compare-beta'])

      const requestIds = new Set(adapter.requests.map(request => request.sessionId))
      expect(requestIds.size).toBe(2)
      expect(requestIds.has(undefined)).toBe(false)
      for (const request of adapter.requests) {
        expect(request.messages.findLast(message => message.role === 'user')?.content)
          .toEqual([{ type: 'text', text: DRAFT }])
      }
      expect(worktrees()).toHaveLength(4)
      expect(await readFile(join(workspaceCwd, 'note.txt'), 'utf8')).toBe('initial checkout\n')
      expect(scaffold.ctx.agentDefaultModel.currentSelection()).toMatchObject({ provider: PROVIDER, model: 'compare-alpha' })
      const working = sidebar.getByRole('group', { name: 'Working' })
      await expect.poll(() => working.getByRole('treeitem').count()).toBe(2)
    } finally {
      await browser.close()
    }
  } finally {
    adapter.finish.resolve(undefined)
    await scaffold.close()
  }
})
