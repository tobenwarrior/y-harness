/** Show the Mac folder connection alongside the Cloud chat environment. */

import { useEffect, useState } from 'react'
import { Button, IconChevronDownOutlineRegular, IconGlobeOutlineRegular, Menu, type MenuEntry } from '@yharness/client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@yharness/client-ui-slots'
import { ComputerGlyph } from './ComputerAction.tsx'

type EnvironmentProps = PropsRuntime<'conversation.composer.dock'> & PropsLocale<'bots'>
type MachineState = { readonly online: boolean; readonly folder: string | null } | 'checking' | 'not-ready' | 'unavailable'

async function machineState(sessionId: string, signal: AbortSignal): Promise<MachineState> {
  const url = new URL('api/mac-files/chat-status', document.baseURI)
  url.searchParams.set('session', sessionId)
  const response = await fetch(url, { signal, credentials: 'same-origin', cache: 'no-store' })
  if (response.status === 404) return 'not-ready'
  if (!response.ok) return 'unavailable'
  const value: unknown = await response.json()
  if (typeof value !== 'object' || value === null || !('online' in value) || typeof value.online !== 'boolean'
    || !('folder' in value) || (value.folder !== null && typeof value.folder !== 'string')) return 'unavailable'
  return { online: value.online, folder: value.online ? value.folder : null }
}

function EnvironmentMenu({ sessionId, t, useInput, inputActions }: EnvironmentProps) {
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<MachineState>('checking')
  const [attempt, setAttempt] = useState(0)
  const draftEmpty = useInput(state => state.draft.length === 0 && state.attachmentIds.length === 0)
  useEffect(() => {
    const controller = new AbortController()
    let retry: ReturnType<typeof setTimeout> | undefined
    const check = (retryIfChatIsOpening: boolean): void => {
      void machineState(sessionId, controller.signal).then((next) => {
        if (controller.signal.aborted) return
        setStatus(next)
        if (next === 'not-ready' && retryIfChatIsOpening) retry = setTimeout(() => { check(false) }, 750)
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) { void error; setStatus('unavailable') }
      })
    }
    check(true)
    return () => {
      controller.abort()
      clearTimeout(retry)
    }
  }, [attempt, sessionId])
  const online = typeof status === 'object' && status.online
  const machine = typeof status === 'object'
    ? status.online
      ? status.folder === null ? t('environmentFolderUnshared') : t('environmentFolderReadOnly', { folder: status.folder })
      : t('environmentMacOffline')
    : t('environmentMacUnknown')
  const title = t(online ? 'environmentCombined' : 'environmentCloud')
  const items: readonly MenuEntry[] = [
    { type: 'label', id: 'environment', text: t('environmentSection') },
    { id: 'cloud', label: t('environmentCloud'), icon: <IconGlobeOutlineRegular size={16} />, disabled: true },
    { type: 'label', id: 'machine', text: t('environmentMachineSection') },
    { id: 'mac', label: t('environmentThisMac'), description: machine, icon: <ComputerGlyph />, disabled: true },
    { id: 'grant', label: t('environmentRequestFolder'), disabled: !online || !draftEmpty },
    { id: 'refresh', label: t('environmentCheck') },
  ]
  return (
    <Menu open={open} onClose={() => { setOpen(false) }} side="top" portal items={items}
      onSelect={(id) => {
        setOpen(false)
        if (id === 'refresh') setAttempt(value => value + 1)
        if (id === 'grant' && online && draftEmpty) inputActions.setDraft(t('environmentFolderDraft'))
      }}
      anchor={<Button variant="toolbar" size="sm" icon={<ComputerGlyph />} aria-haspopup="menu" aria-expanded={open}
        onClick={() => { setOpen(!open); if (!open) setAttempt(value => value + 1) }}>
        {title}<IconChevronDownOutlineRegular size={12} />
      </Button>}
    />
  )
}

/**
 * Render the Cloud chat environment controls for the retained Session.
 * @param props - session-scoped composer actions and translation.
 * @returns the environment action beside the composer statistics.
 */
export function ChatEnvironment(props: EnvironmentProps) {
  return <EnvironmentMenu key={props.sessionId} {...props} />
}
