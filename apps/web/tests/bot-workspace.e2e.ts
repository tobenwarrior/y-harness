// Keyless assembled-browser coverage for the Bot roster and its one-to-one
// embedded Conversation Sessions.
import { fileURLToPath } from 'node:url'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest'
// Type-only: makes the Bot service contribution visible on the assembled Host context.
import type { BotView } from '@yharness/bots'
import type {} from '@yharness/bots'
import type {} from '@yharness/api-terminal-controller'
import { createAssistantMessage, createUserMessage, LlmAdapter, type StreamChunk } from '@yharness/llm'
import type {} from '@yharness/schedule'
import { SessionId } from '@yharness/session'
import { snapshotSubagentDescriptor } from '@yharness/subagent'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden,
  launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('../../../snapshots/web/bot-workspace', import.meta.url))
const FIXTURE = join(SNAPSHOT_DIR, 'session.v3.jsonl')
const UI_EXPECTED = fileURLToPath(new URL('./expected/bot-workspace/ui.expected.md', import.meta.url))
const MODE = webSnapshotMode()
const CAPTURE_HISTORY = process.env.DSH_GROK_HISTORY_MEDIA === '1'
const INLINE_VISUAL_DIR = process.env.DSH_GROK_INLINE_VISUAL_DIR

const pickerFixtureModels = {
  'codex-backend': { name: 'Codex', model: 'codex-launch-test', label: 'Codex Launch Test' },
  'sidebar-codex-example': { name: 'Codex (fixture)', model: 'agent-example', label: 'Code review example' },
  'sidebar-claude-example': { name: 'Claude Code (fixture)', model: 'agent-example', label: 'Build example' },
} as const

class SidebarPickerFixture extends LlmAdapter {
  private info(provider: string) {
    const example = Object.entries(pickerFixtureModels).find(([id]) => id === provider)?.[1]
    if (example === undefined) throw new Error('Unknown fixture provider')
    return example
  }

  override providerInfo(provider: string) { return { id: provider, name: this.info(provider).name } }

  override listModels(provider: string) {
    const info = this.info(provider)
    return Promise.resolve([{ provider, id: info.model, name: info.label }])
  }

  override resolveModel(provider: string, id: string) {
    const info = this.info(provider)
    if (info.model !== id) throw new Error('Unknown fixture model')
    return Promise.resolve({ provider, id, name: info.label, context: { contextWindow: 16_384 } })
  }

  override async *stream(): AsyncIterable<StreamChunk> { throw new Error('The screenshot fixture does not run inference') }
}

describe('web e2e: Bot workspace retains one Conversation Session per Bot', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let firstBot!: BotView
  let secondBot!: BotView

  beforeAll(async () => {
    // The scenario exercises the real Bot and Session services but never sends
    // a model request, so a header-only providers-only fixture is sufficient.
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE, replayProvidersOnly: true })
    if (CAPTURE_HISTORY) await scaffold.ctx.settings.update('ui-theme', { preference: 'system' })
    firstBot = (await scaffold.ctx.bots.create({
      name: 'Scout', identity: 'browse', accent: 'teal', cwd: scaffold.workspaceCwd,
    })).bot
    secondBot = (await scaffold.ctx.bots.create({
      name: 'Orbit', identity: 'goal', accent: 'amber', cwd: scaffold.workspaceCwd,
    })).bot
    await scaffold.ctx.bots.importGrokHistory({ botId: secondBot.id, document: JSON.stringify({
      source: 'grok-bot', version: 2, firstCachedSequence: 1, complete: false, messages: [
        { sourceSequence: 1, role: 'assistant', author: 'Original author', fromBot: 'Orbit historian', text: 'Recovered answer', timestampMs: 2000 },
        { sourceSequence: 2, role: 'tool', author: 'Archive tool', text: 'Recovered tool record', timestampMs: null, incomplete: true },
      ],
      sources: [{
        id: 'supplement', label: 'Recovered supplement', firstCachedSequence: 3, complete: false, messages: [
          { sourceSequence: 3, role: 'agent', author: 'Recovered collaborator', text: 'Supplemental record', timestampMs: null },
        ],
      }],
    }) })
    await scaffold.ctx.bots.importGrokHistory({ botId: secondBot.id, document: JSON.stringify({
      source: 'grok-bot', version: 2, firstCachedSequence: 0, complete: false, messages: [
        { sourceSequence: 0, role: 'user', author: 'Archive owner', text: 'Recovered question', timestampMs: null },
      ],
    }) })
    await scaffold.ctx.schedule.create(firstBot.sessionId, {
      title: 'Morning check-in', prompt: 'Review the project.', every_seconds: 86400,
    })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    await page.clock.setFixedTime(Date.now())
    tripwire = watchConsole(page)
    await page.route('**/api/skill-compound.update', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          vendored: '0.17.2', upstream: '0.17.2', updateAvailable: false,
          repository: 'tobenwarrior/compound-skills', checkedAt: null, error: null,
        }),
      })
    })
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('keeps the open Bots panel and selected bot after a full reload', async () => {
    const cloudPage = await newEnglishPage(browser)
    try {
      await cloudPage.goto(scaffold.authenticatedUrl)
      const sidebar = cloudPage.locator('[data-yh-part="sidebar"]')
      const botsMode = sidebar.getByRole('button', { name: 'Bots', exact: true })
      const selectedBot = sidebar.locator(`[data-bot-id="${secondBot.id}"]`)
      await botsMode.click()
      await selectedBot.click()
      await expect.poll(() => selectedBot.getAttribute('aria-current')).toBe('page')

      await cloudPage.reload()

      await expect.poll(() => botsMode.getAttribute('aria-pressed')).toBe('true')
      await expect.poll(() => selectedBot.getAttribute('aria-current')).toBe('page')
      const conversation = cloudPage.locator(`section[aria-label="${secondBot.name}"] [data-conversation-session]`)
      await expect.poll(() => conversation.getAttribute('data-conversation-session')).toBe(secondBot.sessionId)
    } finally {
      await cloudPage.close()
    }
  }, 60_000)

  it('switches the roster while preserving each Bot-owned Conversation binding', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-bot-workspace'))
    const sidebar = page.locator('[data-yh-part="sidebar"]')
    await expect.poll(() => sidebar.count()).toBe(1)
    const codeMode = sidebar.getByRole('button', { name: 'Projects', exact: true })
    const botsMode = sidebar.getByRole('button', { name: 'Bots', exact: true })
    await expect.poll(() => codeMode.getAttribute('aria-pressed')).toBe('true')
    await expect.poll(() => botsMode.getAttribute('aria-pressed')).toBe('false')
    await botsMode.click()
    await expect.poll(() => botsMode.getAttribute('aria-pressed')).toBe('true')
    await expect.poll(() => codeMode.getAttribute('aria-pressed')).toBe('false')

    const roster = sidebar.locator('aside[aria-label="Bot workspace"]')
    await roster.waitFor({ state: 'visible', timeout: 15_000 })
    await expect.poll(() => roster.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0)
    await expect.poll(() => page.locator('section[aria-label="Bot workspace"]').count()).toBe(0)
    const firstRow = roster.locator(`[data-bot-id="${firstBot.id}"]`)
    const secondRow = roster.locator(`[data-bot-id="${secondBot.id}"]`)
    await firstRow.waitFor({ state: 'visible', timeout: 15_000 })
    await secondRow.waitFor({ state: 'visible', timeout: 15_000 })
    const firstPortrait = firstRow.locator('[data-character] > span')
    await expect.poll(() => firstPortrait.count()).toBe(1)
    await expect.poll(() => firstPortrait.isVisible()).toBe(true)
    expect(await firstPortrait.evaluate(element => getComputedStyle(element).animationName)).not.toBe('none')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect.poll(() => firstPortrait.evaluate(element => getComputedStyle(element).animationName)).toBe('none')
    await page.emulateMedia({ reducedMotion: 'no-preference' })

    const firstDetail = page.locator(`section[aria-label="${firstBot.name}"]`)
    await expect.poll(() => firstRow.getAttribute('aria-current')).toBe('page')
    const selectedRow = firstRow.locator('..')
    expect(await selectedRow.evaluate(row => getComputedStyle(row).boxShadow)).toBe('none')
    expect(await selectedRow.evaluate(row => getComputedStyle(row).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)')
    await expect.poll(() => firstDetail.locator('[data-conversation-session]').getAttribute('data-conversation-session'))
      .toBe(firstBot.sessionId)
    await expect.poll(() => firstDetail.locator('[data-composer-placement="bottom"]').count()).toBe(1)
    const folder = roster.getByRole('button', { name: 'General', exact: true })
    const search = roster.getByRole('textbox', { name: 'Search bots' })
    await folder.click()
    await expect.poll(() => folder.getAttribute('aria-expanded')).toBe('false')
    await folder.getByText('2', { exact: true }).waitFor({ state: 'visible' })
    await expect.poll(() => firstRow.count()).toBe(0)
    await expect.poll(() => firstDetail.locator('[data-conversation-session]').getAttribute('data-conversation-session'))
      .toBe(firstBot.sessionId)
    const collapsedFolderSnapshot = await captureStableAria(
      page, '[data-yh-part="sidebar"] [aria-labelledby="yharness-bots-group-0"]', scaffold.workspaceCwd,
    )
    await codeMode.click()
    await expect.poll(() => roster.count()).toBe(0)
    await botsMode.click()
    await expect.poll(() => folder.getAttribute('aria-expanded')).toBe('false')
    await search.fill(firstBot.name)
    await expect.poll(() => folder.getAttribute('aria-expanded')).toBe('true')
    await firstRow.waitFor({ state: 'visible' })
    await search.clear()
    await expect.poll(() => folder.getAttribute('aria-expanded')).toBe('false')
    await folder.focus()
    await folder.press('Space')
    await firstRow.waitFor({ state: 'visible' })
    await expect.poll(() => folder.getAttribute('aria-expanded')).toBe('true')
    await roster.getByRole('button', { name: 'Bot workspace options', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Edit avatar', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'Customize avatar' })
    await editor.getByRole('tab', { name: 'Character' }).waitFor()
    await editor.getByRole('radio', { name: 'Amber' }).click()
    await expect.poll(() => editor.locator('[data-character][data-accent="amber"]').count()).toBeGreaterThan(1)
    await editor.getByRole('button', { name: 'Save character' }).click()
    await editor.waitFor({ state: 'hidden' })
    await expect.poll(async () => (await scaffold.ctx.bots.list({})).bots.find(bot => bot.id === firstBot.id)?.accent).toBe('amber')
    await expect.poll(() => firstDetail.locator('[data-conversation-session]').getAttribute('data-conversation-session'))
      .toBe(firstBot.sessionId)
    await firstDetail.getByRole('button', { name: /^Select model/ }).waitFor()
    const composer = firstDetail.locator('[data-yh-part="composer-controls"]')
    await expect.poll(async () => {
      const bounds = await composer.boundingBox()
      return bounds === null ? null : page.viewportSize()!.height - (bounds.y + bounds.height)
    }).toBeLessThan(100)

    await firstDetail.getByRole('button', { name: 'Bot options', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Edit bot profile', exact: true }).click()
    const profileDialog = page.getByRole('dialog', { name: 'Edit bot profile', exact: true })
    await profileDialog.getByLabel('What it does').fill('Keeps the team informed')
    await profileDialog.getByLabel('Instructions').fill('Give clear, concise updates.')
    await profileDialog.getByLabel('Specialties').fill('research, updates')
    const profileDialogSnapshot = await captureStableAria(
      page, '[role="dialog"][aria-label="Edit bot profile"]', scaffold.workspaceCwd,
    )
    await profileDialog.getByRole('button', { name: 'Save profile', exact: true }).click()
    await profileDialog.waitFor({ state: 'hidden' })
    await expect.poll(async () => (await scaffold.ctx.bots.list({})).bots.find(bot => bot.id === firstBot.id)?.description)
      .toBe('Keeps the team informed')
    await expect.poll(() => firstDetail.locator('[data-conversation-session]').getAttribute('data-conversation-session'))
      .toBe(firstBot.sessionId)

    await roster.getByRole('button', { name: 'New bot', exact: true }).click()
    const createDialog = page.getByRole('dialog', { name: 'Create a bot', exact: true })
    await createDialog.getByLabel('Bot name').fill('Verifier')
    await createDialog.getByLabel('What it does').fill('Checks releases')
    await createDialog.getByLabel('Instructions').fill('Be thorough and concise.')
    await createDialog.getByLabel('Specialties').fill('review')
    const createDialogSnapshot = await captureStableAria(
      page, '[role="dialog"][aria-label="Create a bot"]', scaffold.workspaceCwd,
    )
    await createDialog.getByRole('button', { name: 'Cancel', exact: true }).last().click()
    await createDialog.waitFor({ state: 'hidden' })

    await roster.getByRole('button', { name: 'Bot workspace options', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Bot templates', exact: true }).click()
    const templateDialog = page.getByRole('dialog', { name: 'Bot templates', exact: true })
    await templateDialog.getByText('No shared templates yet.', { exact: true }).waitFor({ state: 'visible' })
    const templateDialogSnapshot = await captureStableAria(
      page, '[role="dialog"][aria-label="Bot templates"]', scaffold.workspaceCwd,
    )
    await templateDialog.getByRole('button', { name: 'Cancel', exact: true }).last().click()
    await templateDialog.waitFor({ state: 'hidden' })

    await firstDetail.getByRole('button', { name: 'Bot options', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Manage memories', exact: true }).click()
    const memoryDialog = page.getByRole('dialog', { name: 'Bot memory', exact: true })
    await memoryDialog.getByText('No saved memories', { exact: true }).waitFor({ state: 'visible' })
    const memoryDialogSnapshot = await captureStableAria(
      page, '[role="dialog"][aria-label="Bot memory"]', scaffold.workspaceCwd,
    )
    await memoryDialog.getByRole('button', { name: 'Close', exact: true }).last().click()
    await memoryDialog.waitFor({ state: 'hidden' })

    await firstDetail.getByRole('button', { name: 'Bot options', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Manage routines', exact: true }).click()
    const routineDialog = page.getByRole('dialog', { name: 'Bot routines', exact: true })
    await routineDialog.getByText('Morning check-in', { exact: true }).first().waitFor({ state: 'visible' })
    const routineDialogSnapshot = await captureStableAria(
      page, '[role="dialog"][aria-label="Bot routines"]', scaffold.workspaceCwd,
    )
    await routineDialog.getByRole('button', { name: 'Close', exact: true }).last().click()
    await routineDialog.waitFor({ state: 'hidden' })

    await firstDetail.getByRole('button', { name: 'Bot options', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Manage skills', exact: true }).click()
    const skillsDialog = page.getByRole('dialog', { name: 'Bot skills', exact: true })
    const selectedSkills = skillsDialog.getByRole('radio', { name: 'Only selected skills', exact: true })
    await selectedSkills.check()
    await skillsDialog.getByRole('button', { name: 'Save skills', exact: true }).click()
    await skillsDialog.waitFor({ state: 'hidden' })
    await firstDetail.getByRole('button', { name: 'Bot options', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Manage skills', exact: true }).click()
    await expect.poll(() => selectedSkills.isChecked()).toBe(true)
    await skillsDialog.getByRole('button', { name: 'Close', exact: true }).last().click()
    await skillsDialog.waitFor({ state: 'hidden' })

    await secondRow.click()
    const secondDetail = page.locator(`section[aria-label="${secondBot.name}"]`)
    await expect.poll(() => secondRow.getAttribute('aria-current')).toBe('page')
    await expect.poll(() => firstRow.getAttribute('aria-current')).toBeNull()
    await expect.poll(() => secondDetail.locator('[data-conversation-session]').getAttribute('data-conversation-session'))
      .toBe(secondBot.sessionId)
    await expect.poll(() => secondDetail.locator('[data-composer-placement="bottom"]').count()).toBe(1)
    await secondDetail.getByRole('textbox', { name: 'Message ' + secondBot.name, exact: true }).waitFor()
    await secondDetail.getByRole('button', { name: 'Bot options', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Imported Grok chat', exact: true }).click()
    const historyDialog = page.getByRole('dialog', { name: 'Imported Grok chat' })
    const sourceSelect = historyDialog.getByLabel('History source')
    await expect.poll(() => sourceSelect.inputValue()).toBe('primary')
    await historyDialog.getByText('Recovered question', { exact: true }).waitFor()
    await historyDialog.getByText('Recovered answer', { exact: true }).waitFor()
    await historyDialog.getByText('Recovered tool record', { exact: true }).waitFor()
    await historyDialog.getByText('Archive owner', { exact: true }).waitFor()
    await historyDialog.getByText('Orbit historian', { exact: true }).waitFor()
    await historyDialog.getByText('Author Original author', { exact: true }).waitFor()
    await historyDialog.getByText('Archive tool', { exact: true }).waitFor()
    await historyDialog.getByText('Some records could not be recovered from this source.').waitFor()
    await historyDialog.getByText('Unknown time', { exact: true }).first().waitFor()
    await historyDialog.getByText('Incomplete source record', { exact: true }).waitFor()
    await expect.poll(() => historyDialog.locator('time').count()).toBe(1)
    await sourceSelect.selectOption('supplement')
    await historyDialog.getByText('Supplemental record', { exact: true }).waitFor()
    await historyDialog.getByText('Recovered collaborator', { exact: true }).waitFor()
    await historyDialog.getByText('Unknown time', { exact: true }).waitFor()
    await expect.poll(() => historyDialog.getByText('Recovered question', { exact: true }).count()).toBe(0)
    await sourceSelect.selectOption('primary')
    const archiveSearch = historyDialog.getByRole('searchbox', { name: 'Search imported messages', exact: true })
    await archiveSearch.fill('archive')
    await historyDialog.getByRole('status').getByText('2 of 3 messages').waitFor()
    await expect.poll(() => historyDialog.getByText('Recovered answer', { exact: true }).count()).toBe(0)
    if (CAPTURE_HISTORY) {
      const media = await mkdtemp(join(tmpdir(), 'dsh-bot-history-media-'))
      const viewport = page.viewportSize()
      for (const theme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
        await page.locator('body[data-ds-dark-theme]').waitFor({ state: theme === 'dark' ? 'visible' : 'detached' })
        for (const width of [1440, 480]) {
          await page.setViewportSize({ width, height: 900 })
          await page.screenshot({ path: join(media, `imported-chat-${width}-${theme}.png`), animations: 'disabled' })
        }
      }
      if (viewport !== null) await page.setViewportSize(viewport)
      console.log(`Imported Bot chat media: ${media}`)
    }
    await sourceSelect.selectOption('supplement')
    await historyDialog.getByRole('status').getByText('No matches in this source.').waitFor()
    await archiveSearch.clear()
    await historyDialog.getByText('Supplemental record', { exact: true }).waitFor()
    await sourceSelect.selectOption('primary')
    const historyDialogSnapshot = await captureStableAria(
      page, '[role="dialog"][aria-label="Imported Grok chat"]', scaffold.workspaceCwd,
    )
    await historyDialog.getByRole('button', { name: 'Close', exact: true }).last().click()
    await historyDialog.waitFor({ state: 'hidden' })
    await expect.poll(() => secondDetail.locator('[data-conversation-session]').getAttribute('data-conversation-session'))
      .toBe(secondBot.sessionId)

    // Returning to the first row must reuse its original Session, not create
    // a new Conversation occurrence or move the roster selection elsewhere.
    await firstRow.click()
    await expect.poll(() => firstRow.getAttribute('aria-current')).toBe('page')
    await expect.poll(() => firstDetail.locator('[data-conversation-session]').getAttribute('data-conversation-session'))
      .toBe(firstBot.sessionId)

    await codeMode.click()
    await expect.poll(() => codeMode.getAttribute('aria-pressed')).toBe('true')
    await expect.poll(() => botsMode.getAttribute('aria-pressed')).toBe('false')
    await expect.poll(() => roster.count()).toBe(0)
    await expect.poll(() => page.locator('section[aria-label="Bot workspace"]').count()).toBe(0)
    await expect.poll(() => sidebar.locator('[data-yh-part="new-session"]').isVisible()).toBe(true)

    await botsMode.click()
    await expect.poll(() => botsMode.getAttribute('aria-pressed')).toBe('true')
    await expect.poll(() => roster.isVisible()).toBe(true)
    await expect.poll(() => firstRow.getAttribute('aria-current')).toBe('page')
    await expect.poll(() => firstDetail.locator('[data-conversation-session]').getAttribute('data-conversation-session'))
      .toBe(firstBot.sessionId)

    await roster.getByRole('button', { name: 'App access', exact: true }).click()
    const apps = page.getByRole('dialog', { name: 'Connected apps', exact: true })
    await apps.getByText('Choose which connected apps Scout can use.', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await apps.waitFor({ state: 'hidden' })

    const panels = sidebar.getByRole('navigation', { name: 'Global panels' })
    const automations = panels.getByRole('button', { name: 'Automation tasks', exact: true })
    expect(await automations.textContent()).toBe('Automation tasks')
    const codeMap = sidebar.getByRole('button', { name: 'Code map', exact: true })
    await codeMap.hover()
    const hint = page.getByRole('tooltip').filter({ hasText: 'Code map' })
    await hint.waitFor()
    expect(await hint.evaluate(node => node.getBoundingClientRect().height)).toBeLessThanOrEqual(46)
    await automations.press('Enter')
    await page.getByRole('heading', { name: 'Automation tasks', exact: true }).waitFor()
    await botsMode.click()
    await expect.poll(() => firstRow.getAttribute('aria-current')).toBe('page')
    await expect.poll(() => firstDetail.locator('[data-conversation-session]').getAttribute('data-conversation-session'))
      .toBe(firstBot.sessionId)

    await compareOrRefreshGolden(
      UI_EXPECTED,
      [
        await captureStableAria(page, '[data-yh-sidebar-section="projects"]', scaffold.workspaceCwd),
        await captureStableAria(page, '[data-yh-part="sidebar"] aside[aria-label="Bot workspace"]', scaffold.workspaceCwd),
        collapsedFolderSnapshot,
        await captureStableAria(page, `section[aria-label="${firstBot.name}"]`, scaffold.workspaceCwd),
        templateDialogSnapshot,
        memoryDialogSnapshot,
        profileDialogSnapshot,
        createDialogSnapshot,
        routineDialogSnapshot,
        historyDialogSnapshot,
      ].join('\n'),
      MODE,
    )
    await roster.getByRole('button', { name: 'New bot', exact: true }).click()
    await createDialog.getByLabel('Bot name').fill('Verifier')
    await createDialog.getByLabel('What it does').fill('Checks releases')
    await createDialog.getByLabel('Instructions').fill('Be thorough and concise.')
    await createDialog.getByLabel('Specialties').fill('review')
    await createDialog.getByRole('button', { name: 'Create bot', exact: true }).click()
    await createDialog.waitFor({ state: 'hidden' })
    await expect.poll(async () => (await scaffold.ctx.bots.list({})).bots.find(bot => bot.name === 'Verifier')?.description)
      .toBe('Checks releases')
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it('renders the recovered Grok chat inline without replacing the live Bot conversation', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-grok-history-inline'))
    const botsMode = page.getByRole('button', { name: 'Bots', exact: true })
    if (await botsMode.getAttribute('aria-pressed') !== 'true') await botsMode.click()
    const roster = page.locator('[data-yh-part="sidebar"] aside[aria-label="Bot workspace"]')
    const firstRow = roster.locator(`[data-bot-id="${firstBot.id}"]`)
    const secondRow = roster.locator(`[data-bot-id="${secondBot.id}"]`)
    await secondRow.click()
    const secondDetail = page.locator(`section[aria-label="${secondBot.name}"]`)
    await expect.poll(() => secondDetail.locator('[data-conversation-session]').getAttribute('data-conversation-session'))
      .toBe(secondBot.sessionId)
    const composer = secondDetail.getByRole('textbox', { name: 'Message ' + secondBot.name, exact: true })
    await composer.waitFor()
    const inline = secondDetail.locator('section[aria-label="Imported Grok chat"]')
    await inline.getByRole('button', { name: 'Show history', exact: true }).waitFor()
    expect(await inline.getByText('Recovered question', { exact: true }).count()).toBe(0)

    await composer.fill('Keep this draft while I inspect the recovery.')
    await inline.getByRole('button', { name: 'Show history', exact: true }).click()
    await inline.getByText('Recovered question', { exact: true }).waitFor()
    await inline.getByText('Recovered answer', { exact: true }).waitFor()
    const sourceSelect = inline.getByRole('combobox', { name: 'History source' })
    await sourceSelect.selectOption('supplement')
    await inline.getByText('Supplemental record', { exact: true }).waitFor()
    await inline.getByText('Some records could not be recovered from this source.', { exact: true }).waitFor()
    expect(await composer.textContent()).toContain('Keep this draft while I inspect the recovery.')
    await sourceSelect.selectOption('primary')
    await inline.getByText('Recovered question', { exact: true }).waitFor()
    await expect.poll(() => secondDetail.locator('[data-composer-placement="bottom"]').count()).toBe(1)

    if (INLINE_VISUAL_DIR !== undefined) {
      await mkdir(INLINE_VISUAL_DIR, { recursive: true })
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
      await page.locator('body[data-ds-dark-theme]').waitFor({ state: 'visible' })
      await page.screenshot({
        path: join(INLINE_VISUAL_DIR, 'desktop-dark.png'), fullPage: true, animations: 'disabled',
      })
      await page.setViewportSize({ width: 480, height: 900 })
      await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
      await page.locator('body[data-ds-dark-theme]').waitFor({ state: 'detached' })
      await page.screenshot({
        path: join(INLINE_VISUAL_DIR, 'narrow-light.png'), fullPage: true, animations: 'disabled',
      })
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
      await page.locator('body[data-ds-dark-theme]').waitFor({ state: 'visible' })
    }

    await firstRow.click()
    await expect.poll(() => page.locator(`section[aria-label="${firstBot.name}"] [data-conversation-session]`)
      .getAttribute('data-conversation-session')).toBe(firstBot.sessionId)
    await secondRow.click()
    await expect.poll(() => page.locator(`section[aria-label="${secondBot.name}"] [data-conversation-session]`)
      .getAttribute('data-conversation-session')).toBe(secondBot.sessionId)
    const returnedDetail = page.locator(`section[aria-label="${secondBot.name}"]`)
    expect(await returnedDetail.getByRole('textbox', { name: 'Message ' + secondBot.name, exact: true }).textContent())
      .toContain('Keep this draft while I inspect the recovery.')
    expect(await returnedDetail.locator('section[aria-label="Imported Grok chat"]')
      .getByText('Recovered question', { exact: true }).count()).toBe(0)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it('opens previous agent work beside the Bot and keeps its conversation selected', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-bot-agent-chat'))
    const mode = page.getByRole('button', { name: 'Bots', exact: true })
    if (await mode.getAttribute('aria-pressed') !== 'true') await mode.click()
    await page.locator(`[data-bot-id="${firstBot.id}"]`).click()
    const parent = scaffold.ctx.sessions.get(firstBot.sessionId)
    if (parent === undefined) throw new Error('The Bot session is unavailable.')
    const detail = page.getByRole('region', { name: firstBot.name, exact: true })
    await detail.waitFor()
    const agents = detail.getByRole('button', { name: /^Agents, /u })
    expect(await agents.count()).toBe(0)

    const createdAt = Date.now()
    const child = scaffold.ctx.sessions.create(SessionId('bot-workspace-reviewer'), {
      meta: { cwd: scaffold.workspaceCwd, parentSession: parent.id, createdAt, origin: 'subagent', delegationDepth: 1 },
    })
    const answer = 'All three settings views fit at the narrow window size.'
    child.append('turn/start', { turn: 1 })
    child.append('subagent/descriptor', snapshotSubagentDescriptor({
      mode: 'one-shot', provider: 'spawn', label: 'Review settings layout',
    }))
    child.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'Review the settings layouts.' }],
    }), { surfaceOp: 'append' })
    child.append('step/start', { turn: 1, step: 1 })
    child.append('assistant/message', {
      stream: [], turn: 1, step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: answer }], source: { provider: 'fixture', model: 'review' },
      }),
    }, { surfaceOp: 'append' })
    child.append('step/end', { turn: 1, step: 1 })
    child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await scaffold.ctx.sessions.flush(child)
    parent.append('subagent/catalog', {
      version: 0, childId: child.id, childCreatedAt: createdAt, mode: 'one-shot', label: 'Review settings layout',
    })
    await scaffold.ctx.sessions.flush(parent)

    await agents.click()
    expect(await page.getByRole('treeitem', { name: /^Review settings layout/u }).count()).toBe(0)
    await page.getByRole('button', { name: 'Previous agents (1)', exact: true }).click()
    const reviewer = page.getByRole('treeitem', { name: /^Review settings layout/u })
    await reviewer.click()
    const sidebarChat = page.locator('[data-sidebar-chat]')
    await sidebarChat.getByText(answer, { exact: true }).waitFor()
    await expect.poll(() => detail.locator('[data-conversation-session]').getAttribute('data-conversation-session'))
      .toBe(firstBot.sessionId)
    expect(scaffold.ctx.agents.get(child.id)).toBeUndefined()
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('creates a folder, moves a Bot by dragging, and deletes only the confirmed Bot', async () => {
    const temporary = (await scaffold.ctx.bots.create({
      name: 'Temporary Bot', identity: 'agent', cwd: scaffold.workspaceCwd,
    })).bot
    const sidebar = page.locator('[data-yh-part="sidebar"]')
    const botsMode = sidebar.getByRole('button', { name: 'Bots', exact: true })
    if (await botsMode.getAttribute('aria-pressed') !== 'true') await botsMode.click()
    const roster = sidebar.locator('aside[aria-label="Bot workspace"]')
    const row = roster.locator(`[data-bot-id="${temporary.id}"]`)
    const actions = roster.getByRole('button', { name: 'Bot actions for Temporary Bot', exact: true })
    const confirm = page.getByRole('dialog', { name: 'Delete Temporary Bot?' })
    await roster.getByRole('region', { name: 'General', exact: true }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add bot folder', exact: true }).click()
    const folderDialog = page.getByRole('dialog', { name: 'Create a folder' })
    await folderDialog.getByRole('textbox', { name: 'Folder name' }).fill('Temporary folder')
    await folderDialog.getByRole('button', { name: 'Create folder', exact: true }).click()
    const folder = roster.getByRole('region', { name: 'Temporary folder', exact: true })
    await folder.waitFor()
    await row.locator('..').dragTo(folder.getByRole('button', { name: 'Temporary folder', exact: true }))
    await expect.poll(async () => (await scaffold.ctx.bots.list({})).bots.find(bot => bot.id === temporary.id)?.group)
      .toBe('Temporary folder')
    await folder.locator(`[data-bot-id="${temporary.id}"]`).waitFor()
    const openDelete = async () => {
      await row.hover()
      await actions.click()
      await page.getByRole('menuitem', { name: 'Delete bot', exact: true }).click()
      await confirm.waitFor({ state: 'visible' })
    }

    await row.click()
    await openDelete()
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click()
    await row.waitFor({ state: 'visible' })
    await expect.poll(async () => (await scaffold.ctx.bots.list({ includeHidden: true })).bots.some(bot => bot.id === temporary.id))
      .toBe(true)
    await openDelete()
    await confirm.getByRole('button', { name: 'Delete bot', exact: true }).click()
    await expect.poll(async () => await confirm.isVisible()
      ? (await confirm.getByRole('alert').allTextContents()).join(' ') || 'pending'
      : 'closed', { timeout: 10_000 }).toBe('closed')
    await row.waitFor({ state: 'detached' })
    await expect.poll(async () => (await scaffold.ctx.bots.list({ includeHidden: true })).bots.some(bot => bot.id === temporary.id))
      .toBe(false)
    await page.reload({ waitUntil: 'load' })
    if (await botsMode.getAttribute('aria-pressed') !== 'true') await botsMode.click()
    await roster.locator(`[data-bot-id="${firstBot.id}"]`).waitFor({ state: 'visible' })
    expect(await row.count()).toBe(0)
  }, 60_000)

  it('shows Cloud and Mac access in the same Bot chat without submitting a message', async () => {
    const cloudPage = await newEnglishPage(browser)
    try {
      // The desktop preload normally marks this document before Client boot.
      await cloudPage.addInitScript(() => {
        const mark = (): void => { document.documentElement.setAttribute('data-cloud-desktop', '') }
        if (document.documentElement === null) document.addEventListener('DOMContentLoaded', mark, { once: true })
        else mark()
      })
      let folder: string | null = null
      let ready = false
      await cloudPage.route('**/api/mac-files/chat-status?session=*', async (route) => {
        const session = new URL(route.request().url()).searchParams.get('session')
        await route.fulfill(ready && session === firstBot.sessionId
          ? { json: { online: true, folder } }
          : { status: 404, json: { error: 'not-found' } })
      })
      await cloudPage.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await cloudPage.getByRole('button', { name: 'Bots', exact: true }).click()
      const sidebar = cloudPage.locator('[data-yh-part="sidebar"]')
      await sidebar.locator(`[data-bot-id="${firstBot.id}"]`).click()
      const environment = cloudPage.getByRole('button', { name: 'Cloud + This Mac', exact: true })
      await cloudPage.getByRole('button', { name: 'Cloud', exact: true }).waitFor()
      ready = true
      await environment.click()
      await cloudPage.getByText('No folder approved for this chat', { exact: true }).waitFor()
      await cloudPage.getByRole('menuitem', { name: 'Ask to add a Mac folder', exact: true }).click()
      const draft = cloudPage.locator('[data-composer-input]')
      await expect.poll(() => draft.textContent()).toBe('Request read-only access to a folder on This Mac for this chat.')
      folder = 'Project Notes'
      await environment.click()
      await cloudPage.getByText('Read-only: Project Notes', { exact: true }).waitFor()
      expect(await cloudPage.getByRole('menuitem', { name: 'Ask to add a Mac folder', exact: true }).isDisabled()).toBe(true)
      await compareOrRefreshGolden(
        fileURLToPath(new URL('./expected/bot-workspace/environment.expected.md', import.meta.url)),
        await captureStableAria(cloudPage, '[role="menu"]', scaffold.workspaceCwd), MODE,
      )
      await cloudPage.keyboard.press('Escape')
      await expect.poll(() => draft.textContent()).toBe('Request read-only access to a folder on This Mac for this chat.')
    } finally {
      await cloudPage.close()
    }
  })

  it('shows the project and bot sections at the same sidebar width', async () => {
    const visualPage = await newEnglishPage(browser, 820)
    const screenshotDir = process.env.YH_SIDEBAR_SCREENSHOTS
    const existingProviders = new Set(scaffold.ctx.llm.listProviders().map(provider => provider.id))
    const fixtureProviders = Object.keys(pickerFixtureModels).filter(provider => !existingProviders.has(provider))
    const disposePickerFixture = scaffold.ctx.llm.registerAdapter(fixtureProviders, new SidebarPickerFixture())
    try {
      const project = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd, 'Acme checkout')
      const sessionId = SessionId('sidebar-visual-review')
      await scaffold.ctx.sessionController.create({ sessionId, workspaceId: project.id }, new AbortController().signal)
      await scaffold.ctx.sessionController.rename({ sessionId, title: 'Validate checkout keyboard navigation and search' })
      await scaffold.ctx.sessionController.selectModel({ sessionId, provider: 'sidebar-codex-example', model: 'agent-example' })
      const session = scaffold.ctx.sessions.get(sessionId)
      if (session === undefined) throw new Error('Cannot retain the sidebar screenshot session')
      session.append('turn/start', { turn: 1 })
      session.append('user/message', createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 'Check keyboard navigation.' }],
      }), { surfaceOp: 'append' })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await scaffold.ctx.sessions.flush(session)

      await visualPage.emulateMedia({ colorScheme: 'dark' })
      await visualPage.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      const sidebar = visualPage.locator('[data-yh-part="sidebar"]')
      const projects = sidebar.locator('[data-yh-sidebar-section="projects"]')
      const bots = sidebar.locator('[data-yh-sidebar-section="bots"]')
      const capture = async (name: string) => {
        if (screenshotDir !== undefined) {
          await mkdir(screenshotDir, { recursive: true })
          await sidebar.screenshot({ path: join(screenshotDir, name + '.png'), animations: 'disabled' })
        }
      }
      const collapsed = () => sidebar.evaluate(element => element.scrollWidth - element.clientWidth)
      const projectRow = projects.getByRole('treeitem', { name: /Acme checkout/u })
      await projectRow.waitFor()
      const projectSession = projects.getByText('Validate checkout keyboard navigation and search', { exact: true })
      await expect.poll(async () => {
        if (await projectSession.isVisible()) return true
        if (await projectRow.getAttribute('aria-expanded') === 'false') await projectRow.getByText('Acme checkout').click()
        return projectSession.isVisible()
      }).toBe(true)
      await expect.poll(collapsed).toBe(0)
      const width = (await sidebar.boundingBox())?.width
      await capture('projects-dark')
      await sidebar.getByRole('button', { name: 'Search', exact: true }).click()
      const search = projects.getByPlaceholder('Search session names')
      await expect.poll(() => search.getAttribute('tabindex')).toBe('0')
      await visualPage.keyboard.press('Escape')

      await bots.getByRole('button', { name: 'Toggle bots section' }).click()
      await bots.getByText(firstBot.name, { exact: true }).first().waitFor()
      expect(await projects.getByRole('button', { name: 'Projects', exact: true }).getAttribute('aria-pressed')).toBe('true')
      await capture('combined-dark')
      await bots.getByRole('button', { name: 'Toggle bots section' }).click()

      await bots.getByRole('button', { name: 'Bots', exact: true }).click()
      await bots.getByText(firstBot.name, { exact: true }).first().waitFor()
      expect((await sidebar.boundingBox())?.width).toBe(width)
      await expect.poll(collapsed).toBe(0)
      const portrait = bots.locator(`[data-bot-id="${firstBot.id}"]`).getByRole('img', { name: firstBot.name, exact: true })
      expect(await portrait.boundingBox()).toMatchObject({ width: 32, height: 32 })
      const backgroundColor = () => bots.locator('aside[aria-label="Bot workspace"]').evaluate(
        node => getComputedStyle(node).backgroundColor,
      )
      const sidebarColor = () => sidebar.evaluate(node => getComputedStyle(node).backgroundColor)
      expect(await backgroundColor()).toBe(await sidebarColor())
      await capture('bots-dark')

      await visualPage.emulateMedia({ colorScheme: 'light' })
      await expect.poll(() => visualPage.locator('body').getAttribute('data-ds-dark-theme')).toBeNull()
      expect(await backgroundColor()).toBe(await sidebarColor())
      await capture('bots-light')
      await projects.getByRole('button', { name: 'Projects', exact: true }).click()
      await projects.getByText('Acme checkout').waitFor()
      await capture('projects-light')

      await visualPage.emulateMedia({ colorScheme: 'dark' })
      await expect.poll(() => visualPage.locator('body').getAttribute('data-ds-dark-theme')).not.toBeNull()
      await projects.getByText('Validate checkout keyboard navigation and search', { exact: true }).click()
      await visualPage.getByRole('button', { name: /^Select model/u }).click()
      const picker = visualPage.getByRole('menu', { name: 'Provider, model, reasoning effort, and speed', exact: true })
      await picker.getByRole('searchbox', { name: 'Search providers and models…' }).fill('example')
      await picker.getByText('Code review example', { exact: true }).waitFor()
      await picker.getByText('Build example', { exact: true }).waitFor()
      if (screenshotDir !== undefined) {
        await picker.screenshot({ path: join(screenshotDir, 'model-search.png'), animations: 'disabled' })
      }
      await visualPage.keyboard.press('Escape')
      await visualPage.locator('[data-sidebar-right-expand]').click()
      const terminalGuide = visualPage.locator('[data-sidebar-right-guide-entry="terminal"]')
      await terminalGuide.getByRole('button', { name: /^New terminal/u }).click()
      await visualPage.locator('.xterm-rows:visible').waitFor()
      const originalShell = scaffold.ctx.terminalController.list(sessionId)[0]
      expect(originalShell?.state).toBe('running')
      await visualPage.getByRole('button', { name: 'Settings', exact: true }).click()
      const settings = visualPage.getByRole('dialog', { name: 'Settings', exact: true })
      await settings.getByRole('button', { name: 'Models', exact: true }).click()
      const runtimes = settings.getByRole('region', { name: 'Native agents', exact: true })
      await runtimes.getByText('Claude Code', { exact: true }).waitFor()
      await runtimes.getByText('ChatGPT subscription', { exact: true }).waitFor()
      const claudeMode = runtimes.getByRole('tablist', { name: 'Claude Code launch mode', exact: true })
      const codexMode = runtimes.getByRole('tablist', { name: 'Codex launch mode', exact: true })
      await expect.poll(() => claudeMode.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected')).toBe('true')
      await claudeMode.getByRole('tab', { name: 'CLI', exact: true }).click()
      await expect.poll(() => claudeMode.getByRole('tab', { name: 'CLI', exact: true }).getAttribute('aria-selected')).toBe('true')
      expect(await codexMode.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected')).toBe('true')
      const host = scaffold.ctx.settings.describe().find(row => row.ns === 'terminal-controller')
      expect(host?.value).toMatchObject({ claudeLaunchMode: 'cli', codexLaunchMode: 'chat' })
      if (screenshotDir !== undefined) {
        await runtimes.screenshot({ path: join(screenshotDir, 'native-agent-settings.png'), animations: 'disabled' })
      }
      await visualPage.keyboard.press('Escape')
      await settings.waitFor({ state: 'hidden' })
      const executable = join(scaffold.workspaceCwd, 'fixture-claude')
      await writeFile(executable, "#!/bin/sh\nprintf 'CLAUDE_FIXTURE:%s\\n' \"$PWD\"\nsleep 30\n", { mode: 0o700 })
      const subprocess = scaffold.ctx.agents.get(sessionId)?.ctx.get('subprocess')
      if (subprocess === undefined) throw new Error('Session subprocess provider is missing')
      const resolve = subprocess.resolveExecutable.bind(subprocess)
      using _lookup = vi.spyOn(subprocess, 'resolveExecutable').mockImplementation((command, env, signal) =>
        command === 'claude' ? Promise.resolve(executable) : resolve(command, env, signal))
      await visualPage.locator('[data-dockkit-add-tab]').click()
      await terminalGuide.getByRole('button', { name: 'Choose shell', exact: true }).click()
      await visualPage.getByRole('menuitem', { name: 'Start Claude Code', exact: true }).click()
      await expect.poll(async () => {
        const screen = visualPage.locator('.xterm-rows:visible')
        if (await screen.count() > 0) return (await screen.allTextContents()).join('\n')
        return (await visualPage.locator('[data-yh-part="sidebar-right"], [role="menu"]').allTextContents()).join('\n')
      }, { timeout: 8000 }).toContain('CLAUDE_FIXTURE:')
      const stillRunning = scaffold.ctx.terminalController.list(sessionId).find(item => item.id === originalShell?.id)
      expect(stillRunning?.state).toBe('running')
      if (screenshotDir !== undefined) {
        await visualPage.locator('[data-sidebar-terminal]:visible').screenshot({ path: join(screenshotDir, 'native-cli.png') })
      }

      await visualPage.locator('[data-dockkit-add-tab]').click()
      await terminalGuide.getByRole('button', { name: 'Choose shell', exact: true }).click()
      await visualPage.getByRole('menuitem', { name: 'Start Codex', exact: true }).click()
      const launchedChat = visualPage.locator(`[data-conversation-session]:not([data-conversation-session="${sessionId}"]):visible`)
      await launchedChat.locator('[data-provider-id="codex-backend"]').waitFor({ timeout: 8000 })
      const launchedId = await launchedChat.getAttribute('data-conversation-session')
      if (launchedId === null) throw new Error('Codex did not open a project chat')
      expect(scaffold.ctx.sessions.get(SessionId(launchedId))?.header.cwd).toBe(scaffold.workspaceCwd)
      if (screenshotDir !== undefined) {
        await launchedChat.screenshot({ path: join(screenshotDir, 'native-chat.png'), animations: 'disabled' })
      }

    } finally {
      await visualPage.close()
      disposePickerFixture()
    }
  })

  it('creates and opens a real worker checkout under its bot', async () => {
    const git = promisify(execFile)
    const cwd = join(scaffold.workspaceCwd, 'release-repo')
    await mkdir(cwd)
    await git('git', ['-C', cwd, 'init', '--quiet'])
    await git('git', ['-C', cwd, '-c', 'user.name=Y Harness test', '-c', 'user.email=fixture@example.test',
      'commit', '--quiet', '--allow-empty', '-m', 'Start fixture repository'])
    const { stdout: base } = await git('git', ['-C', cwd, 'branch', '--show-current'])
    const owner = (await scaffold.ctx.bots.create({ name: 'Release bot', identity: 'browse', accent: 'violet', cwd })).bot
    const workerPage = await newEnglishPage(browser, 900)
    const screenshotDir = process.env.YH_SIDEBAR_SCREENSHOTS
    try {
      await workerPage.emulateMedia({ colorScheme: 'dark' })
      await workerPage.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      const sidebar = workerPage.locator('[data-yh-part="sidebar"]')
      const bots = sidebar.locator('[data-yh-sidebar-section="bots"]')
      await bots.getByRole('button', { name: 'Bots', exact: true }).click()
      const row = bots.locator(`[data-bot-id="${owner.id}"]`)
      await row.hover()
      await bots.getByRole('button', { name: 'Bot actions for Release bot', exact: true }).click()
      await workerPage.getByRole('menuitem', { name: 'Add worker', exact: true }).click()
      const dialog = workerPage.getByRole('dialog', { name: 'Create a worker checkout', exact: true })
      await dialog.getByRole('textbox', { name: 'Worker label', exact: true }).fill('Verify release checklist')
      await dialog.getByRole('button', { name: 'Create worker', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      const worker = bots.locator('[data-worker-id]').filter({ hasText: 'Verify release checklist' })
      await worker.waitFor()
      const workerId = await worker.getAttribute('data-worker-id')
      expect(workerId).not.toBeNull()
      const session = workerId === null ? undefined : scaffold.ctx.sessions.get(SessionId(workerId))
      expect(session?.header.parentSession).toBeUndefined()
      const checkout = session?.header.cwd
      if (checkout === undefined) throw new Error('The worker did not open a checkout')
      expect(checkout).not.toBe(cwd)
      const { stdout: branch } = await git('git', ['-C', checkout, 'branch', '--show-current'])
      expect(branch.trim()).not.toBe(base.trim())
      await workerPage.reload({ waitUntil: 'load' })
      const botsMode = bots.getByRole('button', { name: 'Bots', exact: true })
      if (await botsMode.getAttribute('aria-pressed') !== 'true') await botsMode.click()
      const restoredWorker = bots.getByRole('button', { name: 'Worker Verify release checklist', exact: true })
      await restoredWorker.waitFor()
      expect(await restoredWorker.getAttribute('data-worker-id')).toBe(workerId)
      const title = restoredWorker.getByText('Verify release checklist', { exact: true })
      expect(await title.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
      if (screenshotDir !== undefined) {
        await mkdir(screenshotDir, { recursive: true })
        await sidebar.screenshot({ path: join(screenshotDir, 'bot-worker.png'), animations: 'disabled' })
      }
      await restoredWorker.press('Enter')
      await workerPage.locator('[data-conversation-session]').filter({ visible: true }).waitFor()
      await expect.poll(() => workerPage.locator(`[data-conversation-session="${workerId}"]:visible`).count()).toBeGreaterThan(0)
    } finally {
      await workerPage.close()
    }
  }, 60_000)

  it('keeps the scenario fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['session.v3.jsonl'])
  })
})
