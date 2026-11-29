/** Exercise the Compound setup form through the real browser credential Remote. */
import { credentialRef } from '@yharness/credentials'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { launchWebScaffold } from './scaffold.ts'

it('saves a fine-grained token from the Compound update panel', async () => {
  const scaffold = await launchWebScaffold({})
  const ref = credentialRef('TEST_COMPOUND_SKILLS_GITHUB_TOKEN')
  try {
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ locale: 'en-US' })
      await page.route('**/api/skill-compound.update', async (route) => {
        const saved = (await scaffold.ctx.credentials.describe(ref)).configured
        await route.fulfill({
          json: {
            vendored: '0.17.20', upstream: saved ? '0.17.20' : null, updateAvailable: false,
            repository: 'tobenwarrior/compound-skills', checkedAt: 1, error: saved ? null : 'HTTP 404',
            ...(saved ? {} : { githubCredentialRef: ref }),
          },
        })
      })
      await page.goto(scaffold.authenticatedUrl)
      await page.getByRole('button', { name: 'Could not check for Compound skills updates' }).click()
      const panel = page.getByRole('dialog', { name: 'Compound skills update' })
      await panel.getByLabel('Fine-grained GitHub token').fill('github_pat_test_fixture')
      await panel.getByRole('button', { name: 'Connect GitHub', exact: true }).click()
      await expect.poll(() => scaffold.ctx.credentials.describe(ref), { timeout: 5000 })
        .toMatchObject({ configured: true })
      await panel.getByText('Your Compound skills are up to date (0.17.20).', { exact: true }).waitFor()
    } finally {
      await browser.close()
    }
  } finally {
    await scaffold.close()
  }
})
