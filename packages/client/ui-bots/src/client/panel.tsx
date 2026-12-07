/** Global Bot panel and its explicitly Session-bound Conversation child. */

import type { ReactNode } from 'react'
import type { BotView } from '@yharness/bots/client'
import type { SessionSummary } from '@yharness/api-session-controller/client'
import type { HostObservable, PropsLocale, PropsRenderFactories, PropsRenderSlots, PropsRuntime, InjectFace } from '@yharness/client-ui-slots'
import { relativeTime } from '@yharness/client-ui-primitives'
import type { ConversationBot, ConversationViewsProps } from '@yharness/client-ui-conversation/client'
import type { SessionStatusSnapshot } from '@yharness/client-ui-session/client'
import type { BotWorkspaceFace, BotWorkspaceState } from './controller.ts'
import { BotDetail, BotGroupDetail, BotRoster } from './BotWorkspace.tsx'
import type { BotModelProvider, BotStatus, BotSummary, BotWorkerSummary, GitHubAppSignInActions, McpActionServerView } from './types.ts'
import { ComputerAction } from './ComputerAction.tsx'
import { BotAvatar } from './BotAvatar.tsx'
import { BotMessageSearchDialog, type BotMessageSearchActions } from './BotMessageSearchDialog.tsx'
import { ComputerPanel } from './ComputerPanel.tsx'
import { MacComputerPanel } from './MacComputerPanel.tsx'
import type { AvailabilityState } from './computer-availability.ts'
import type { ComputerClient, ComputerIdentity } from './computer-client.ts'
import { IconFolderOpenOutlineRegular, PluginArtworkTerminal } from '@yharness/client-ui-primitives'
import { GrokHistoryInline } from './GrokHistoryInline.tsx'
import css from './BotWorkspace.module.css'

/** Selected sign-in request and its Computer panel. */
export interface ComputerSignInTarget {
  readonly sessionId: string
  readonly requestId: string
  readonly attempt: number
  readonly targetSessionId?: string
  readonly origin?: string
}

type WorkspaceTabKind = 'terminal' | 'computer-files' | 'computer-shared-files'

interface BotsConversationBot extends ConversationBot {
  readonly id?: string
  readonly readGrokHistory?: BotWorkspaceFace['readGrokHistory']
  readonly t?: PropsLocale<'bots'>['t']
}

/** Main panel child slot that owns the selected Bot's Session binding. */
declare module '@yharness/client-ui-slots' {
  interface SlotMap {
    /** Embedded Conversation for the selected Bot. */
    'bots.conversation': {
      kind: 'single'
      scope: 'session-maybe'
      owner: { bot: BotsConversationBot }
    }
  }
}

/** Complete props for the root Bot panel. */
export type BotsPanelProps =
  PropsRuntime<'main'>
  & PropsRenderSlots<'bots.conversation' | 'conversation.session.header.agents'>
  & PropsLocale<'bots'>
  & InjectFace<BotWorkspaceFace & {
    readonly computer: ComputerClient
    readonly setComputerTarget: (sessionId: string | null) => void
    readonly openWorkspaceTab: (kind: WorkspaceTabKind) => void
    readonly refreshComputerAvailability?: (sessionId?: string) => void
    readonly hooks: {
      readonly computerAvailability: HostObservable<AvailabilityState>
      readonly computerIdentity: HostObservable<ComputerIdentity | undefined>
      readonly computerTarget: HostObservable<string | null>
      readonly computerSignIn: HostObservable<ComputerSignInTarget | undefined>
      readonly terminalAvailable: HostObservable<boolean>
      readonly filesAvailable: HostObservable<boolean>
      readonly sharedFilesAvailable: HostObservable<boolean>
    }
  }>

/** Props for the Session-bound embedded Conversation occurrence. */
export type BotsConversationProps = PropsRuntime<'bots.conversation'> & PropsRenderFactories

function BotsConversationViews({ ownerBot, ...props }: ConversationViewsProps & { readonly ownerBot: BotsConversationBot }): ReactNode {
  const live = props.renderSlot('conversation.session', props.bot === undefined ? {} : { bot: props.bot })
  if (ownerBot.id === undefined || ownerBot.readGrokHistory === undefined || ownerBot.t === undefined) return live
  return (
    <>
      <GrokHistoryInline key={ownerBot.id} botId={ownerBot.id} botName={ownerBot.name} read={ownerBot.readGrokHistory} t={ownerBot.t} />
      {live}
    </>
  )
}

/** Props for the Bot roster occupying the shared application sidebar. */
type BotMcpActionFace = {
  /** Read workspace-wide connector actions, including disabled actions. */
  readonly loadMcpActions?: () => Promise<readonly McpActionServerView[]>
  /** Change one workspace-wide connector action and return the reconciled catalog. */
  readonly setMcpActionEnabled?: (serverName: string, actionName: string, enabled: boolean) => Promise<readonly McpActionServerView[]>
  /** Retry one disconnected workspace connector with its existing Host-owned authentication. */
  readonly reconnectMcpConnector?: (serverName: string) => Promise<readonly McpActionServerView[]>
}

export type BotsRosterProps =
  PropsRuntime<'sidebar.bots'>
  & PropsLocale<'bots'>
  & InjectFace<BotWorkspaceFace & BotMcpActionFace & {
    readonly messageSearch?: BotMessageSearchActions
    readonly hooks: { readonly messageSearchOpen: HostObservable<boolean> }
    readonly githubAppSignIn?: GitHubAppSignInActions
  }>

function statusOf(bot: BotView, statuses: SessionStatusSnapshot): BotStatus | undefined {
  if (bot.state === 'provisioning') return 'preparing'
  const running = statuses.get(bot.sessionId)?.running
  if (running === true) return 'working'
  if (bot.availability === 'offline') return 'offline'
  if (running === false) return 'idle'
  return undefined
}

function sessionActivity(session: SessionSummary | undefined, now: number, t: BotsRosterProps['t']): string | undefined {
  if (session === undefined || session.updatedAt <= 0) return undefined
  const { unit, n } = relativeTime(session.updatedAt, now)
  switch (unit) {
    case 'now': return t('activityNow')
    case 'minutes': return t('activityMinutes', { count: n })
    case 'hours': return t('activityHours', { count: n })
    case 'days': return t('activityDays', { count: n })
    case 'months': return t('activityMonths', { count: n })
    case 'years': return t('activityYears', { count: n })
  }
}

function modelProviderOf(session: SessionSummary | undefined): BotModelProvider | undefined {
  const selection = session?.projectionValues?.modelSelection
  const provider = selection?.next?.provider ?? selection?.lastUsed?.provider
  switch (provider) {
    case 'claude-code-native':
    case 'codex-backend':
      return provider
    default:
      return undefined
  }
}

function workersOf(bot: BotView, sessions: Readonly<Record<string, SessionSummary>>): readonly BotWorkerSummary[] {
  return Object.values(sessions)
    .filter(session => session.worktree?.workerBotId === bot.id)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(session => ({
      id: String(session.id),
      title: session.worktree?.workerLabel ?? session.displayTitle,
      branch: session.worktree?.branch ?? '',
      status: session.running ? 'working' : 'idle',
    }))
}

function summaryOf(
  bot: BotView,
  statuses: SessionStatusSnapshot,
  session: SessionSummary | undefined,
  sessions: Readonly<Record<string, SessionSummary>>,
  now: number,
  t: BotsRosterProps['t'],
): BotSummary {
  const status = statusOf(bot, statuses)
  const sessionTitle = session?.title?.trim()
  const sessionStatus = statuses.get(bot.sessionId)
  const activity = sessionActivity(session, now, t)
  const modelProvider = modelProviderOf(session)
  return {
    id: bot.id,
    updatedAt: bot.updatedAt,
    name: bot.name,
    ...(bot.description === undefined ? {} : { description: bot.description }),
    ...(bot.persona === undefined ? {} : { persona: bot.persona }),
    ...(bot.capabilities === undefined ? {} : { capabilities: bot.capabilities }),
    ...(bot.group === undefined ? {} : { group: bot.group }),
    pinned: bot.pinned,
    hidden: bot.hidden,
    ...(status === undefined ? {} : { status }),
    ...(sessionTitle === undefined || sessionTitle === '' || sessionTitle === bot.name ? {} : { preview: sessionTitle }),
    ...(activity === undefined ? {} : { activity }),
    ...(sessionStatus?.completionUnread === true ? { unread: 1 } : {}),
    ...(modelProvider === undefined ? {} : { modelProvider }),
    accent: bot.accent,
    identity: bot.identity,
    ...(bot.avatar === undefined ? {} : { avatar: bot.avatar }),
    ...(() => {
      const workers = workersOf(bot, sessions)
      return workers.length === 0 ? {} : { workers }
    })(),
  }
}

/** Render the selected Bot's real Conversation under its retained Session. */
export function BotsConversation({ renderFactorySlot, bot }: BotsConversationProps): ReactNode {
  return renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false, bot }, {
    slots: { views: props => <BotsConversationViews {...props} ownerBot={bot} /> },
  })
}

/** Injected roster and image loader for each Bot reply avatar. */
export type BotReplyAvatarFace = Pick<BotWorkspaceFace, 'hooks' | 'loadAvatar'>

/** Draw the conversation speaker with the same appearance as its roster entry. */
export function BotReplyAvatar({
  sessionId, useWorkspace, loadAvatar,
}: PropsRuntime<'conversation.bot.reply.avatar'> & InjectFace<BotReplyAvatarFace>): ReactNode {
  const bot = useWorkspace(state => state.bots.find(candidate => candidate.sessionId === sessionId))
  return bot === undefined ? null
    : <BotAvatar name={bot.name} identity={bot.identity} accent={bot.accent} avatar={bot.avatar}
      botId={bot.id} loadAvatar={loadAvatar} />
}

/** Render the Bot roster inside the existing sidebar column. */
export function BotsRoster({
  wide, expandSidebar, useWorkspace, useSessions, useSessionStatus, reference: _reference, select, selectGroup,
  create, createWorker, openWorker, createGroup, groupsAvailable, organize, deleteBot,
  templateActions, retry, loadAvatar, avatarEditor, share, sharedClient, t,
  loadConnectedApps, loadMcpActions, githubAppSignIn,
  setConnectedAppAccess, setMcpActionEnabled, reconnectMcpConnector,
  messageSearch, useMessageSearchOpen,
}: BotsRosterProps): ReactNode {
  const state: BotWorkspaceState = useWorkspace(value => value)
  const statuses = useSessionStatus(value => value)
  const searchOpen = useMessageSearchOpen(value => value)
  const sessions = useSessions(value => value.byId)
  const now = Date.now()
  const bots = state.bots.map(bot => summaryOf(bot, statuses, sessions[bot.sessionId], sessions, now, t))
  return (
    <>
      <BotRoster
        bots={bots}
        groups={state.groups}
        selectedBotId={state.selectedBotId}
        selectedGroupId={state.selectedGroupId}
        onSelectBot={select}
        onSelectGroup={groupsAvailable ? selectGroup : undefined}
        onCreateBot={create}
        onCreateWorker={createWorker}
        onOpenWorker={openWorker}

        onOrganizeBot={organize}
        onDeleteBot={deleteBot}
        onCreateGroup={groupsAvailable ? createGroup : undefined}
        templates={state.templates}
        templateActions={templateActions}
        groupError={state.groupError}
        onLoadConnectedApps={loadConnectedApps}
        onSetConnectedAppAccess={setConnectedAppAccess}
        onLoadMcpActions={loadMcpActions}
        onSetMcpActionEnabled={setMcpActionEnabled}
        onReconnectMcpConnector={reconnectMcpConnector}
        githubAppSignIn={githubAppSignIn}
        onRetry={retry}
        loadAvatar={loadAvatar}
        avatarEditor={avatarEditor}
        {...(share === undefined ? {} : { share })}
        {...(sharedClient === undefined ? {} : { sharedClient })}
        error={state.error}
        loading={state.phase === 'loading' && bots.length === 0}
        wide={wide}
        expandSidebar={expandSidebar}
        {...(messageSearch === undefined ? {} : { openMessageSearch: () => { messageSearch.setOpen(true) } })}
        t={t}
      />
      {messageSearch !== undefined && searchOpen && (
        <BotMessageSearchDialog bots={state.bots} actions={messageSearch} loadAvatar={loadAvatar} t={t} />
      )}
    </>
  )
}

/** Render the selected Bot's one persistent Conversation in the main panel. */
export function BotsPanel({
  useWorkspace, useSessions, useSessionStatus, reference, retryGroup, updateGroup, sendGroupMessage,
  sendGroupMessageWithAttachments, reactGroupMessage, groupsAvailable, loadAvatar,
  rename, updateProfile, memoryManager, readGrokHistory,
  routineManager, skillManager, SessionProvider, renderSlot, t, share, computer, useComputerAvailability,
  setComputerTarget, useComputerTarget, useComputerIdentity, useComputerSignIn, openWorkspaceTab, useTerminalAvailable, useFilesAvailable,
  useSharedFilesAvailable, refreshComputerAvailability,
}: BotsPanelProps): ReactNode {
  const state: BotWorkspaceState = useWorkspace(value => value)
  const statuses = useSessionStatus(value => value)
  const sessions = useSessions(value => value.byId)
  const now = Date.now()
  const bots = state.bots.map(bot => summaryOf(bot, statuses, sessions[bot.sessionId], sessions, now, t))
  const availability = useComputerAvailability(value => value)
  const computerIdentity = useComputerIdentity(value => value)
  const computerTarget = useComputerTarget(value => value)
  const signIn = useComputerSignIn(value => value)
  const showTerminalAction = useTerminalAvailable(value => value)
  const terminalInternet = computerIdentity?.terminalInternet
  const showFilesAction = useFilesAvailable(value => value)
  const showSharedFilesAction = useSharedFilesAvailable(value => value)
  const selectedBot = bots.find(bot => bot.id === state.selectedBotId)
  const selectedReference = reference()
  const canShowComputer = (availability === 'available' || availability === 'mac') && selectedReference !== undefined
  const showComputer = canShowComputer && computerTarget === selectedReference.sessionId
  const closeComputer = (): void => { setComputerTarget(null) }
  const conversation = selectedReference === undefined || selectedBot === undefined
    ? undefined
    : (
      <SessionProvider session={selectedReference}>
        {renderSlot('bots.conversation', {
          bot: readGrokHistory === undefined
            ? { name: selectedBot.name }
            : { name: selectedBot.name, id: selectedBot.id, readGrokHistory, t },
        })}
      </SessionProvider>
    )
  if (groupsAvailable && state.selectedGroupId !== null) {
    return (
      <BotGroupDetail
        group={state.selectedGroup ?? undefined}
        loading={state.groupPhase === 'loading'}
        error={state.groupError}
        onRetry={retryGroup}
        onUpdate={updateGroup}
        onSend={sendGroupMessage}
        onSendWithAttachments={sendGroupMessageWithAttachments}
        {...(reactGroupMessage === undefined ? {} : { onReact: reactGroupMessage })}
        loadAvatar={loadAvatar}
        bots={bots}
        t={t}
      />
    )
  }
  return (
    <div className={css.computerLayout}>
      <BotDetail
        bot={selectedBot}
        {...(selectedReference === undefined ? {} : { sessionId: selectedReference.sessionId })}
        children={conversation}
        readGrokHistory={readGrokHistory}
        workspaceActions={[
          ...(showTerminalAction ? [{
            id: 'terminal',
            label: t('terminalLabel'),
            icon: <PluginArtworkTerminal size={16} />,
            ...(terminalInternet === undefined ? {} : {
              description: t(terminalInternet ? 'terminalInternetEnabled' : 'terminalInternetDisabled'),
            }),
            run: () => { openWorkspaceTab('terminal') },
          }] : []),
          ...(showFilesAction ? [{
            id: 'bot-files',
            label: t(showSharedFilesAction ? 'filesPrivateWorkspace' : 'filesLabel'),
            icon: <IconFolderOpenOutlineRegular size={16} />,
            run: () => { openWorkspaceTab('computer-files') },
          }] : []),
          ...(showFilesAction && showSharedFilesAction ? [{
            id: 'shared-files',
            label: t('filesSharedWorkspace'),
            icon: <IconFolderOpenOutlineRegular size={16} />,
            run: () => { openWorkspaceTab('computer-shared-files') },
          }] : []),
        ]}
        headerActions={<>
          {canShowComputer && (
            <ComputerAction expanded={showComputer}
              {...(computerIdentity === undefined ? {} : { identity: computerIdentity })}
              toggle={() => { setComputerTarget(showComputer ? null : selectedReference.sessionId) }} t={t} />
          )}
          {selectedReference !== undefined && selectedBot !== undefined && (
            <SessionProvider session={selectedReference}>
              {renderSlot('conversation.session.header.agents', { beforeOpen: closeComputer })}
            </SessionProvider>
          )}
        </>}
        t={t}
        loadAvatar={loadAvatar}
        onRename={rename}
        onUpdateProfile={updateProfile}
        {...(share === undefined ? {} : { share })}
        memoryManager={memoryManager}
        skillManager={skillManager}
        routineManager={routineManager}
        routineRevision={state.routineRevision}
        loading={state.phase === 'loading' && bots.length === 0}
      />
      {showComputer && (
        <div className={css.computerSidebar}>
          {availability === 'mac'
            ? <MacComputerPanel key={selectedReference.sessionId} sessionId={selectedReference.sessionId}
              close={closeComputer} t={t} />
            : <ComputerPanel key={selectedReference.sessionId} computer={computer} sessionId={selectedReference.sessionId}
              {...(selectedBot === undefined ? {} : { botId: selectedBot.id })}
              signIn={signIn?.sessionId === selectedReference.sessionId ? signIn : undefined}
              close={closeComputer}
              {...(refreshComputerAvailability === undefined ? {} : { refreshAvailability: refreshComputerAvailability })}
              t={t} />}
        </div>
      )}
    </div>
  )
}
