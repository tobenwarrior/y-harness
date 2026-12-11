/** Exercise the native Cloud workspace across failed SSH attempts. */
import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import { BrowserWindow } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DesktopCloudWorkspace, type CloudAutoDeployStatus } from '../src/cloud-workspace.ts'
import type { DesktopCloudVault } from '../src/cloud-vault-window.ts'
import {
  CLOUD_BOT_STORAGE_KEY, CLOUD_CODE_SELECTION_KEY, CLOUD_NAVIGATION_RESTORED_KEY, CLOUD_PANEL_STORAGE_KEY,
} from '../src/cloud-navigation.ts'
import { DESKTOP_IPC } from '../src/ipc.ts'
import { en } from '../src/locale.ts'

type RequestHandler = (request: { url: string }, reply: (result: { cancel: boolean }) => void) => void

const fixture = vi.hoisted(() => ({
  preference: '',
  navigation: '',
  views: [] as Array<{ options: { webPreferences: { session?: object; additionalArguments?: string[] } } }>,
  open: vi.fn(),
  forward: vi.fn(),
  write: vi.fn(async (_path: string, _body: string, _options?: unknown) => {}),
  installCookie: vi.fn(async () => {}),
  interceptRequest: vi.fn<(listener: RequestHandler) => void>(),
  cloudFetch: vi.fn(),
  captureNavigation: vi.fn<(world: number, scripts: readonly { code: string }[]) => Promise<unknown>>(async () => undefined),
  captureDraft: vi.fn<(world: number, scripts: readonly { code: string }[]) => Promise<unknown>>(async () => false),
  showMessageBox: vi.fn(),
  inspectRelease: vi.fn(),
  activateRelease: vi.fn(),
  inspectStage: vi.fn(),
  inspectAutoRelease: vi.fn(),
  activateAutoRelease: vi.fn(),
  vault: { close: vi.fn<DesktopCloudVault['close']>(), open: vi.fn<DesktopCloudVault['open']>() },
}))

vi.mock('node:fs', () => ({ readFileSync: (path: string) => path.endsWith('.navigation') ? fixture.navigation : fixture.preference }))
vi.mock('@yharness/atomic-write', () => ({ writeFileAtomic: fixture.write }))
vi.mock('../src/cloud-connection.ts', () => ({
  isCloudTarget: (target: string) => /^[a-z0-9-]+$/u.test(target),
  openCloudConnection: fixture.open,
  openCloudForward: fixture.forward,
}))
vi.mock('../src/cloud-release.ts', () => ({
  inspectCloudRelease: fixture.inspectRelease, activateCloudRelease: fixture.activateRelease,
  inspectCloudReleaseStage: fixture.inspectStage,
  inspectAutoCloudRelease: fixture.inspectAutoRelease, activateAutoCloudRelease: fixture.activateAutoRelease,
}))

vi.mock('electron', () => ({
  dialog: { showMessageBox: fixture.showMessageBox },
  BrowserWindow: class extends EventEmitter {
    readonly webContents = { focus: vi.fn() }
    readonly contentView = { addChildView: vi.fn(), removeChildView: vi.fn() }
    readonly isDestroyed = () => false
    readonly isFullScreen = vi.fn(() => false)
    readonly getContentBounds = () => ({ width: 900, height: 700 })
  },
  WebContentsView: class {
    readonly setBounds = vi.fn()
    readonly setVisible = vi.fn()
    private url = ''
    readonly webContents = Object.assign(new EventEmitter(), {
      isDestroyed: vi.fn(() => false),
      close: vi.fn(),
      focus: vi.fn(),
      send: vi.fn(),
      getUserAgent: vi.fn(() => 'Cloud workspace fixture'),
      setUserAgent: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      getURL: () => this.url,
      executeJavaScriptInIsolatedWorld: (world: number, scripts: readonly { code: string }[]) =>
        world === 1002 ? fixture.captureDraft(world, scripts) : fixture.captureNavigation(world, scripts),
      session: { webRequest: { onBeforeRequest: vi.fn() } },
      loadURL: vi.fn(async (url: string) => {
        this.url = url
        if (url.startsWith('http://')) this.webContents.emit('did-navigate', {}, url, 200)
      }),
    })
    constructor(readonly options: { webPreferences: { session?: object } }) {
      Object.assign(this.webContents, { session: options.webPreferences.session ?? this.webContents.session })
      fixture.views.push(this)
    }
  },
  session: { fromPartition: vi.fn(() => ({
    fetch: fixture.cloudFetch,
    setProxy: vi.fn(async () => {}),
    cookies: { set: fixture.installCookie },
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    webRequest: { onBeforeRequest: fixture.interceptRequest },
  })) },
}))

const ORIGIN = 'http://127.0.0.1:43112'
const TOKEN = 'a'.repeat(43)
const connection = (origin = ORIGIN) => {
  const ended = Promise.withResolvers<undefined>()
  const close = vi.fn(() => { ended.resolve(undefined) })
  return { value: { origin, loginUrl: origin + '/?token=' + TOKEN, closed: ended.promise, close }, ended }
}
const forward = (origin = ORIGIN) => {
  const ended = Promise.withResolvers<undefined>()
  return { origin, closed: ended.promise, close: vi.fn(() => { ended.resolve(undefined) }) }
}

type FakeView = {
  readonly webContents: EventEmitter & {
    close: ReturnType<typeof vi.fn>
    loadURL: ReturnType<typeof vi.fn<(url: string) => Promise<void>>>
    send: ReturnType<typeof vi.fn>
  }
  readonly setVisible: ReturnType<typeof vi.fn>
  readonly setBounds: ReturnType<typeof vi.fn>
}

function view(index: number): (typeof fixture.views)[number] & FakeView {
  return fixture.views[index] as (typeof fixture.views)[number] & FakeView
}
function choose(action: string): void {
  view(0).webContents.emit('will-navigate', { preventDefault: vi.fn() }, 'https://workspace.invalid/' + action)
}

let workspace: DesktopCloudWorkspace
const autoStatuses: CloudAutoDeployStatus[] = []

beforeEach(() => {
  vi.useFakeTimers()
  fixture.preference = JSON.stringify({ target: 'cloud-fixture', selected: true })
  fixture.navigation = ''
  fixture.captureDraft.mockResolvedValue(false)
  fixture.forward.mockImplementation(async () => forward())
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {
    status: 303, headers: { location: '/', 'set-cookie': 'dsh-auth-' + TOKEN + '=v1.payload.signature; HttpOnly' },
  })))
  autoStatuses.length = 0
  workspace = new DesktopCloudWorkspace('cloud-preference.json', () => en, vi.fn(), fixture.vault,
    undefined, undefined, undefined, (status) => { autoStatuses.push(status) })
})

it('binds Mac control to the authenticated Cloud connection and stops it on a workspace switch or suspend', async () => {
  const relay = {
    startRelay: vi.fn<(origin: string, cookie: string, signal: AbortSignal) => void>(),
    detach: vi.fn(),
  }
  fixture.open.mockResolvedValueOnce(connection().value)
  workspace = new DesktopCloudWorkspace('cloud-preference.json', () => en, vi.fn(), fixture.vault,
    undefined, undefined, undefined, undefined, undefined, relay)
  workspace.attach(new BrowserWindow())
  expect(relay.startRelay).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(0)
  const first = relay.startRelay.mock.lastCall
  expect(first?.slice(0, 2)).toEqual([ORIGIN, 'dsh-auth-' + TOKEN + '=v1.payload.signature'])

  workspace.showMacWorkspace()
  expect(first?.[2].aborted).toBe(true)
  expect(relay.detach).toHaveBeenCalled()
  workspace.resumeMacRelays()
  expect(relay.startRelay).toHaveBeenCalledTimes(1)

  workspace.showCloudWorkspace()
  const second = relay.startRelay.mock.lastCall?.[2]
  expect(second?.aborted).toBe(false)
  workspace.suspendMacRelays()
  expect(second?.aborted).toBe(true)
  workspace.resumeMacRelays()
  expect(relay.startRelay).toHaveBeenCalledTimes(3)
  const resumed = relay.startRelay.mock.lastCall?.[2]
  await workspace.dispose()
  expect(resumed?.aborted).toBe(true)
})

it.each([
  { panel: 'bots', bot: 'bot-orbit' },
  { panel: null, bot: null, session: { sessionId: 'session-coding' } },
])('restores Cloud navigation when a new Desktop instance binds another loopback origin (%o)', async (navigation) => {
  fixture.captureNavigation.mockImplementationOnce(async (_world, [script]) => {
    if (script === undefined) throw new Error('Missing navigation capture script')
    const snapshot: unknown = runInNewContext(script.code, {
      sessionStorage: { getItem: (key: string) => key === CLOUD_PANEL_STORAGE_KEY ? navigation.panel
        : key === CLOUD_BOT_STORAGE_KEY ? navigation.bot : null },
      localStorage: { getItem: (key: string) => key === CLOUD_CODE_SELECTION_KEY && navigation.session !== undefined
        ? JSON.stringify({ ...navigation.session, unrelated: 'never saved' }) : null },
    })
    return snapshot
  })
  fixture.open.mockResolvedValueOnce(connection().value)
  workspace.attach(new BrowserWindow())
  await vi.advanceTimersByTimeAsync(0)

  await workspace.dispose()

  const navigationWrite = fixture.write.mock.calls.find(([path]) => path === 'cloud-preference.json.navigation')
  expect(navigationWrite?.[1]).toBe(JSON.stringify({ target: 'cloud-fixture', navigation }) + '\n')
  fixture.navigation = String(navigationWrite?.[1])
  const newOrigin = 'http://127.0.0.1:43234'
  fixture.forward.mockResolvedValueOnce(forward(newOrigin))
  fixture.open.mockResolvedValueOnce(connection(newOrigin).value)
  workspace = new DesktopCloudWorkspace('cloud-preference.json', () => en, vi.fn(), fixture.vault)
  workspace.attach(new BrowserWindow())
  await vi.advanceTimersByTimeAsync(0)
  expect(view(3).options.webPreferences.additionalArguments).toEqual([
    '--yh-cloud-navigation=' + encodeURIComponent(JSON.stringify({ origin: newOrigin, navigation })),
  ])
})

it('closes an unresponsive Cloud view without overwriting its previous navigation', async () => {
  fixture.captureNavigation.mockReturnValueOnce(new Promise(() => {}))
  fixture.open.mockResolvedValueOnce(connection().value)
  workspace.attach(new BrowserWindow())
  await vi.advanceTimersByTimeAsync(0)
  const cloud = view(1)
  const disposing = workspace.dispose()
  expect(workspace.dispose()).toBe(disposing)
  await vi.advanceTimersByTimeAsync(1_000)
  await disposing
  expect(cloud.webContents.close).toHaveBeenCalledTimes(1)
  expect(fixture.write.mock.calls.some(([path]) => path.endsWith('.navigation'))).toBe(false)
})

it('reloads the hidden Cloud view once when its startup selection was not retained', async () => {
  fixture.navigation = JSON.stringify({ target: 'cloud-fixture', navigation: { panel: 'bots', bot: 'bot-orbit' } })
  fixture.captureNavigation.mockResolvedValueOnce(true)
  fixture.open.mockResolvedValueOnce(connection().value)
  workspace.attach(new BrowserWindow())
  await vi.advanceTimersByTimeAsync(0)

  expect(fixture.captureNavigation).toHaveBeenCalledTimes(1)
  expect(fixture.captureNavigation.mock.calls[0]?.[1][0]?.code).toContain('bot-orbit')
  expect(view(1).webContents.loadURL.mock.calls).toEqual([[ORIGIN + '/'], [ORIGIN + '/']])
  expect(workspace.isCloudOnline()).toBe(true)
})

it.each([null, '{}', '{"sessionId":"session-newer"}'])('only reconciles absent Code storage (%s)', async (stored) => {
  const session = { sessionId: 'session-saved' }
  fixture.navigation = JSON.stringify({ target: 'cloud-fixture', navigation: { panel: null, bot: null, session } })
  let current = stored
  fixture.captureNavigation.mockImplementationOnce(async (_world, [script]) => {
    if (script === undefined) throw new Error('Missing navigation restore script')
    const changed: unknown = runInNewContext(script.code, {
      sessionStorage: { getItem: (key: string) => key === CLOUD_NAVIGATION_RESTORED_KEY ? '1' : null },
      localStorage: {
        getItem: (key: string) => key === CLOUD_CODE_SELECTION_KEY ? current : null,
        setItem: (key: string, value: string) => { if (key === CLOUD_CODE_SELECTION_KEY) current = value },
      },
    })
    return changed
  })
  fixture.open.mockResolvedValueOnce(connection().value)
  workspace.attach(new BrowserWindow())
  await vi.advanceTimersByTimeAsync(0)

  expect(current).toBe(stored ?? JSON.stringify(session))
  expect(view(1).webContents.loadURL).toHaveBeenCalledTimes(stored === null ? 2 : 1)
})

it('waits for navigation persistence before installer handoff while keeping Cloud open', async () => {
  fixture.open.mockResolvedValueOnce(connection().value)
  workspace.attach(new BrowserWindow())
  await vi.advanceTimersByTimeAsync(0)
  const disk = Promise.withResolvers<undefined>()
  fixture.write.mockReturnValueOnce(disk.promise)
  fixture.captureNavigation.mockResolvedValueOnce({ panel: 'bots', bot: 'bot-orbit' })
  const saved = vi.fn()
  const checkpoint = workspace.saveNavigation().then(saved)
  await vi.advanceTimersByTimeAsync(0)
  expect(fixture.write.mock.lastCall?.[0]).toBe('cloud-preference.json.navigation')
  expect(saved).not.toHaveBeenCalled()

  disk.resolve(undefined)
  await checkpoint
  expect(saved).toHaveBeenCalledOnce()
  expect(view(1).webContents.close).not.toHaveBeenCalled()
  expect(workspace.isCloudOnline()).toBe(true)
})

afterEach(async () => {
  await workspace.dispose()
  fixture.views.length = 0
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('keeps the loaded Cloud chat across a failed reconnect and reauthenticates at the same origin', async () => {
  const first = connection()
  const restored = connection()
  fixture.open.mockResolvedValueOnce(first.value).mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(restored.value)
  const owner = new BrowserWindow()
  workspace.attach(owner)
  await vi.advanceTimersByTimeAsync(0)
  const chat = view(1)
  expect(view(0).setVisible).toHaveBeenLastCalledWith(false)
  expect(chat.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 900, height: 700 })
  chat.webContents.emit('did-finish-load')
  expect(chat.webContents.send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowFullscreen, false)
  vi.spyOn(owner, 'isFullScreen').mockReturnValue(true)
  owner.emit('enter-full-screen')
  expect(chat.webContents.send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowFullscreen, true)

  first.ended.resolve(undefined)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(fixture.open).toHaveBeenCalledTimes(2)
  expect(chat.webContents.close).not.toHaveBeenCalled()
  expect(chat.setVisible).toHaveBeenLastCalledWith(true)
  expect(view(0).setVisible).toHaveBeenLastCalledWith(false)
  expect(workspace.showVault()).toBe(false)
  expect(fixture.vault.open).not.toHaveBeenCalled()

  const signedIn = Promise.withResolvers<undefined>()
  fixture.installCookie.mockReturnValueOnce(signedIn.promise)
  await vi.advanceTimersByTimeAsync(10_000)
  const shouldCancel = vi.fn()
  const request = { url: ORIGIN.replace('http:', 'ws:') + '/rpc' }
  fixture.interceptRequest.mock.lastCall?.[0](request, shouldCancel)
  signedIn.resolve(undefined)
  await vi.advanceTimersByTimeAsync(0)
  fixture.interceptRequest.mock.lastCall?.[0](request, shouldCancel)
  expect(shouldCancel.mock.calls).toEqual([[{ cancel: true }], [{ cancel: false }]])
  expect(fixture.open).toHaveBeenCalledTimes(3)
  expect(fixture.forward).toHaveBeenCalledOnce()
  expect(fixture.views).toHaveLength(2)
  expect(chat.webContents.loadURL).toHaveBeenCalledExactlyOnceWith(ORIGIN + '/')
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(view(0).setVisible).toHaveBeenLastCalledWith(false)
  expect(workspace.showVault()).toBe(true)
  expect(fixture.vault.open).toHaveBeenCalledOnce()
})

it('restores the selected Code session when an ended forward must be reopened', async () => {
  const previousForward = forward()
  const nextOrigin = 'http://127.0.0.1:43234'
  const nextForward = forward(nextOrigin)
  const first = connection()
  fixture.forward.mockResolvedValueOnce(previousForward).mockResolvedValueOnce(nextForward)
  fixture.open.mockResolvedValueOnce(first.value).mockResolvedValueOnce(connection(nextOrigin).value)
  fixture.write.mockImplementation(async (path, contents) => {
    if (path.endsWith('.navigation')) fixture.navigation = contents
  })
  const navigation = { panel: null, bot: null, session: { sessionId: 'session-coding' } }
  workspace.attach(new BrowserWindow())
  await vi.advanceTimersByTimeAsync(0)
  const capture = Promise.withResolvers<typeof navigation>()
  fixture.captureNavigation.mockReturnValueOnce(capture.promise)

  previousForward.close()
  await vi.advanceTimersByTimeAsync(0)
  workspace.showCloudWorkspace()
  const attemptsBeforeCapture = fixture.open.mock.calls.length
  capture.resolve(navigation)
  await vi.advanceTimersByTimeAsync(5_000)

  expect(attemptsBeforeCapture).toBe(1)
  expect(first.value.close).toHaveBeenCalledOnce()
  expect(view(1).webContents.close).toHaveBeenCalledOnce()
  expect(view(2).options.webPreferences.additionalArguments).toEqual([
    '--yh-cloud-navigation=' + encodeURIComponent(JSON.stringify({ origin: nextOrigin, navigation })),
  ])
  expect(view(2).webContents.loadURL).toHaveBeenCalledExactlyOnceWith(nextOrigin + '/')
  expect(workspace.isCloudSelected()).toBe(true)
  expect(workspace.isCloudOnline()).toBe(true)
})

it.each([true, false])('retains background Cloud reconnect regardless of auto-deploy opt-in (%s)', async (autoDeploy) => {
  fixture.preference = JSON.stringify({ target: 'cloud-fixture', autoDeploy })
  const activeForward = forward()
  const nextOrigin = 'http://127.0.0.1:43234'
  fixture.forward.mockResolvedValueOnce(activeForward).mockResolvedValueOnce(forward(nextOrigin))
  fixture.open.mockResolvedValueOnce(connection().value).mockResolvedValueOnce(connection(nextOrigin).value)
  workspace.attach(new BrowserWindow())
  await vi.advanceTimersByTimeAsync(0)
  workspace.showMacWorkspace()

  activeForward.close()
  await vi.advanceTimersByTimeAsync(5_000)

  expect(workspace.isAutoDeployEnabled()).toBe(autoDeploy)
  expect(fixture.open).toHaveBeenCalledTimes(2)
  expect(workspace.isCloudSelected()).toBe(false)
  expect(view(1).webContents.loadURL).toHaveBeenCalledExactlyOnceWith(nextOrigin + '/')
  expect(view(1).setVisible).toHaveBeenLastCalledWith(false)
})

it('replaces a dead renderer while keeping Cloud selected and retaining the forward', async () => {
  fixture.open.mockResolvedValueOnce(connection().value).mockResolvedValueOnce(connection().value)
  workspace.attach(new BrowserWindow())
  await vi.advanceTimersByTimeAsync(0)
  const firstView = view(1)
  firstView.webContents.emit('render-process-gone')
  await vi.advanceTimersByTimeAsync(5_000)

  expect(firstView.webContents.close).toHaveBeenCalledOnce()
  expect(fixture.forward).toHaveBeenCalledOnce()
  expect(view(2).webContents.loadURL).toHaveBeenCalledExactlyOnceWith(ORIGIN + '/')
  expect(workspace.isCloudSelected()).toBe(true)
  expect(workspace.isCloudOnline()).toBe(true)
})

it('connects and retries a saved server in the background when the old preference selected the Mac', async () => {
  fixture.preference = JSON.stringify({ target: 'cloud-fixture', selected: false })
  const online = connection()
  fixture.open.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(online.value)
  workspace.attach(new BrowserWindow())
  await vi.advanceTimersByTimeAsync(0)
  expect(fixture.open).toHaveBeenCalledTimes(1)
  expect(fixture.views).toHaveLength(0)
  expect(workspace.isCloudSelected()).toBe(false)

  await vi.advanceTimersByTimeAsync(5_000)
  expect(fixture.open).toHaveBeenCalledTimes(2)
  expect(fixture.views).toHaveLength(1)
  expect(view(0).webContents.loadURL).toHaveBeenCalledExactlyOnceWith(ORIGIN + '/')
  expect(view(0).setVisible).toHaveBeenLastCalledWith(false)
  expect(workspace.isCloudSelected()).toBe(false)
})

it('opens This Mac from reconnecting Cloud controls while retaining the background retry', async () => {
  fixture.preference = JSON.stringify({ target: 'cloud-fixture', selected: false })
  const online = connection()
  const reconnect = Promise.withResolvers<ReturnType<typeof connection>['value']>()
  fixture.open.mockRejectedValueOnce(new Error('Offline')).mockReturnValueOnce(reconnect.promise)
  const owner = new BrowserWindow()
  workspace.attach(owner)
  await vi.advanceTimersByTimeAsync(0)

  workspace.showCloudWorkspace()
  await vi.advanceTimersByTimeAsync(0)
  expect(fixture.views).toHaveLength(1)
  expect(view(0).setVisible).toHaveBeenLastCalledWith(true)
  choose('mac')
  expect(workspace.isCloudSelected()).toBe(false)
  expect(view(0).setVisible).toHaveBeenLastCalledWith(false)
  expect(owner.webContents.focus).toHaveBeenCalled()

  reconnect.resolve(online.value)
  await vi.advanceTimersByTimeAsync(0)
  expect(fixture.open).toHaveBeenCalledTimes(2)
  expect(fixture.views).toHaveLength(2)
  expect(view(1).webContents.loadURL).toHaveBeenCalledExactlyOnceWith(ORIGIN + '/')
  expect(view(1).setVisible).toHaveBeenLastCalledWith(false)
  expect(workspace.isCloudSelected()).toBe(false)
})

it('keeps the existing chat while editing server settings and cancels retries for a replaced server', async () => {
  const first = connection()
  const initialForward = forward()
  const newOrigin = 'http://127.0.0.1:43191'
  fixture.forward.mockResolvedValueOnce(initialForward).mockResolvedValueOnce(forward(newOrigin))
  const next = connection(newOrigin)
  fixture.open.mockResolvedValueOnce(first.value).mockResolvedValueOnce(next.value)
  workspace.attach(new BrowserWindow())
  await vi.advanceTimersByTimeAsync(0)
  const chat = view(1)
  workspace.showSettings()
  expect(view(0).setVisible).toHaveBeenLastCalledWith(true)
  expect(chat.setVisible).toHaveBeenLastCalledWith(false)
  expect(initialForward.close).not.toHaveBeenCalled()
  choose('cancel')
  expect(chat.setVisible).toHaveBeenLastCalledWith(true)
  expect(chat.webContents.close).not.toHaveBeenCalled()
  first.ended.resolve(undefined)
  await vi.advanceTimersByTimeAsync(0)

  workspace.showSettings()
  choose('connect?target=another-cloud')
  expect(initialForward.close).toHaveBeenCalledOnce()
  expect(chat.webContents.close).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(fixture.open.mock.calls.map(([target]) => target)).toEqual(['cloud-fixture', 'another-cloud'])
  expect(view(2).webContents.loadURL).toHaveBeenCalledExactlyOnceWith(newOrigin + '/')
  expect(fixture.write).toHaveBeenCalledWith('cloud-preference.json', '{"target":"another-cloud","autoDeploy":false,"selected":true}\n', {
    mode: 0o600, dirMode: 0o700,
  })
})

const candidate = { state: 'ready', release: 'release-fixture', sha256: 'a'.repeat(64) }

it('switches between Mac and Cloud without dropping the saved Cloud connection', async () => {
  const first = connection()
  fixture.open.mockResolvedValueOnce(first.value)
  const owner = new BrowserWindow()
  workspace.attach(owner)
  await vi.advanceTimersByTimeAsync(0)

  workspace.showMacWorkspace()
  expect(workspace.isCloudSelected()).toBe(false)
  expect(owner.webContents.focus).toHaveBeenCalled()
  expect(view(1).setVisible).toHaveBeenLastCalledWith(false)
  workspace.showCloudWorkspace()
  expect(workspace.isCloudOnline()).toBe(true)
  expect(view(1).setVisible).toHaveBeenLastCalledWith(true)
  expect(first.value.close).not.toHaveBeenCalled()
  expect(fixture.open).toHaveBeenCalledOnce()
})

async function prepareDeploy(): Promise<ReturnType<typeof connection>> {
  const first = connection()
  fixture.open.mockResolvedValueOnce(first.value)
  workspace.attach(new BrowserWindow())
  await vi.advanceTimersByTimeAsync(0)
  fixture.cloudFetch.mockImplementation(async () => Response.json({ result: { ok: true, value: { items: [{ running: false }] } } }))
  fixture.inspectRelease.mockResolvedValue(candidate)
  return first
}

it('requests native approval for the exact Cloud release and does not deploy on cancel', async () => {
  await prepareDeploy()
  fixture.showMessageBox.mockResolvedValue({ response: 0 })
  await workspace.deployCloudUpdate()
  expect(fixture.showMessageBox).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    detail: expect.stringContaining(candidate.sha256), defaultId: 0, cancelId: 0,
  }))
  expect(fixture.activateRelease).not.toHaveBeenCalled()
})

it('activates the approved candidate and reconnects without closing the existing Cloud view', async () => {
  const first = await prepareDeploy()
  const chat = view(1)
  fixture.showMessageBox.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 0 })
  fixture.activateRelease.mockResolvedValue({ ...candidate, state: 'active' })
  await workspace.deployCloudUpdate()
  expect(fixture.activateRelease).toHaveBeenCalledExactlyOnceWith('cloud-fixture', candidate.release, candidate.sha256)
  expect(first.value.close).toHaveBeenCalledOnce()
  expect(chat.webContents.close).not.toHaveBeenCalled()
})

it('reconnects immediately to the active release and reloads the existing Cloud view', async () => {
  const first = await prepareDeploy()
  fixture.open.mockResolvedValueOnce(connection().value)
  fixture.showMessageBox.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 0 })
  fixture.activateRelease.mockResolvedValue({ ...candidate, state: 'active' })
  const chat = view(1)
  await workspace.deployCloudUpdate()
  await vi.advanceTimersByTimeAsync(0)
  expect(fixture.open).toHaveBeenCalledTimes(2)
  expect(first.value.close).toHaveBeenCalledOnce()
  expect(chat.webContents.close).not.toHaveBeenCalled()
  expect(chat.webContents.loadURL).toHaveBeenCalledTimes(2)
  expect(chat.webContents.loadURL).toHaveBeenLastCalledWith(ORIGIN + '/')
})

it('backs off normally when the immediate release reconnect fails', async () => {
  await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  fixture.inspectAutoRelease.mockResolvedValue(candidate)
  fixture.activateAutoRelease.mockResolvedValue({ ...candidate, state: 'active' })
  fixture.open.mockRejectedValueOnce(new Error('Cloud is still starting')).mockResolvedValueOnce(connection().value)
  const chat = view(1)
  await workspace.checkAutoDeploy()
  await vi.advanceTimersByTimeAsync(0)
  expect(fixture.open).toHaveBeenCalledTimes(2)
  expect(chat.webContents.close).not.toHaveBeenCalled()
  expect(chat.webContents.loadURL).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(4_999)
  expect(fixture.open).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(fixture.open).toHaveBeenCalledTimes(3)
  expect(chat.webContents.loadURL).toHaveBeenCalledTimes(2)
})

it('rechecks for active turns after the owner approves', async () => {
  await prepareDeploy()
  fixture.showMessageBox.mockResolvedValue({ response: 1 })
  fixture.cloudFetch.mockImplementationOnce(async () => Response.json({ result: { ok: true, value: { items: [] } } }))
  fixture.cloudFetch.mockImplementationOnce(async () => Response.json({ result: { ok: true, value: { items: [{ running: true }] } } }))
  await workspace.deployCloudUpdate()
  expect(fixture.activateRelease).not.toHaveBeenCalled()
  expect(fixture.showMessageBox).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ message: en.cloudDeployBusy }))
})

it('starts automatic deployment only after the opt-in write succeeds', async () => {
  await prepareDeploy()
  fixture.write.mockRejectedValueOnce(new Error('disk full'))
  expect(await workspace.setAutoDeploy(true)).toBe(false)
  fixture.inspectAutoRelease.mockResolvedValue(candidate)
  await workspace.checkAutoDeploy()
  expect(fixture.inspectAutoRelease).not.toHaveBeenCalled()
  expect(fixture.activateAutoRelease).not.toHaveBeenCalled()
})

it('defers automatic deployment while Cloud sessions are active', async () => {
  await prepareDeploy()
  fixture.cloudFetch.mockImplementation(async () => Response.json({ result: { ok: true, value: { items: [{ running: true }] } } }))
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  fixture.inspectAutoRelease.mockResolvedValue(candidate)
  await workspace.checkAutoDeploy()
  expect(fixture.inspectAutoRelease).not.toHaveBeenCalled()
  expect(fixture.activateAutoRelease).not.toHaveBeenCalled()
  expect(fixture.showMessageBox).not.toHaveBeenCalled()
})

it('defers automatic activation when the Cloud renderer reports an unsaved draft', async () => {
  await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  fixture.inspectAutoRelease.mockResolvedValue(candidate)
  fixture.captureDraft.mockResolvedValue(true)
  await workspace.checkAutoDeploy()

  const draftProbe = fixture.captureDraft.mock.calls[0]?.[1][0]?.code
  expect(draftProbe).toContain('[data-yh-unsaved-draft]')
  expect(draftProbe).not.toContain('textContent')
  expect(fixture.activateAutoRelease).not.toHaveBeenCalled()
  expect(fixture.showMessageBox).not.toHaveBeenCalled()
})

it('defers automatic activation when the Cloud renderer cannot report draft state', async () => {
  await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  fixture.inspectAutoRelease.mockResolvedValue(candidate)
  fixture.captureDraft.mockResolvedValue(undefined)
  await workspace.checkAutoDeploy()

  expect(fixture.activateAutoRelease).not.toHaveBeenCalled()
  expect(fixture.showMessageBox).not.toHaveBeenCalled()
})

it('surfaces a GitHub quota wait without opening a dialog or activating', async () => {
  await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  const retryAt = 1_800_000_123
  fixture.inspectAutoRelease.mockResolvedValue({ state: 'empty' })
  fixture.inspectStage.mockResolvedValue({ state: 'waiting', reason: 'github-rate-limit', retryAt })
  await workspace.checkAutoDeploy()
  expect(fixture.inspectAutoRelease).toHaveBeenCalledWith('cloud-fixture')
  expect(fixture.inspectStage).toHaveBeenCalledWith('cloud-fixture')
  expect(fixture.activateAutoRelease).not.toHaveBeenCalled()
  expect(fixture.showMessageBox).not.toHaveBeenCalled()
  expect(autoStatuses.at(-1)).toEqual({ state: 'waiting', retryAt })
})

it('reports a Cloud staging rejection and clears it when the watcher returns to idle', async () => {
  await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  fixture.inspectAutoRelease.mockResolvedValue({ state: 'empty' })
  fixture.inspectStage.mockResolvedValue({ state: 'rejected', reason: 'deployment-owned-package' })
  await workspace.checkAutoDeploy()
  expect(autoStatuses.at(-1)).toEqual({ state: 'rejected' })
  const count = autoStatuses.length
  await workspace.checkAutoDeploy()
  expect(autoStatuses).toHaveLength(count)
  fixture.inspectStage.mockResolvedValue({ state: 'empty' })
  await workspace.checkAutoDeploy()
  expect(autoStatuses.at(-1)).toEqual({ state: 'idle' })
  expect(fixture.activateAutoRelease).not.toHaveBeenCalled()
  expect(fixture.showMessageBox).not.toHaveBeenCalled()
})

it('keeps automatic deployment safe with a helper without stage inspection', async () => {
  await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  fixture.inspectAutoRelease.mockResolvedValue({ state: 'empty' })
  fixture.inspectStage.mockRejectedValueOnce(new Error('unknown action'))
  await workspace.checkAutoDeploy()
  expect(fixture.activateAutoRelease).not.toHaveBeenCalled()
  expect(workspace.getAutoDeployStatus()).toEqual({ state: 'idle' })
})

it('activates the exact trusted automatic candidate without a dialog', async () => {
  const first = await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  fixture.inspectAutoRelease.mockResolvedValue(candidate)
  fixture.activateAutoRelease.mockResolvedValue({ ...candidate, state: 'active' })
  await workspace.checkAutoDeploy()
  expect(fixture.inspectAutoRelease).toHaveBeenCalledWith('cloud-fixture')
  expect(fixture.inspectStage).not.toHaveBeenCalled()
  expect(fixture.activateAutoRelease).toHaveBeenCalledWith('cloud-fixture', candidate.release, candidate.sha256)
  expect(first.value.close).toHaveBeenCalledOnce()
  expect(fixture.showMessageBox).not.toHaveBeenCalled()
  expect(workspace.getAutoDeployStatus()).toEqual({ state: 'idle' })
})

it('checks and refreshes the hidden Cloud view while Mac is selected', async () => {
  const first = await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  fixture.open.mockResolvedValueOnce(connection().value)
  workspace.showMacWorkspace()
  fixture.inspectAutoRelease.mockResolvedValue(candidate)
  fixture.activateAutoRelease.mockResolvedValue({ ...candidate, state: 'active' })
  await workspace.checkAutoDeploy()
  expect(fixture.activateAutoRelease).toHaveBeenCalledExactlyOnceWith('cloud-fixture', candidate.release, candidate.sha256)
  expect(fixture.showMessageBox).not.toHaveBeenCalled()
  expect(first.value.close).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(fixture.open).toHaveBeenCalledTimes(2)
  expect(view(1).webContents.loadURL).toHaveBeenCalledTimes(2)
  expect(view(1).webContents.loadURL).toHaveBeenLastCalledWith(ORIGIN + '/')
  expect(workspace.isCloudSelected()).toBe(false)
})

it('refreshes a successful automatic activation even when opt-out arrives during activation', async () => {
  const first = await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  const activating = Promise.withResolvers<typeof candidate>()
  fixture.inspectAutoRelease.mockResolvedValue(candidate)
  fixture.activateAutoRelease.mockReturnValueOnce(activating.promise)
  fixture.open.mockResolvedValueOnce(connection().value)
  const check = workspace.checkAutoDeploy()
  await vi.advanceTimersByTimeAsync(0)
  expect(await workspace.setAutoDeploy(false)).toBe(false)
  activating.resolve({ ...candidate, state: 'active' })
  await check
  expect(first.value.close).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(view(1).webContents.loadURL).toHaveBeenCalledTimes(2)
})

it('defers the automatic refresh when a draft appears during activation and finishes after opt-out', async () => {
  const first = await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  const activating = Promise.withResolvers<typeof candidate>()
  fixture.inspectAutoRelease.mockResolvedValue(candidate)
  fixture.activateAutoRelease.mockReturnValueOnce(activating.promise)
  fixture.open.mockResolvedValueOnce(connection().value)
  const check = workspace.checkAutoDeploy()
  await vi.advanceTimersByTimeAsync(0)
  expect(fixture.activateAutoRelease).toHaveBeenCalledOnce()
  expect(await workspace.setAutoDeploy(false)).toBe(false)
  fixture.captureDraft.mockResolvedValue(true)
  activating.resolve({ ...candidate, state: 'active' })
  await check
  await vi.advanceTimersByTimeAsync(0)

  expect(first.value.close).toHaveBeenCalledOnce()
  expect(view(1).webContents.loadURL).toHaveBeenCalledTimes(1)

  fixture.captureDraft.mockResolvedValue(false)
  fixture.open.mockResolvedValueOnce(connection().value)
  await workspace.checkAutoDeploy()
  await vi.advanceTimersByTimeAsync(0)

  expect(view(1).webContents.loadURL).toHaveBeenCalledTimes(2)
  expect(view(1).webContents.loadURL).toHaveBeenLastCalledWith(ORIGIN + '/')
})

it('refreshes the current connection when it changes during automatic activation', async () => {
  const first = await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  const activating = Promise.withResolvers<typeof candidate>()
  fixture.inspectAutoRelease.mockResolvedValue(candidate)
  fixture.activateAutoRelease.mockReturnValueOnce(activating.promise)
  const reconnected = connection()
  const refreshed = connection()
  fixture.open.mockResolvedValueOnce(reconnected.value).mockResolvedValueOnce(refreshed.value)
  const check = workspace.checkAutoDeploy()
  await vi.advanceTimersByTimeAsync(0)
  first.ended.resolve(undefined)
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(fixture.open).toHaveBeenCalledTimes(2)
  activating.resolve({ ...candidate, state: 'active' })
  await check
  await vi.advanceTimersByTimeAsync(5_000)
  expect(fixture.open).toHaveBeenCalledTimes(3)
  expect(view(1).webContents.loadURL).toHaveBeenCalledTimes(2)
})

it('does not activate when the automatically inspected digest becomes stale', async () => {
  await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  fixture.inspectAutoRelease.mockResolvedValueOnce(candidate)
    .mockResolvedValueOnce({ ...candidate, sha256: 'b'.repeat(64) })
  await workspace.checkAutoDeploy()
  expect(fixture.activateAutoRelease).not.toHaveBeenCalled()
  expect(fixture.showMessageBox).not.toHaveBeenCalled()
})

it('treats an unsupported old helper or failed automatic activation as a safe no-op', async () => {
  await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  fixture.inspectAutoRelease.mockRejectedValueOnce(new Error('unknown action'))
  await workspace.checkAutoDeploy()
  expect(fixture.activateAutoRelease).not.toHaveBeenCalled()
  fixture.inspectAutoRelease.mockResolvedValue(candidate)
  fixture.activateAutoRelease.mockRejectedValueOnce(new Error('rollback'))
  await workspace.checkAutoDeploy()
  expect(fixture.showMessageBox).not.toHaveBeenCalled()
  expect(workspace.isAutoDeployEnabled()).toBe(true)
})

it('disabling during an in-flight automatic inspection persists and blocks activation', async () => {
  await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  const inspected = Promise.withResolvers<typeof candidate>()
  fixture.inspectAutoRelease.mockReturnValueOnce(inspected.promise)
  const check = workspace.checkAutoDeploy()
  await vi.advanceTimersByTimeAsync(0)
  expect(fixture.inspectAutoRelease).toHaveBeenCalledOnce()
  expect(await workspace.setAutoDeploy(false)).toBe(false)
  inspected.resolve(candidate)
  await check
  expect(fixture.activateAutoRelease).not.toHaveBeenCalled()
  expect(fixture.write).toHaveBeenLastCalledWith('cloud-preference.json', '{"target":"cloud-fixture","autoDeploy":false,"selected":true}\n', {
    mode: 0o600, dirMode: 0o700,
  })
})

it('does not start an automatic attempt while a manual deploy dialog is active', async () => {
  await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  const approval = Promise.withResolvers<{ response: number }>()
  fixture.showMessageBox.mockReturnValueOnce(approval.promise)
  const manual = workspace.deployCloudUpdate()
  await vi.advanceTimersByTimeAsync(0)
  fixture.inspectAutoRelease.mockResolvedValue(candidate)
  await workspace.checkAutoDeploy()
  expect(fixture.inspectAutoRelease).not.toHaveBeenCalled()
  approval.resolve({ response: 0 })
  await manual
})

it('persists disable even while Cloud is disconnected', async () => {
  await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  workspace.showMacWorkspace()
  expect(await workspace.setAutoDeploy(false)).toBe(false)
  expect(fixture.write).toHaveBeenLastCalledWith('cloud-preference.json', '{"target":"cloud-fixture","autoDeploy":false,"selected":false}\n', {
    mode: 0o600, dirMode: 0o700,
  })
})

it('keeps the saved server when opting out during a connection to a different server', async () => {
  await prepareDeploy()
  expect(await workspace.setAutoDeploy(true)).toBe(true)
  fixture.open.mockRejectedValueOnce(new Error('Offline'))
  workspace.showSettings()
  choose('connect?target=another-cloud')
  await vi.advanceTimersByTimeAsync(0)
  expect(fixture.open.mock.lastCall?.[0]).toBe('another-cloud')
  expect(await workspace.setAutoDeploy(false)).toBe(false)
  expect(fixture.write).toHaveBeenLastCalledWith('cloud-preference.json', '{"target":"cloud-fixture","autoDeploy":false,"selected":true}\n', {
    mode: 0o600, dirMode: 0o700,
  })
})

it('a newer opt-out wins over a delayed enable write', async () => {
  await prepareDeploy()
  const writeGate = Promise.withResolvers<undefined>()
  fixture.write.mockReturnValueOnce(writeGate.promise)
  const enabling = workspace.setAutoDeploy(true)
  await vi.advanceTimersByTimeAsync(0)
  const disabling = workspace.setAutoDeploy(false)
  writeGate.resolve(undefined)
  await expect(enabling).resolves.toBe(false)
  await expect(disabling).resolves.toBe(false)
  expect(workspace.isAutoDeployEnabled()).toBe(false)
  fixture.inspectAutoRelease.mockResolvedValue(candidate)
  await workspace.checkAutoDeploy()
  expect(fixture.inspectAutoRelease).not.toHaveBeenCalled()
  expect(fixture.write).toHaveBeenLastCalledWith('cloud-preference.json', '{"target":"cloud-fixture","autoDeploy":false,"selected":true}\n', {
    mode: 0o600, dirMode: 0o700,
  })
})
