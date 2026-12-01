// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { makeTranslate } from '@yharness/client-test-runtime'
import { BotDeleteDialog } from '../src/client/BotDeleteDialog.tsx'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const t = makeTranslate(en)

it('names the Bot and lets the owner cancel without deleting it', () => {
  const onDelete = vi.fn(async () => {})
  const onClose = vi.fn()
  render(<BotDeleteDialog name="Scout" onDelete={onDelete} onClose={onClose} t={t} />)

  const dialog = screen.getByRole('dialog', { name: 'Delete Scout?' })
  fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel$/u }))
  expect(onClose).toHaveBeenCalledOnce()
  expect(onDelete).not.toHaveBeenCalled()
})

it('waits for the Host, keeps a failed request open, and allows a confirmed retry', async () => {
  const first = Promise.withResolvers<undefined>()
  const onDelete = vi.fn<() => Promise<void>>().mockReturnValueOnce(first.promise).mockResolvedValueOnce(undefined)
  const onClose = vi.fn()
  render(<BotDeleteDialog name="Scout" onDelete={onDelete} onClose={onClose} t={t} />)

  const dialog = screen.getByRole('dialog', { name: 'Delete Scout?' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete bot' }))
  expect(within(dialog).getByRole('button', { name: 'Deleting bot…' })).toHaveProperty('disabled', true)
  expect(onClose).not.toHaveBeenCalled()
  first.reject(new Error('Pause the running Bot and try again.'))
  expect((await within(dialog).findByRole('alert')).textContent).toContain('Pause the running Bot')

  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete bot' }))
  await waitFor(() => { expect(onClose).toHaveBeenCalledOnce() })
  expect(onDelete).toHaveBeenCalledTimes(2)
})
