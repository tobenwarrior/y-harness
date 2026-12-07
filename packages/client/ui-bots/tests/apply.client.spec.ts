// @vitest-environment jsdom

import { createSnapshotStore } from '@yharness/client-store'
import { createElement } from 'react'
import { Context } from '@yharness/cordis'
import type { ConnectionGeneration } from '@yharness/client-connection/client'
import { LocaleRuntime } from '@yharness/client-locale/client'
import type { ISessions, SessionBinding, SessionListState, SessionReference } from '@yharness/api-session-controller/client'
import type { RemoteResult } from '@yharness/api-remotes/client'
import type { BotGroupId, BotGroupInspectValue, BotGroupMessageId, BotGroupView, BotMessageSearchRequest, BotMessageSearchValue, BotView } from '@yharness/bots/client'
import { BotId } from '@yharness/bots/client'
import { AttachmentId } from '@yharness/attachment'
import { brandString } from '@yharness/brand'
import { RemoteError, TestRemote } from '@yharness/client-test-runtime'
import type { InputTriggerPick, InputTriggerSource } from '@yharness/client-ui-input-trigger/client'
import { SessionId, SessionSeq } from '@yharness/session/types'
import type { PanelInfo } from '@yharness/client-ui-layout/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { apply as nodeApply } from '../src/index.ts'
import { apply, inject, PANEL_ID } from '../src/client/apply.ts'
import type { BotWorkspaceRemote } from '../src/client/controller.ts'
import type { ComputerStatus } from '../src/client/computer-client.ts'
import { en } from '../src/client/locales.ts'
import type { BotMessageSearchActions } from '../src/client/BotMessageSearchDialog.tsx'
import type {
  GitHubAppSignInActions, GitHubAppSignInAttemptId, GitHubAppSignInView, McpActionServerView,
} from '../src/client/types.ts'

type GitHubAppRemoteValue =
  | GitHubAppSignInView
  | { readonly ok: true; readonly value: GitHubAppSignInView }
  | { readonly ok: false; readonly error: { readonly message: string } }

type GitHubAppRemoteFixture = {
  readonly getGitHubAppSignIn?: () => Promise<GitHubAppRemoteValue>
  readonly startGitHubAppSignIn?: () => Promise<GitHubAppRemoteValue>
  readonly cancelGitHubAppSignIn?: (attemptId: GitHubAppSignInAttemptId) => Promise<GitHubAppRemoteValue>
  readonly disconnectGitHubApp?: () => Promise<GitHubAppRemoteValue>
}

type McpActionRemoteValue =
  | { readonly ok: true; readonly value: readonly McpActionServerView[] }
  | { readonly ok: false; readonly error: { readonly message: string } }

type McpActionRemoteFixture = {
  readonly listMcpActions?: () => Promise<McpActionRemoteValue>
  readonly setMcpActionEnabled?: (serverName: string, actionName: string, enabled: boolean) => Promise<McpActionRemoteValue>
  readonly reconnectMcpConnector?: (serverName: string) => Promise<McpActionRemoteValue>
}

type Registered = {
  readonly options: Record<string, unknown>
  readonly component: unknown
  readonly inject?: () => unknown
}

function bot(): BotView {
  return {
    id: BotId('bot-apply'),
    sessionId: SessionId('session-apply'),
    name: 'Apply Bot',
    identity: 'agent',
    accent: 'violet',
    cwd: '/workspace',
    state: 'active',
    createdAt: 1,
    updatedAt: 1,
    availability: 'idle',
    pinned: false,
    hidden: false,
    avatar: { attachmentId: AttachmentId('apply-avatar'), mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
  }
}

function sessionReference(sessionId: SessionId): { readonly reference: SessionReference; readonly release: ReturnType<typeof vi.fn> } {
  const release = vi.fn()
  return {
    reference: {
      sessionId,
      binding: {} as SessionBinding,
      ready: Promise.resolve({} as SessionBinding),
      release,
      [Symbol.dispose]: release,
    },
    release,
  }
}

function connectionFixture() {
  const generationListeners = new Set<() => void>()
  const generation = {
    getSnapshot: (): ConnectionGeneration | undefined => undefined,
    subscribe: (listener: () => void) => {
      generationListeners.add(listener)
      return () => { generationListeners.delete(listener) }
    },
  }
  let status: ComputerStatus = { available: false }
  const fetch = vi.fn(async () => new Response(JSON.stringify(status), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
  return {
    connection: {
      isLoopback: true,
      generation,
      state: { getSnapshot: () => undefined, subscribe: () => () => {} },
      rpc: {},
      fetch,
      reconnect: () => {},
      registerGenerationSource: () => () => {},
      start: () => ({ stop: () => {} }),
    },
    emitGeneration: () => { for (const listener of generationListeners) listener() },
    setStatus: (next: ComputerStatus) => { status = next },
    fetch,
  }
}

async function boot({ withSearch = false, account, settings }: {
  withSearch?: boolean
  account?: GitHubAppRemoteFixture
  settings?: McpActionRemoteFixture
} = {}) {
  const ctx = new Context()
  const registered: Registered[] = []
  const slots = {
    inject: vi.fn((name: string, setup: () => (() => void) | undefined) => ctx.effect(() => setup() ?? (() => {}), `test slot: ${name}`)),
    register: vi.fn((options: Record<string, unknown>, component: unknown) => {
      const entry: Registered = { options, component, ...(options.inject === undefined ? {} : { inject: options.inject as () => unknown }) }
      registered.push(entry)
      return () => {
        const index = registered.indexOf(entry)
        if (index >= 0) registered.splice(index, 1)
      }
    }),
  }
  const locale = new LocaleRuntime(ctx)
  const currentBot = bot()
  const hit = { botId: currentBot.id, sessionId: currentBot.sessionId, seq: SessionSeq(42), snippet: 'Example message' }
  const searchMessages = vi.fn<(request: BotMessageSearchRequest) => Promise<RemoteResult<BotMessageSearchValue>>>(async () => ({
    ok: true as const, value: { items: [hit], hasMore: false },
  }))
  const list = vi.fn<BotWorkspaceRemote['list']>(async () => ({ ok: true, value: { bots: [currentBot] } }))
  const remoteBots: BotWorkspaceRemote & { searchMessages?: typeof searchMessages } = {
    list,
    create: vi.fn(async () => ({ ok: true as const, value: { bot: currentBot } })),
    rename: vi.fn(async () => ({ ok: true as const, value: { bot: currentBot } })),
    ...(withSearch ? { searchMessages } : {}),
  }
  const remote = new TestRemote(ctx, { bots: remoteBots })
  const session = sessionReference(currentBot.sessionId)
  const reference = session.reference
  const sessionsList = createSnapshotStore<SessionListState>({
    ids: [currentBot.sessionId],
    byId: { [currentBot.sessionId]: {
      id: currentBot.sessionId, displayTitle: currentBot.name, running: false, retainedBy: {}, blank: true, updatedAt: 0,
    } },
    phase: 'ready',
    projectionsBySession: {},
  })
  const sessions = {
    list: sessionsList,
    refresh: vi.fn(async () => {}),
    retain: vi.fn(() => reference),
  } as Pick<ISessions, 'list' | 'refresh' | 'retain'> as ISessions
  const connection = connectionFixture()
  const mounted = createSnapshotStore<string | undefined>(undefined)
  let expanded = false
  let commandTarget: { readonly id: string } | undefined = { id: 'target' }
  let tabs: readonly { readonly id: string; readonly kind: string }[] = []
  let active: { readonly id: string; readonly kind: string } | undefined
  const availableTabs = new Set<string>(['terminal'])
  let sidebarTabsListener: (() => void) | undefined
  const sidebarRight = {
    mounted,
    isExpanded: vi.fn(() => expanded),
    toggleExpanded: vi.fn(() => { expanded = !expanded }),
    commandTarget: vi.fn(() => commandTarget),
    tabsIn: vi.fn(() => tabs),
    active: vi.fn(() => active),
    selectPanelSession: vi.fn(),
    openTabFromTarget: vi.fn(),
    focus: vi.fn(),
  }
  const sidebarRightTabs = {
    get: vi.fn<(kind: string) => object | undefined>(kind => availableTabs.has(kind) ? {} : undefined),
    subscribe: (listener: () => void) => {
      sidebarTabsListener = listener
      return () => { if (sidebarTabsListener === listener) sidebarTabsListener = undefined }
    },
  }
  const inputSources: InputTriggerSource[] = []
  const inputTriggers = {
    registerSource: vi.fn((source: InputTriggerSource) => {
      inputSources.push(source)
      return () => {
        const index = inputSources.indexOf(source)
        if (index >= 0) inputSources.splice(index, 1)
      }
    }),
  }
  const uiConversation = { events: { register: vi.fn(() => () => {}) } }
  ctx.provide('slots', slots as never)
  ctx.provide('locale', locale)
  ctx.provide('sessions', sessions)
  ctx.provide('connection', connection.connection as never)
  ctx.provide('uiConversation', uiConversation as never)
  ctx.provide('sidebarRight', sidebarRight as never)
  ctx.provide('sidebarRightTabs', sidebarRightTabs as never)
  ctx.provide('inputTriggers', inputTriggers as never)
  const chatNavigation = { request: vi.fn(), cancel: vi.fn() }
  const panelInfo = createSnapshotStore<PanelInfo>({ activePanelId: PANEL_ID })
  ctx.provide('layout', { panelInfo, selectPanel: vi.fn() })
  if (withSearch) ctx.provide('chatNavigation', chatNavigation)
  if (account !== undefined) ctx.provide('remote.account', account as never)
  if (settings !== undefined) ctx.provide('remote.settings', settings as never)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  await vi.waitFor(() => { expect(list).toHaveBeenCalledWith({ includeHidden: true }) })
  return {
    ctx, fiber, registered, inputSources, remote, remoteBots, sessions, connection, sidebarRight, sidebarRightTabs,
    currentBot, reference, release: session.release,
    chatNavigation, hit, list, searchMessages, panelInfo,
    setExpanded: (value: boolean) => { expanded = value },
    setCommandTarget: (value: { readonly id: string } | undefined) => { commandTarget = value },
    setTabs: (value: readonly { readonly id: string; readonly kind: string }[]) => { tabs = value },
    setActive: (value: { readonly id: string; readonly kind: string } | undefined) => { active = value },
    setAvailableTabs: (value: readonly string[]) => {
      availableTabs.clear()
      for (const kind of value) availableTabs.add(kind)
      sidebarTabsListener?.()
    },
  }
}

function pick(candidate: InputTriggerSource['candidates'] extends (...args: never[]) => Promise<readonly (infer C)[]> ? C : never, sessionId: SessionId): InputTriggerPick {
  return {
    candidate,
    session: { sessionId },
    position: 'inline',
    via: 'menu',
    action: 'pick',
    span: { start: 0, end: 1, draftRev: 1 },
  }
}

describe('ui-bots composition', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('keeps the node entry a loader-managed no-op', () => {
    expect(nodeApply).not.toThrow()
  })

  it('routes Bot search to the matched chat and discards a pending match when leaving Bots', async () => {
    const fixture = await boot({ withSearch: true })
    try {
      const sidebar = fixture.registered.find(entry => entry.options.name === 'sidebar.bots')!
      const face = sidebar.inject?.() as {
        readonly messageSearch: BotMessageSearchActions
        readonly hooks: { readonly messageSearchOpen: { getSnapshot: () => boolean } }
      }
      expect(fixture.ctx.bail('layout/search-active-panel', 'plugins' as typeof PANEL_ID)).toBeUndefined()
      expect(fixture.ctx.bail('layout/search-active-panel', PANEL_ID)).toBe(true)
      expect(face.hooks.messageSearchOpen.getSnapshot()).toBe(true)
      await expect(face.messageSearch.search('example')).resolves.toEqual({ items: [fixture.hit], hasMore: false })
      expect(fixture.searchMessages).toHaveBeenCalledWith({ query: 'example' })
      fixture.searchMessages.mockResolvedValueOnce({
        ok: false, error: new RemoteError('gateway/internal', 'Synthetic search unavailable', {}),
      })
      await expect(face.messageSearch.search('fail')).rejects.toThrow('Synthetic search unavailable')
      face.messageSearch.openResult({ ...fixture.hit, sessionId: SessionId('unrelated') })
      expect(fixture.chatNavigation.request).not.toHaveBeenCalled()
      face.messageSearch.openResult(fixture.hit)
      expect(face.hooks.messageSearchOpen.getSnapshot()).toBe(false)
      expect(fixture.chatNavigation.request).toHaveBeenCalledWith({ sessionId: fixture.hit.sessionId, seq: fixture.hit.seq })
      fixture.panelInfo.set({ activePanelId: null })
      expect(fixture.chatNavigation.cancel).toHaveBeenCalledWith(fixture.hit.sessionId)
      fixture.panelInfo.set({ activePanelId: PANEL_ID })
      face.messageSearch.setOpen(true)
      expect(face.hooks.messageSearchOpen.getSnapshot()).toBe(true)
      fixture.ctx.emit('connection/reset')
      expect(face.hooks.messageSearchOpen.getSnapshot()).toBe(false)
      fixture.chatNavigation.cancel.mockClear()
      face.messageSearch.openResult(fixture.hit)
      fixture.list.mockResolvedValueOnce({ ok: true, value: { bots: [] } })
      fixture.remote.emit('bots/changed', [])
      await vi.waitFor(() => {
        expect(fixture.chatNavigation.cancel).toHaveBeenCalledWith(fixture.hit.sessionId)
      })
    } finally {
      await fixture.fiber.dispose()
    }
  })

  it('mounts all GitHub account actions and unwraps direct, successful, and failed replies', async () => {
    const view: GitHubAppSignInView = { status: 'needs-auth', attempt: null }
    const attemptId = brandString<GitHubAppSignInAttemptId>('apply-attempt')
    const account: GitHubAppRemoteFixture = {
      getGitHubAppSignIn: vi.fn(async () => view),
      startGitHubAppSignIn: vi.fn(async () => ({ ok: true as const, value: view })),
      cancelGitHubAppSignIn: vi.fn<(id: GitHubAppSignInAttemptId) => Promise<GitHubAppRemoteValue>>(async id => ({ ok: true as const, value: { ...view, attempt: { id, phase: 'cancelled' as const } } })),
      disconnectGitHubApp: vi.fn(async () => ({ ok: false as const, error: { message: 'GitHub account is offline' } })),
    }
    const fixture = await boot({ account })
    const sidebar = fixture.registered.find(entry => entry.options.name === 'sidebar.bots')!
    const actions = (sidebar.inject?.() as { readonly githubAppSignIn?: GitHubAppSignInActions }).githubAppSignIn
    if (actions === undefined) throw new Error('GitHub account actions were not mounted')
    const chatCard = fixture.registered.find(entry => entry.options.id === 'bot-app-connection')
    expect(chatCard?.inject?.()).toMatchObject({ githubAppSignIn: actions })
    await expect(actions.getGitHubAppSignIn()).resolves.toEqual(view)
    await expect(actions.startGitHubAppSignIn()).resolves.toEqual(view)
    await expect(actions.cancelGitHubAppSignIn(attemptId)).resolves.toEqual({
      ...view, attempt: { id: attemptId, phase: 'cancelled' },
    })
    await expect(actions.disconnectGitHubApp()).rejects.toThrow('GitHub account is offline')
    expect(account.getGitHubAppSignIn).toHaveBeenCalledTimes(1)
    expect(account.startGitHubAppSignIn).toHaveBeenCalledTimes(1)
    expect(account.cancelGitHubAppSignIn).toHaveBeenCalledWith(attemptId)
    expect(account.disconnectGitHubApp).toHaveBeenCalledTimes(1)
    await fixture.fiber.dispose()
  })

  it('does not mount incomplete GitHub account bindings', async () => {
    const fixture = await boot({
      account: { getGitHubAppSignIn: vi.fn<() => Promise<GitHubAppSignInView>>().mockResolvedValue({ status: 'needs-auth', attempt: null }) },
    })
    const sidebar = fixture.registered.find(entry => entry.options.name === 'sidebar.bots')!
    expect((sidebar.inject?.() as { readonly githubAppSignIn?: GitHubAppSignInActions }).githubAppSignIn).toBeUndefined()
    const chatCard = fixture.registered.find(entry => entry.options.id === 'bot-app-connection')
    expect(chatCard?.inject?.()).toHaveProperty('hooks.workspace')
    expect(chatCard?.inject?.()).not.toHaveProperty('githubAppSignIn')
    await fixture.fiber.dispose()
  })

  it('mounts complete workspace connector action bindings and unwraps replies', async () => {
    const actions: McpActionServerView[] = [{
      serverName: 'Workspace Fixture', connected: true, editable: true,
      actions: [{ name: 'inspect_record', enabled: false }],
    }]
    const listMcpActions = vi.fn().mockResolvedValue({ ok: true as const, value: actions })
    const setMcpActionEnabled = vi.fn().mockResolvedValue({ ok: true as const, value: actions })
    const reconnectMcpConnector = vi.fn().mockResolvedValue({ ok: true as const, value: actions })
    const settings = { listMcpActions, setMcpActionEnabled, reconnectMcpConnector } satisfies McpActionRemoteFixture
    const fixture = await boot({ settings })
    const sidebar = fixture.registered.find(entry => entry.options.name === 'sidebar.bots')!
    const face = sidebar.inject?.() as {
      readonly loadMcpActions?: () => Promise<readonly McpActionServerView[]>
      readonly setMcpActionEnabled?: (serverName: string, actionName: string, enabled: boolean) => Promise<readonly McpActionServerView[]>
      readonly reconnectMcpConnector?: (serverName: string) => Promise<readonly McpActionServerView[]>
    }
    if (face.loadMcpActions === undefined || face.setMcpActionEnabled === undefined || face.reconnectMcpConnector === undefined) throw new Error('MCP action bindings were not mounted')
    await expect(face.loadMcpActions()).resolves.toEqual(actions)
    await expect(face.setMcpActionEnabled('Workspace Fixture', 'inspect_record', true)).resolves.toEqual(actions)
    await expect(face.reconnectMcpConnector('Workspace Fixture')).resolves.toEqual(actions)
    expect(listMcpActions).toHaveBeenCalledOnce()
    expect(setMcpActionEnabled).toHaveBeenCalledWith('Workspace Fixture', 'inspect_record', true)
    expect(reconnectMcpConnector).toHaveBeenCalledWith('Workspace Fixture')
    listMcpActions.mockResolvedValueOnce({ ok: false as const, error: { message: 'action catalog unavailable' } })
    setMcpActionEnabled.mockResolvedValueOnce({ ok: false as const, error: { message: 'action update unavailable' } })
    await expect(face.loadMcpActions()).rejects.toThrow('action catalog unavailable')
    await expect(face.setMcpActionEnabled('Workspace Fixture', 'inspect_record', true)).rejects.toThrow('action update unavailable')
    await fixture.fiber.dispose()
  })

  it('keeps the roster compatible with an older Settings remote without reconnect', async () => {
    const actions: McpActionServerView[] = [{
      serverName: 'Legacy Workspace Fixture', connected: true, editable: true,
      actions: [{ name: 'inspect_record', enabled: false }],
    }]
    const settings = {
      listMcpActions: vi.fn().mockResolvedValue({ ok: true as const, value: actions }),
      setMcpActionEnabled: vi.fn().mockResolvedValue({ ok: true as const, value: actions }),
    } satisfies McpActionRemoteFixture
    const fixture = await boot({ settings })
    const sidebar = fixture.registered.find(entry => entry.options.name === 'sidebar.bots')!
    const face = sidebar.inject?.() as {
      readonly loadMcpActions?: () => Promise<readonly McpActionServerView[]>
      readonly setMcpActionEnabled?: (serverName: string, actionName: string, enabled: boolean) => Promise<readonly McpActionServerView[]>
      readonly reconnectMcpConnector?: (serverName: string) => Promise<readonly McpActionServerView[]>
    }
    expect(face.loadMcpActions).toEqual(expect.any(Function))
    expect(face.setMcpActionEnabled).toEqual(expect.any(Function))
    expect(face).not.toHaveProperty('reconnectMcpConnector')
    await fixture.fiber.dispose()
  })

  it('registers the roster, Conversation, request cards, mentions, and teardown effects', async () => {
    const fixture = await boot()
    const registeredNames = fixture.registered.map(entry => entry.options.name)
    expect(registeredNames).toEqual(expect.arrayContaining([
      'main', 'bots.conversation', 'conversation.composer.dock', 'conversation.bot.reply.avatar', 'sidebar.bots',
    ]))
    expect(fixture.inputSources.map(source => source.name)).toEqual(['bot', 'computer'])

    const botSource = fixture.inputSources.find(source => source.name === 'bot')!
    const candidates = await botSource.candidates(
      { sessionId: SessionId('other-session') },
      { query: 'apply', position: 'inline', drilled: false, signal: new AbortController().signal },
    )
    expect(candidates).toHaveLength(1)
    expect(botSource.onPick(pick(candidates[0]!, SessionId('other-session')))).toMatchObject({
      insert: { source: 'bot', ref: candidates[0]!.value },
    })
    fixture.remoteBots.readAvatar = vi.fn<NonNullable<BotWorkspaceRemote['readAvatar']>>(async () => ({
      ok: true as const,
      value: { avatar: fixture.currentBot.avatar!, data: 'AQID' },
    }))
    const CandidateIcon = candidates[0]!.icon
    if (CandidateIcon === undefined) throw new Error('bot candidate icon is not mounted')
    render(createElement(CandidateIcon, { size: 16 }))
    await vi.waitFor(() => { expect(screen.getByRole('img', { name: fixture.currentBot.name })).toBeTruthy() })
    expect(botSource.onPick({ ...pick(candidates[0]!, fixture.currentBot.sessionId), action: 'drill' })).toBeUndefined()

    const computer = fixture.inputSources.find(source => source.name === 'computer')!
    expect(await computer.candidates(
      { sessionId: fixture.currentBot.sessionId },
      { query: 'computer', position: 'inline', drilled: false, signal: new AbortController().signal },
    )).toEqual([])
    expect(await computer.candidates(
      { sessionId: fixture.currentBot.sessionId },
      { query: 'computer', quoted: true, position: 'inline', drilled: false, signal: new AbortController().signal },
    )).toEqual([])
    expect(computer.onPick({ ...pick({ name: 'Other' }, fixture.currentBot.sessionId), candidate: { name: 'Other' } })).toBeUndefined()
    expect(computer.openReference?.({ sessionId: fixture.currentBot.sessionId }, { ref: '@Computer' })).toBe(false)

    const main = fixture.registered.find(entry => entry.options.name === 'main')!
    const mainFace = main.inject?.() as {
      readonly hooks: {
        readonly computerTarget: { getSnapshot: () => string | null }
        readonly workspace: { getSnapshot: () => { readonly routineRevision: number } }
      }
      readonly setComputerTarget: (id: string | null) => void
      readonly loadAvatar: (botId: string, avatar: BotView['avatar']) => Promise<string>
      readonly sendGroupMessage: (text: string) => Promise<void>
    }
    expect(mainFace.hooks.computerTarget.getSnapshot()).toBeNull()
    mainFace.setComputerTarget(fixture.currentBot.sessionId)
    expect(mainFace.hooks.computerTarget.getSnapshot()).toBe(fixture.currentBot.sessionId)
    const avatar = { attachmentId: AttachmentId('apply-avatar'), mediaType: 'image/png' as const, bytes: 1, width: 1, height: 1 }
    await expect(mainFace.loadAvatar(String(fixture.currentBot.id), avatar)).resolves.toBe('data:image/png;base64,AQID')
    await expect(mainFace.sendGroupMessage('unsupported group')).rejects.toThrow(en.unexpectedResponse)

    fixture.remote.emit('bots/changed', [])
    fixture.remote.emit('schedule/changed', [])
    expect(mainFace.hooks.workspace.getSnapshot().routineRevision).toBe(2)
    const replyAvatar = fixture.registered.find(entry => entry.options.name === 'conversation.bot.reply.avatar')!
    expect(replyAvatar.inject?.()).toHaveProperty('loadAvatar')
    const sidebar = fixture.registered.find(entry => entry.options.name === 'sidebar.bots')!
    expect(sidebar.inject?.()).toHaveProperty('hooks')
    await fixture.fiber.dispose()
    expect(fixture.registered).toHaveLength(0)
    expect(fixture.inputSources).toHaveLength(0)
    expect(fixture.release).toHaveBeenCalled()
  })

  it('opens available workspace tabs and accepts Computer mentions only for the selected Bot', async () => {
    const fixture = await boot()
    const main = fixture.registered.find(entry => entry.options.name === 'main')!
    const mainFace = main.inject?.() as {
      readonly hooks: {
        readonly computerAvailability: { getSnapshot: () => string }
        readonly computerIdentity: { getSnapshot: () => object | undefined }
        readonly computerTarget: { getSnapshot: () => string | null }
        readonly computerSignIn: { getSnapshot: () => object | undefined }
      }
      readonly setComputerTarget: (id: string | null) => void
      readonly openWorkspaceTab: (kind: 'terminal' | 'computer-files' | 'computer-shared-files') => void
      readonly refreshComputerAvailability: (sessionId?: string) => void
    }

    mainFace.refreshComputerAvailability()
    mainFace.refreshComputerAvailability('')
    fixture.connection.setStatus({
      available: true,
      kind: 'vps',
      computer: {
        id: fixture.currentBot.id,
        location: 'vps',
        permissionScope: 'bot',
        terminal: true,
        files: true,
        sharedFiles: true,
      },
    })
    fixture.connection.emitGeneration()
    await vi.waitFor(() => { expect(mainFace.hooks.computerAvailability.getSnapshot()).toBe('available') })
    fixture.setAvailableTabs(['terminal', 'computer-files', 'computer-shared-files'])
    fixture.sidebarRight.mounted.set(fixture.currentBot.sessionId)
    await vi.waitFor(() => { expect(fixture.sidebarRight.selectPanelSession).toHaveBeenCalledWith('bots', fixture.currentBot.sessionId) })

    fixture.setExpanded(true)
    mainFace.setComputerTarget(fixture.currentBot.sessionId)
    expect(fixture.sidebarRight.toggleExpanded).toHaveBeenCalled()
    expect(mainFace.hooks.computerTarget.getSnapshot()).toBe(fixture.currentBot.sessionId)

    fixture.setExpanded(false)
    fixture.setTabs([])
    fixture.setActive(undefined)
    mainFace.openWorkspaceTab('terminal')
    mainFace.openWorkspaceTab('computer-files')
    mainFace.openWorkspaceTab('computer-shared-files')
    expect(fixture.sidebarRight.openTabFromTarget).toHaveBeenCalledWith('terminal', { id: 'target' })
    expect(fixture.sidebarRight.openTabFromTarget).toHaveBeenCalledWith('computer-files', { id: 'target' })
    expect(fixture.sidebarRight.openTabFromTarget).toHaveBeenCalledWith('computer-shared-files', { id: 'target' })

    fixture.setTabs([{ id: 'terminal-tab', kind: 'terminal' }])
    fixture.setActive(undefined)
    mainFace.openWorkspaceTab('terminal')
    expect(fixture.sidebarRight.focus).toHaveBeenCalledWith('terminal-tab')
    expect(fixture.sidebarRight.toggleExpanded).toHaveBeenCalled()
    fixture.setActive({ id: 'active-files', kind: 'computer-files' })
    mainFace.openWorkspaceTab('computer-files')
    expect(fixture.sidebarRight.focus).toHaveBeenCalledWith('active-files')

    fixture.setCommandTarget(undefined)
    mainFace.openWorkspaceTab('terminal')
    fixture.setCommandTarget({ id: 'target' })
    fixture.sidebarRight.mounted.set(undefined)
    mainFace.openWorkspaceTab('terminal')

    const computer = fixture.inputSources.find(source => source.name === 'computer')!
    const request = { position: 'inline' as const, drilled: false, quoted: false, signal: new AbortController().signal }
    const candidates = await computer.candidates({ sessionId: fixture.currentBot.sessionId }, { ...request, query: ' COMPUTER ' })
    expect(candidates).toHaveLength(1)
    expect(computer.onPick({ ...pick(candidates[0]!, fixture.currentBot.sessionId), candidate: candidates[0]! })).toMatchObject({
      insert: { ref: '@Computer', source: 'computer' },
    })
    expect(computer.openReference?.({ sessionId: fixture.currentBot.sessionId }, { ref: '@Computer' })).toBe(true)
    expect(computer.openReference?.({ sessionId: fixture.currentBot.sessionId }, { ref: '@Other' })).toBe(false)
    expect(computer.codec?.clipboardText('@Computer')).toBe('@Computer')
    await expect(computer.codec?.serialize('@Computer', new AbortController().signal)).resolves.toBe('@Computer')
    expect(await computer.candidates({ sessionId: fixture.currentBot.sessionId }, { ...request, query: 'x' })).toEqual([])
    expect(await computer.candidates({ sessionId: SessionId('other') }, { ...request, query: 'computer' })).toEqual([])

    const signIn = fixture.registered.find(entry => entry.options.id === 'bot-computer-sign-in')!
    const signInFace = signIn.inject?.() as {
      readonly openSignIn: (sessionId: string, requestId: string, targetSessionId?: string, origin?: string) => void
    }
    signInFace.openSignIn('other-session', 'ignored')
    expect(mainFace.hooks.computerSignIn.getSnapshot()).toBeUndefined()
    signInFace.openSignIn(fixture.currentBot.sessionId, 'request', '', '')
    expect(mainFace.hooks.computerSignIn.getSnapshot()).toMatchObject({
      sessionId: fixture.currentBot.sessionId, requestId: 'request', targetSessionId: '', origin: '', attempt: 1,
    })
    signInFace.openSignIn(fixture.currentBot.sessionId, 'request-without-optional-fields')
    expect(mainFace.hooks.computerSignIn.getSnapshot()).toMatchObject({
      sessionId: fixture.currentBot.sessionId, requestId: 'request-without-optional-fields', attempt: 2,
    })
    expect(mainFace.hooks.computerSignIn.getSnapshot()).not.toHaveProperty('targetSessionId')
    expect(mainFace.hooks.computerSignIn.getSnapshot()).not.toHaveProperty('origin')
    await fixture.fiber.dispose()
  })

  it('uses localized group failure and retry-storage messages from the registered controller', async () => {
    const fixture = await boot()
    const second = {
      ...fixture.currentBot,
      id: BotId('bot-apply-second'),
      sessionId: SessionId('session-apply-second'),
      name: 'Second Apply Bot',
    }
    const group: BotGroupView = {
      id: brandString<BotGroupId>('bot-group-apply'),
      name: 'Apply room',
      botIds: [fixture.currentBot.id, second.id],
      createdAt: 1,
      updatedAt: 1,
      bots: [fixture.currentBot, second].map(item => ({
        id: item.id, name: item.name, identity: item.identity, accent: item.accent,
        availability: item.availability, state: item.state,
      })),
    }
    fixture.remoteBots.list = vi.fn<BotWorkspaceRemote['list']>(async () => ({ ok: true, value: { bots: [fixture.currentBot, second] } }))
    fixture.remoteBots.listGroups = vi.fn(async () => ({ ok: true as const, value: { groups: [group] } }))
    fixture.remoteBots.inspectGroup = vi.fn(async () => ({ ok: true as const, value: {
      group, messages: [],
    } satisfies BotGroupInspectValue }))
    fixture.remoteBots.createGroup = vi.fn(async () => ({ ok: true as const, value: { group } }))
    fixture.remoteBots.updateGroup = vi.fn(async () => ({ ok: true as const, value: { group } }))
    fixture.remoteBots.sendGroupMessage = vi.fn<NonNullable<BotWorkspaceRemote['sendGroupMessage']>>(async request => ({ ok: true as const, value: {
      messageId: request.messageId as BotGroupMessageId, status: 'accepted' as const, deliveries: [],
    } }))
    fixture.remote.emit('bots/changed', [])
    await vi.waitFor(() => { expect(fixture.registered.find(entry => entry.options.name === 'main')?.inject?.()).toMatchObject({ groupsAvailable: true }) })
    const main = fixture.registered.find(entry => entry.options.name === 'main')!
    const mainFace = main.inject?.() as {
      readonly hooks: { readonly workspace: { getSnapshot: () => { readonly groups: readonly unknown[] } } }
      readonly selectGroup: (id: string) => void
      readonly sendGroupMessage: (
        text: string, messageId?: string, targetBotIds?: readonly string[], replyToMessageId?: string,
      ) => Promise<void>
      readonly createGroup: (creation: { readonly name: string; readonly botIds: readonly string[] }) => Promise<void>
    }
    await vi.waitFor(() => { expect(mainFace.hooks.workspace.getSnapshot().groups).toHaveLength(1) })
    mainFace.selectGroup(String(group.id))
    await vi.waitFor(() => { expect(fixture.remoteBots.inspectGroup).toHaveBeenCalled() })
    await expect(mainFace.sendGroupMessage('invalid reply', undefined, [String(second.id)], 'invalid-parent'))
      .rejects.toThrow(en.groupDeliveryFailure)

    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => { throw new Error('storage unavailable') },
    })
    await expect(mainFace.createGroup({ name: 'Retry copy', botIds: [String(fixture.currentBot.id), String(second.id)] }))
      .rejects.toThrow(en.groupCreateRetryUnavailable)
    await fixture.fiber.dispose()
  })
})
