import { useEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button, IconArchiveOffOutlineRegular, IconCheckOutlineRegular,
  IconCopyOutlineRegular, IconEditOutlineRegular, IconEllipsisOutlineRegular,
  IconFolderOpenOutlineRegular, IconLinkOutlineRegular, IconPaperPlaneOutlineRegular, IconPlusOutlineRegular,
  IconPinFillRegular, IconPinOutlineRegular, IconShareOutlineRegular, IconContextInjectionOutlineRegular, IconClockOutlineRegular,
  IconSidebarBotAddOutlineRegular, IconSidebarBotsOutlineRegular, IconSidebarSearchOutlineRegular,
  IconSidebarSkillsOutlineRegular,
  IconTrashOutlineRegular, IconUnarchiveOutlineRegular, IconUsersOutlineRegular, Input, Menu, MenuSurface, Modal,
  StateDot, Switch, Tag, Tooltip, connectedAppGlyph, writeClipboard,
  type MenuItem,
} from '@yharness/client-ui-primitives'
import type { PropsLocale } from '@yharness/client-ui-slots'
import { randomUUID } from '@yharness/util-crypto'
import { BotAvatar } from './BotAvatar.tsx'
import { BotAvatarEditor } from './BotAvatarEditor.tsx'
import { BotAppearancePicker } from './BotAppearancePicker.tsx'
import { BotDeleteDialog } from './BotDeleteDialog.tsx'
import { BotShareDialog, SharedBotsDialog } from './BotSharing.tsx'
import type { BotShareActions } from './controller.ts'
import type { SharedBotsClient } from './shared-client.ts'
import { BotTemplatesPanel } from './BotTemplatesPanel.tsx'
import {
  BotGroupAttachments,
  BotGroupSentAttachments,
  botGroupAttachmentLabels,
  createBotGroupAttachmentDraft,
  releaseBotGroupAttachment,
} from './BotGroupAttachments.tsx'
import { mentionQueryAt, mentionTargets } from './bot-mentions.ts'
import { compactGroupQuote, GROUP_REACTION_OPTIONS } from './group-interactions.ts'
import { BotMemoryManager } from './BotMemoryManager.tsx'
import { BotSkillsManager } from './BotSkillsManager.tsx'
import { BotRoutineManager } from './BotRoutineManager.tsx'
import { GrokHistoryDialog } from './GrokHistoryAction.tsx'
import type { BotGrokHistoryView } from '@yharness/bots/client'
import css from './BotWorkspace.module.css'
import type {
  BotAccent, BotConnectedAppAccess, BotGroupAttachmentDraft, BotGroupCreation, BotGroupDeliverySummary,
  BotGroupDetailData, BotGroupMessageSummary, BotGroupReactionSummary, BotGroupSummary,
  BotIdentity, BotMemoryManagerActions, BotModelProvider, BotOrganizationPatch, BotProfileUpdate,
  BotRoutineManagerActions, BotSkillManagerActions, BotStatus, BotSummary, BotWorkspaceProps,
  GitHubAppSignInActions, GitHubAppSignInAttempt, GitHubAppSignInView, McpActionServerView,
} from './types.ts'

type BotWorkspaceViewProps = BotWorkspaceProps & PropsLocale<'bots'> & {
  children?: ReactNode
  share?: BotShareActions
  sharedClient?: SharedBotsClient
  openMessageSearch?: () => void
}

const MAX_SHARED_OWNER_CAPABILITY_FOCUS_RETRIES = 3

function connectedAppName(app: BotConnectedAppAccess, t: BotWorkspaceViewProps['t']): string {
  const name = app.name.trim()
  return name !== '' && name !== '-' ? name : t('connectedAppFallbackName', { id: app.id })
}

function connectedAppMonogram(name: string): string {
  const words = name.trim().split(/\s+/u).filter(Boolean)
  if (words.length > 1) return words.slice(0, 2).map(word => word.slice(0, 1)).join('').toLocaleUpperCase()
  return name.trim().slice(0, 2).toLocaleUpperCase()
}

function connectedAppMark(app: BotConnectedAppAccess, name: string): ReactNode {
  return connectedAppGlyph({ appId: app.id, size: 16 }) ?? connectedAppMonogram(name)
}

/** Sidebar geometry passed to the roster when it occupies the shared app rail. */
export interface BotRosterLayoutProps {
  /** Whether the sidebar is showing its expanded content. */
  readonly wide?: boolean
  /** Expand the shared sidebar when a rail-only action needs the full roster. */
  readonly expandSidebar?: () => void
}
function statusState(status: BotStatus): 'ongoing' | 'idle' {
  switch (status) {
    case 'working': return 'ongoing'
    case 'preparing': return 'ongoing'
    case 'idle':
    case 'offline':
      return 'idle'
  }
}

function statusKey(status: BotStatus): 'status.idle' | 'status.working' | 'status.preparing' | 'status.offline' {
  switch (status) {
    case 'working': return 'status.working'
    case 'preparing': return 'status.preparing'
    case 'offline': return 'status.offline'
    case 'idle': return 'status.idle'
  }
}

function runtimeLabel(provider: BotModelProvider | undefined, t: BotWorkspaceViewProps['t']): string | undefined {
  switch (provider) {
    case 'claude-code-native': return t('runtimeClaudeCode')
    case 'codex-backend': return t('runtimeCodex')
    default: return undefined
  }
}

function groupBots(bots: readonly BotSummary[], fallback: string): readonly [string, readonly BotSummary[]][] {
  const groups = new Map<string, BotSummary[]>()
  for (const bot of bots) {
    const group = bot.group?.trim() || fallback
    const rows = groups.get(group)
    if (rows === undefined) groups.set(group, [bot])
    else rows.push(bot)
  }
  return [...groups.entries()]
}

const FOLDER_STATE_KEY = 'dsh.client-ui-bots.folder-state.v1'
const FOLDER_NAMES_KEY = 'dsh.client-ui-bots.folder-names.v1'
const BOT_DRAG_MIME = 'application/x-yharness-bot'
const BOT_FOLDER_NAME_LIMIT = 80

type FolderMenuState = {
  readonly x: number
  readonly y: number
}

function readFolderNames(): readonly string[] {
  try {
    const raw = globalThis.localStorage?.getItem(FOLDER_NAMES_KEY)
    if (raw === undefined || raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const names: string[] = []
    for (const value of parsed) {
      if (typeof value !== 'string') continue
      const name = value.trim()
      if (name === '' || name.length > BOT_FOLDER_NAME_LIMIT
        || names.some(existing => existing.toLocaleLowerCase() === name.toLocaleLowerCase())) continue
      names.push(name)
    }
    return names
  } catch {
    return []
  }
}

function persistFolderNames(names: readonly string[]): void {
  try {
    globalThis.localStorage?.setItem(FOLDER_NAMES_KEY, JSON.stringify(names))
  } catch {
    // Private or full browser storage must not block roster interaction.
  }
}

/**
 * Read the Bot roster's collapsed folders from browser-local state.
 * @returns collapsed folder keys, with Hidden bots closed on first use.
 */
function readCollapsedFolders(): ReadonlySet<string> {
  try {
    const raw = globalThis.localStorage.getItem(FOLDER_STATE_KEY)
    if (raw === null) return new Set(['hidden'])
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set(['hidden'])
    return new Set(parsed.filter((value): value is string => typeof value === 'string' && value !== ''))
  } catch {
    return new Set(['hidden'])
  }
}

/**
 * Persist the Bot roster's collapsed folders without making storage failures visible.
 * @param folders - keys currently collapsed in the roster.
 */
function persistCollapsedFolders(folders: ReadonlySet<string>): void {
  try {
    globalThis.localStorage.setItem(FOLDER_STATE_KEY, JSON.stringify([...folders].sort()))
  } catch {
    // Private or full browser storage must not block roster interaction.
  }
}

function orderedBots(bots: readonly BotSummary[]): readonly BotSummary[] {
  return [...bots].sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true))
}

function sectionItemId(index: number): string {
  return `section:existing:${String(index)}`
}

function statusLabel(status: BotStatus, t: BotWorkspaceViewProps['t']): string {
  return t(statusKey(status))
}

function RosterPulse({ working, preparing, attention, t }: {
  readonly working: number
  readonly preparing: number
  readonly attention: number
  readonly t: BotWorkspaceViewProps['t']
}): ReactNode {
  if (working === 0 && preparing === 0 && attention === 0) return null
  return (
    <div className={css.rosterPulse} role="status" aria-live="polite">
      {working > 0 && <span className={css.rosterPulseItem}>
        <span className={css.rosterPulseDot} data-status="working" aria-hidden="true" />
        <span>{t('workingSummary', { count: working })}</span>
      </span>}
      {preparing > 0 && <span className={css.rosterPulseItem}>
        <span className={css.rosterPulseDot} data-status="preparing" aria-hidden="true" />
        <span>{t('preparingSummary', { count: preparing })}</span>
      </span>}
      {attention > 0 && <span className={css.rosterPulseItem}>
        <span className={css.rosterPulseDot} data-status="attention" aria-hidden="true" />
        <span>{t('attentionSummary', { count: attention })}</span>
      </span>}
    </div>
  )
}

type BotToolbarItem = MenuItem & { run: () => void }

function BotToolbarMenu({ items, label, compact }: {
  readonly items: readonly BotToolbarItem[]
  readonly label: string
  readonly compact?: boolean
}) {
  const [open, setOpen] = useState(false)
  if (items.length === 0) return null
  return (
    <Menu
      open={open}
      onClose={() => { setOpen(false) }}
      items={items}
      onSelect={(id) => {
        setOpen(false)
        items.find(item => item.id === id)?.run()
      }}
      align={compact === true ? 'start' : 'end'}
      autoFocus
      dense
      portal
      anchor={(
        <Tooltip label={label} side={compact === true ? 'right' : 'bottom'} portal>
          <Button
            variant="ghost"
            size="sm"
            className={compact === true ? css.botRailAction : css.toolbarMore}
            icon={<IconEllipsisOutlineRegular size={18} />}
            aria-label={label}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => { setOpen(value => !value) }}
          />
        </Tooltip>
      )}
    />
  )
}

function BotActionsMenu({ bot, groups, onOrganize, onSetSection, onOpenConnectedApps, onRequestDelete, onRequestWorker, t }: {
  bot: BotSummary
  groups: readonly string[]
  onOrganize?: ((id: string, patch: BotOrganizationPatch) => Promise<void>) | undefined
  onSetSection: () => void
  onOpenConnectedApps?: ((bot: BotSummary) => void) | undefined
  onRequestDelete?: (() => void) | undefined
  onRequestWorker?: (() => void) | undefined
  t: BotWorkspaceViewProps['t']
}) {
  const [open, setOpen] = useState(false)
  const organize = (patch: BotOrganizationPatch): void => {
    /* v8 ignore next -- organization items are omitted when no organizer is supplied. */
    if (onOrganize === undefined) return
    setOpen(false)
    void onOrganize(bot.id, patch).catch(() => {})
  }
  const sectionChoices = onOrganize === undefined
    ? []
    : groups.map((group, index) => ({ id: sectionItemId(index), group }))
  const sectionItems = sectionChoices.map(({ id, group }) => ({
    id,
    label: group,
    icon: <IconFolderOpenOutlineRegular size={14} />,
  }))
  const items = [
    ...(onOrganize === undefined ? [] : [
      {
        id: 'pin',
        label: bot.pinned === true ? t('unpinBot') : t('pinBot'),
        icon: bot.pinned === true ? <IconPinFillRegular size={14} /> : <IconPinOutlineRegular size={14} />,
      },
      {
        id: bot.hidden === true ? 'restore' : 'hide',
        label: bot.hidden === true ? t('restoreBot') : t('hideBot'),
        icon: bot.hidden === true ? <IconUnarchiveOutlineRegular size={14} /> : <IconArchiveOffOutlineRegular size={14} />,
      },
      { type: 'separator' as const, id: 'section-separator' },
      { id: 'section:none', label: t('noFolder'), icon: <IconFolderOpenOutlineRegular size={14} /> },
      ...sectionItems,
      { id: 'section:custom', label: t('setFolder'), icon: <IconFolderOpenOutlineRegular size={14} /> },
    ]),
    ...(onOpenConnectedApps === undefined ? [] : [
      ...(onOrganize === undefined ? [] : [{ type: 'separator' as const, id: 'connected-apps-separator' }]),
      { id: 'connected-apps', label: t('connectApps'), icon: <IconLinkOutlineRegular size={14} /> },
    ]),
    ...(onRequestDelete === undefined ? [] : [
      ...(onOrganize === undefined && onOpenConnectedApps === undefined ? [] : [
        { type: 'separator' as const, id: 'delete-separator' },
      ]),
      { id: 'delete', label: t('deleteBot'), icon: <IconTrashOutlineRegular size={14} />, danger: true },
    ]),
    ...(onRequestWorker === undefined ? [] : [
      ...(onOrganize === undefined && onOpenConnectedApps === undefined && onRequestDelete === undefined ? [] : [
        { type: 'separator' as const, id: 'worker-separator' },
      ]),
      { id: 'worker', label: t('addWorker'), icon: <IconPlusOutlineRegular size={14} /> },
    ]),
  ]
  return (
    <Menu
      open={open}
      onClose={() => { setOpen(false) }}
      items={items}
      selectedId={bot.group === undefined ? 'section:none' : sectionChoices.find(choice => choice.group === bot.group)?.id}
      onSelect={(id) => {
        if (id === 'pin') organize({ pinned: bot.pinned !== true })
        else if (id === 'hide') organize({ hidden: true })
        else if (id === 'restore') organize({ hidden: false })
        else if (id === 'section:none') organize({ group: null })
        else if (id === 'section:custom') { setOpen(false); onSetSection() }
        else if (id === 'connected-apps') { setOpen(false); onOpenConnectedApps?.(bot) }
        else if (id === 'delete') { setOpen(false); onRequestDelete?.() }
        else if (id === 'worker') { setOpen(false); onRequestWorker?.() }
        else {
          const section = sectionChoices.find(choice => choice.id === id)
          /* v8 ignore else -- menu ids are generated from sectionChoices, so a selected id always resolves. */
          if (section !== undefined) organize({ group: section.group })
        }
      }}
      align="end"
      dense
      portal
      anchor={(
        <Tooltip label={t('botActionsTooltip')} side="bottom" portal>
          <button
            type="button"
            className={css.botActionButton}
            aria-label={t('botActions', { name: bot.name })}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={(event) => { event.stopPropagation(); setOpen(value => !value) }}
          >
            <IconEllipsisOutlineRegular size={15} />
          </button>
        </Tooltip>
      )}
    />
  )
}

function BotRow({
  bot, selected, onSelect, t, loadAvatar, groups, onOrganize, onSetSection, onOpenConnectedApps, onRequestDelete,
  onRequestWorker, onOpenWorker,
  draggable = false,
}: {
  bot: BotSummary
  selected: boolean
  onSelect: () => void
  t: BotWorkspaceViewProps['t']
  loadAvatar: BotWorkspaceViewProps['loadAvatar']
  groups: readonly string[]
  onOrganize?: BotWorkspaceProps['onOrganizeBot']
  onSetSection: () => void
  onOpenConnectedApps?: ((bot: BotSummary) => void) | undefined
  onRequestDelete?: (() => void) | undefined
  onRequestWorker?: (() => void) | undefined
  onOpenWorker?: BotWorkspaceProps['onOpenWorker']
  draggable?: boolean
}) {
  const unread = bot.unread !== undefined && bot.unread > 0
  const unreadCount = bot.unread ?? 0
  const summary = bot.preview ?? bot.description
  const status = bot.status
  const showStatus = status !== undefined
  const runtime = runtimeLabel(bot.modelProvider, t)
  return (
    <div
      className={clsx(css.botRow, selected && css.botRowSelected)}
      draggable={draggable}
      onDragStart={!draggable ? undefined : (event) => {
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData(BOT_DRAG_MIME, bot.id)
      }}
    >
      <div className={css.botRowContent}>
        <button
          type="button"
          className={css.botRowMain}
          data-bot-id={bot.id}
          data-accent={bot.accent ?? 'violet'}
          aria-current={selected ? 'page' : undefined}
          aria-label={status === undefined ? bot.name : `${bot.name}, ${statusLabel(status, t)}`}
          onClick={onSelect}
        >
          <BotAvatar name={bot.name} identity={bot.identity} accent={bot.accent} avatar={bot.avatar}
            botId={bot.id} loadAvatar={loadAvatar} status={bot.status} />
          <span className={css.botRowCopy}>
            <span className={css.botRowHeading}>
              <span className={css.botName}>{bot.name}</span>
              {bot.pinned === true && <span className={css.pinIndicator} role="img" aria-label={t('pinnedBot')}><IconPinFillRegular size={12} /></span>}
              {unread && (
                <span className={css.unreadDot} aria-label={t('unread', { count: unreadCount })}>
                  {unreadCount}
                </span>
              )}
            </span>
            {summary !== undefined && summary !== '' && <span className={css.botPreview}>{summary}</span>}
            {(showStatus || bot.activity !== undefined || runtime !== undefined) && <span className={css.botMeta}>
              {showStatus && <><StateDot state={statusState(status)} size={8} /><span>{statusLabel(status, t)}</span></>}
              {showStatus && bot.activity !== undefined && <span className={css.metaDivider}>·</span>}
              {bot.activity !== undefined && <span>{bot.activity}</span>}
              {(showStatus || bot.activity !== undefined) && runtime !== undefined && <span className={css.metaDivider}>·</span>}
              {runtime !== undefined && <span className={css.runtimeBadge}>{runtime}</span>}
            </span>}
          </span>
        </button>
        {bot.workers?.map(worker => (
          <button
            type="button"
            className={css.workerRow}
            data-worker-id={worker.id}
            key={worker.id}
            aria-label={t('workerRowLabel', { title: worker.title })}
            disabled={onOpenWorker === undefined}
            onClick={() => { onOpenWorker?.(worker.id) }}
          >
            <StateDot state={worker.status === 'working' ? 'ongoing' : 'idle'} size={6} />
            <span>{worker.title}</span>
            <span className={css.metaDivider}>·</span>
            <span>{t(worker.status === 'working' ? 'workerRunning' : 'workerIdle')}</span>
            <span className={css.metaDivider}>·</span>
            <span>{t('workerBranch', { branch: worker.branch })}</span>
          </button>
        ))}
      </div>
      {(onOrganize !== undefined || onOpenConnectedApps !== undefined
        || onRequestDelete !== undefined || onRequestWorker !== undefined) && (
        <BotActionsMenu
          bot={bot}
          groups={groups}
          onOrganize={onOrganize}
          onSetSection={onSetSection}
          onOpenConnectedApps={onOpenConnectedApps}
          onRequestDelete={onRequestDelete}
          onRequestWorker={onRequestWorker}
          t={t}
        />
      )}
    </div>
  )
}

function GroupAvatarStack({ group, loadAvatar }: { group: BotGroupSummary; loadAvatar: BotWorkspaceProps['loadAvatar'] }) {
  return (
    <span className={css.groupAvatarStack} aria-hidden="true">
      {group.bots.slice(0, 3).map((bot, index) => (
        <span className={css.groupAvatar} key={bot.id} style={{ zIndex: 3 - index }}>
          <BotAvatar name={bot.name} identity={bot.identity} accent={bot.accent} avatar={bot.avatar} botId={bot.id} loadAvatar={loadAvatar} size="small" status={bot.status} />
        </span>
      ))}
      {group.bots.length > 3 && <span className={css.groupAvatarMore}>+{group.bots.length - 3}</span>}
    </span>
  )
}

function GroupRow({ group, selected, onSelect, loadAvatar, t }: {
  group: BotGroupSummary
  selected: boolean
  onSelect: () => void
  loadAvatar: BotWorkspaceProps['loadAvatar']
  t: BotWorkspaceViewProps['t']
}) {
  return (
    <button
      type="button"
      className={clsx(css.groupRow, selected && css.groupRowSelected)}
      aria-current={selected ? 'page' : undefined}
      aria-label={`${group.name}, ${t('groupMemberNames', { count: group.bots.length })}`}
      onClick={onSelect}
    >
      <GroupAvatarStack group={group} loadAvatar={loadAvatar} />
      <span className={css.groupRowCopy}>
        <span className={css.groupRowName}>{group.name}</span>
        <span className={css.groupRowMeta}>{t('groupMemberNames', { count: group.bots.length })}</span>
      </span>
    </button>
  )
}

function NewGroupDialog({ open, onClose, onCreate, bots, error, t }: {
  open: boolean
  onClose: () => void
  onCreate: ((creation: BotGroupCreation) => Promise<void>) | undefined
  bots: readonly BotSummary[]
  error: string | null
  t: BotWorkspaceViewProps['t']
}) {
  const [name, setName] = useState('')
  const [selected, setSelected] = useState<readonly string[]>([])
  const [submitting, setSubmitting] = useState(false)
  useEffect(() => {
    if (!open) return
    setName('')
    setSelected([])
    setSubmitting(false)
  }, [open])
  const toggle = (id: string, checked: boolean): void => {
    setSelected(current => checked ? [...current, id] : current.filter(value => value !== id))
  }
  const submit = async (): Promise<void> => {
    const trimmed = name.trim()
    if (onCreate === undefined || trimmed === '' || selected.length < 2 || selected.length > 6 || submitting) return
    setSubmitting(true)
    try {
      await onCreate({ name: trimmed, botIds: selected })
      onClose()
    } catch {
      // The owner publishes the durable failure; retain the choices for a retry.
    } finally {
      setSubmitting(false)
    }
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('newBotGroupTitle')}
      description={t('newBotGroupDescription')}
      closeLabel={t('cancel')}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" onClick={() => { void submit() }} disabled={name.trim() === '' || selected.length < 2 || selected.length > 6 || submitting}>
            {submitting ? t('groupCreating') : t('groupCreate')}
          </Button>
        </>
      )}
    >
      {error !== null && <div className={css.dialogNotice} role="alert">{error}</div>}
      <div className={css.dialogField} aria-busy={submitting}>
        <label className={css.dialogLabel} htmlFor="yharness-bots-new-group-name">{t('groupName')}</label>
        <Input
          id="yharness-bots-new-group-name"
          data-modal-autofocus
          value={name}
          placeholder={t('groupNamePlaceholder')}
          onChange={(event) => { setName(event.currentTarget.value) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              void submit()
            }
          }}
        />
      </div>
      <div className={css.dialogField}>
        <div className={css.dialogLabel}>{t('groupMembers')} · {t('groupMemberCount', { count: selected.length })}</div>
        {bots.length === 0
          ? <div className={css.groupNoBots}>{t('groupNoBots')}</div>
          : <div className={css.groupMemberChoices}>
            {bots.map((bot) => {
              const checked = selected.includes(bot.id)
              const disabled = !checked && selected.length >= 6
              return (
                <label className={clsx(css.groupMemberChoice, checked && css.groupMemberChoiceSelected)} key={bot.id}>
                  <input type="checkbox" checked={checked} disabled={disabled || submitting} aria-label={bot.name} onChange={(event) => { toggle(bot.id, event.currentTarget.checked) }} />
                  <BotAvatar
                    name={bot.name} identity={bot.identity} accent={bot.accent} avatar={bot.avatar}
                    botId={bot.id} loadAvatar={undefined}
                  />
                  <span className={css.groupMemberCopy}>
                    <span className={css.groupMemberName}>{bot.name}</span>
                    {bot.description !== undefined && <span className={css.groupMemberDescription}>{bot.description}</span>}
                  </span>
                </label>
              )
            })}
          </div>}
        {bots.length > 0 && selected.length < 2 && <span className={css.groupHelper}>{t('groupMinMembers')}</span>}
      </div>
    </Modal>
  )
}

function EditGroupDialog({ open, onClose, onUpdate, group, bots, error, t }: {
  open: boolean
  onClose: () => void
  onUpdate?: BotWorkspaceProps['onUpdateGroup']
  group: BotGroupDetailData
  bots: readonly BotSummary[]
  error: string | null
  t: BotWorkspaceViewProps['t']
}) {
  const [name, setName] = useState(group.name)
  const [selected, setSelected] = useState<readonly string[]>(group.bots.map(bot => bot.id))
  const [submitting, setSubmitting] = useState(false)
  useEffect(() => {
    if (!open) return
    setName(group.name)
    setSelected(group.bots.map(bot => bot.id))
    setSubmitting(false)
  }, [group, open])
  const toggle = (id: string, checked: boolean): void => {
    setSelected(current => checked ? [...current, id] : current.filter(value => value !== id))
  }
  const submit = async (): Promise<void> => {
    const trimmed = name.trim()
    if (onUpdate === undefined || trimmed === '' || selected.length < 2 || selected.length > 6 || submitting) return
    setSubmitting(true)
    try {
      await onUpdate({ groupId: group.id, name: trimmed, botIds: selected })
      onClose()
    } catch {
      // The owner keeps the durable failure beside the transcript so choices remain editable.
    } finally {
      setSubmitting(false)
    }
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('editGroupTitle')}
      description={t('editGroupDescription')}
      closeLabel={t('cancel')}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" onClick={() => { void submit() }} disabled={name.trim() === '' || selected.length < 2 || selected.length > 6 || submitting}>
            {submitting ? t('groupSaving') : t('groupSave')}
          </Button>
        </>
      )}
    >
      {error !== null && <div className={css.dialogNotice} role="alert">{error}</div>}
      <div className={css.dialogField} aria-busy={submitting}>
        <label className={css.dialogLabel} htmlFor="yharness-bots-edit-group-name">{t('groupName')}</label>
        <Input
          id="yharness-bots-edit-group-name"
          data-modal-autofocus
          value={name}
          placeholder={t('groupNamePlaceholder')}
          onChange={(event) => { setName(event.currentTarget.value) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              void submit()
            }
          }}
        />
      </div>
      <div className={css.dialogField}>
        <div className={css.dialogLabel}>{t('groupMembers')} · {t('groupMemberCount', { count: selected.length })}</div>
        <div className={css.groupMemberChoices}>
          {bots.map((bot) => {
            const checked = selected.includes(bot.id)
            const disabled = !checked && selected.length >= 6
            return (
              <label className={clsx(css.groupMemberChoice, checked && css.groupMemberChoiceSelected)} key={bot.id}>
                <input type="checkbox" checked={checked} disabled={disabled || submitting} aria-label={bot.name} onChange={(event) => { toggle(bot.id, event.currentTarget.checked) }} />
                <BotAvatar
                  name={bot.name} identity={bot.identity} accent={bot.accent} avatar={bot.avatar}
                  botId={bot.id} loadAvatar={undefined}
                />
                <span className={css.groupMemberCopy}>
                  <span className={css.groupMemberName}>{bot.name}</span>
                  {bot.description !== undefined && <span className={css.groupMemberDescription}>{bot.description}</span>}
                </span>
              </label>
            )
          })}
        </div>
        {selected.length < 2 && <span className={css.groupHelper}>{t('groupMinMembers')}</span>}
      </div>
    </Modal>
  )
}

function deliveryStatusText(
  delivery: BotGroupDeliverySummary,
  name: string,
  t: BotWorkspaceViewProps['t'],
): string {
  switch (delivery.status) {
    case 'pending': return t('groupDeliverySending', { name })
    case 'accepted': return t('groupDeliveryWaiting', { name })
    case 'responded': return t('groupDeliveryResponded', { name })
    case 'failed': return t('groupDeliveryFailed', { name, error: delivery.error ?? t('groupDeliveryFailure') })
    /* v8 ignore next -- delivery status is a closed, validated union. */
    default: return t('groupDeliveryFailure')
  }
}

/** Render a persistent workspace group transcript without creating a second Bot Session. */
export function BotGroupDetail({ group, bots, loading, error, onRetry, onUpdate, onSend, onSendWithAttachments, onReact, loadAvatar, t }: {
  group: BotGroupDetailData | undefined
  bots?: readonly BotSummary[]
  loading: boolean
  error: string | null
  onRetry: () => void
  onUpdate?: BotWorkspaceProps['onUpdateGroup']
  onSend: (text: string, messageId?: string, targetBotIds?: readonly string[], replyToMessageId?: string) => Promise<void>
  onSendWithAttachments?: (
    text: string,
    attachments: readonly BotGroupAttachmentDraft[],
    messageId?: string,
    targetBotIds?: readonly string[],
    replyToMessageId?: string,
  ) => Promise<void>
  onReact?: (messageId: string, emoji: BotGroupReactionSummary['emoji'], action: 'add' | 'remove') => Promise<void>
  loadAvatar: BotWorkspaceProps['loadAvatar']
  t: BotWorkspaceViewProps['t']
}): ReactNode {
  const availableBots = bots ?? []
  const [draft, setDraft] = useState('')
  const [attachments, setAttachments] = useState<readonly BotGroupAttachmentDraft[]>([])
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [mentionQuery, setMentionQuery] = useState<string | null>(null)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [editOpen, setEditOpen] = useState(false)
  const [retryingMessageId, setRetryingMessageId] = useState<string | null>(null)
  const [replyingTo, setReplyingTo] = useState<BotGroupMessageSummary | null>(null)
  const [reactionMenuMessageId, setReactionMenuMessageId] = useState<string | null>(null)
  const [reactionWorkingMessageId, setReactionWorkingMessageId] = useState<string | null>(null)
  const transcript = useMemo(() => group?.messages ?? [], [group])
  const deliveriesByMessage = useMemo(() => {
    const result = new Map<string, readonly BotGroupDeliverySummary[]>()
    for (const delivery of group?.deliveries ?? []) {
      const current = result.get(delivery.messageId)
      result.set(delivery.messageId, current === undefined ? [delivery] : [...current, delivery])
    }
    return result
  }, [group])
  const transcriptRef = useRef<HTMLDivElement | null>(null)
  const composerRef = useRef<HTMLDivElement | null>(null)
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null)
  const attachmentsRef = useRef<readonly BotGroupAttachmentDraft[]>([])
  const attachmentMessageIdRef = useRef<string | null>(null)
  const attachmentDraftTextRef = useRef<string | null>(null)
  attachmentsRef.current = attachments
  const mentionOptions = useMemo(() => {
    if (group === undefined || mentionQuery === null) return []
    const query = mentionQuery.toLocaleLowerCase()
    return group.bots.filter(bot => bot.name.toLocaleLowerCase().includes(query))
  }, [group, mentionQuery])
  useEffect(() => {
    const node = transcriptRef.current
    if (node !== null) node.scrollTop = node.scrollHeight
  }, [transcript.length, transcriptRef])
  useEffect(() => {
    for (const attachment of attachmentsRef.current) releaseBotGroupAttachment(attachment)
    attachmentsRef.current = []
    attachmentMessageIdRef.current = null
    attachmentDraftTextRef.current = null
    setAttachments([])
    setAttachmentError(null)
    setDraft('')
    setMentionQuery(null)
    setMentionIndex(0)
    setReplyingTo(null)
    setReactionMenuMessageId(null)
    setReactionWorkingMessageId(null)
  }, [group?.id])
  useEffect(() => () => {
    for (const attachment of attachmentsRef.current) releaseBotGroupAttachment(attachment)
  }, [])
  const clearAttachments = (): void => {
    for (const attachment of attachmentsRef.current) releaseBotGroupAttachment(attachment)
    attachmentsRef.current = []
    attachmentMessageIdRef.current = null
    attachmentDraftTextRef.current = null
    setAttachments([])
  }
  const addAttachments = (files: readonly File[]): void => {
    setAttachmentError(null)
    attachmentMessageIdRef.current = null
    attachmentDraftTextRef.current = null
    setAttachments(current => [...current, ...files.map(createBotGroupAttachmentDraft)])
  }
  const removeAttachment = (id: string): void => {
    const removed = attachmentsRef.current.find(attachment => attachment.id === id)
    /* v8 ignore else -- remove controls emit ids from the current attachment list. */
    if (removed !== undefined) releaseBotGroupAttachment(removed)
    setAttachmentError(null)
    attachmentMessageIdRef.current = null
    attachmentDraftTextRef.current = null
    setAttachments(current => current.filter(attachment => attachment.id !== id))
  }
  const selectMention = (bot: BotSummary): void => {
    const input = composerInputRef.current
    /* v8 ignore next -- a visible mention option is rendered with its composer textarea mounted. */
    const cursor = input?.selectionStart ?? draft.length
    const before = draft.slice(0, cursor)
    const match = /(?:^|\s)@([^\s@]*)$/.exec(before)
    /* v8 ignore next -- mention options exist only while mentionQueryAt has matched this draft. */
    const start = match === null ? cursor : cursor - (match[1]?.length ?? 0) - 1
    const next = `${draft.slice(0, start)}@${bot.name} ${draft.slice(cursor)}`
    const nextCursor = start + bot.name.length + 2
    setDraft(next)
    setMentionQuery(null)
    setMentionIndex(0)
    requestAnimationFrame(() => {
      const nextInput = composerInputRef.current
      nextInput?.focus()
      nextInput?.setSelectionRange(nextCursor, nextCursor)
    })
  }
  const submit = async (): Promise<void> => {
    const text = draft.trim()
    if ((text === '' && attachments.length === 0) || sending) return
    if (replyingTo !== null && !transcript.some(message => message.id === replyingTo.id)) {
      setReplyingTo(null)
      setAttachmentError(t('groupReplyChanged'))
      return
    }
    /* v8 ignore next -- the undefined-group render returns before the composer exists. */
    const targets = group === undefined ? [] : mentionTargets(text, group.bots)
    setSending(true)
    setAttachmentError(null)
    try {
      if (attachments.length > 0) {
        if (onSendWithAttachments === undefined) throw new Error(t('groupAttachmentsUnavailable'))
        const messageId = attachmentMessageIdRef.current ?? `bot-group-message-${randomUUID()}`
        attachmentMessageIdRef.current = messageId
        attachmentDraftTextRef.current = text
        const attachmentText = text || t('groupAttachmentFile')
        if (targets.length === 0) {
          if (replyingTo === null) await onSendWithAttachments(attachmentText, attachments, messageId)
          else await onSendWithAttachments(attachmentText, attachments, messageId, undefined, replyingTo.id)
        } else if (replyingTo === null) await onSendWithAttachments(attachmentText, attachments, messageId, targets)
        else await onSendWithAttachments(attachmentText, attachments, messageId, targets, replyingTo.id)
        clearAttachments()
      } else if (targets.length === 0) {
        if (replyingTo === null) await onSend(text)
        else await onSend(text, undefined, undefined, replyingTo.id)
      } else if (replyingTo === null) await onSend(text, undefined, targets)
      else await onSend(text, undefined, targets, replyingTo.id)
      setDraft('')
      setMentionQuery(null)
      setReplyingTo(null)
    } catch (cause: unknown) {
      if (attachments.length > 0) setAttachmentError(cause instanceof Error ? cause.message : t('groupDeliveryFailure'))
      // Keep the draft and attachments visible so the owner can retry safely.
    } finally {
      setSending(false)
    }
  }
  const chooseReaction = async (message: BotGroupMessageSummary, reaction: BotGroupReactionSummary): Promise<void> => {
    if (onReact === undefined || reactionWorkingMessageId !== null) return
    setReactionWorkingMessageId(message.id)
    setReactionMenuMessageId(null)
    try {
      await onReact(message.id, reaction.emoji, reaction.viewerReacted === true ? 'remove' : 'add')
    } finally {
      setReactionWorkingMessageId(null)
    }
  }
  const setReaction = async (message: BotGroupMessageSummary, emoji: BotGroupReactionSummary['emoji']): Promise<void> => {
    /* v8 ignore next -- the reaction menu renders only with onReact and disables while working. */
    if (onReact === undefined || reactionWorkingMessageId !== null) return
    const current = message.reactions?.find(reaction => reaction.emoji === emoji)
    setReactionWorkingMessageId(message.id)
    setReactionMenuMessageId(null)
    try {
      await onReact(message.id, emoji, current?.viewerReacted === true ? 'remove' : 'add')
    } finally {
      setReactionWorkingMessageId(null)
    }
  }
  const retryMessage = async (message: BotGroupMessageSummary): Promise<void> => {
    /* v8 ignore next -- retry controls render only for user deliveries and disable while retrying. */
    if (message.sender.kind !== 'user' || retryingMessageId !== null) return
    setRetryingMessageId(message.id)
    try {
      if (message.replyToMessageId === undefined) await onSend(message.text, message.id, message.targetBotIds)
      else await onSend(message.text, message.id, message.targetBotIds, message.replyToMessageId)
    } catch {
      // The owner keeps the durable failure beside the transcript.
    } finally {
      setRetryingMessageId(null)
    }
  }
  if (group === undefined) {
    return (
      <section className={css.detailEmpty} aria-labelledby="yharness-bots-group-loading-title">
        <span className={css.emptyMark} aria-hidden="true"><IconUsersOutlineRegular size={24} /></span>
        <h2 id="yharness-bots-group-loading-title" className={css.emptyTitle}>{loading ? t('groupLoadingTitle') : t('chooseGroupTitle')}</h2>
        <p className={css.emptyDescription}>{loading ? t('groupLoadingDescription') : t('chooseGroupDescription')}</p>
        {error !== '' && error !== null && <div className={css.loadNotice} role="alert"><span>{error}</span><Button variant="ghost" size="sm" onClick={onRetry}>{t('retry')}</Button></div>}
      </section>
    )
  }
  const botsById = new Map(group.bots.map(bot => [bot.id, bot]))
  const hasUnsavedDraft = draft.length > 0 || attachments.length > 0 || replyingTo !== null || sending
  return (
    <section className={css.detail} aria-label={group.name}>
      <header className={css.detailHeader}>
        <span className={css.detailIdentity}>
          <GroupAvatarStack group={group} loadAvatar={loadAvatar} />
          <span className={css.detailIdentityCopy}>
            <span className={css.detailName}>{group.name}</span>
            <span className={css.detailRole}>{t('groupMemberNames', { count: group.bots.length })}</span>
          </span>
        </span>
        <span className={css.detailActions}>
          <Tag tone="neutral"><IconUsersOutlineRegular size={13} />{group.bots.length}</Tag>
          {onUpdate !== undefined && (
            <Tooltip label={t('editGroup')} side="bottom" portal>
              <Button variant="ghost" size="sm" aria-label={t('editGroup')} icon={<IconEditOutlineRegular size={14} />} onClick={() => { setEditOpen(true) }} />
            </Tooltip>
          )}
        </span>
      </header>
      {error !== '' && error !== null && <div className={css.groupNotice} role="alert"><span>{error}</span><Button variant="ghost" size="sm" onClick={onRetry}>{t('retry')}</Button></div>}
      <div className={css.groupThread} ref={(node) => { transcriptRef.current = node }} aria-live="polite">
        {transcript.length === 0
          ? <div className={css.threadEmpty}><p>{t('groupEmptyDescription')}</p></div>
          : transcript.map((message) => {
            const bot = message.sender.kind === 'bot' ? botsById.get(message.sender.botId) : undefined
            const deliveryStatuses = deliveriesByMessage.get(message.id) ?? []
            const replyParent = message.replyToMessageId === undefined
              ? undefined
              : transcript.find(candidate => candidate.id === message.replyToMessageId)
            const senderName = message.sender.kind === 'user' ? t('you') : message.sender.name
            return (
              <article id={`yharness-group-message-${message.id}`} className={clsx(css.groupMessage, message.sender.kind === 'user' && css.groupMessageUser)} key={message.id}>
                {message.sender.kind === 'bot' && <BotAvatar name={message.sender.name} identity={bot?.identity} accent={bot?.accent} avatar={bot?.avatar} botId={bot?.id} loadAvatar={loadAvatar} size="small" status={bot?.status} />}
                <div className={css.groupMessageBody}>
                  <span className={css.groupMessageSender}>{senderName}</span>
                  {replyParent !== undefined && (
                    <button type="button" className={css.groupReplyQuote} onClick={() => {
                      document.getElementById(`yharness-group-message-${replyParent.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
                    }} aria-label={t('groupJumpToReply', { name: replyParent.sender.kind === 'user' ? t('you') : replyParent.sender.name })}>
                      <span className={css.groupReplyQuoteAuthor}>{replyParent.sender.kind === 'user' ? t('you') : replyParent.sender.name}</span>
                      <span>{compactGroupQuote(replyParent.text)}</span>
                    </button>
                  )}
                  <p>{message.text}</p>
                  <BotGroupSentAttachments
                    attachments={message.attachments}
                    fallbackName={t('groupAttachmentFile')}
                    downloadLabel={name => t('groupDownloadAttachment', { name })}
                    downloadUrl={attachmentId => `/api/bots/group/downloadAttachment?${new URLSearchParams({
                      groupId: group.id, messageId: message.id, attachmentId,
                    })}`}
                  />
                  <div className={css.groupMessageActions}>
                    <Button
                      variant="ghost"
                      size="sm"
                      className={css.groupMessageAction}
                      aria-label={t('groupReplyTo', { name: senderName })}
                      onClick={() => { setReplyingTo(message); composerInputRef.current?.focus() }}
                    >
                      <span aria-hidden="true">↩</span>{t('reply')}
                    </Button>
                    {onReact !== undefined && (
                      <span className={css.groupReactionTools}>
                        <Button
                          variant="ghost"
                          size="sm"
                          className={css.groupMessageAction}
                          aria-label={t('groupReactTo', { name: senderName })}
                          aria-expanded={reactionMenuMessageId === message.id}
                          onClick={() => { setReactionMenuMessageId(current => current === message.id ? null : message.id) }}
                        >
                          <span aria-hidden="true">＋</span>{t('react')}
                        </Button>
                        {reactionMenuMessageId === message.id && (
                          <MenuSurface className={css.groupReactionMenu} role="menu" aria-label={t('groupReactionPicker')}>
                            {GROUP_REACTION_OPTIONS.map(emoji => (
                              <button
                                key={emoji}
                                type="button"
                                role="menuitem"
                                className={css.groupReactionOption}
                                aria-label={t('groupReactWith', { emoji })}
                                onClick={() => { void setReaction(message, emoji) }}
                              >{emoji}</button>
                            ))}
                          </MenuSurface>
                        )}
                      </span>
                    )}
                  </div>
                  {message.reactions !== undefined && message.reactions.length > 0 && (
                    <div className={css.groupReactions} aria-label={t('groupReactions')}>
                      {message.reactions.map(reaction => (
                        <button
                          key={reaction.emoji}
                          type="button"
                          className={clsx(css.groupReactionChip, reaction.viewerReacted === true && css.groupReactionChipSelected)}
                          aria-pressed={reaction.viewerReacted === true}
                          aria-label={t('groupReactWithCount', { emoji: reaction.emoji, count: reaction.count })}
                          disabled={reactionWorkingMessageId === message.id}
                          onClick={() => { void chooseReaction(message, reaction) }}
                        >
                          <span aria-hidden="true">{reaction.emoji}</span><span>{reaction.count}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {deliveryStatuses.length > 0 && (
                    <div className={css.groupDeliveryStatuses} aria-label={t('groupDeliveryStatus')}>
                      {deliveryStatuses.map((delivery) => {
                        const member = botsById.get(delivery.botId)
                        const name = member?.name ?? delivery.botId
                        const failed = delivery.status === 'failed'
                        return (
                          <span className={clsx(css.groupDeliveryStatus, failed && css.groupDeliveryStatusFailed)} key={`${delivery.messageId}-${delivery.botId}`}>
                            <span className={css.groupDeliveryStatusCopy}>{deliveryStatusText(delivery, name, t)}</span>
                            {failed && message.sender.kind === 'user' && (
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label={`${t('groupRetryDelivery')}: ${name}`}
                                disabled={retryingMessageId !== null}
                                onClick={() => { void retryMessage(message) }}
                              >
                                {retryingMessageId === message.id ? t('groupRetryingDelivery') : t('groupRetryDelivery')}
                              </Button>
                            )}
                          </span>
                        )
                      })}
                    </div>
                  )}
                </div>
              </article>
            )
          })}
      </div>
      <div
        className={css.groupComposerWrap}
        data-yh-unsaved-draft={hasUnsavedDraft ? '' : undefined}
        ref={composerRef}
        onBlur={(event) => {
          if (!composerRef.current?.contains(event.relatedTarget)) setMentionQuery(null)
        }}
      >
        {replyingTo !== null && (
          <div className={css.groupReplyComposerPreview} role="status">
            <span className={css.groupReplyComposerCopy}>
              <strong>{t('groupReplyingTo', { name: replyingTo.sender.kind === 'user' ? t('you') : replyingTo.sender.name })}</strong>
              <span>{compactGroupQuote(replyingTo.text)}</span>
            </span>
            <Button variant="ghost" size="sm" aria-label={t('clearReply')} onClick={() => { setReplyingTo(null) }}>
              <span aria-hidden="true">×</span>{t('clear')}
            </Button>
          </div>
        )}
        <BotGroupAttachments
          attachments={attachments}
          disabled={sending}
          labels={botGroupAttachmentLabels(t)}
          onAddFiles={addAttachments}
          onRemove={removeAttachment}
        />
        {attachmentError !== null && (
          <div className={css.groupAttachmentNotice} role="alert">
            <span>{attachmentError}</span>
            {onSendWithAttachments !== undefined && (
              <Button variant="ghost" size="sm" disabled={sending} onClick={() => { void submit() }}>{t('retry')}</Button>
            )}
          </div>
        )}
        {mentionQuery !== null && mentionOptions.length > 0 && (
          <MenuSurface className={css.mentionMenu} role="listbox" aria-label={t('mentionBots')}>
            {mentionOptions.map((bot, index) => (
              <button
                type="button"
                role="option"
                aria-selected={index === mentionIndex}
                className={clsx(css.mentionOption, index === mentionIndex && css.mentionOptionSelected)}
                key={bot.id}
                onMouseDown={(event) => { event.preventDefault() }}
                onClick={() => { selectMention(bot) }}
              >
                <BotAvatar name={bot.name} identity={bot.identity} accent={bot.accent} avatar={bot.avatar} botId={bot.id} loadAvatar={loadAvatar} size="small" />
                <span className={css.mentionOptionCopy}>
                  <span className={css.mentionOptionName}>{bot.name}</span>
                  <span className={css.mentionOptionHint}>{t('mentionBotHint')}</span>
                </span>
              </button>
            ))}
          </MenuSurface>
        )}
        <textarea
          className={css.groupComposer}
          ref={composerInputRef}
          aria-label={t('groupMessagePlaceholder', { name: group.name })}
          placeholder={t('groupMessagePlaceholder', { name: group.name })}
          value={draft}
          disabled={sending}
          onChange={(event) => {
            const value = event.currentTarget.value
            if (attachmentMessageIdRef.current !== null && attachmentDraftTextRef.current !== null
              && value.trim() !== attachmentDraftTextRef.current) {
              attachmentMessageIdRef.current = null
              attachmentDraftTextRef.current = null
            }
            setDraft(value)
            setMentionQuery(mentionQueryAt(value, event.currentTarget.selectionStart))
            setMentionIndex(0)
          }}
          onKeyDown={(event) => {
            if (mentionQuery !== null && mentionOptions.length > 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault()
              setMentionIndex(current => event.key === 'ArrowDown'
                ? (current + 1) % mentionOptions.length
                : (current - 1 + mentionOptions.length) % mentionOptions.length)
              return
            }
            if (mentionQuery !== null && mentionOptions.length > 0 && (event.key === 'Enter' || event.key === 'Tab')) {
              event.preventDefault()
              const option = mentionOptions[mentionIndex]
              /* v8 ignore else -- mentionIndex is maintained modulo the nonempty option list. */
              if (option !== undefined) selectMention(option)
              return
            }
            if (event.key === 'Escape' && mentionQuery !== null) {
              event.preventDefault()
              setMentionQuery(null)
              return
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void submit()
            }
          }}
        />
        <Button variant="primary" size="sm" aria-label={t('groupSend')} icon={<IconPaperPlaneOutlineRegular size={15} />} disabled={(draft.trim() === '' && attachments.length === 0) || sending} onClick={() => { void submit() }} />
      </div>
      <EditGroupDialog
        open={editOpen}
        onClose={() => { setEditOpen(false) }}
        onUpdate={onUpdate}
        group={group}
        bots={availableBots}
        error={error}
        t={t}
      />
    </section>
  )
}

function profileCapabilityList(value: string): readonly string[] {
  return [...new Set(value.split(/[,\n]/u).map(item => item.trim()).filter(Boolean))]
}

function profileCapabilityText(values: readonly string[] | undefined): string {
  return values?.join(', ') ?? ''
}

function BotProfileFields({
  description, persona, capabilities, onDescriptionChange, onPersonaChange, onCapabilitiesChange, disabled, t,
}: {
  description: string
  persona: string
  capabilities: string
  onDescriptionChange: (value: string) => void
  onPersonaChange: (value: string) => void
  onCapabilitiesChange: (value: string) => void
  disabled: boolean
  t: BotWorkspaceViewProps['t']
}): ReactNode {
  return (
    <>
      <div className={css.dialogField}>
        <label className={css.dialogLabel} htmlFor="yharness-bot-profile-description">{t('botDescription')}</label>
        <textarea
          id="yharness-bot-profile-description"
          className={css.profileTextarea}
          value={description}
          maxLength={240}
          placeholder={t('botDescriptionPlaceholder')}
          onChange={(event) => { onDescriptionChange(event.currentTarget.value) }}
          disabled={disabled}
        />
        <span className={css.dialogHelper}>{t('botDescriptionHelp')}</span>
      </div>
      <div className={css.dialogField}>
        <label className={css.dialogLabel} htmlFor="yharness-bot-profile-persona">{t('botPersona')}</label>
        <textarea
          id="yharness-bot-profile-persona"
          className={css.profileTextarea}
          value={persona}
          maxLength={4000}
          placeholder={t('botPersonaPlaceholder')}
          onChange={(event) => { onPersonaChange(event.currentTarget.value) }}
          disabled={disabled}
        />
        <span className={css.dialogHelper}>{t('botPersonaHelp')}</span>
      </div>
      <div className={css.dialogField}>
        <label className={css.dialogLabel} htmlFor="yharness-bot-profile-capabilities">{t('botCapabilities')}</label>
        <Input
          id="yharness-bot-profile-capabilities"
          value={capabilities}
          placeholder={t('botCapabilitiesPlaceholder')}
          onChange={(event) => { onCapabilitiesChange(event.currentTarget.value) }}
          disabled={disabled}
        />
        <span className={css.dialogHelper}>{t('botCapabilitiesHelp')}</span>
      </div>
    </>
  )
}

function NewBotDialog({ open, onClose, onCreate, error, t }: {
  open: boolean
  onClose: () => void
  onCreate: BotWorkspaceProps['onCreateBot']
  error: string | null
  t: BotWorkspaceViewProps['t']
}) {
  const [name, setName] = useState('')
  const [identity, setIdentity] = useState<BotIdentity>('agent')
  const [accent, setAccent] = useState<BotAccent>('violet')
  const [description, setDescription] = useState('')
  const [persona, setPersona] = useState('')
  const [capabilities, setCapabilities] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const submit = async () => {
    const next = name.trim()
    if (next === '' || submitting) return
    setSubmitting(true)
    try {
      const descriptionValue = description.trim()
      const personaValue = persona.trim()
      const capabilityValues = profileCapabilityList(capabilities)
      await onCreate({
        name: next, identity, accent,
        ...(descriptionValue === '' ? {} : { description: descriptionValue }),
        ...(personaValue === '' ? {} : { persona: personaValue }),
        ...(capabilityValues.length === 0 ? {} : { capabilities: capabilityValues }),
      })
      setName('')
      setIdentity('agent')
      setAccent('violet')
      setDescription('')
      setPersona('')
      setCapabilities('')
      onClose()
    } catch {
      // The owner keeps the request and publishes its failure for this dialog.
    } finally {
      setSubmitting(false)
    }
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('newBotTitle')}
      description={t('newBotDescription')}
      closeLabel={t('cancel')}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" onClick={() => { void submit() }} disabled={name.trim() === '' || submitting}>{submitting ? t('creating') : t('create')}</Button>
        </>
      )}
    >
      {error !== null && <div className={css.dialogNotice} role="alert">{error}</div>}
      <div className={css.dialogField} aria-busy={submitting}>
        <label className={css.dialogLabel} htmlFor="yharness-bots-new-name">{t('newBotName')}</label>
        <Input
          id="yharness-bots-new-name"
          data-modal-autofocus
          value={name}
          placeholder={t('newBotNamePlaceholder')}
          onChange={(event) => { setName(event.currentTarget.value) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              void submit()
            }
          }}
        />
      </div>
      <BotAppearancePicker
        identity={identity}
        accent={accent}
        onIdentityChange={setIdentity}
        onAccentChange={setAccent}
        disabled={submitting}
        t={t}
      />
      <BotProfileFields
        description={description}
        persona={persona}
        capabilities={capabilities}
        onDescriptionChange={setDescription}
        onPersonaChange={setPersona}
        onCapabilitiesChange={setCapabilities}
        disabled={submitting}
        t={t}
      />
    </Modal>
  )
}

function NewWorkerDialog({ open, botName, onClose, onCreate, t }: {
  open: boolean
  botName: string
  onClose: () => void
  onCreate: (label: string) => Promise<void>
  t: BotWorkspaceViewProps['t']
}) {
  const [label, setLabel] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  useEffect(() => {
    if (!open) return
    setLabel('')
    setError(null)
    setSubmitting(false)
  }, [open])
  const submit = async (): Promise<void> => {
    const trimmed = label.trim()
    if (trimmed === '' || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      await onCreate(trimmed)
      onClose()
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSubmitting(false)
    }
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('newWorkerTitle')}
      description={t('newWorkerDescription')}
      closeLabel={t('cancel')}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" onClick={() => { void submit() }} disabled={label.trim() === '' || submitting}>
            {submitting ? t('creatingWorker') : t('createWorker')}
          </Button>
        </>
      )}
    >
      {error !== null && <div className={css.dialogNotice} role="alert">{error}</div>}
      <div className={css.dialogField} aria-busy={submitting}>
        <label className={css.dialogLabel} htmlFor="yharness-bots-new-worker-label">{t('workerLabel')}</label>
        <Input
          id="yharness-bots-new-worker-label"
          data-modal-autofocus
          value={label}
          placeholder={t('workerLabelPlaceholder')}
          onChange={(event) => { setLabel(event.currentTarget.value) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              void submit()
            }
          }}
          disabled={submitting}
          aria-label={t('workerLabel')}
        />
        <span className={css.dialogHelper}>{t('workerOwnerHint', { name: botName })}</span>
      </div>
    </Modal>
  )
}

export function BotDetail({
  bot, sessionId, children, headerActions, t, loadAvatar, onEditAvatar, onRename, onUpdateProfile, share, memoryManager, routineManager,
  skillManager, routineRevision = 0, loading, workspaceActions = [], readGrokHistory,
}: {
  bot: BotSummary | undefined
  /** Session selected by the Bots panel, used by session-scoped toolbar actions. */
  sessionId?: string
  children: ReactNode
  headerActions?: ReactNode
  workspaceActions?: readonly BotToolbarItem[]
  readGrokHistory?: ((id: string) => Promise<BotGrokHistoryView | null>) | undefined
  t: BotWorkspaceViewProps['t']
  loadAvatar: BotWorkspaceViewProps['loadAvatar']
  onEditAvatar?: (() => void) | undefined
  onRename?: ((id: string, name: string) => Promise<void>) | undefined
  onUpdateProfile?: ((id: string, profile: BotProfileUpdate) => Promise<void>) | undefined
  share?: BotShareActions | undefined
  memoryManager?: BotMemoryManagerActions | undefined
  skillManager?: BotSkillManagerActions | undefined
  routineManager?: BotRoutineManagerActions | undefined
  routineRevision?: number
  loading: boolean
}) {
  const [renameTarget, setRenameTarget] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [renameError, setRenameError] = useState(false)
  const [profileTarget, setProfileTarget] = useState<string | null>(null)
  const [profileName, setProfileName] = useState('')
  const [profileDescription, setProfileDescription] = useState('')
  const [profilePersona, setProfilePersona] = useState('')
  const [profileCapabilities, setProfileCapabilities] = useState('')
  const [profileError, setProfileError] = useState<'conflict' | 'failed' | null>(null)
  const [profileRevision, setProfileRevision] = useState<number | undefined>()
  const [profileSaving, setProfileSaving] = useState(false)
  const profileOperationGeneration = useRef(0)
  const profileBotIdRef = useRef<string | undefined>(bot?.id)
  profileBotIdRef.current = bot?.id
  const isCurrentProfileOperation = (target: string, generation: number): boolean => (
    profileBotIdRef.current === target && profileOperationGeneration.current === generation
  )
  const [memoryOpen, setMemoryOpen] = useState(false)
  useEffect(() => {
    if (profileTarget !== null && profileTarget !== bot?.id) {
      profileOperationGeneration.current += 1
      setProfileTarget(null)
      setProfileRevision(undefined)
      setProfileError(null)
      setProfileSaving(false)
    }
  }, [bot?.id, profileTarget])
  const [skillsOpen, setSkillsOpen] = useState(false)
  useEffect(() => {
    setSkillsOpen(false)
  }, [bot?.id])
  const [routineOpen, setRoutineOpen] = useState(false)
  const [shareTarget, setShareTarget] = useState<string | null>(null)
  const [historyTarget, setHistoryTarget] = useState<string | null>(null)
  if (bot === undefined) {
    if (loading) {
      return (
        <section className={css.detailEmpty} aria-labelledby="yharness-bots-loading-title">
          <span className={css.emptyMark} aria-hidden="true"><StateDot state="ongoing" size={16} /></span>
          <h2 id="yharness-bots-loading-title" className={css.emptyTitle}>{t('loadingTitle')}</h2>
          <p className={css.emptyDescription}>{t('loadingDescription')}</p>
        </section>
      )
    }
    return (
      <section className={css.detailEmpty} aria-labelledby="yharness-bots-empty-title">
        <span className={css.emptyMark} aria-hidden="true"><IconSidebarBotsOutlineRegular size={24} /></span>
        <h2 id="yharness-bots-empty-title" className={css.emptyTitle}>{t('chooseBotTitle')}</h2>
        <p className={css.emptyDescription}>{t('chooseBotDescription')}</p>
      </section>
    )
  }
  const items: BotToolbarItem[] = [
    ...(onUpdateProfile === undefined ? [] : [{
      id: 'edit-profile',
      label: t('editBotProfile'),
      icon: <IconEditOutlineRegular size={16} />,
      run: () => {
        profileOperationGeneration.current += 1
        setProfileName(bot.name)
        setProfileDescription(bot.description ?? '')
        setProfilePersona(bot.persona ?? '')
        setProfileCapabilities(profileCapabilityText(bot.capabilities))
        setProfileError(null)
        setProfileRevision(bot.updatedAt)
        setProfileTarget(bot.id)
      },
    }]),
    ...(onUpdateProfile !== undefined || onRename === undefined ? [] : [{
      id: 'rename', label: t('renameBot'), icon: <IconEditOutlineRegular size={16} />,
      run: () => { setName(bot.name); setRenameError(false); setRenameTarget(bot.id) },
    }]),
    ...(onEditAvatar === undefined ? [] : [{
      id: 'edit-avatar', label: t('editAvatar'), icon: <IconEditOutlineRegular size={16} />, run: onEditAvatar,
    }]),
    ...(share === undefined ? [] : [{
      id: 'share', label: t('shareBot'), icon: <IconShareOutlineRegular size={16} />, run: () => { setShareTarget(bot.id) },
    }]),
    ...(memoryManager === undefined ? [] : [{
      id: 'memory', label: t('manageMemories'), icon: <IconContextInjectionOutlineRegular size={16} />, run: () => { setMemoryOpen(true) },
    }]),
    ...(skillManager === undefined ? [] : [{
      id: 'skills', label: t('manageSkills'), icon: <IconSidebarSkillsOutlineRegular size={16} />, run: () => { setSkillsOpen(true) },
    }]),
    ...(routineManager === undefined ? [] : [{
      id: 'routines', label: t('manageRoutines'), icon: <IconClockOutlineRegular size={16} />, run: () => { setRoutineOpen(true) },
    }]),
    ...(sessionId === undefined ? [] : [{
      id: 'find-in-chat',
      label: t('findInChat'),
      icon: <IconSidebarSearchOutlineRegular size={16} />,
      run: () => {
        globalThis.dispatchEvent(new CustomEvent('yharness:bot-find-chat', {
          detail: { sessionId },
        }))
      },
    }]),
    ...(readGrokHistory === undefined ? [] : [{
      id: 'history', label: t('grokHistory'), icon: <IconArchiveOffOutlineRegular size={16} />, run: () => { setHistoryTarget(bot.id) },
    }]),
    ...workspaceActions,
  ]
  return (
    <section className={css.detail} aria-label={bot.name}>
      <header className={css.detailHeader}>
        <span className={css.detailIdentity}>
          <BotAvatar name={bot.name} identity={bot.identity} accent={bot.accent} avatar={bot.avatar} botId={bot.id} loadAvatar={loadAvatar} status={bot.status} size="large" />
          <span className={css.detailIdentityCopy}>
            <span className={css.detailName}>{bot.name}</span>
            <span className={css.detailMeta}>
              {bot.status !== undefined && bot.status !== 'idle' && (
                <span className={css.detailStatus}>
                  <StateDot state={statusState(bot.status)} size={8} />
                  {statusLabel(bot.status, t)}
                </span>
              )}
              {bot.description !== undefined && bot.description !== '' && <span className={css.detailRole}>{bot.description}</span>}
              {runtimeLabel(bot.modelProvider, t) !== undefined && <Tag tone="neutral">{runtimeLabel(bot.modelProvider, t)}</Tag>}
            </span>
          </span>
        </span>
        <span className={css.detailActions}>
          {headerActions}
          <BotToolbarMenu key={bot.id} items={items} label={t('botMenu')} />
        </span>
      </header>
      {share !== undefined && (
        <BotShareDialog key={bot.id} bot={bot} actions={share} open={shareTarget === bot.id}
          onClose={() => { setShareTarget(null) }} t={t} />
      )}
      {readGrokHistory !== undefined && (
        <GrokHistoryDialog key={bot.id} botId={bot.id} botName={bot.name} read={readGrokHistory}
          open={historyTarget === bot.id} onClose={() => { setHistoryTarget(null) }} t={t} />
      )}
      {bot.status === 'working' && (bot.preview !== undefined || bot.activity !== undefined) && (
        <div className={css.activityBanner} role="status">
          <StateDot state="ongoing" size={14} />
          <span>{bot.preview ?? bot.activity}</span>
        </div>
      )}
      <div className={css.thread}>
        {children ?? <div className={css.threadEmpty} role="status"><p>{t(bot.status === 'preparing' ? 'preparingBot' : 'conversationUnavailable')}</p></div>}
      </div>
      {onUpdateProfile !== undefined && <Modal
        open={profileTarget !== null}
        onClose={() => { if (!profileSaving) { setProfileTarget(null); setProfileRevision(undefined) } }}
        title={t('editBotProfile')}
        description={t('editBotProfileDescription')}
        closeLabel={t('cancel')}
        footer={(
          <>
            <Button variant="ghost" onClick={() => { setProfileTarget(null); setProfileRevision(undefined) }} disabled={profileSaving}>{t('cancel')}</Button>
            <Button
              variant="primary"
              disabled={profileSaving || profileName.trim() === ''}
              onClick={() => {
                /* v8 ignore next -- the save control renders only for the open, matching profile target. */
                if (profileTarget === null || profileTarget !== bot.id) return
                const target = profileTarget
                const operationGeneration = ++profileOperationGeneration.current
                setProfileSaving(true)
                setProfileError(null)
                const profile: BotProfileUpdate = {
                  ...(profileRevision === undefined ? {} : { expectedUpdatedAt: profileRevision }),
                  name: profileName.trim(),
                  description: profileDescription.trim(),
                  persona: profilePersona.trim(),
                  capabilities: profileCapabilityList(profileCapabilities),
                }
                void onUpdateProfile(target, profile).then(() => {
                  if (!isCurrentProfileOperation(target, operationGeneration)) return
                  setProfileTarget(null)
                  setProfileRevision(undefined)
                }, (cause: unknown) => {
                  if (!isCurrentProfileOperation(target, operationGeneration)) return
                  setProfileError(cause instanceof Error && cause.name === 'BotProfileConflictError' ? 'conflict' : 'failed')
                })
                  .finally(() => {
                    if (isCurrentProfileOperation(target, operationGeneration)) setProfileSaving(false)
                  })
              }}
            >{t(profileSaving ? 'savingProfile' : 'saveProfile')}</Button>
          </>
        )}
      >
        {profileError !== null && <div className={css.dialogNotice} role="alert">{t(profileError === 'conflict' ? 'profileConflict' : 'profileSaveFailed')}</div>}
        <div className={css.dialogField} aria-busy={profileSaving}>
          <label className={css.dialogLabel} htmlFor="yharness-bot-profile-name">{t('newBotName')}</label>
          <Input
            id="yharness-bot-profile-name"
            data-modal-autofocus
            value={profileName}
            disabled={profileSaving}
            onChange={(event) => { setProfileName(event.currentTarget.value) }}
          />
        </div>
        <BotProfileFields
          description={profileDescription}
          persona={profilePersona}
          capabilities={profileCapabilities}
          onDescriptionChange={setProfileDescription}
          onPersonaChange={setProfilePersona}
          onCapabilitiesChange={setProfileCapabilities}
          disabled={profileSaving}
          t={t}
        />
      </Modal>}
      {onRename !== undefined && <Modal open={renameTarget !== null} onClose={() => { if (!saving) setRenameTarget(null) }}
        title={t('renameBot')} description={t('renameDescription')} closeLabel={t('cancel')}
        footer={<><Button variant="ghost" onClick={() => { setRenameTarget(null) }} disabled={saving}>{t('cancel')}</Button>
          <Button variant="primary" disabled={saving || name.trim() === ''} onClick={() => {
            /* v8 ignore next -- the save control renders only for the open rename target. */
            if (renameTarget === null) return
            setSaving(true)
            setRenameError(false)
            void onRename(renameTarget, name.trim()).then(() => { setRenameTarget(null) }, () => { setRenameError(true) })
              .finally(() => { setSaving(false) })
          }}>{t(saving ? 'savingName' : 'saveName')}</Button></>}>
        {renameError && <div className={css.dialogNotice} role="alert">{t('renameFailed')}</div>}
        <div className={css.dialogField}><label className={css.dialogLabel} htmlFor="yharness-bot-rename">{t('newBotName')}</label>
          <Input id="yharness-bot-rename" data-modal-autofocus value={name} disabled={saving}
            onChange={(event) => { setName(event.currentTarget.value) }} /></div>
      </Modal>}
      {memoryManager !== undefined && (
        <BotMemoryManager
          key={`memory-${bot.id}`}
          bot={bot}
          actions={memoryManager}
          loadAvatar={loadAvatar}
          open={memoryOpen}
          onClose={() => { setMemoryOpen(false) }}
          t={t}
        />
      )}
      {skillManager !== undefined && (
        <BotSkillsManager
          key={bot.id}
          bot={bot}
          actions={skillManager}
          loadAvatar={loadAvatar}
          open={skillsOpen}
          onClose={() => { setSkillsOpen(false) }}
          t={t}
        />
      )}
      {routineManager !== undefined && (
        <BotRoutineManager
          key={`routine-${bot.id}`}
          bot={bot}
          actions={routineManager}
          revision={routineRevision}
          loadAvatar={loadAvatar}
          open={routineOpen}
          onClose={() => { setRoutineOpen(false) }}
          t={t}
        />
      )}
    </section>
  )
}

function BotSectionDialog({ bot, onClose, onOrganize, t }: {
  bot: BotSummary | undefined
  onClose: () => void
  onOrganize: (id: string, patch: BotOrganizationPatch) => Promise<void>
  t: BotWorkspaceViewProps['t']
}) {
  const [name, setName] = useState(bot?.group ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setName(bot?.group ?? '')
    setError(null)
  }, [bot])
  if (bot === undefined) return null
  const submit = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    setError(null)
    try {
      const section = name.trim()
      await onOrganize(bot.id, { group: section === '' ? null : section })
      onClose()
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('organizationSaveFailed'))
    } finally {
      setSaving(false)
    }
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={t('folderDialogTitle')}
      description={t('folderDialogDescription')}
      closeLabel={t('cancel')}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" onClick={() => { void submit() }} disabled={saving}>{saving ? t('saving') : t('save')}</Button>
        </>
      )}
    >
      {error !== null && <div className={css.dialogNotice} role="alert">{error}</div>}
      <div className={css.dialogField} aria-busy={saving}>
        <label className={css.dialogLabel} htmlFor="yharness-bots-folder-name">{t('folderName')}</label>
        <Input
          id="yharness-bots-folder-name"
          data-modal-autofocus
          value={name}
          maxLength={BOT_FOLDER_NAME_LIMIT}
          placeholder={t('folderNamePlaceholder')}
          onChange={(event) => { setName(event.currentTarget.value) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              void submit()
            }
          }}
        />
      </div>
    </Modal>
  )
}

function NewFolderDialog({ open, onClose, onCreate, existingNames, t }: {
  open: boolean
  onClose: () => void
  onCreate: (name: string) => boolean
  existingNames: readonly string[]
  t: BotWorkspaceViewProps['t']
}) {
  const [name, setName] = useState('')
  const [error, setError] = useState(false)
  useEffect(() => {
    if (!open) return
    setName('')
    setError(false)
  }, [open])
  const submit = (): void => {
    const trimmed = name.trim()
    if (trimmed === '' || trimmed.length > BOT_FOLDER_NAME_LIMIT
      || existingNames.some(value => value.toLocaleLowerCase() === trimmed.toLocaleLowerCase())) {
      setError(true)
      return
    }
    if (onCreate(trimmed)) onClose()
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('newFolderTitle')}
      description={t('newFolderDescription')}
      closeLabel={t('cancel')}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" onClick={submit} disabled={name.trim() === ''}>{t('createFolder')}</Button>
        </>
      )}
    >
      {error && <div className={css.dialogNotice} role="alert">{t('folderNameTaken')}</div>}
      <div className={css.dialogField}>
        <label className={css.dialogLabel} htmlFor="yharness-bots-new-folder-name">{t('folderName')}</label>
        <Input
          id="yharness-bots-new-folder-name"
          data-modal-autofocus
          value={name}
          maxLength={BOT_FOLDER_NAME_LIMIT}
          placeholder={t('folderNamePlaceholder')}
          onChange={(event) => { setName(event.currentTarget.value); setError(false) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              submit()
            }
          }}
        />
      </div>
    </Modal>
  )
}

function FolderContextMenu({ state, onClose, onCreate, t }: {
  state: FolderMenuState | null
  onClose: () => void
  onCreate: () => void
  t: BotWorkspaceViewProps['t']
}) {
  if (state === null) return null
  return (
    <Menu
      open
      onClose={onClose}
      portal
      autoFocus
      getAnchorRect={() => new DOMRect(state.x, state.y, 1, 1)}
      items={[{ id: 'new-folder', label: t('newFolder'), icon: <IconPlusOutlineRegular size={14} /> }]}
      onSelect={(id) => {
        if (id === 'new-folder') onCreate()
      }}
      anchor={<span className={css.folderMenuAnchor} aria-hidden="true" />}
    />
  )
}

const GITHUB_APP_POLL_MS = 2000

function isActiveGitHubAttempt(attempt: GitHubAppSignInAttempt | null | undefined): boolean {
  return attempt?.phase === 'starting' || attempt?.phase === 'waiting'
}

/**
 * Render the owner-facing GitHub device-flow controls.
 * @param props - Account actions, locale, and optional state from an inline Bot card.
 * @returns the redacted GitHub account section.
 */
export function GitHubAppSignInSection({ actions, t, initialView, compact = false }: {
  actions: GitHubAppSignInActions
  t: BotWorkspaceViewProps['t']
  /** Optional already-started view supplied by an in-chat connection request. */
  initialView?: GitHubAppSignInView
  /** Keep only the flow controls when a parent Bot card already supplies its chrome. */
  compact?: boolean
}): ReactNode {
  const [view, setView] = useState<GitHubAppSignInView | undefined>(initialView)
  const [loading, setLoading] = useState(initialView === undefined)
  const [busy, setBusy] = useState<'start' | 'cancel' | 'disconnect' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const epochRef = useRef(0)
  const timerRef = useRef<number | undefined>()
  const copyTimerRef = useRef<number | undefined>()
  const viewRef = useRef<GitHubAppSignInView | undefined>()
  const pollRef = useRef<((epoch: number) => Promise<void>) | undefined>()

  const schedulePoll = useMemo(() => (epoch: number) => {
    if (epochRef.current !== epoch || !isActiveGitHubAttempt(viewRef.current?.attempt)) return
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => { void pollRef.current?.(epoch) }, GITHUB_APP_POLL_MS)
  }, [])

  const poll = useMemo(() => async (epoch: number): Promise<void> => {
    if (epochRef.current !== epoch) return
    try {
      const next = await actions.getGitHubAppSignIn()
      if (epochRef.current !== epoch) return
      viewRef.current = next
      setView(next)
      setError(null)
      setLoading(false)
    } catch {
      if (epochRef.current === epoch) {
        setError(t('githubAccountError'))
        setLoading(false)
      }
    } finally {
      if (epochRef.current === epoch) schedulePoll(epoch)
    }
  }, [actions, schedulePoll, t])

  pollRef.current = poll
  useEffect(() => {
    const epoch = ++epochRef.current
    viewRef.current = initialView
    setBusy(null)
    setView(initialView)
    setLoading(initialView === undefined)
    setError(null)
    setCopied(false)
    void poll(epoch)
    return () => {
      epochRef.current += 1
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
    }
  }, [initialView, poll])

  const apply = async (
    kind: 'start' | 'cancel' | 'disconnect',
    operation: () => Promise<GitHubAppSignInView>,
  ): Promise<void> => {
    const epoch = ++epochRef.current
    setBusy(kind)
    setError(null)
    try {
      const next = await operation()
      if (epochRef.current !== epoch) return
      viewRef.current = next
      setView(next)
      setCopied(false)
    } catch {
      if (epochRef.current === epoch) setError(t('githubAccountError'))
    } finally {
      if (epochRef.current === epoch) {
        setBusy(null)
        schedulePoll(epoch)
      }
    }
  }

  const attempt = view?.attempt ?? null
  const waitingAttempt = attempt?.phase === 'waiting' ? attempt : undefined
  const active = isActiveGitHubAttempt(attempt)
  const connected = view?.status === 'connected'
  if (view?.status === 'unavailable') return null

  const copyCode = (): void => {
    if (waitingAttempt === undefined || copied) return
    const epoch = epochRef.current
    void writeClipboard(waitingAttempt.code).then((success: boolean) => {
      if (!success || epochRef.current !== epoch) return
      setCopied(true)
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        if (epochRef.current === epoch) setCopied(false)
      }, 1000)
    })
  }

  const accountActions = (
    <span className={css.githubAccountActions}>
      {connected && (
        <Button
          variant="outline"
          size="sm"
          disabled={busy !== null}
          onClick={() => { void apply('disconnect', actions.disconnectGitHubApp) }}
        >
          {busy === 'disconnect' ? t('githubAccountDisconnecting') : t('githubAccountDisconnect')}
        </Button>
      )}
      {!connected && !active && (view !== undefined || error !== null) && (
        <Button
          variant="outline"
          size="sm"
          disabled={busy !== null || loading}
          onClick={() => { void apply('start', actions.startGitHubAppSignIn) }}
        >
          {attempt?.phase === 'failed' ? t('githubAccountRetry') : t('githubAccountConnect')}
        </Button>
      )}
    </span>
  )

  return (
    <section
      className={compact ? css.githubAccountInline : css.githubAccountSection}
      {...(compact ? { 'aria-label': t('githubAccountLabel') } : { 'aria-labelledby': 'yharness-github-account-title' })}
    >
      {compact ? (
        <div className={css.githubAccountInlineActions}>
          {connected ? <span className={css.githubAccountStatus} role="status">{t('githubAccountConnected')}</span> : accountActions}
        </div>
      ) : (
        <div className={css.githubAccountHeader}>
          <span className={css.githubAccountIcon} aria-hidden="true">
            {connectedAppGlyph({ appId: 'github', size: 18 })}
          </span>
          <span className={css.githubAccountCopy}>
            <strong id="yharness-github-account-title">{t('githubAccountLabel')}</strong>
            <span>{connected ? t('githubAccountConnected') : t('githubAccountDescription')}</span>
          </span>
          {accountActions}
        </div>
      )}
      {loading && view === undefined && (
        <div className={css.githubAccountStatus} role="status">
          <StateDot state="ongoing" size={12} />
          <span>{t('githubAccountChecking')}</span>
        </div>
      )}
      {active && attempt?.phase === 'starting' && (
        <div className={css.githubAccountStatus} role="status">
          <StateDot state="ongoing" size={12} />
          <span>{t('githubAccountStarting')}</span>
        </div>
      )}
      {waitingAttempt !== undefined && (
        <div className={css.githubAccountFlow}>
          <span className={css.githubAccountHelper}>{t('githubAccountWaiting')}</span>
          <div className={css.githubAccountCodeRow}>
            <span className={css.githubAccountCodeLabel}>{t('githubAccountCodeLabel')}</span>
            <code>{waitingAttempt.code}</code>
            <Button
              variant="ghost"
              size="sm"
              icon={copied ? <IconCheckOutlineRegular size={14} /> : <IconCopyOutlineRegular size={14} />}
              onClick={copyCode}
            >
              {copied ? t('githubAccountCodeCopied') : t('githubAccountCopyCode')}
            </Button>
          </div>
          <div className={css.githubAccountFlowActions}>
            <a className={css.githubAccountLink} href={waitingAttempt.url} target="_blank" rel="noreferrer">
              {t('githubAccountOpenGitHub')}
            </a>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy !== null}
              onClick={() => { void apply('cancel', () => actions.cancelGitHubAppSignIn(waitingAttempt.id)) }}
            >
              {busy === 'cancel' ? t('githubAccountCancelling') : t('githubAccountCancel')}
            </Button>
          </div>
        </div>
      )}
      {attempt?.phase === 'failed' && <div className={css.githubAccountStatus}>{t('githubAccountFailed')}</div>}
      {error !== null && <div className={css.githubAccountError} role="alert">{error}</div>}
    </section>
  )
}

function ConnectedAppsDialog({
  bot, open, onClose, onLoad, onSet, onLoadMcpActions, onSetMcpActionEnabled, onReconnectMcpConnector, githubAppSignIn, t,
}: {
  bot: BotSummary | undefined
  open: boolean
  onClose: () => void
  onLoad?: ((botId: string) => Promise<readonly BotConnectedAppAccess[]>) | undefined
  onSet?: ((botId: string, appId: string, allowed: boolean) => Promise<void>) | undefined
  onLoadMcpActions?: (() => Promise<readonly McpActionServerView[]>) | undefined
  onSetMcpActionEnabled?: (
    (serverName: string, actionName: string, enabled: boolean) => Promise<readonly McpActionServerView[]>
  ) | undefined
  onReconnectMcpConnector?: ((serverName: string) => Promise<readonly McpActionServerView[]>) | undefined
  githubAppSignIn?: GitHubAppSignInActions | undefined
  t: BotWorkspaceViewProps['t']
}) {
  type ConnectedAppCatalog = {
    readonly botId: string
    readonly requestId: number
    readonly apps: readonly BotConnectedAppAccess[]
    readonly error: string | null
  }
  type ConnectedAppSave = {
    readonly botId: string
    readonly requestId: number
    readonly appId: string
  }
  type McpActionSave = {
    readonly requestId: number
    readonly serverName: string
    readonly actionName: string
  }
  type McpActionReconnect = {
    readonly requestId: number
    readonly serverName: string
  }
  const [catalog, setCatalog] = useState<ConnectedAppCatalog | undefined>()
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState<ConnectedAppSave | null>(null)
  const [actionMode, setActionMode] = useState(false)
  const [actionCatalog, setActionCatalog] = useState<readonly McpActionServerView[] | undefined>()
  const [actionLoading, setActionLoading] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionSaving, setActionSaving] = useState<McpActionSave | null>(null)
  const [actionReconnecting, setActionReconnecting] = useState<McpActionReconnect | null>(null)
  const requestSequence = useRef(0)
  const actionRequestSequence = useRef(0)
  const botId = bot?.id
  useEffect(() => {
    if (!open || botId === undefined) {
      setCatalog(undefined)
      setLoading(false)
      setSaving(null)
      actionRequestSequence.current += 1
      setActionMode(false)
      setActionCatalog(undefined)
      setActionLoading(false)
      setActionError(null)
      setActionSaving(null)
      setActionReconnecting(null)
      return
    }
    const requestId = requestSequence.current + 1
    requestSequence.current = requestId
    let active = true
    setCatalog({ botId, requestId, apps: [], error: null })
    if (onLoad === undefined) {
      setLoading(false)
      return () => { active = false }
    }
    setLoading(true)
    setSaving(null)
    void onLoad(botId).then((next) => {
      if (active) setCatalog({ botId, requestId, apps: next, error: null })
    }).catch((cause: unknown) => {
      if (active) setCatalog({
        botId,
        requestId,
        apps: [],
        error: cause instanceof Error ? cause.message : t('connectedAppsLoadFailed'),
      })
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [botId, open])
  if (bot === undefined) return null
  const currentCatalog = catalog?.botId === bot.id ? catalog : undefined
  const apps = currentCatalog?.apps ?? []
  const error = currentCatalog?.error ?? null
  const loadingCurrentCatalog = loading || (open && currentCatalog === undefined)
  const savingAppId = saving?.botId === bot.id ? saving.appId : null
  const loadActions = onLoadMcpActions
  const setActionEnabled = onSetMcpActionEnabled
  const reconnectMcpConnector = onReconnectMcpConnector
  const actionManagementAvailable = loadActions !== undefined && setActionEnabled !== undefined
  const openActions = (): void => {
    if (loadActions === undefined || setActionEnabled === undefined) return
    const requestId = actionRequestSequence.current + 1
    actionRequestSequence.current = requestId
    setActionMode(true)
    setActionCatalog(undefined)
    setActionError(null)
    setActionLoading(true)
    setActionSaving(null)
    setActionReconnecting(null)
    void loadActions().then((next) => {
      if (actionRequestSequence.current === requestId) setActionCatalog(next)
    }).catch((cause: unknown) => {
      if (actionRequestSequence.current === requestId) {
        setActionError(cause instanceof Error ? cause.message : t('mcpActionsLoadFailed'))
      }
    }).finally(() => {
      if (actionRequestSequence.current === requestId) setActionLoading(false)
    })
  }
  const closeActions = (): void => {
    actionRequestSequence.current += 1
    setActionMode(false)
    setActionCatalog(undefined)
    setActionLoading(false)
    setActionError(null)
    setActionSaving(null)
    setActionReconnecting(null)
  }
  const toggleAction = (server: McpActionServerView, action: McpActionServerView['actions'][number]): void => {
    if (actionSaving !== null || !server.connected || !server.editable || setActionEnabled === undefined) return
    const requestId = actionRequestSequence.current
    const request = { requestId, serverName: server.serverName, actionName: action.name }
    setActionSaving(request)
    setActionError(null)
    void setActionEnabled(request.serverName, request.actionName, !action.enabled).then((next) => {
      if (actionRequestSequence.current === requestId && actionMode) setActionCatalog(next)
    }).catch((cause: unknown) => {
      if (actionRequestSequence.current === requestId && actionMode) {
        setActionError(cause instanceof Error ? cause.message : t('mcpActionsSaveFailed'))
      }
    }).finally(() => {
      if (actionRequestSequence.current === requestId) setActionSaving(null)
    })
  }
  const reconnect = (server: McpActionServerView): void => {
    /* v8 ignore next -- the native button is disabled while a reconnect is pending and only disconnected rows render this action. */
    if (actionReconnecting !== null || reconnectMcpConnector === undefined || server.connected) return
    const requestId = actionRequestSequence.current
    const request = { requestId, serverName: server.serverName }
    setActionReconnecting(request)
    setActionError(null)
    void reconnectMcpConnector(request.serverName).then((next) => {
      /* v8 ignore next -- a response from a superseded action dialog is discarded by the request fence. */
      if (actionRequestSequence.current === requestId && actionMode) setActionCatalog(next)
    }).catch((cause: unknown) => {
      /* v8 ignore next -- a failure from a superseded action dialog is discarded by the request fence. */
      if (actionRequestSequence.current === requestId && actionMode) {
        setActionError(cause instanceof Error ? cause.message : t('mcpActionsReconnectFailed'))
      }
    }).finally(() => {
      /* v8 ignore next -- the reconnect state belongs only to the current action dialog request. */
      if (actionRequestSequence.current === requestId) setActionReconnecting(null)
    })
  }
  const toggle = async (app: BotConnectedAppAccess): Promise<void> => {
    /* v8 ignore next -- access controls render only for a loaded catalog and disable while saving. */
    if (savingAppId !== null || currentCatalog === undefined || onSet === undefined) return
    const allowed = !app.allowed
    const request = { botId: bot.id, requestId: currentCatalog.requestId, appId: app.id }
    setSaving(request)
    setCatalog((current) => {
      /* v8 ignore else -- this synchronous admission update starts from the same catalog used to build request. */
      if (current?.botId === request.botId && current.requestId === request.requestId) return { ...current, error: null }
      /* v8 ignore next -- synchronous admission sees the request's catalog; later async updates keep identity fences. */
      return current
    })
    try {
      await onSet(request.botId, request.appId, allowed)
      setCatalog(current => current?.botId === request.botId && current.requestId === request.requestId
        ? {
          ...current,
          apps: current.apps.map(candidate => candidate.id === request.appId ? { ...candidate, allowed } : candidate),
        }
        : current)
    } catch (cause: unknown) {
      setCatalog(current => current?.botId === request.botId && current.requestId === request.requestId
        ? { ...current, error: cause instanceof Error ? cause.message : t('connectedAppsSaveFailed') }
        : current)
    } finally {
      setSaving(current => current?.botId === request.botId && current.requestId === request.requestId && current.appId === request.appId
        ? null
        : current)
    }
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('connectedAppsTitle')}
      description={actionMode ? t('mcpActionsDescription') : t('connectedAppsDescription', { name: bot.name })}
      closeLabel={t('cancel')}
      className={css.connectedAppsDialog as string}
      contentClassName={css.connectedAppsDialogContent as string}
      footer={(
        <div className={css.connectedAppsFooter}>
          {actionMode && <Button variant="ghost" onClick={closeActions} disabled={actionSaving !== null || actionReconnecting !== null}>{t('mcpActionsBack')}</Button>}
          <Button variant="ghost" onClick={onClose} disabled={savingAppId !== null || actionSaving !== null || actionReconnecting !== null}>{t('done')}</Button>
        </div>
      )}
    >
      {actionMode ? (
        <>
          {actionError !== null && (
            <div className={css.dialogNotice} role="alert">
              <span>{actionError}</span>
              {actionCatalog === undefined && <Button variant="ghost" size="sm" onClick={openActions}>{t('retry')}</Button>}
            </div>
          )}
          {actionLoading && (
            <div className={css.connectedAppsLoading} role="status">
              <StateDot state="ongoing" size={13} />
              <span>{t('mcpActionsLoading')}</span>
            </div>
          )}
          {!actionLoading && actionCatalog !== undefined && actionError === null && actionCatalog.length === 0 && (
            <div className={css.connectedAppsEmpty} role="status">
              <span className={css.connectedAppsEmptyIcon} aria-hidden="true"><IconLinkOutlineRegular size={18} /></span>
              <strong>{t('mcpActionsEmptyTitle')}</strong>
              <span className={css.connectedAppsEmptyDescription}>{t('mcpActionsEmpty')}</span>
            </div>
          )}
          {!actionLoading && actionCatalog !== undefined && actionCatalog.length > 0 && (
            <div className={css.mcpActionsList} aria-label={t('mcpActionsTitle')}>
              {actionCatalog.map((server, serverIndex) => {
                const serverLabel = server.serverName.trim() || t('mcpActionsUnknownConnector')
                return (
                  <section className={css.mcpActionGroup} key={`${server.serverName}-${serverIndex}`} role="group" aria-label={serverLabel}>
                    <div className={css.mcpActionGroupHeader}>
                      <strong>{serverLabel}</strong>
                      <div className={css.mcpActionGroupMeta}>
                        <span>{server.connected ? t('mcpActionsConnected') : t('mcpActionsDisconnected')}</span>
                        {!server.connected && reconnectMcpConnector !== undefined && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={actionReconnecting !== null}
                            onClick={() => { reconnect(server) }}
                          >
                            {actionReconnecting?.serverName === server.serverName
                              ? t('mcpActionsReconnecting')
                              : t('mcpActionsReconnect')}
                          </Button>
                        )}
                      </div>
                    </div>
                    {server.actions.length === 0
                      ? <div className={css.mcpActionUnavailable}>{t('mcpActionsNoActions')}</div>
                      : <div className={css.mcpActionRows} role="list">
                        {server.actions.map((action, actionIndex) => {
                          const actionLabel = action.name || t('mcpActionsUnknownAction')
                          const locked = !server.connected || !server.editable
                          const saveMatches = actionSaving?.requestId === actionRequestSequence.current
                            && actionSaving.serverName === server.serverName && actionSaving.actionName === action.name
                          return (
                            <div className={css.mcpActionRow} key={`${action.name}-${actionIndex}`} role="listitem">
                              <span className={css.mcpActionCopy}>
                                <strong>{actionLabel}</strong>
                                {action.description !== undefined && <span>{action.description}</span>}
                                {locked && <small>{server.connected ? t('mcpActionsLocked') : t('mcpActionsUnavailable')}</small>}
                              </span>
                              <Switch
                                checked={action.enabled}
                                disabled={locked || actionSaving !== null}
                                label={actionLabel}
                                title={locked ? (server.connected ? t('mcpActionsLocked') : t('mcpActionsUnavailable')) : undefined}
                                className={saveMatches ? css.mcpActionSwitchSaving : undefined}
                                onChange={() => { toggleAction(server, action) }}
                              />
                            </div>
                          )
                        })}
                      </div>}
                  </section>
                )
              })}
            </div>
          )}
        </>
      ) : (
        <>
          {githubAppSignIn !== undefined && <GitHubAppSignInSection actions={githubAppSignIn} t={t} />}
          {actionManagementAvailable && (
            <div className={css.connectedAppsTools}>
              <Button variant="outline" size="sm" onClick={openActions}>{t('manageActions')}</Button>
            </div>
          )}
          {error !== null && <div className={css.dialogNotice} role="alert">{error}</div>}
          {loadingCurrentCatalog && (
            <div className={css.connectedAppsLoading} role="status">
              <StateDot state="ongoing" size={13} />
              <span>{t('connectedAppsLoading')}</span>
            </div>
          )}
          {!loadingCurrentCatalog && error === null && apps.length === 0 && (
            <div className={css.connectedAppsEmpty} role="status">
              <span className={css.connectedAppsEmptyIcon} aria-hidden="true"><IconLinkOutlineRegular size={18} /></span>
              <strong>{t('connectedAppsEmptyTitle')}</strong>
              <span className={css.connectedAppsEmptyDescription}>{t('connectedAppsEmpty')}</span>
            </div>
          )}
          {!loadingCurrentCatalog && apps.length > 0 && (
            <div className={css.connectedAppsList} role="list" aria-label={t('connectedAppsTitle')}>
              {apps.map((app) => {
                const name = connectedAppName(app, t)
                return (
                  <div className={css.connectedAppRow} key={app.id} role="listitem">
                    <span className={css.connectedAppIcon} data-app-id={app.id} aria-hidden="true">{connectedAppMark(app, name)}</span>
                    <span className={css.connectedAppCopy}>
                      <strong>{name}</strong>
                      {app.description !== undefined && <span>{app.description}</span>}
                    </span>
                    <Button
                      variant={app.allowed ? 'ghost' : 'outline'}
                      size="sm"
                      disabled={savingAppId !== null}
                      aria-pressed={app.allowed}
                      aria-label={t(app.allowed ? 'revokeConnectedApp' : 'grantConnectedApp', { name })}
                      icon={app.allowed ? <IconCheckOutlineRegular size={14} /> : undefined}
                      onClick={() => { void toggle(app) }}
                    >
                      {app.allowed ? t('allowed') : t('grant')}
                    </Button>
                  </div>
                )
              })}
            </div>
          )}
        </>
      )}
    </Modal>
  )
}

/**
 * Render only the bot roster for the shared application sidebar.
 *
 * Folder disclosure and search are local to the roster. The selected Bot’s
 * conversation stays in the main panel when its row is hidden.
 * @param props - bot rows, selection callbacks, optional sidebar geometry, and locale.
 * @returns the sidebar roster and its dialogs.
 */
export function BotRoster({
  bots, selectedBotId, onSelectBot, onCreateBot, onConnectApps, onOpenAvatarSettings,
  onCreateWorker, onOpenWorker,
  groups: localGroups = [], selectedGroupId = null, onSelectGroup, onCreateGroup, groupError = null,
  onLoadConnectedApps, onSetConnectedAppAccess, onLoadMcpActions, onSetMcpActionEnabled, onReconnectMcpConnector, githubAppSignIn,
  onOrganizeBot, onDeleteBot, templates, templateActions, onRetry, loadAvatar, avatarEditor, sharedClient,
  error = null, loading = false, wide = true, expandSidebar, openMessageSearch, t,
}: BotWorkspaceViewProps & BotRosterLayoutProps): ReactNode {
  const [query, setQuery] = useState('')
  const [collapsedFolders, setCollapsedFolders] = useState<ReadonlySet<string>>(readCollapsedFolders)
  const [folderNames, setFolderNames] = useState<readonly string[]>(readFolderNames)
  const [folderMenu, setFolderMenu] = useState<FolderMenuState | null>(null)
  const [newFolderOpen, setNewFolderOpen] = useState(false)
  const [dragOverFolder, setDragOverFolder] = useState<string | null>(null)
  const [moveFailed, setMoveFailed] = useState(false)
  const [newBotOpen, setNewBotOpen] = useState(false)
  const [newGroupOpen, setNewGroupOpen] = useState(false)
  const [templatesOpen, setTemplatesOpen] = useState(false)
  const [avatarEditorOpen, setAvatarEditorOpen] = useState(false)
  const [sectionBot, setSectionBot] = useState<BotSummary | undefined>()
  const [deletingBot, setDeletingBot] = useState<BotSummary | null>(null)
  const [workerBot, setWorkerBot] = useState<BotSummary | null>(null)
  const [sharedBotsOpen, setSharedBotsOpen] = useState(false)
  const [sharedOwnerMode, setSharedOwnerMode] = useState(false)
  const [sharedOwnerCapability, setSharedOwnerCapability] = useState<'unknown' | 'available' | 'unavailable'>('unknown')
  const [connectedAppsBotId, setConnectedAppsBotId] = useState<string | null>(null)
  const ownerCapabilityProbe = sharedClient?.getOwnerCapability
  const ownerEnrollment = sharedClient?.enrollOwner
  const ownerCapabilitySubscription = sharedClient?.subscribeOwnerCapability
  useEffect(() => {
    let active = true
    let retryOnFocus = true
    let focusRetryCount = 0
    let probeGeneration = 0
    if (sharedClient === undefined || ownerCapabilityProbe === undefined || ownerEnrollment === undefined) {
      setSharedOwnerCapability('unknown')
      return () => { active = false }
    }
    setSharedOwnerCapability('unknown')
    const probe = (): void => {
      const requestGeneration = probeGeneration
      void Promise.resolve().then(ownerCapabilityProbe).then((capability) => {
        if (!active || requestGeneration !== probeGeneration) return
        retryOnFocus = !capability.ownerBootstrap
        setSharedOwnerCapability(capability.ownerBootstrap ? 'available' : 'unavailable')
      }).catch(() => {
        if (!active || requestGeneration !== probeGeneration) return
        retryOnFocus = true
        setSharedOwnerCapability('unavailable')
      })
    }
    const onCapabilityInvalidated = (): void => {
      if (!active) return
      probeGeneration += 1
      retryOnFocus = true
      focusRetryCount = 0
      setSharedOwnerCapability('unknown')
      probe()
    }
    const onFocus = (): void => {
      if (!active || !retryOnFocus || focusRetryCount >= MAX_SHARED_OWNER_CAPABILITY_FOCUS_RETRIES) return
      focusRetryCount += 1
      probe()
    }
    const stopCapabilitySubscription = ownerCapabilitySubscription?.(onCapabilityInvalidated)
    probe()
    window.addEventListener('focus', onFocus)
    return () => {
      active = false
      stopCapabilitySubscription?.()
      window.removeEventListener('focus', onFocus)
    }
  }, [ownerCapabilityProbe, ownerCapabilitySubscription, ownerEnrollment, sharedClient])
  const sharedOwnerAvailable = ownerEnrollment !== undefined && ownerCapabilityProbe !== undefined && sharedOwnerCapability === 'available'
  const sharedOwnerUnsupported = ownerEnrollment !== undefined && ownerCapabilityProbe !== undefined && sharedOwnerCapability === 'unavailable'
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const filteredBots = useMemo(() => {
    if (normalizedQuery === '') return bots
    return bots.filter(bot => [bot.name, bot.description, bot.group, bot.preview, bot.activity]
      .some(value => value?.toLocaleLowerCase().includes(normalizedQuery)))
  }, [bots, normalizedQuery])

  const visibleBots = useMemo(() => orderedBots(filteredBots.filter(bot => bot.hidden !== true)), [filteredBots])
  const hiddenBots = useMemo(() => orderedBots(filteredBots.filter(bot => bot.hidden === true)), [filteredBots])
  const groups = useMemo(() => {
    const pinned = visibleBots.filter(bot => bot.pinned === true)
    const unpinned = visibleBots.filter(bot => bot.pinned !== true)
    const grouped = groupBots(unpinned, t('defaultGroup'))
    const rowsByFolder = new Map(grouped)
    const folderLabels = [...new Set([
      ...grouped.map(([label]) => label),
      ...(normalizedQuery === '' ? folderNames : []),
    ])]
    return [
      ...(pinned.length === 0 ? [] : [{ key: 'pinned', label: t('pinnedGroup'), rows: pinned }]),
      ...folderLabels.map(label => ({ key: `folder:${label}`, label, rows: rowsByFolder.get(label) ?? [] })),
      ...(hiddenBots.length === 0 ? [] : [{ key: 'hidden', label: t('hiddenGroup'), rows: hiddenBots }]),
    ]
  }, [folderNames, hiddenBots, normalizedQuery, t, visibleBots])
  const rosterPulse = useMemo(() => {
    let working = 0
    let preparing = 0
    let attention = 0
    for (const bot of visibleBots) {
      if (bot.status === 'working') working += 1
      else if (bot.status === 'preparing') preparing += 1
      if ((bot.unread ?? 0) > 0) attention += 1
    }
    return { working, preparing, attention }
  }, [visibleBots])
  const sectionNames = useMemo(() => [...new Set([...folderNames, ...bots.map(bot => bot.group?.trim()).filter((group): group is string => group !== undefined && group !== '')])], [bots, folderNames])

  const filteredLocalGroups = useMemo(() => {
    if (normalizedQuery === '') return localGroups
    return localGroups.filter(group => [group.name, ...group.bots.map(bot => bot.name)]
      .some(value => value.toLocaleLowerCase().includes(normalizedQuery)))
  }, [localGroups, normalizedQuery])

  const toggleFolder = (key: string): void => {
    setCollapsedFolders((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  useEffect(() => {
    persistCollapsedFolders(collapsedFolders)
  }, [collapsedFolders])

  useEffect(() => {
    persistFolderNames(folderNames)
  }, [folderNames])

  const selectedBot = bots.find(bot => bot.id === selectedBotId)
  const hasRows = bots.length > 0
  const openNewBot = (): void => {
    if (!wide) expandSidebar?.()
    setNewBotOpen(true)
  }
  const openAvatarEditor = (): void => {
    setAvatarEditorOpen(true)
  }
  const openNewGroup = (): void => {
    if (!wide) expandSidebar?.()
    setNewGroupOpen(true)
  }
  const openNewFolder = (): void => {
    if (!wide) expandSidebar?.()
    setFolderMenu(null)
    setNewFolderOpen(true)
  }
  const createFolder = (name: string): boolean => {
    const trimmed = name.trim()
    if (trimmed === '' || folderNames.some(value => value.toLocaleLowerCase() === trimmed.toLocaleLowerCase())) return false
    setFolderNames(current => [...current, trimmed])
    return true
  }
  const openFolderMenu = (event: ReactMouseEvent<HTMLElement>): void => {
    event.preventDefault()
    setFolderMenu({ x: event.clientX, y: event.clientY })
  }
  const dropBotIntoFolder = (event: ReactDragEvent<HTMLElement>, label: string): void => {
    setDragOverFolder(null)
    if (onOrganizeBot === undefined) return
    const botId = event.dataTransfer.getData(BOT_DRAG_MIME)
    if (botId === '') return
    event.preventDefault()
    const bot = bots.find(candidate => candidate.id === botId)
    if (bot === undefined || bot.hidden === true || bot.pinned === true) return
    const group = label === t('defaultGroup') ? null : label
    const previousFolder = bot.group?.trim() || null
    if (previousFolder === group) return
    setMoveFailed(false)
    void onOrganizeBot(botId, { group }).then(() => {
      if (previousFolder === null || previousFolder === t('defaultGroup')) return
      setFolderNames(current => current.includes(previousFolder) ? current : [...current, previousFolder])
    }).catch(() => { setMoveFailed(true) })
  }
  const handleFolderDragOver = (event: ReactDragEvent<HTMLElement>, label: string): void => {
    if (onOrganizeBot === undefined || !event.dataTransfer.types.includes(BOT_DRAG_MIME)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setDragOverFolder(label)
  }
  const openSharedBots = (): void => {
    if (!wide) expandSidebar?.()
    setSharedOwnerMode(false)
    setSharedBotsOpen(true)
  }
  const openSharedOwner = (): void => {
    if (!wide) expandSidebar?.()
    setSharedOwnerMode(true)
    setSharedBotsOpen(true)
  }
  const closeSharedBots = (): void => {
    setSharedOwnerMode(false)
    setSharedBotsOpen(false)
  }
  const hasConnectedAppsDialog = (onLoadConnectedApps !== undefined && onSetConnectedAppAccess !== undefined)
    || (onLoadMcpActions !== undefined && onSetMcpActionEnabled !== undefined)
    || githubAppSignIn !== undefined
  const openConnectedApps = (bot: BotSummary): void => {
    if (!hasConnectedAppsDialog) {
      onConnectApps?.()
      return
    }
    /* v8 ignore next -- connected-app actions are passed to BotRow only in the wide roster. */
    if (!wide) expandSidebar?.()
    setConnectedAppsBotId(bot.id)
  }
  const connectedAppsBot = connectedAppsBotId === null
    ? undefined
    : bots.find(bot => bot.id === connectedAppsBotId)
  const canOpenConnectedApps = hasConnectedAppsDialog || onConnectApps !== undefined
  const connectedAppsAction = canOpenConnectedApps
    ? openConnectedApps
    : undefined
  const requestWorker = onCreateWorker === undefined ? undefined : (bot: BotSummary): void => {
    setWorkerBot(bot)
  }
  const rosterActions: BotToolbarItem[] = [
    ...(openMessageSearch === undefined ? [] : [{
      id: 'search-chats', label: t('searchChats'), icon: <IconSidebarSearchOutlineRegular size={16} />, run: openMessageSearch,
    }]),
    ...(selectedBot === undefined || avatarEditor === undefined ? [] : [{
      id: 'avatar', label: t('editAvatar'), icon: <IconEditOutlineRegular size={16} />, run: openAvatarEditor,
    }]),
    ...(templates === undefined || templateActions === undefined ? [] : [{
      id: 'templates', label: t('templates'), icon: <IconSidebarSkillsOutlineRegular size={16} />,
      run: () => { setTemplatesOpen(true) },
    }]),
    ...(sharedClient === undefined ? [] : [{
      id: 'join', label: t('joinBot'), icon: <IconLinkOutlineRegular size={16} />, run: openSharedBots,
    }]),
    ...(!sharedOwnerAvailable && !sharedOwnerUnsupported ? [] : [{
      id: 'create-shared-group', label: t('createSharedGroup'), icon: <IconUsersOutlineRegular size={16} />,
      ...(sharedOwnerUnsupported ? { disabled: true, description: t('sharedOwnerSetupUnavailable') } : {}),
      run: openSharedOwner,
    }]),
  ]

  return (
    <aside className={css.roster} aria-label={t('title')} onDragEnd={() => { setDragOverFolder(null) }}>
      {wide
        ? (
          <>
            <header className={css.rosterHeader}>
              <div className={css.rosterTitleRow}>
                <h1 className={css.rosterTitle}>{t('panel')}</h1>
                <div className={css.rosterToolbar}>
                  <Tooltip label={t('newBot')} side="bottom" portal>
                    <Button variant="ghost" size="sm" className={css.rosterCreate} aria-label={t('newBot')} icon={<IconPlusOutlineRegular size={18} />} onClick={openNewBot} />
                  </Tooltip>
                  {selectedBot !== undefined && onLoadConnectedApps !== undefined && onSetConnectedAppAccess !== undefined && (
                    <Tooltip label={t('connectApps')} side="bottom" portal>
                      <Button variant="ghost" size="sm" aria-label={t('connectApps')} icon={<IconLinkOutlineRegular size={15} />}
                        onClick={() => { openConnectedApps(selectedBot) }} />
                    </Tooltip>
                  )}
                  <BotToolbarMenu items={rosterActions} label={t('rosterMenu')} />
                </div>
              </div>
              <div className={css.rosterSearchRow}>
                <Input
                  className={css.search ?? ''}
                  icon={<IconSidebarSearchOutlineRegular size={16} />}
                  placeholder={t('searchPlaceholder')}
                  aria-label={t('searchLabel')}
                  value={query}
                  onChange={(event) => { setQuery(event.currentTarget.value) }}
                />
              </div>
              <RosterPulse {...rosterPulse} t={t} />
            </header>
            <div className={css.rosterScroll} onContextMenu={(event) => {
              if (event.target instanceof Element && event.target.closest('[data-folder-name]') !== null) return
              openFolderMenu(event)
            }}>
              {error !== null && <div className={css.loadNotice} role="alert"><span>{error || t('loadError')}</span>{onRetry !== undefined && <Button variant="ghost" size="sm" onClick={onRetry}>{t('retry')}</Button>}</div>}
              {moveFailed && <div className={css.loadNotice} role="alert">{t('folderMoveFailed')}</div>}
              {loading && (
                <div className={css.skeletonList} role="status" aria-label={t('loading')}>
                  {[0, 1, 2].map(index => <span key={index} className={css.skeletonRow} />)}
                </div>
              )}
              {!loading && (groups.length > 0 || onOrganizeBot !== undefined) && (
                <div className={css.folderToolbar}>
                  <h2 className={css.groupLabel}>{t('folders')}</h2>
                  <Tooltip label={t('newFolder')} side="bottom" portal>
                    <Button variant="ghost" size="sm" aria-label={t('newFolder')} icon={<IconPlusOutlineRegular size={14} />} onClick={openNewFolder} />
                  </Tooltip>
                </div>
              )}
              {!loading && groups.map(({ key, label, rows }, index) => {
                const headingId = `yharness-bots-group-${String(index)}`
                const rowsId = `${headingId}-rows`
                const searching = normalizedQuery !== ''
                const expanded = searching || !collapsedFolders.has(key)
                const isFolder = key.startsWith('folder:')
                const isDropTarget = isFolder && dragOverFolder === label && onOrganizeBot !== undefined
                return (
                  <section
                    className={clsx(css.group, key === 'pinned' && css.pinnedGroup, isDropTarget && css.groupDropTarget)}
                    key={key}
                    aria-labelledby={headingId}
                    data-folder-name={label}
                    onContextMenu={(event) => { event.stopPropagation(); openFolderMenu(event) }}
                    onDragOver={isFolder ? (event) => { handleFolderDragOver(event, label) } : undefined}
                    onDragLeave={isFolder ? (event) => {
                      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
                      setDragOverFolder(current => current === label ? null : current)
                    } : undefined}
                    onDrop={isFolder ? (event) => { dropBotIntoFolder(event, label) } : undefined}
                  >
                    <h2 id={headingId} className={clsx(css.groupLabel, css.folderHeading)}>
                      <button
                        type="button"
                        className={css.folderToggle}
                        aria-expanded={expanded}
                        aria-controls={rowsId}
                        disabled={searching}
                        onClick={() => { toggleFolder(key) }}
                      >
                        <span>{label}</span>
                        {!expanded && <span className={css.folderCount} aria-hidden="true">{rows.length}</span>}
                      </button>
                    </h2>
                    <div id={rowsId} className={css.groupRows} hidden={!expanded}>
                      {expanded && rows.map(bot => (
                        <BotRow
                          key={bot.id}
                          bot={bot}
                          selected={bot.id === selectedBotId}
                          onSelect={() => { onSelectBot(bot.id) }}
                          t={t}
                          loadAvatar={loadAvatar}
                          groups={sectionNames}
                          onOrganize={onOrganizeBot}
                          onSetSection={() => { setSectionBot(bot) }}
                          onOpenConnectedApps={connectedAppsAction}
                          onRequestDelete={onDeleteBot === undefined ? undefined : () => { setDeletingBot(bot) }}
                          onRequestWorker={requestWorker === undefined ? undefined : () => { requestWorker(bot) }}
                          onOpenWorker={onOpenWorker}
                          draggable={isFolder && onOrganizeBot !== undefined && normalizedQuery === ''}
                        />
                      ))}
                      {expanded && rows.length === 0 && <div className={css.folderDropHint}>{t('folderDropHint')}</div>}
                    </div>
                  </section>
                )
              })}
              {onCreateGroup !== undefined && (
                <section className={css.group} aria-labelledby="yharness-bots-local-groups">
                  <div className={css.groupHeadingRow}>
                    <h2 id="yharness-bots-local-groups" className={css.groupLabel}>{t('botGroups')}</h2>
                    <Tooltip label={t('newBotGroup')} side="bottom" portal>
                      <Button variant="ghost" size="sm" aria-label={t('newBotGroup')} icon={<IconPlusOutlineRegular size={14} />} onClick={openNewGroup} />
                    </Tooltip>
                  </div>
                  {selectedGroupId === null && groupError !== null && (
                    <div className={css.groupNotice} role="alert">
                      <span>{groupError || t('groupLoadError')}</span>
                      {onRetry !== undefined && <Button variant="ghost" size="sm" onClick={onRetry}>{t('retry')}</Button>}
                    </div>
                  )}
                  {!loading && filteredLocalGroups.length > 0 && (
                    <div className={css.groupRows}>
                      {filteredLocalGroups.map(group => (
                        <GroupRow
                          key={group.id} group={group} selected={group.id === selectedGroupId}
                          onSelect={() => { onSelectGroup?.(group.id) }} loadAvatar={loadAvatar} t={t}
                        />
                      ))}
                    </div>
                  )}
                  {!loading && localGroups.length > 0 && filteredLocalGroups.length === 0 && <div className={css.groupNoResults}>{t('noSearchResults')}</div>}
                </section>
              )}
              {!loading && hasRows && groups.length === 0 && hiddenBots.length === 0 && <div className={css.rosterEmpty}><strong>{t('noSearchResults')}</strong><span>{t('noSearchResultsDescription')}</span></div>}

              {!loading && !hasRows && error === null && (
                <div className={css.rosterEmpty}><span className={css.emptyMarkSmall} aria-hidden="true"><IconSidebarBotsOutlineRegular size={20} /></span><strong>{t('noBotsTitle')}</strong><span>{t('noBotsDescription')}</span><Button variant="outline" size="sm" onClick={openNewBot} icon={<IconSidebarBotAddOutlineRegular size={14} />}>{t('newBot')}</Button></div>
              )}
            </div>
          </>
        )
        : (
          <div className={css.botRail} aria-label={t('title')}>
            <Tooltip label={t('newBot')} side="right" delayMs={500}>
              <Button
                variant="ghost"
                size="sm"
                className={css.botRailAction}
                aria-label={t('newBot')}
                icon={<IconSidebarBotAddOutlineRegular size={18} />}
                onClick={openNewBot}
              />
            </Tooltip>
            <BotToolbarMenu items={rosterActions} label={t('rosterMenu')} compact />
            {visibleBots.map((bot) => {
              const status = bot.status
              const label = status === undefined ? bot.name : `${bot.name}, ${statusLabel(status, t)}`
              return (
                <Tooltip key={bot.id} label={label} side="right" delayMs={500}>
                  <button
                    type="button"
                    className={clsx(css.botRailRow, bot.id === selectedBotId && css.botRailRowSelected)}
                    data-bot-id={bot.id}
                    aria-current={bot.id === selectedBotId ? 'page' : undefined}
                    aria-label={label}
                    onClick={() => { onSelectBot(bot.id) }}
                  >
                    <BotAvatar
                      name={bot.name} identity={bot.identity} accent={bot.accent} avatar={bot.avatar}
                      botId={bot.id} loadAvatar={loadAvatar} status={bot.status}
                    />
                  </button>
                </Tooltip>
              )
            })}
            {onCreateGroup !== undefined && (
              <>
                <Tooltip label={t('newBotGroup')} side="right" delayMs={500}>
                  <Button variant="ghost" size="sm" className={css.botRailAction} aria-label={t('newBotGroup')} icon={<IconPlusOutlineRegular size={18} />} onClick={openNewGroup} />
                </Tooltip>
                {localGroups.map(group => (
                  <Tooltip key={group.id} label={group.name} side="right" delayMs={500}>
                    <button type="button" className={clsx(css.botRailRow, group.id === selectedGroupId && css.botRailRowSelected)} aria-current={group.id === selectedGroupId ? 'page' : undefined} aria-label={group.name} onClick={() => { onSelectGroup?.(group.id) }}>
                      <GroupAvatarStack group={group} loadAvatar={loadAvatar} />
                    </button>
                  </Tooltip>
                ))}
              </>
            )}
          </div>
        )}
      <FolderContextMenu
        state={folderMenu}
        onClose={() => { setFolderMenu(null) }}
        onCreate={openNewFolder}
        t={t}
      />
      <NewFolderDialog
        open={newFolderOpen}
        onClose={() => { setNewFolderOpen(false) }}
        onCreate={createFolder}
        existingNames={[t('defaultGroup'), ...folderNames, ...bots.map(bot => bot.group ?? '')]}
        t={t}
      />
      <NewBotDialog open={newBotOpen} onClose={() => { setNewBotOpen(false) }} onCreate={onCreateBot} error={error} t={t} />
      {workerBot !== null && onCreateWorker !== undefined && (
        <NewWorkerDialog
          open={true}
          botName={workerBot.name}
          onClose={() => { setWorkerBot(null) }}
          onCreate={label => onCreateWorker(workerBot.id, label)}
          t={t}
        />
      )}
      <NewGroupDialog
        open={newGroupOpen} onClose={() => { setNewGroupOpen(false) }} onCreate={onCreateGroup}
        bots={bots} error={groupError} t={t}
      />
      {selectedBot !== undefined && avatarEditor !== undefined && (
        <BotAvatarEditor
          bot={selectedBot}
          actions={avatarEditor}
          loadAvatar={loadAvatar}
          open={avatarEditorOpen}
          onClose={() => { setAvatarEditorOpen(false) }}
          onOpenSettings={onOpenAvatarSettings}
          t={t}
        />
      )}
      {onOrganizeBot !== undefined && (
        <BotSectionDialog
          bot={sectionBot}
          onClose={() => { setSectionBot(undefined) }}
          onOrganize={onOrganizeBot}
          t={t}
        />
      )}
      {deletingBot !== null && onDeleteBot !== undefined && (
        <BotDeleteDialog
          key={deletingBot.id}
          name={deletingBot.name}
          onDelete={() => onDeleteBot(deletingBot.id)}
          onClose={() => { setDeletingBot(null) }}
          t={t}
        />
      )}
      {sharedClient !== undefined && (
        <SharedBotsDialog client={sharedClient} open={sharedBotsOpen} ownerMode={sharedOwnerMode} onClose={closeSharedBots} t={t} />
      )}
      {hasConnectedAppsDialog && (
        <ConnectedAppsDialog
          bot={connectedAppsBot}
          open={connectedAppsBot !== undefined}
          onClose={() => { setConnectedAppsBotId(null) }}
          onLoad={onLoadConnectedApps}
          onSet={onSetConnectedAppAccess}
          onLoadMcpActions={onLoadMcpActions}
          onSetMcpActionEnabled={onSetMcpActionEnabled}
          onReconnectMcpConnector={onReconnectMcpConnector}
          githubAppSignIn={githubAppSignIn}
          t={t}
        />
      )}
      {templates !== undefined && templateActions !== undefined && (
        <BotTemplatesPanel
          bots={bots}
          state={templates}
          actions={templateActions}
          t={t}
          open={templatesOpen}
          onClose={() => { setTemplatesOpen(false) }}
        />
      )}
    </aside>
  )
}
