/** Browser geometry for settings, expanded plugin dialogs, and their menus under Windows caption markers. */
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { launchWebScaffold, seedSession, watchConsole } from './scaffold.ts'
import { openSettings, ZH_BROWSER_LOCALE } from './support.ts'

it('boots the macOS Cloud workspace with a compact titled header and browser shortcuts', async () => {
  const preload = await readFile(new URL('../../desktop/lib/preload-cloud-workspace.cjs', import.meta.url), 'utf8')
  const scaffold = await launchWebScaffold({})
  try {
    const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
    const fixture = await readFile(new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url), 'utf8')
    const sessionId = await seedSession(scaffold, fixture, 'caption-overlays-session')
    await workspace.attachSession(sessionId)
    const title = 'Native caption session'
    await scaffold.ctx.sessionController.rename({ sessionId, title })
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport: { width: 1512, height: 949 }, locale: 'en' })
      await page.addInitScript({ content: `(() => {
        const require = () => ({ ipcRenderer: { on() {} } });
        const process = { platform: 'darwin', isMainFrame: true, argv: [] };
        const exports = {};
        ${preload}
      })()` })
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      expect(await page.locator('html').getAttribute('data-platform')).toBe('darwin')
      expect(await page.locator('html').getAttribute('data-cloud-desktop')).toBe('')
      const frame = page.locator('[data-yh-part="frame"]')
      await frame.waitFor()
      expect((await frame.boundingBox())?.y).toBe(0)
      const session = page.getByRole('treeitem').filter({ has: page.getByText(title, { exact: true }) })
      await session.waitFor()
      await session.click()
      const header = page.locator('[data-yh-part="conversation-header"]')
      await header.waitFor({ state: 'visible' })
      const headerGeometry = async () => {
        const box = await header.boundingBox()
        return box === null ? null : { y: Math.round(box.y), height: Math.round(box.height) }
      }
      await expect.poll(headerGeometry).toEqual({ y: 0, height: 48 })
      expect(await header.getAttribute('data-window-drag')).not.toBeNull()
      expect(await page.locator('[data-window-drag]').count()).toBeGreaterThan(1)

      const collapse = page.getByRole('button', { name: 'Collapse sidebar', exact: true })
      await collapse.click()
      await page.locator('[data-sidebar-collapsed="true"]').waitFor()
      const reopen = page.locator('[data-shell-leading]').getByRole('button', { name: 'Open sidebar', exact: true })
      await reopen.waitFor({ state: 'visible' })
      await reopen.click()
      await collapse.waitFor({ state: 'visible' })
      await expect.poll(headerGeometry).toEqual({ y: 0, height: 48 })

      for (const fullscreen of [true, false]) {
        await page.evaluate(value => document.documentElement.toggleAttribute('data-fullscreen', value), fullscreen)
        await expect.poll(async () => (await frame.boundingBox())?.y).toBe(0)
        await expect.poll(headerGeometry).toEqual({ y: 0, height: 48 })
      }
      expect(await page.getByRole('button', { name: 'New session', exact: true }).first().isVisible()).toBe(true)
    } finally { await browser.close() }
  } finally { await scaffold.close() }
})

it('keeps settings and expanded plugin dialogs clear of the Windows caption across fullscreen transitions', async () => {
  const scaffold = await launchWebScaffold({
    profile: { packages: [] },
    extraOverlayPath: fileURLToPath(new URL('./pin-browse-picker.overlay.yml', import.meta.url)),
  })
  try {
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport: { width: 520, height: 600 }, locale: ZH_BROWSER_LOCALE })
      const console = watchConsole(page)
      await page.goto(scaffold.authenticatedUrl)
      await page.waitForSelector('[class*="frame"]')
      await page.evaluate(() => {
        document.documentElement.setAttribute('data-windows-titlebar', '')
        document.documentElement.style.setProperty('--dsh-windows-titlebar-height', '40px')
      })
      const reopenSidebar = page.getByRole('button', { name: '\u{6253}\u{5F00}\u{4FA7}\u{8FB9}\u{680F}', exact: true })
      if (await reopenSidebar.isVisible()) await reopenSidebar.click()
      await openSettings(page, 'zh')
      const settings = page.getByRole('dialog', { name: '\u{8BBE}\u{7F6E}', exact: true })
      const settingsMask = settings.locator('..').locator(':scope > [aria-hidden="true"]')
      for (const fullscreen of [false, true, false]) {
        await page.evaluate(value => document.documentElement.toggleAttribute('data-fullscreen', value), fullscreen)
        const margin = fullscreen ? 24 : 60
        await expect.poll(async () => (await settings.boundingBox())?.y).toBe(margin)
        expect((await settings.boundingBox())?.height).toBe(600 - 2 * margin)
        expect((await settingsMask.boundingBox())?.y).toBe(fullscreen ? 0 : 40)
        expect((await settings.locator('..').boundingBox())?.height).toBe(600)
      }
      expect(await page.evaluate(() => document.elementFromPoint(300, 20)?.getAttribute('role'))).toBe('presentation')
      await page.mouse.click(300, 20)
      expect(await settings.isVisible()).toBe(true)
      await settings.getByRole('button', { name: '\u{5DE5}\u{4F5C}\u{533A}\u{5185}\u{4FEE}\u{6539}', exact: true }).click()
      const menu = page.getByRole('menu')
      await menu.waitFor()
      const menuRect = await menu.boundingBox()
      expect(menuRect?.y).toBeGreaterThanOrEqual(60)
      expect(menuRect!.y + menuRect!.height).toBeLessThanOrEqual(588)
      await page.keyboard.press('Escape')
      await menu.waitFor({ state: 'hidden' })
      expect(await settings.isVisible()).toBe(true)
      await settings.getByRole('button', { name: '\u{5173}\u{95ED}', exact: true }).click()
      if (await reopenSidebar.isVisible()) await reopenSidebar.click()
      await page.getByRole('navigation', { name: '\u{5168}\u{5C40}\u{9762}\u{677F}' }).getByRole('button', { name: '\u{63D2}\u{4EF6}', exact: true }).click()
      await page.locator('[data-plugin-panel]').getByRole('button', { name: '\u{6DFB}\u{52A0}\u{63D2}\u{4EF6}', exact: true }).click()
      const plugin = page.getByRole('dialog', { name: '\u{6DFB}\u{52A0}\u{63D2}\u{4EF6}', exact: true })
      await plugin.getByRole('button', { name: '\u{63D2}\u{4EF6}\u{5B89}\u{88C5}\u{5F15}\u{5BFC}\u{548C}\u{793A}\u{4F8B}', exact: true }).click()
      await expect.poll(() => plugin.locator('button[aria-expanded="true"]').count()).toBe(1)
      for (const fullscreen of [false, true, false]) {
        await page.evaluate(value => document.documentElement.toggleAttribute('data-fullscreen', value), fullscreen)
        const margin = fullscreen ? 24 : 60
        // The dialog is content-sized: it fills the available height only while its content needs it,
        // and otherwise stays centered inside the same clearances.
        await expect.poll(async () => {
          const box = await plugin.boundingBox()
          return box !== null && box.y >= margin && box.y + box.height <= 600 - margin
        }, { timeout: 5_000 }).toBe(true)
        expect((await plugin.locator('..').locator(':scope > [aria-hidden="true"]').boundingBox())?.y).toBe(fullscreen ? 0 : 40)
        expect(await plugin.getByRole('button', { name: '\u{5173}\u{95ED}', exact: true }).isVisible()).toBe(true)
        expect(await plugin.getByRole('button', { name: '\u{5B89}\u{88C5}', exact: true }).isVisible()).toBe(true)
      }
      await plugin.getByRole('button', { name: /^\u5B89\u88C5\u6E90/ }).click()
      const registry = page.locator('[data-install-registry]')
      await registry.waitFor()
      const registryRect = await registry.boundingBox()
      expect(registryRect!.y).toBeGreaterThanOrEqual(60)
      expect(registryRect!.y + registryRect!.height).toBeLessThanOrEqual(588)
      await page.keyboard.press('Escape')
      await registry.waitFor({ state: 'hidden' })
      expect(await plugin.isVisible()).toBe(true)
      await page.keyboard.press('Escape')
      await plugin.waitFor({ state: 'hidden' })
      for (const platform of ['darwin', 'browser']) {
        await page.evaluate((value) => {
          document.documentElement.removeAttribute('data-windows-titlebar')
          document.documentElement.removeAttribute('data-fullscreen')
          if (value === 'darwin') document.documentElement.setAttribute('data-platform', value)
          else document.documentElement.removeAttribute('data-platform')
        }, platform)
        if (await reopenSidebar.isVisible()) await reopenSidebar.click()
        await openSettings(page, 'zh')
        await expect.poll(async () => (await settings.boundingBox())?.y).toBe(platform === 'darwin' ? 68 : 24)
        expect((await settingsMask.boundingBox())?.y).toBe(0)
        await page.keyboard.press('Escape')
        await settings.waitFor({ state: 'hidden' })
      }
      expect(console.pageErrors).toEqual([])
      expect(console.warnings).toEqual([])
    } finally { await browser.close() }
  } finally { await scaffold.close() }
})
