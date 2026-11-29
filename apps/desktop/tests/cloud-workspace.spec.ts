/** Exercise the native Cloud workspace across failed SSH attempts. */
import { EventEmitter } from 'node:events'
import { BrowserWindow } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DesktopCloudWorkspace } from '../src/cloud-workspace.ts'
import type { DesktopCloudVault } from '../src/cloud-vault-window.ts'
import { DESKTOP_IPC } from '../src/ipc.ts'
import { en } from '../src/locale.ts'

type RequestHandler = (request: { url: string }, reply: (result: { cancel: boolean }) => void) => void

const fixture = vi.hoisted(() => ({
  preference: '',
  views: [] as Array<{ options: { webPreferences: { session?: object } } }>,
  open: vi.fn(),
  forward: vi.fn(),
  write: vi.fn(async () => {}),
  installCookie: vi.fn(async () => {}),
  interceptRequest: vi.fn<(listener: RequestHandler) => void>(),
  cloudFetch: vi.fn(),
  showMessageBox: vi.fn(),
  inspectRelease: vi.fn(),
  activateRelease: vi.fn(),
  vault: { close: vi.fn<DesktopCloudVault['close']>(), open: vi.fn<DesktopCloudVault['open']>() },
}))

vi.mock('node:fs', () => ({ readFileSync: () => fixture.preference }))
vi.mock('@yharness/atomic-write', () => ({ writeFileAtomic: fixture.write }))
vi.mock('../src/cloud-connection.ts', () => ({
  isCloudTarget: (target: string) => /^[a-z0-9-]+$/u.test(target),
  openCloudConnection: fixture.open,
  openCloudForward: fixture.forward,
}))
vi.mock('../src/cloud-release.ts', () => ({ inspectCloudRelease: fixture.inspectRelease, activateCloudRelease: fixture.activateRelease }))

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
    readonly webContents = Object.assign(new EventEmitter(), {
      isDestroyed: vi.fn(() => false),
      close: vi.fn(),
      focus: vi.fn(),
      send: vi.fn(),
      getUserAgent: vi.fn(() => 'Cloud workspace fixture'),
      setUserAgent: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      session: { webRequest: { onBeforeRequest: vi.fn() } },
      loadURL: vi.fn(async (url: string) => {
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

function view(index: number): FakeView {
  return fixture.views[index] as (typeof fixture.views)[number] & FakeView
}
function visibleControls(): string {
  const url = view(0).webContents.loadURL.mock.lastCall?.[0]
  return decodeURIComponent(url?.slice(url.indexOf(',') + 1) ?? '')
}

function choose(action: string): void {
  view(0).webContents.emit('will-navigate', { preventDefault: vi.fn() }, 'https://workspace.invalid/' + action)
}

let workspace: DesktopCloudWorkspace

beforeEach(() => {
  vi.useFakeTimers()
  fixture.preference = JSON.stringify({ target: 'cloud-fixture', selected: true })
  fixture.forward.mockImplementation(async () => forward())
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {
    status: 303, headers: { location: '/', 'set-cookie': 'dsh-auth-' + TOKEN + '=v1.payload.signature; HttpOnly' },
  })))
  workspace = new DesktopCloudWorkspace('cloud-preference.json', () => en, vi.fn(), fixture.vault)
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

it('opens and retries a saved server even when the old preference selected the Mac', async () => {
  fixture.preference = JSON.stringify({ target: 'cloud-fixture', selected: false })
  const online = connection()
  fixture.open.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(online.value)
  workspace.attach(new BrowserWindow())
  await vi.advanceTimersByTimeAsync(0)
  expect(fixture.open).toHaveBeenCalledTimes(1)
  expect(visibleControls()).toContain('Reconnecting to Cloud')
  expect(workspace.isCloudSelected()).toBe(true)

  await vi.advanceTimersByTimeAsync(5_000)
  expect(fixture.open).toHaveBeenCalledTimes(2)
  expect(view(0).setVisible).toHaveBeenLastCalledWith(false)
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
  expect(fixture.write).toHaveBeenCalledWith('cloud-preference.json', '{"target":"another-cloud"}\n', {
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

it('rechecks for active turns after the owner approves', async () => {
  await prepareDeploy()
  fixture.showMessageBox.mockResolvedValue({ response: 1 })
  fixture.cloudFetch.mockImplementationOnce(async () => Response.json({ result: { ok: true, value: { items: [] } } }))
  fixture.cloudFetch.mockImplementationOnce(async () => Response.json({ result: { ok: true, value: { items: [{ running: true }] } } }))
  await workspace.deployCloudUpdate()
  expect(fixture.activateRelease).not.toHaveBeenCalled()
  expect(fixture.showMessageBox).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ message: en.cloudDeployBusy }))
})
