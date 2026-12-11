/** Registers the Bot roster panel and its explicitly bound Conversation. */

import type { Context } from '@yharness/cordis'
import type { ConnectionHandle } from '@yharness/client-connection/client'
import type {} from '@yharness/api-remotes/client'
import type {} from '@yharness/client-ui-renderer/client'
import type {} from '@yharness/client-ui-sidebar/client'
import type {} from '@yharness/client-ui-conversation/client'
import type {} from '@yharness/client-locale/client'
import type { InputTriggerSource } from '@yharness/client-ui-input-trigger/client'
import type { UiWorkspace } from '@yharness/client-ui-workspace/client'
import { brandString } from '@yharness/brand'
import type { SessionId } from '@yharness/session/types'
import { createSnapshotStore } from '@yharness/client-store'
import type { MainPanelId } from '@yharness/client-ui-layout/client'
import { BotWorkspaceController } from './controller.ts'
import { BotsConversation, BotsPanel, BotsRoster } from './panel.tsx'
import { BotDeleteToast } from './BotDeleteDialog.tsx'
import { en, zh } from './locales.ts'
import { createSharedBotsClient } from './shared-client.ts'
import { createComputerAvailability } from './computer-availability.ts'
import { createComputerClient } from './computer-client.ts'
import { ComputerGlyph } from './ComputerAction.tsx'
import { PairedWorkerResult, WorkersPanel, WorkersPanelIcon } from './WorkersPanel.tsx'

/** Stable main-panel identity shared by the sidebar entry and main occupant. */
export const PANEL_ID = 'bots' as MainPanelId

/** Services required by the Bot roster and its Session-backed Conversation; image generation is optional. */
export const inject = [
  'slots', 'locale', 'remote', 'remote.bots', 'sessions', 'connection', 'layout', 'uiWorkspace',
]

/** Register the Bot workspace, loading one durable roster and one Session per selection. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('bots', { en, zh }), 'ui-bots: dictionaries')
  if (window.dshCodingWorkers !== undefined) {
    const bridge = window.dshCodingWorkers
    const uiWorkspace = ctx.get('uiWorkspace') as { openSession(id: SessionId): void } | undefined
    ctx.effect(() => bridge.subscribe((sessionId) => { uiWorkspace?.openSession(brandString<SessionId>(sessionId)) }),
      'coding workers: native navigation')
    ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
      name: 'conversation.composer.dock', id: 'paired-worker-result', locale: 'bots',
    }, PairedWorkerResult))
    if (bridge.inventory !== undefined) {
      const panelId = 'coding-workers' as MainPanelId
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main', key: panelId, locale: 'bots',
      }, WorkersPanel))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id: panelId, order: 5, locale: 'bots', label: () => ctx.locale.bind('bots')('agentsPanel'),
      }, WorkersPanelIcon))
    }
  }
  const connection = ctx.get('connection') as ConnectionHandle
  const sharedClient = createSharedBotsClient(connection.rpc, {
    subscribeConnectionGeneration: listener => connection.generation.subscribe(listener),
  })
  const controller = new BotWorkspaceController(
    ctx.remote.bots,
    ctx.sessions,
    () => ctx.locale.bind('bots')('unexpectedResponse'),
    ctx.get('remote.avatarGeneration') as typeof ctx.remote.avatarGeneration | undefined,
    () => ctx.locale.bind('bots')('groupDeliveryFailure'),
    undefined,
    key => ctx.locale.bind('bots')(key),
    sharedClient,
  )
  const computer = createComputerClient()
  const computerAvailability = createComputerAvailability(computer)
  const computerTarget = createSnapshotStore<string | null>(null)
  const deletedBot = createSnapshotStore<string | null>(null)
  ctx.inject(['inputTriggers'], (scope) => {
    const availableFor = (sessionId: string): boolean => {
      const availability = computerAvailability.source.getSnapshot()
      return (availability === 'available' || availability === 'mac') && controller.face().reference()?.sessionId === sessionId
    }
    const source: InputTriggerSource = {
      trigger: '@',
      name: 'computer',
      order: -1,
      showGroupTitle: false,
      async candidates({ sessionId }, { query, quoted, drilled }) {
        if (quoted || drilled || !'computer'.startsWith(query.trim().toLowerCase()) || !availableFor(sessionId)) return []
        return [{ name: 'Computer', icon: ComputerGlyph, description: scope.locale.bind('bots')('computerMentionDescription') }]
      },
      onPick({ session: { sessionId }, candidate }) {
        if (candidate.name !== 'Computer' || !availableFor(sessionId)) return undefined
        computerTarget.set(sessionId)
        return { insert: { source: 'computer', ref: '@Computer', label: scope.locale.bind('bots')('computerLabel'), clipboardText: '@Computer' } }
      },
      codec: {
        clipboardText: ref => ref,
        serialize: ref => Promise.resolve(ref),
      },
      openReference({ sessionId }, { ref }) {
        if (ref !== '@Computer' || !availableFor(sessionId)) return false
        computerTarget.set(sessionId)
        return true
      },
    }
    scope.effect(() => scope.inputTriggers.registerSource(source), 'ui-bots: Computer mention')
  })

  ctx.effect(() => {
    const stopGeneration = connection.generation.subscribe(() => { computerAvailability.refresh() })
    computerAvailability.refresh()
    return () => {
      stopGeneration()
      computerAvailability.dispose()
    }
  }, 'ui-bots: computer availability')

  ctx.effect(() => {
    const disposeMain = ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      locale: 'bots',
      children: { 'bots.conversation': { kind: 'single', scope: 'session-maybe' } },
      inject: () => {
        const face = controller.face()
        return {
          ...face, computer, setComputerTarget: (sessionId: string | null) => { computerTarget.set(sessionId) },
          hooks: { ...face.hooks, computerAvailability: computerAvailability.source, computerTarget },
        }
      },
    }, BotsPanel))
    const disposeConversation = ctx.slots.inject('bots.conversation', () => ctx.slots.register({
      name: 'bots.conversation',
    }, BotsConversation))
    const disposeSidebar = ctx.slots.inject('sidebar.bots', () => ctx.slots.register({
      name: 'sidebar.bots',
      locale: 'bots',
      inject: () => {
        const face = controller.face()
        const remove = face.deleteBot
        const uiWorkspace = ctx.get('uiWorkspace') as UiWorkspace | undefined
        return {
          ...face,
          ...(uiWorkspace === undefined ? {} : {
            openWorker: (sessionId: string) => { uiWorkspace.openSession(brandString<SessionId>(sessionId)) },
          }),
          select: (id: string) => { face.select(id); ctx.layout.selectPanel(PANEL_ID) },
          selectGroup: (id: string) => { face.selectGroup(id); ctx.layout.selectPanel(PANEL_ID) },
          create: (...args: Parameters<typeof face.create>) => {
            ctx.layout.selectPanel(PANEL_ID)
            return face.create(...args)
          },
          createGroup: (...args: Parameters<typeof face.createGroup>) => {
            ctx.layout.selectPanel(PANEL_ID)
            return face.createGroup(...args)
          },
          ...(remove === undefined ? {} : { deleteBot: async (id: string) => {
            await remove(id)
            deletedBot.set(id)
          } }),
        }
      },
    }, BotsRoster))
    const disposeDeleteToast = ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'bots.deleted',
      locale: 'bots',
      inject: () => ({
        hooks: { deletedBot },
        dismiss: (id: string) => { if (deletedBot.getSnapshot() === id) deletedBot.set(null) },
      }),
    }, BotDeleteToast))
    const disposeChanged = ctx.remote.$on('bots/changed', () => {
      controller.bumpRoutineRevision()
      void controller.load()
    })
    const disposeScheduleChanged = ctx.remote.$on('schedule/changed', () => { controller.bumpRoutineRevision() })
    void controller.load()
    return () => {
      disposeChanged()
      disposeScheduleChanged()
      disposeDeleteToast()
      disposeSidebar()
      disposeConversation()
      disposeMain()
      controller.dispose()
    }
  }, 'ui-bots: panel registrations')
}
