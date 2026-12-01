/** Confirmation for permanently deleting a single Bot. */
import { useState } from 'react'
import { Button, Modal, Toast } from '@yharness/client-ui-primitives'
import type { PropsLocale } from '@yharness/client-ui-slots'
import css from './BotWorkspace.module.css'

/**
 * Confirm the named Bot, keeping the dialog open on a failed Host request.
 * @param props - the Bot name, deletion, dismissal, and locale callbacks.
 * @returns the confirmation dialog.
 */
export function BotDeleteDialog({ name, onDelete, onClose, t }: PropsLocale<'bots'> & {
  readonly name: string
  readonly onDelete: () => Promise<void>
  readonly onClose: () => void
}) {
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cancel = () => { if (!deleting) onClose() }
  const confirm = async (): Promise<void> => {
    setDeleting(true)
    setError(null)
    try {
      await onDelete()
    } catch (reason) {
      setError(reason instanceof Error && reason.message !== '' ? reason.message : t('deleteBotFailed'))
      setDeleting(false)
      return
    }
    onClose()
  }
  return (
    <Modal
      open
      title={t('deleteBotTitle', { name })}
      description={t('deleteBotDescription')}
      closeLabel={t('close')}
      onClose={cancel}
      footer={(
        <>
          <Button variant="outline" onClick={cancel} disabled={deleting}>{t('cancel')}</Button>
          <Button variant="outline" className={css.deleteBotAction} disabled={deleting} onClick={() => { void confirm() }}>
            {deleting ? t('deletingBot') : t('deleteBot')}
          </Button>
        </>
      )}
    >
      {error !== null && <div className={css.dialogNotice} role="alert">{error}</div>}
    </Modal>
  )
}

/**
 * Report a committed deletion outside the roster that requested it.
 * @param props - the deleted Bot notification, dismissal, and locale callbacks.
 * @returns the active feedback notice, if any.
 */
export function BotDeleteToast({ useDeletedBot, dismiss, t }: PropsLocale<'bots'> & {
  readonly useDeletedBot: <T>(select: (value: string | null) => T) => T
  readonly dismiss: (id: string) => void
}) {
  const id = useDeletedBot(value => value)
  return id === null ? null : <Toast key={id} text={t('botDeleted')} tone="success" onDone={() => { dismiss(id) }} />
}
