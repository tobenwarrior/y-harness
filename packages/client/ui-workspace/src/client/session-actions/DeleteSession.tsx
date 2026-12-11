/** The permanent Session action and its confirmation. */
import { useState } from 'react'
import { Button, IconTrashOutlineRegular, MenuItemButton, Modal } from '@yharness/client-ui-primitives'
import type { HostObservable, PropsHooks, PropsLocale, PropsRuntime } from '@yharness/client-ui-slots'
import type { SessionRowOwnerProps, SessionMenuItemProps } from '../contract/slots.ts'
import css from '../rows/WorkspaceBrowser.module.css'

/** Menu callback to capture the identity and current title of one Session. */
export interface DeleteSessionInjected {
  requestDeleteSession: (target: SessionRowOwnerProps) => void
}

/** Overlay inputs bound to one Workspace plugin registration. */
export interface DeleteSessionConfirmationInjected {
  hooks: { deleteRequest: HostObservable<SessionRowOwnerProps | null> }
  dismissDeleteSession: () => void
  confirmDeleteSession: (target: SessionRowOwnerProps) => Promise<void>
}

/**
 * Open a confirmation from the same menu on active and archived rows.
 * @param props - Session identity and the row menu's open-state hook.
 * @returns The destructive menu action.
 */
export function DeleteSessionMenuItem({
  sessionId, displayTitle, useMenuOpenState, requestDeleteSession, t,
}: SessionMenuItemProps<DeleteSessionInjected>) {
  const [, setMenuOpen] = useMenuOpenState()
  return (
    <MenuItemButton
      icon={<IconTrashOutlineRegular size={14} />}
      danger
      separatorBefore
      onSelect={() => {
        setMenuOpen(false)
        requestDeleteSession({ sessionId, displayTitle })
      }}
    >
      {t('menu.deleteSession')}
    </MenuItemButton>
  )
}

type ConfirmationProps = PropsRuntime<'shell.overlay'> & PropsLocale<'workspace'>
  & Omit<DeleteSessionConfirmationInjected, 'hooks'>
  & PropsHooks<DeleteSessionConfirmationInjected['hooks']>

/**
 * Render the pending confirmation outside the Session row that opened it.
 * @param props - The current confirmation target and its actions.
 * @returns The confirmation dialog when requested.
 */
export function DeleteSessionConfirmation({ useDeleteRequest, ...props }: ConfirmationProps) {
  const request = useDeleteRequest(value => value)
  return request === null ? null : <Confirmation key={request.sessionId} {...props} target={request} />
}

function confirmationError(reason: unknown, t: ConfirmationProps['t']): string {
  const rpc = reason instanceof Error && 'rpcError' in reason ? reason.rpcError : undefined
  if (typeof rpc === 'object' && rpc !== null && 'code' in rpc) {
    if (rpc.code === 'workspace/session-active') return t('delete.session.active')
    if (rpc.code === 'workspace/session-owned') return t('delete.session.owned')
  }
  return t('delete.session.failed')
}

function Confirmation({
  target, dismissDeleteSession, confirmDeleteSession, t,
}: Omit<ConfirmationProps, 'useDeleteRequest'> & { target: SessionRowOwnerProps }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const close = () => { if (!pending) dismissDeleteSession() }
  const confirm = async (): Promise<void> => {
    setPending(true)
    setError(null)
    try {
      await confirmDeleteSession(target)
    } catch (reason) {
      setPending(false)
      setError(confirmationError(reason, t))
      return
    }
    dismissDeleteSession()
  }
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
      title={t('delete.session.title')}
      description={t('delete.session.description', { title: target.displayTitle || t('delete.session.untitled') })}
      footer={(
        <>
          <Button variant="outline" onClick={close} disabled={pending}>{t('cancel')}</Button>
          <Button variant="outline" className={css.deleteAction} onClick={() => { void confirm() }} disabled={pending}>
            {t(pending ? 'delete.session.pending' : 'menu.deleteSession')}
          </Button>
        </>
      )}
    >
      {error !== null && <p className={css.renameError} role="alert">{error}</p>}
    </Modal>
  )
}
