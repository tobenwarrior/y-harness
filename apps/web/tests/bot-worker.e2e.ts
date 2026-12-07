/** Exercise chat delegation through the normal Bot, worker, and approval UI. */

import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {} from '@yharness/bots'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@yharness/llm'
import { SessionId } from '@yharness/session'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { textResponse, toolCallResponse } from '../../../packages/core/agent-loop/tests/mock-adapter.ts'
import { launchWebScaffold } from './scaffold.ts'
import { newEnglishPage, writeComposerDraft } from './support.ts'

const provider = 'bot-worker-fixture'
const task = 'Write a short release note in this Git checkout.'
const label = 'Release note'
const filename = 'release-note.txt'
const draft = 'draft-release-note.txt'
const edited = 'Done in the worker checkout.'
const returned = 'The worker finished the release note.'

class WorkerFixture extends LlmAdapter {
  owner?: SessionId
  readonly calls: GenerateOptions[] = []

  override async listModels() {
    return [{ provider, id: 'coordinator', name: 'Coordinator' }, { provider, id: 'worker', name: 'Worker' }]
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const owner = options.sessionId === this.owner
    const last = options.messages.at(-1)
    if (last?.role === 'tool') {
      const output = JSON.stringify(last.content)
      if (owner) yield* textResponse(output.includes(edited) ? returned : 'Delegation was declined.')
      else yield* textResponse(edited)
      return
    }
    if (owner) {
      yield* toolCallResponse('start-worker', 'run_bot_worker', { label, task, provider, model: 'worker' })
    } else {
      yield* toolCallResponse('write-note', 'write', { file_path: draft, content: 'Isolated release note\n' })
    }
  }
}

it('runs a coding task from Bot chat and returns the isolated worker result', async () => {
  const scaffold = await launchWebScaffold({ toolsMode: 'native' })
  const cwd = join(scaffold.workspaceCwd, 'release-project')
  const git = (...args: string[]): string => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd, encoding: 'utf8' }).trim()
  const adapter = new WorkerFixture()
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    await mkdir(cwd)
    git('init', '-q', '-b', 'main')
    await writeFile(join(cwd, filename), 'Original note\n')
    git('add', filename)
    git('commit', '-q', '-m', 'Seed the source project')
    scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([provider], adapter), 'Bot worker test models')
    await scaffold.ctx.agentDefaultModel.saveSelection({ provider, model: 'coordinator' })
    const owner = (await scaffold.ctx.bots.create({ name: 'Release coordinator', cwd })).bot
    adapter.owner = owner.sessionId
    await scaffold.ctx.sessionController.selectModel({ sessionId: owner.sessionId, provider, model: 'coordinator' })
    scaffold.ctx.on('tools/pre-execute', (exec, next) =>
      exec.name === 'write' && exec.agent?.id !== owner.sessionId
        ? Promise.resolve({ kind: 'ask', reason: 'Approve the worker’s file edit.' })
        : next(), { prepend: true })

    browser = await chromium.launch()
    const page = await newEnglishPage(browser, 1100)
    await page.emulateMedia({ colorScheme: 'dark' })
    try {
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      const sidebar = page.locator('[data-yh-part="sidebar"]')
      const bots = sidebar.locator('[data-yh-sidebar-section="bots"]')
      await bots.getByRole('button', { name: 'Bots', exact: true }).click()
      const ownerRow = bots.locator('[data-bot-id="' + owner.id + '"]')
      await ownerRow.click()
      const conversation = page.locator('[data-conversation-session="' + owner.sessionId + '"]')
      const composer = conversation.locator('[data-composer-input]')
      const submit = async (message: string) => {
        await writeComposerDraft(page, composer, message)
        await composer.press('Enter')
      }

      await submit('/permission workspace-write')
      await conversation.getByRole('button', { name: 'Access mode, current: Ask for approval' }).waitFor({ timeout: 8_000 })
      await submit('Hand off the release note to a worker.')
      const decision = page.locator('[data-approval-key]:visible')
      await decision.getByRole('button', { name: 'Reject', exact: true }).click()
      await conversation.getByText('Delegation was declined.', { exact: true }).waitFor()
      const worker = bots.getByRole('button', { name: 'Worker ' + label, exact: true })
      expect(await worker.count()).toBe(0)
      expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)

      await submit('Try again and hand off the release note to a worker.')
      await decision.getByRole('button', { name: 'Allow once', exact: true }).click()
      await worker.waitFor()
      const workerId = await worker.getAttribute('data-worker-id')
      if (workerId === null) throw new Error('The worker row has no Session id.')
      await worker.click()
      const workerChat = page.locator('[data-conversation-session="' + workerId + '"]:visible')
      await workerChat.waitFor()
      const workerAgent = scaffold.ctx.agents.get(SessionId(workerId))
      const checkout = workerAgent?.session.header.cwd
      if (checkout === undefined) throw new Error('The worker did not open its own checkout.')
      expect(workerAgent?.session.header.parentSession).toBeUndefined()
      expect(checkout).not.toBe(cwd)
      expect(git('branch', '--show-current')).toBe('main')
      expect(await readFile(join(checkout, filename), 'utf8')).toBe('Original note\n')
      const allow = page.locator('[data-approval-key]:visible').getByRole('button', { name: 'Allow once', exact: true })
      await allow.waitFor()
      const screenshots = process.env.YH_WORKER_SCREENSHOTS
      if (screenshots !== undefined) {
        await mkdir(screenshots, { recursive: true })
        await page.screenshot({ path: join(screenshots, 'bot-worker-approval.png'), animations: 'disabled' })
      }
      await allow.click()
      await workerChat.getByText(edited, { exact: true }).waitFor()
      expect(await readFile(join(checkout, draft), 'utf8')).toBe('Isolated release note\n')
      await expect(readFile(join(cwd, draft), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(join(cwd, filename), 'utf8')).toBe('Original note\n')
      expect(adapter.calls.find(call => call.sessionId === workerId)?.model).toBe('worker')

      await bots.getByRole('button', { name: 'Bots', exact: true }).click()
      await ownerRow.click()
      await conversation.getByText(returned, { exact: true }).waitFor()
      if (screenshots !== undefined) {
        await page.screenshot({ path: join(screenshots, 'bot-worker-result.png'), animations: 'disabled' })
      }
    } catch (error: unknown) {
      const screenshots = process.env.YH_WORKER_SCREENSHOTS
      if (screenshots !== undefined) {
        await mkdir(screenshots, { recursive: true })
        await page.screenshot({ path: join(screenshots, 'failure.png') })
      }
      throw error
    }
  } finally {
    await browser?.close()
    await scaffold.close()
  }
}, 120_000)
