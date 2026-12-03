/** Browser coverage for starting a coding Session in a real isolated Git checkout. */

import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { LlmAdapter, ToolCallId, type GenerateOptions, type LlmModelInfo, type StreamChunk } from '@yharness/llm'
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
  editing = true
  editSent = false

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return [
      { provider, id: 'compare-alpha', name: 'Compare Alpha' },
      { provider, id: 'compare-beta', name: 'Compare Beta' },
    ]
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.purpose === undefined) {
      if (this.editing) {
        if (!this.editSent) {
          this.editSent = true
          const id = ToolCallId('isolated-test-edit')
          const name = 'write'
          const args = JSON.stringify({ file_path: 'review.txt', content: 'edited during the test turn\n' })
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Edited the isolated file.' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Edited the isolated file.' } }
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
      await writeComposerDraft(page, composer, EDIT)
      await composer.press('Enter')
      const change = page.locator('[data-changed-files]').getByRole('button', { name: /review\.txt/ })
      await change.click({ timeout: 8_000 })
      await page.getByText('edited during the test turn', { exact: true }).waitFor({ timeout: 8_000 })
      adapter.editing = false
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
        expect(request.messages.filter(message => message.role === 'user').flatMap(message => message.content))
          .toContainEqual({ type: 'text', text: DRAFT })
      }
      expect(worktrees()).toHaveLength(4)
      expect(await readFile(join(workspaceCwd, 'note.txt'), 'utf8')).toBe('initial checkout\n')
      expect(scaffold.ctx.agentDefaultModel.currentSelection()).toMatchObject({ provider: PROVIDER, model: 'compare-alpha' })
      const ungrouped = sidebar.getByText('Ungrouped', { exact: true })
      await ungrouped.click()
      const comparisonGroup = ungrouped.locator('xpath=ancestor::div[parent::*[@role="tree"]][1]')
      const comparisonRows = [...requestIds].map(id => comparisonGroup.locator(`[data-row-key="session:${id}"]`))
      for (const comparison of comparisonRows) {
        await comparison.getByText('Running', { exact: true }).waitFor({ timeout: 5_000 })
      }
      adapter.finish.resolve(undefined)
      for (const comparison of comparisonRows) {
        await comparison.getByText('Running', { exact: true }).waitFor({ state: 'detached', timeout: 5_000 })
        await comparison.waitFor({ timeout: 5_000 })
      }
    } finally {
      await browser.close()
    }
  } finally {
    adapter.finish.resolve(undefined)
    await scaffold.close()
  }
})
