/** Native desktop view of the private VPS workspace. */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { writeFileAtomic } from '@yharness/atomic-write'
import { WebContentsView, dialog, session, type BrowserWindow, type Session } from 'electron'
import { isCloudTarget, openCloudConnection, openCloudForward, type CloudConnection, type CloudForward } from './cloud-connection.ts'
import {
  CLOUD_BOT_STORAGE_KEY, CLOUD_CODE_SELECTION_KEY, CLOUD_NAVIGATION_ARGUMENT, CLOUD_NAVIGATION_RESTORED_KEY, CLOUD_PANEL_STORAGE_KEY,
  readCloudNavigationState, type CloudNavigationState,
} from './cloud-navigation.ts'
import {
  CLOUD_DESKTOP_USER_AGENT,
  cloudAction,
  cloudDocument,
  cloudRequestAllowed,
  cloudSignInCookie,
  cloudWebsiteLoginUseRequestId,
  cloudVaultRequestId,
  type CloudWorkspaceStatus,
} from './cloud-workspace-document.ts'
import type { DesktopCloudVault } from './cloud-vault-window.ts'
import { DESKTOP_IPC } from './ipc.ts'
import { formatDesktopMessage, type DesktopMessages } from './locale.ts'
import {
  activateAutoCloudRelease, activateCloudRelease, inspectAutoCloudRelease, inspectCloudRelease, inspectCloudReleaseStage,
} from './cloud-release.ts'
import type { MacFilesHost } from './mac-files.ts'
import type { MacCloudComputerRelay } from './mac-cloud-computer-relay.ts'
import { CODING_WORKER_NATIVE_PATH, type CodingWorkerAddress } from '@yharness/bots/coding-worker-wire'
import { codingWorkerEndpoint, workerLinkAddress, type CodingWorkerEndpoint } from './coding-workers.ts'

const RETRY_MS = 5_000
const MAX_RETRY_MS = 30_000
const LOAD_TIMEOUT_MS = 20_000
const AUTO_CHECK_MS = 60_000
const NAVIGATION_CAPTURE_MS = 750
const NAVIGATION_CAPTURE_WORLD = 1001
const DRAFT_CAPTURE_MS = 750
const DRAFT_CAPTURE_WORLD = 1002
const DRAFT_CAPTURE = 'document.querySelector("[data-yh-unsaved-draft]") !== null'
const NAVIGATION_CAPTURE = `(() => {
  let session;
  try {
    const stored = localStorage.getItem(${JSON.stringify(CLOUD_CODE_SELECTION_KEY)});
    if (stored !== null && stored.length <= 2048) session = JSON.parse(stored);
  } catch (error) {
    // An unavailable coding selection leaves the panel and bot available.
  }
  return {
    panel: sessionStorage.getItem(${JSON.stringify(CLOUD_PANEL_STORAGE_KEY)}),
    bot: sessionStorage.getItem(${JSON.stringify(CLOUD_BOT_STORAGE_KEY)}),
    session,
  };
})()`

/** Native status for the verified automatic Cloud release watcher. */
export type CloudAutoDeployStatus =
  | { readonly state: 'idle' }
  | { readonly state: 'waiting'; readonly retryAt: number }
  | { readonly state: 'rejected' }

/** Saved native Cloud preference; automatic deployment is bound to the target it was enabled for. */
interface CloudPreference {
  readonly target?: string
  readonly autoDeploy: boolean
  readonly selected?: boolean
}

function readPreference(file: string): CloudPreference {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof value === 'object' && value !== null && 'target' in value
      && typeof value.target === 'string' && isCloudTarget(value.target)) {
      const selected = 'selected' in value && typeof value.selected === 'boolean' ? value.selected : undefined
      return selected === undefined
        ? { target: value.target, autoDeploy: 'autoDeploy' in value && value.autoDeploy === true }
        : { target: value.target, autoDeploy: 'autoDeploy' in value && value.autoDeploy === true, selected }
    }
  } catch {
    // A missing or unreadable preference opens Mac with Cloud setup available.
  }
  return { autoDeploy: false }
}

function readNavigation(file: string, target: string): CloudNavigationState | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof value === 'object' && value !== null && 'target' in value && value.target === target && 'navigation' in value) {
      return readCloudNavigationState(value.navigation)
    }
  } catch {
    // Missing or unreadable navigation leaves the Cloud app's default view.
  }
  return undefined
}

function reconcileNavigation(navigation: CloudNavigationState): string {
  const stored = [[CLOUD_PANEL_STORAGE_KEY, navigation.panel], [CLOUD_BOT_STORAGE_KEY, navigation.bot]]
  const session = navigation.session === undefined ? null : JSON.stringify(navigation.session)
  return `(() => {
    const selections = ${JSON.stringify(stored)};
    const marker = ${JSON.stringify(CLOUD_NAVIGATION_RESTORED_KEY)};
    const session = ${JSON.stringify(session)};
    const sessionKey = ${JSON.stringify(CLOUD_CODE_SELECTION_KEY)};
    let restoredSession = false;
    try {
      if (session !== null && localStorage.getItem(sessionKey) === null) {
        localStorage.setItem(sessionKey, session);
        restoredSession = true;
      }
    } catch (error) {
      // An unavailable coding selection leaves the panel and bot available.
    }
    if (sessionStorage.getItem(marker) !== null
      && selections.every(([key, value]) => sessionStorage.getItem(key) === value)) return restoredSession;
    for (const [key, value] of selections) {
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, value);
    }
    sessionStorage.setItem(marker, '1');
    return true;
  })()`
}

function closeView(view: WebContentsView | undefined): void {
  const contents = view?.webContents
  if (contents !== undefined && !contents.isDestroyed()) contents.close()
}

/** Keeps the Cloud renderer isolated from the desktop-owned renderer and its IPC. */
export class DesktopCloudWorkspace {
  private owner: BrowserWindow | undefined
  private controls: WebContentsView | undefined
  private remote: WebContentsView | undefined
  private remoteReady = false
  private controlsDocument: string | undefined
  private forward: CloudForward | undefined
  private recoveringForward = false
  private connection: CloudConnection | undefined
  private authenticated = false
  private workerEndpoint: CodingWorkerEndpoint | undefined
  private readonly flights = new Set<Promise<void>>()
  private pending: AbortController | undefined
  private savedTarget: string | undefined
  private target: string | undefined
  private selected = false
  private configuring = false
  private restoreOnConnect = false
  private invalidTarget = false
  private status: CloudWorkspaceStatus = 'setup'
  private retry: NodeJS.Timeout | undefined
  private retryDelay = RETRY_MS
  private writes: Promise<unknown> = Promise.resolve()
  private disposal: Promise<void> | undefined
  private deployOperation: Promise<void> | undefined
  private autoDeployOperation: Promise<void> | undefined
  private autoDeploy = false
  private autoPreferenceRevision = 0
  private autoTimer: NodeJS.Timeout | undefined
  private autoDeployStatus: CloudAutoDeployStatus = { state: 'idle' }
  private refreshOnReconnect = false
  private automaticRefreshPending = false
  private macFilesController: AbortController | undefined
  private authCookie: string | undefined

  /**
   * @param file - owner-private local preference path.
   * @param messages - current native shell dictionary.
   * @param preferenceError - notification when the choice cannot be saved.
   * @param vault - application-owned VPS secret window.
   * @param onShowCloud - revokes access scoped to the Mac workspace.
   * @param macFiles - owner-approved Mac folder service and relay, when this shell provides one.
   * @param onAutoDeployChange - updates the native owner control when opt-in changes.
   * @param onAutoDeployStatusChange - updates the native owner control with staging status.
   * @param autoCheckMs - interval for background verified-candidate checks.
   * @param macCloudComputer - relay for owner-approved Mac screen and input.
   * @param onStateChange - updates native Workspace menu availability.
   * @param onOpenWorker - opens a native-validated address from a Cloud Bot chat.
   */
  constructor(private readonly file: string, private readonly messages: () => DesktopMessages,
    private readonly preferenceError: () => void, private readonly vault: Pick<DesktopCloudVault, 'open' | 'close'>,
    private readonly onShowCloud?: () => void, private readonly macFiles?: MacFilesHost,
    private readonly onAutoDeployChange?: (enabled: boolean) => void,
    private readonly onAutoDeployStatusChange?: (status: CloudAutoDeployStatus) => void,
    private readonly autoCheckMs = AUTO_CHECK_MS,
    private readonly macCloudComputer?: Pick<MacCloudComputerRelay, 'startRelay' | 'detach'>,
    private readonly onStateChange?: () => void,
    private readonly onOpenWorker?: (address: CodingWorkerAddress) => void) {}

  private onClosed = (): void => { void this.dispose() }

  /** @param owner - ready desktop window that owns the workspace views. */
  attach(owner: BrowserWindow): void {
    if (this.owner === owner) return
    this.owner = owner
    const preference = readPreference(this.file)
    this.savedTarget = preference.target
    this.target = this.savedTarget
    this.autoDeploy = preference.autoDeploy && preference.target !== undefined
    owner.on('resize', this.layout)
    owner.on('enter-full-screen', this.syncFullscreen)
    owner.on('leave-full-screen', this.syncFullscreen)
    owner.once('closed', this.onClosed)
    if (this.target !== undefined) {
      // Keep the local workspace usable while the saved Cloud workspace reconnects.
      // The selected Cloud view is restored only after authentication succeeds.
      this.restoreOnConnect = preference.selected === true
      this.connect(this.target)
    }
  }

  /** @returns Whether Cloud or its settings cover the local workspace. */
  isCloudSelected(): boolean { return this.selected || this.configuring }

  /** Show the Mac workspace while retaining the saved server and its open view. */
  showMacWorkspace(): void {
    const owner = this.owner
    if (owner === undefined || owner.isDestroyed()) return
    this.suspendMacRelays()
    this.restoreOnConnect = false
    this.selected = false
    this.configuring = false
    if (this.target !== undefined && this.target === this.savedTarget) this.save(this.target, this.autoDeploy)
    this.render()
    owner.webContents.focus()
  }

  /** Show the saved Cloud workspace, or open server settings when none is saved. */
  showCloudWorkspace(): void {
    const target = this.target
    if (target === undefined) {
      this.showSettings()
      return
    }
    this.restoreOnConnect = false
    this.selected = true
    this.configuring = false
    this.onShowCloud?.()
    if (target === this.savedTarget) this.save(target, this.autoDeploy)
    if (this.connection === undefined && this.pending === undefined) this.connect(target)
    else {
      if (this.connection !== undefined) this.ensureMacRelay(this.connection)
      this.render()
    }
  }

  /** @returns The native worker endpoint while the authenticated SSH connection is online. */
  codingWorkerEndpoint(): CodingWorkerEndpoint | undefined {
    return this.status === 'online' ? this.workerEndpoint : undefined
  }

  /**
   * Show the previously validated worker in the existing Cloud workspace.
   * @param sessionId - worker Session on the current Cloud Host.
   */
  openCodingWorker(sessionId: string): void {
    const remote = this.remote
    if (this.status !== 'online' || remote === undefined || remote.webContents.isDestroyed()) {
      throw new Error('Cloud workspace disconnected')
    }
    this.showCloudWorkspace()
    remote.webContents.send(DESKTOP_IPC.workerNavigate, sessionId)
  }

  /** Open Cloud or its first-time setup in the existing window. */
  showCloud(): void { this.showCloudWorkspace() }

  private ensureMacRelay(connection: CloudConnection): void {
    if (!this.selected || this.macFilesController !== undefined || this.authCookie === undefined) return
    if (this.macFiles === undefined && this.macCloudComputer === undefined) return
    const controller = new AbortController()
    this.macFilesController = controller
    this.macFiles?.startRelay(connection.origin, this.authCookie, controller.signal)
    this.macCloudComputer?.startRelay(connection.origin, this.authCookie, controller.signal)
  }

  /** Stop both Mac relays and synchronously revoke any active sharing. */
  suspendMacRelays(): void {
    this.macFilesController?.abort()
    this.macFilesController = undefined
    this.macFiles?.detach()
    this.macCloudComputer?.detach()
  }

  /** Restart the Mac relays after lock or suspend when Cloud is still online. */
  resumeMacRelays(): void {
    if (this.connection !== undefined && this.status === 'online' && this.authCookie !== undefined) {
      this.ensureMacRelay(this.connection)
    }
  }

  /** @returns Whether the authenticated Cloud workspace is ready for an owner operation. */
  isCloudOnline(): boolean {
    return this.isCloudConnectionReady() && this.selected
  }

  /** @returns the current native status of the verified automatic release watcher. */
  getAutoDeployStatus(): CloudAutoDeployStatus { return this.autoDeployStatus }

  private isCloudConnectionReady(): boolean {
    return !this.configuring && this.status === 'online'
      && this.connection !== undefined && this.remote !== undefined && this.target !== undefined
  }

  /**
   * Inspect and, after a native owner approval, activate the staged Cloud release.
   * The candidate is re-read immediately before activation so a stale dialog cannot
   * deploy a different release. The existing Cloud connection is closed on success,
   * which uses the normal reconnect path while retaining the loaded chat view.
   */
  async deployCloudUpdate(): Promise<void> {
    if (this.deployOperation !== undefined) return this.deployOperation
    this.deployOperation = this.performCloudDeploy().finally(() => { this.deployOperation = undefined })
    return this.deployOperation
  }

  private async performCloudDeploy(): Promise<void> {
    const owner = this.owner
    const target = this.target
    const messages = this.messages()
    if (owner === undefined || owner.isDestroyed() || !this.isCloudOnline() || target === undefined) {
      await dialog.showMessageBox({ type: 'info', title: messages.cloudDeployTitle,
        message: messages.cloudDeployConnectionRequired, buttons: [messages.cloudDeployClose], cancelId: 0 })
      return
    }
    const connection = this.connection
    const remote = this.remote
    const forward = this.forward
    if (connection === undefined || remote === undefined || forward === undefined
      || !await this.cloudSessionsIdle(connection, remote)) {
      await dialog.showMessageBox(owner, { type: 'info', title: messages.cloudDeployTitle,
        message: messages.cloudDeployBusy, buttons: [messages.cloudDeployClose], cancelId: 0 })
      return
    }
    try {
      const candidate = await inspectCloudRelease(target)
      const sameTarget = () => !owner.isDestroyed() && this.isCloudOnline() && this.owner === owner
        && this.target === target && this.connection === connection && this.remote === remote
      if (!sameTarget()) return
      if (candidate.state === 'empty') {
        await dialog.showMessageBox(owner, { type: 'info', title: messages.cloudDeployTitle,
          message: messages.cloudDeployNone, buttons: [messages.cloudDeployClose], cancelId: 0 })
        return
      }
      const detail = formatDesktopMessage(messages.cloudDeployDetail, {
        target, release: candidate.release, sha256: candidate.sha256,
      })
      const approval = await dialog.showMessageBox(owner, {
        type: 'question', title: messages.cloudDeployTitle, message: messages.cloudDeployReady,
        detail, buttons: [messages.cloudDeployCancel, messages.cloudDeployApprove], defaultId: 0, cancelId: 0,
      })
      if (approval.response !== 1 || !sameTarget()) return
      const latest = await inspectCloudRelease(target)
      if (!sameTarget()) return
      if (latest.state !== 'ready' || latest.release !== candidate.release || latest.sha256 !== candidate.sha256) {
        await dialog.showMessageBox(owner, { type: 'warning', title: messages.cloudDeployTitle,
          message: messages.cloudDeployStale, buttons: [messages.cloudDeployClose], cancelId: 0 })
        return
      }
      const idle = await this.cloudSessionsIdle(connection, remote)
      if (!sameTarget()) return
      if (!idle) {
        await dialog.showMessageBox(owner, { type: 'info', title: messages.cloudDeployTitle,
          message: messages.cloudDeployBusy, buttons: [messages.cloudDeployClose], cancelId: 0 })
        return
      }
      const active = await activateCloudRelease(target, candidate.release, candidate.sha256)
      this.refreshAfterRelease(owner, target, forward)
      if (owner.isDestroyed() || this.owner !== owner || this.target !== target) return
      await dialog.showMessageBox(owner, { type: 'info', title: messages.cloudDeployTitle,
        message: formatDesktopMessage(messages.cloudDeploySuccess, { release: active.release }),
        buttons: [messages.cloudDeployClose], cancelId: 0 })
    } catch {
      if (owner.isDestroyed()) return
      await dialog.showMessageBox(owner, { type: 'error', title: messages.cloudDeployTitle,
        message: messages.cloudDeployFailed, buttons: [messages.cloudDeployClose], cancelId: 0 })
    }
  }

  private async cloudSessionsIdle(connection: CloudConnection, remote: WebContentsView): Promise<boolean> {
    try {
      const response = await remote.webContents.session.fetch(connection.origin + '/api/session/list', {
        method: 'POST',
        signal: AbortSignal.timeout(8_000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request', rpcId: 'cloud-deploy-' + randomUUID(), method: 'session/list',
          payload: { args: { _request: {} } },
        }),
      })
      if (!response.ok) return false
      const payload: unknown = await response.json()
      if (typeof payload !== 'object' || payload === null || !('result' in payload)) return false
      const result = payload.result
      if (typeof result !== 'object' || result === null || !('ok' in result) || result.ok !== true || !('value' in result)) return false
      const value = result.value
      if (typeof value !== 'object' || value === null || !('items' in value) || !Array.isArray(value.items)) return false
      return value.items.every((item: unknown) => typeof item === 'object' && item !== null
        && 'running' in item && item.running === false)
    } catch {
      return false
    }
  }

  /**
   * Read only the presence of the renderer's unsaved-draft marker. Any page,
   * renderer, or authentication state that cannot be verified is unavailable.
   * @param connection - authenticated loopback connection expected by the view.
   * @param remote - Cloud view whose isolated world is queried.
   * @returns whether a draft marker is present, absent, or unavailable.
   */
  private async cloudHasUnsavedDraft(connection: CloudConnection, remote: WebContentsView): Promise<boolean | undefined> {
    const contents = remote.webContents
    const isCurrentDocument = (): boolean => this.connection === connection && this.remote === remote
      && this.remoteReady && this.authenticated && !contents.isDestroyed() && contents.getURL() === connection.origin + '/'
    let timer: NodeJS.Timeout | undefined
    try {
      if (!isCurrentDocument()) return undefined
      const capture = contents.executeJavaScriptInIsolatedWorld(DRAFT_CAPTURE_WORLD, [{ code: DRAFT_CAPTURE }])
        .then((value: unknown) => value, () => undefined)
      const value: unknown = await Promise.race([
        capture,
        new Promise<undefined>((resolve) => { timer = setTimeout(() => { resolve(undefined) }, DRAFT_CAPTURE_MS) }),
      ])
      if (!isCurrentDocument()) return undefined
      return value === true || value === false ? value : undefined
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  /** Open the setup view from the native workspace menu. */
  showSetup(): void {
    if (this.owner === undefined) return
    this.restoreOnConnect = false
    this.selected = true
    this.onShowCloud?.()
    this.resetWorkspace()
    this.target = undefined
    this.invalidTarget = false
    this.status = 'setup'
    this.render()
  }

  /** Return to the local workspace, preserving an open Cloud view for quick switching. */
  showMac(): void {
    this.showMacWorkspace()
  }

  /** Configure the server while keeping the current connection and chat open until submission. */
  showSettings(): void {
    if (this.owner === undefined) return
    this.configuring = true
    this.invalidTarget = false
    this.onShowCloud?.()
    this.render()
  }

  /** Open Vault for the active Cloud connection. @returns Whether Vault opened. */
  showVault(): boolean {
    const { connection, owner, remote, target } = this
    if (!this.selected || this.configuring || this.status !== 'online' || connection === undefined || owner === undefined
      || remote === undefined || target === undefined) return false
    const contents = remote.webContents
    this.vault.open(owner, target, { kind: 'manage' }, {
      origin: connection.origin,
      fetch: async (url, options) => {
        if (this.connection !== connection || contents.isDestroyed()) throw new Error('Cloud workspace disconnected')
        return contents.session.fetch(url, options)
      },
    })
    return true
  }

  /**
   * Release the view and SSH forward without affecting the server.
   * @returns when the forward and pending preference writes have settled.
   */
  dispose(): Promise<void> {
    return this.disposal ??= this.disposeWorkspace().finally(() => { this.disposal = undefined })
  }

  private async disposeWorkspace(): Promise<void> {
    const owner = this.owner
    this.owner = undefined
    owner?.off('resize', this.layout)
    owner?.off('enter-full-screen', this.syncFullscreen)
    owner?.off('leave-full-screen', this.syncFullscreen)
    owner?.off('closed', this.onClosed)
    await this.saveNavigation()
    this.resetWorkspace(owner)
    this.selected = false
    this.configuring = false
    this.status = 'setup'
    this.clearAutoTimer()
    this.release(this.controls, owner)
    this.controls = undefined
    this.controlsDocument = undefined
    await Promise.all([...this.flights, this.writes])
  }

  /** Save Cloud page selections before a caller hands control to the native installer.
   * @returns when the snapshot is written or the view cannot provide one.
   */
  async saveNavigation(): Promise<void> {
    const { remote, forward, target } = this
    if (!this.remoteReady || remote === undefined || forward === undefined || target === undefined || target !== this.savedTarget) return
    const contents = remote.webContents
    if (contents.isDestroyed() || contents.getURL() !== forward.origin + '/') return
    let timer: NodeJS.Timeout | undefined
    try {
      const snapshot: unknown = await Promise.race([
        contents.executeJavaScriptInIsolatedWorld(NAVIGATION_CAPTURE_WORLD, [{ code: NAVIGATION_CAPTURE }]),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => { resolve(undefined) }, NAVIGATION_CAPTURE_MS) }),
      ])
      const navigation = readCloudNavigationState(snapshot)
      if (navigation === undefined || this.remote !== remote || this.target !== target) return
      await writeFileAtomic(this.file + '.navigation', JSON.stringify({ target, navigation }) + '\n', {
        mode: 0o600, dirMode: 0o700,
      })
    } catch {
      // A closed or unresponsive renderer or an unwritable preference leaves the previous snapshot.
    } finally {
      clearTimeout(timer)
    }
  }

  private writePreference(target: string, autoDeploy: boolean): Promise<boolean> {
    this.writes = this.writes.then(async () => {
      try {
        await writeFileAtomic(this.file, JSON.stringify({ target, autoDeploy, selected: this.selected }) + '\n', {
          mode: 0o600, dirMode: 0o700,
        })
        return true
      } catch {
        if (this.owner !== undefined) this.preferenceError()
        return false
      }
    })
    return this.writes as Promise<boolean>
  }

  private save(target: string, autoDeploy = this.autoDeploy): void {
    this.autoPreferenceRevision += 1
    this.savedTarget = target
    this.autoDeploy = autoDeploy
    this.onAutoDeployChange?.(autoDeploy)
    void this.writePreference(target, autoDeploy)
  }

  private setAutoDeployStatus(status: CloudAutoDeployStatus): void {
    const previous = this.autoDeployStatus
    if (previous.state === status.state && (status.state !== 'waiting'
      || (previous.state === 'waiting' && previous.retryAt === status.retryAt))) return
    this.autoDeployStatus = status
    this.onAutoDeployStatusChange?.(status)
  }

  /** @returns whether verified automatic deployment is enabled for the saved target. */
  isAutoDeployEnabled(): boolean {
    return this.autoDeploy && this.savedTarget !== undefined && this.target === this.savedTarget
  }

  /**
   * Owner opt-in. It is bound to the currently saved Cloud target and requires
   * an authenticated Cloud view; returning false leaves automatic deployment off.
   * @param enabled - desired state from the native owner control.
   * @returns the effective state.
   */
  async setAutoDeploy(enabled: boolean): Promise<boolean> {
    const revision = ++this.autoPreferenceRevision
    const target = this.savedTarget
    if (!enabled) {
      this.autoDeploy = false
      this.setAutoDeployStatus({ state: 'idle' })
      this.clearAutoTimer()
      this.onAutoDeployChange?.(false)
      this.scheduleAutoDeploy()
      // Turning off must persist even when the Cloud target is disconnected.
      if (target !== undefined) await this.writePreference(target, false)
      return false
    }
    if (target === undefined || target !== this.target || !this.isCloudOnline()) {
      this.autoDeploy = false
      this.setAutoDeployStatus({ state: 'idle' })
      this.clearAutoTimer()
      this.onAutoDeployChange?.(false)
      this.scheduleAutoDeploy()
      return false
    }
    // No automatic check may start until the owner opt-in is durable. A newer
    // disable or target change invalidates this delayed write.
    if (!await this.writePreference(target, true) || revision !== this.autoPreferenceRevision) {
      this.autoDeploy = false
      this.clearAutoTimer()
      this.onAutoDeployChange?.(false)
      this.scheduleAutoDeploy()
      return false
    }
    this.autoDeploy = true
    this.setAutoDeployStatus({ state: 'idle' })
    this.onAutoDeployChange?.(true)
    this.scheduleAutoDeploy()
    return true
  }

  private clearAutoTimer(): void {
    if (this.autoTimer !== undefined) clearInterval(this.autoTimer)
    this.autoTimer = undefined
  }

  private scheduleAutoDeploy(): void {
    this.clearAutoTimer()
    if ((!this.isAutoDeployEnabled() && !this.automaticRefreshPending) || !this.isCloudConnectionReady()) return
    this.autoTimer = setInterval(() => { void this.checkAutoDeploy() }, this.autoCheckMs)
    this.autoTimer.unref?.()
  }

  /**
   * One background automatic-deploy attempt. It never opens a dialog and never
   * falls back to a manual/untrusted candidate. Public for the focused test harness.
   * @returns when the attempt settles.
   */
  async checkAutoDeploy(): Promise<void> {
    if ((!this.isAutoDeployEnabled() && !this.automaticRefreshPending) || !this.isCloudConnectionReady()
      || this.autoDeployOperation !== undefined) return
    const owner = this.owner
    const target = this.target
    const connection = this.connection
    const remote = this.remote
    const forward = this.forward
    if (owner === undefined || target === undefined || connection === undefined || remote === undefined
      || forward === undefined) return
    this.autoDeployOperation = this.performAutoDeploy(owner, target, connection, remote, forward)
      .finally(() => { this.autoDeployOperation = undefined })
    await this.autoDeployOperation
  }

  private async performAutoDeploy(
    owner: BrowserWindow, target: string, connection: CloudConnection, remote: WebContentsView, forward: CloudForward,
  ): Promise<void> {
    const sameTarget = (): boolean => !owner.isDestroyed() && this.isCloudConnectionReady() && this.owner === owner
      && this.target === target && this.connection === connection && this.remote === remote
      && this.forward === forward
      && this.autoDeploy && this.deployOperation === undefined
    const sameRefreshTarget = (): boolean => !owner.isDestroyed() && this.isCloudConnectionReady() && this.owner === owner
      && this.target === target && this.connection === connection && this.remote === remote
      && this.forward === forward
      && this.automaticRefreshPending && this.deployOperation === undefined
    try {
      if (!await this.cloudSessionsIdle(connection, remote)) return
      if (this.automaticRefreshPending) {
        if (!sameRefreshTarget()) return
        const draft = await this.cloudHasUnsavedDraft(connection, remote)
        if (!sameRefreshTarget() || draft !== false) return
        this.refreshOnReconnect = true
        this.disconnected(connection, true)
        return
      }
      if (!sameTarget()) return
      const candidate = await inspectAutoCloudRelease(target)
      if (!sameTarget()) return
      if (candidate.state !== 'ready') {
        try {
          const stage = await inspectCloudReleaseStage(target)
          if (!sameTarget()) return
          if (stage.state === 'waiting') {
            this.setAutoDeployStatus({ state: 'waiting', retryAt: stage.retryAt })
          } else {
            this.setAutoDeployStatus({ state: stage.state === 'empty' ? 'idle' : stage.state })
          }
        } catch {
          // Older helpers do not expose staging status; keep the existing automatic path.
          if (sameTarget()) this.setAutoDeployStatus({ state: 'idle' })
        }
        return
      }
      this.setAutoDeployStatus({ state: 'idle' })
      const latest = await inspectAutoCloudRelease(target)
      if (!sameTarget() || latest.state !== 'ready'
        || latest.release !== candidate.release || latest.sha256 !== candidate.sha256) return
      if (!await this.cloudSessionsIdle(connection, remote) || !sameTarget()) return
      const draft = await this.cloudHasUnsavedDraft(connection, remote)
      if (!sameTarget() || draft !== false) return
      if (!this.isAutoDeployEnabled() || this.deployOperation !== undefined) return
      const activationStartedAt = performance.now()
      await activateAutoCloudRelease(target, candidate.release, candidate.sha256)
      console.info('desktop cloud auto-deploy activation completed', {
        durationMs: Math.max(0, Math.round(performance.now() - activationStartedAt)),
      })
      this.setAutoDeployStatus({ state: 'idle' })
      this.refreshAfterRelease(owner, target, forward, true)
    } catch {
      // An old helper, an untrusted candidate, a stale digest, or a failed
      // activation is a safe no-op: leave the manual dialog path unchanged.
    }
  }

  private refreshAfterRelease(owner: BrowserWindow, target: string, forward: CloudForward, automatic = false): void {
    if (owner.isDestroyed() || this.owner !== owner
      || this.target !== target || this.forward !== forward) return
    this.refreshOnReconnect = true
    this.automaticRefreshPending = automatic
    const connection = this.connection
    if (connection !== undefined) this.disconnected(connection, true)
    else this.offline(true)
    this.scheduleAutoDeploy()
  }

  private layout = (): void => {
    if (this.owner === undefined || this.owner.isDestroyed()) return
    const { width, height } = this.owner.getContentBounds()
    this.controls?.setBounds({ x: 0, y: 0, width, height })
    this.remote?.setBounds({ x: 0, y: 0, width, height })
  }

  private syncFullscreen = (): void => {
    const { owner, remote } = this
    if (owner !== undefined && !owner.isDestroyed() && remote !== undefined && !remote.webContents.isDestroyed()) {
      remote.webContents.send(DESKTOP_IPC.windowFullscreen, owner.isFullScreen())
    }
  }

  private release(view: WebContentsView | undefined, owner = this.owner): void {
    if (view === undefined) return
    if (owner !== undefined && !owner.isDestroyed()) owner.contentView.removeChildView(view)
    closeView(view)
  }

  private render(): void {
    const owner = this.owner
    if (owner === undefined || owner.isDestroyed()) return
    this.onStateChange?.()
    const restoringCloud = this.restoreOnConnect && !this.selected
    if (!this.isCloudSelected() && !restoringCloud) {
      this.controls?.setVisible(false)
      this.remote?.setVisible(false)
      return
    }
    if (this.remoteReady && !this.configuring && !restoringCloud) {
      this.controls?.setVisible(false)
      this.layout()
      this.remote?.setVisible(true)
      if (this.status === 'online') this.remote?.webContents.focus()
      return
    }
    if (this.controls === undefined) {
      const controls = new WebContentsView({ webPreferences: {
        partition: `cloud-controls-${randomUUID()}`, nodeIntegration: false, contextIsolation: true,
        sandbox: true, devTools: false,
      } })
      this.controls = controls
      controls.webContents.session.webRequest.onBeforeRequest({ urls: ['https://workspace.invalid/*'] }, (_details, callback) => {
        callback({ cancel: true })
      })
      controls.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      controls.webContents.on('will-navigate', (event, url) => {
        event.preventDefault()
        const action = cloudAction(url)
        if (action === undefined) return
        switch (action.type) {
          case 'cancel':
            this.configuring = false
            this.render()
            if (!this.selected) owner.webContents.focus()
            break
          case 'configure': this.showSettings(); break
          case 'retry': if (this.target !== undefined) this.connect(this.target); break
          case 'mac': this.showMacWorkspace(); break
          case 'connect':
            this.invalidTarget = !isCloudTarget(action.target)
            if (this.invalidTarget) this.render()
            else {
              this.configuring = false
              this.selected = true
              if (action.target === this.target && (this.connection !== undefined || this.pending !== undefined)) {
                this.render()
              } else {
                this.resetWorkspace()
                this.connect(action.target)
              }
            }
            break
        }
      })
      owner.contentView.addChildView(controls)
    }
    const document = cloudDocument(this.messages(), this.configuring ? 'setup' : this.status, this.invalidTarget)
    if (this.controlsDocument !== document) {
      this.controlsDocument = document
      void this.controls.webContents.loadURL(document).catch(() => {
        // Electron cancels the previous controls load when the connection changes.
      })
    }
    this.layout()
    this.controls.setVisible(this.isCloudSelected())
    this.remote?.setVisible(false)
  }

  private track(task: Promise<void>): void {
    this.flights.add(task)
    const done = (): void => { this.flights.delete(task) }
    void task.then(done, done)
  }

  private clearRetry(): void {
    clearTimeout(this.retry)
    this.retry = undefined
  }

  private stopConnection(): void {
    this.suspendMacRelays()
    this.vault.close()
    this.clearRetry()
    const { pending, connection } = this
    this.pending = undefined
    this.connection = undefined
    this.authenticated = false
    this.authCookie = undefined
    this.setAutoDeployStatus({ state: 'idle' })
    this.workerEndpoint = undefined
    pending?.abort()
    if (connection !== undefined) {
      connection.close()
      this.track(connection.closed)
    }
  }

  private dropRemote(owner = this.owner): void {
    const remote = this.remote
    this.remote = undefined
    this.remoteReady = false
    this.release(remote, owner)
  }

  private resetWorkspace(owner = this.owner): void {
    this.stopConnection()
    this.dropRemote(owner)
    const forward = this.forward
    this.forward = undefined
    this.recoveringForward = false
    if (forward !== undefined) {
      forward.close()
      this.track(forward.closed)
    }
    this.retryDelay = RETRY_MS
    this.clearAutoTimer()
    this.refreshOnReconnect = false
    this.automaticRefreshPending = false
  }

  private shouldMaintainConnection(target: string): boolean {
    return this.selected || this.restoreOnConnect || this.refreshOnReconnect || target === this.savedTarget
  }

  private offline(releaseActivated = false): void {
    const target = this.target
    if (target !== undefined && target === this.savedTarget && this.shouldMaintainConnection(target)) {
      this.status = 'reconnecting'
      if (releaseActivated) {
        this.clearRetry()
        this.retryDelay = RETRY_MS
        this.connect(target)
        return
      }
      if (this.retry !== undefined) {
        this.render()
        return
      }
      this.retry = setTimeout(() => {
        this.retry = undefined
        this.connect(target)
      }, this.retryDelay)
      this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_MS)
    } else {
      this.status = 'offline'
    }
    this.render()
  }

  private disconnected(connection: CloudConnection, refresh = false): void {
    if (this.connection !== connection) return
    if (refresh) this.refreshOnReconnect = true
    this.stopConnection()
    if (!this.remoteReady) this.dropRemote()
    this.offline(refresh)
  }

  private isPending(pending: AbortController): boolean {
    return this.pending === pending && !pending.signal.aborted
  }

  private connect(target: string): void {
    const owner = this.owner
    if (this.recoveringForward || !this.shouldMaintainConnection(target) || owner === undefined || owner.isDestroyed()
      || this.pending !== undefined || this.connection !== undefined) return
    this.clearRetry()
    const reconnecting = this.target === target && this.status === 'reconnecting'
    this.target = target
    this.status = reconnecting ? 'reconnecting' : 'connecting'
    const pending = new AbortController()
    this.pending = pending
    this.render()
    this.track(this.connectOnce(owner, target, pending))
  }

  private async connectOnce(owner: BrowserWindow, target: string, pending: AbortController): Promise<void> {
    const timer = setTimeout(() => { pending.abort() }, LOAD_TIMEOUT_MS)
    try {
      let forward = this.forward
      if (forward === undefined) {
        const opened = await openCloudForward()
        if (!this.isPending(pending)) { opened.close(); await opened.closed; return }
        this.forward = forward = opened
        this.track(opened.closed.then(async () => {
          if (this.forward !== opened || this.owner !== owner) return
          this.recoveringForward = true
          this.stopConnection()
          await this.saveNavigation()
          if (this.forward !== opened || this.owner !== owner) return
          this.resetWorkspace(owner)
          this.offline()
        }))
      }
      const connection = await openCloudConnection(target, pending.signal, { forward })
      if (!this.isPending(pending)) { connection.close(); await connection.closed; return }
      this.connection = connection
      void connection.closed.then(() => { this.disconnected(connection) })

      const activeView = this.remote
      const isolated = activeView?.webContents.session ?? session.fromPartition(`cloud-workspace-${randomUUID()}`, { cache: false })
      if (activeView === undefined) await isolated.setProxy({ mode: 'direct' })
      const response = await fetch(connection.loginUrl, { redirect: 'manual', signal: pending.signal })
      const cookie = cloudSignInCookie(connection.origin, response)
      if (cookie === undefined) throw new Error('Cloud authentication failed')
      if (!this.isPending(pending)) return
      await isolated.cookies.set(cookie)
      if (!this.isPending(pending)) return
      this.authCookie = `${cookie.name}=${cookie.value}`
      this.authenticated = true
      if (activeView === undefined) {
        await this.loadWorkspace(owner, isolated, forward, target, pending)
        if (!this.isPending(pending)) return
        this.refreshOnReconnect = false
        this.automaticRefreshPending = false
      } else if (this.refreshOnReconnect) {
        const draft = this.automaticRefreshPending
          ? await this.cloudHasUnsavedDraft(connection, activeView) : false
        if (!this.isPending(pending)) return
        if (!this.automaticRefreshPending || draft === false) {
          await this.reloadWorkspace(owner, activeView, connection.origin, pending)
          if (!this.isPending(pending)) return
          this.refreshOnReconnect = false
          this.automaticRefreshPending = false
        }
      }
      if (!this.isPending(pending)) return

      this.status = 'online'
      this.workerEndpoint = codingWorkerEndpoint(connection, connection.loginUrl, cookie.name + '=' + cookie.value,
        () => this.connection === connection && this.status === 'online')
      this.retryDelay = RETRY_MS
      if (this.restoreOnConnect) {
        this.restoreOnConnect = false
        this.selected = true
        this.onShowCloud?.()
      }
      if (this.savedTarget !== target) this.save(target, false)
      else this.save(target, this.autoDeploy)
      this.scheduleAutoDeploy()
      this.ensureMacRelay(connection)
      this.render()
    } catch {
      // Raw SSH and Electron errors can contain the destination or sign-in URL.
    } finally {
      clearTimeout(timer)
      if (this.pending === pending) {
        this.pending = undefined
        if (this.status !== 'online') {
          this.stopConnection()
          if (!this.remoteReady) this.dropRemote()
          this.offline()
        }
      }
    }
  }

  private async loadWorkspace(
    owner: BrowserWindow, isolated: Session, forward: CloudForward, target: string, pending: AbortController,
  ): Promise<void> {
    const { origin } = forward
    isolated.setPermissionCheckHandler((_contents, permission) => permission === 'clipboard-sanitized-write')
    isolated.setPermissionRequestHandler((_contents, permission, callback) => {
      callback(permission === 'clipboard-sanitized-write')
    })
    isolated.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: this.forward !== forward || !this.authenticated || !cloudRequestAllowed(origin, details.url)
        || new URL(details.url).pathname === CODING_WORKER_NATIVE_PATH })
    })

    const navigation = readNavigation(this.file + '.navigation', target)
    const additionalArguments = navigation === undefined ? [] : [
      CLOUD_NAVIGATION_ARGUMENT + encodeURIComponent(JSON.stringify({ origin, navigation })),
    ]
    const remote = new WebContentsView({ webPreferences: {
      session: isolated, nodeIntegration: false, contextIsolation: true, sandbox: true, devTools: false,
      additionalArguments,
      preload: fileURLToPath(new URL('./preload-cloud-workspace.cjs', import.meta.url)),
    } })
    this.remote = remote
    remote.setVisible(false)
    const contents = remote.webContents
    contents.on('did-finish-load', this.syncFullscreen)
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-frame-navigate', (event) => {
      if (!cloudRequestAllowed(origin, event.url)) event.preventDefault()
    })
    contents.on('will-redirect', (event) => {
      if (!cloudRequestAllowed(origin, event.url)) event.preventDefault()
    })
    contents.on('render-process-gone', () => {
      if (this.remote !== remote) return
      this.dropRemote()
      const connection = this.connection
      if (connection !== undefined) this.disconnected(connection)
      else this.render()
    })
    const userAgent = contents.getUserAgent()
    if (!userAgent.split(/\s+/u).includes(CLOUD_DESKTOP_USER_AGENT)) {
      contents.setUserAgent(`${userAgent} ${CLOUD_DESKTOP_USER_AGENT}`.trim())
    }
    contents.on('will-navigate', (event, url) => {
      if (!this.selected || this.status !== 'online' || this.connection === undefined
        || this.forward !== forward || this.remote !== remote) return
      const worker = workerLinkAddress(origin, url)
      if (worker !== undefined) {
        event.preventDefault()
        this.onOpenWorker?.(worker)
        return
      }
      const loginUseRequestId = cloudWebsiteLoginUseRequestId(origin, url)
      if (loginUseRequestId !== undefined) {
        event.preventDefault()
        this.vault.open(owner, target, { kind: 'login-use', id: loginUseRequestId })
        return
      }
      const requestId = cloudVaultRequestId(origin, url)
      if (requestId === undefined) return
      event.preventDefault()
      this.vault.open(owner, target, { kind: 'request', id: requestId })
    })
    const responseStatus = new Promise<number>((resolve) => {
      contents.once('did-navigate', (_event, _url, status) => { resolve(status) })
    })
    const cancelLoad = (): void => {
      if (this.remote === remote) this.dropRemote(owner)
    }
    pending.signal.addEventListener('abort', cancelLoad, { once: true })
    owner.contentView.addChildView(remote)
    try {
      const loaded = contents.loadURL(origin + '/')
      const status = await Promise.race([responseStatus, loaded.then(() => 0)])
      if (!this.isPending(pending)) return
      if (status !== 200) throw new Error('Cloud workspace did not load')
      if (navigation !== undefined && contents.getURL() === origin + '/') {
        await loaded
        if (!this.isPending(pending)) return
        // Restore once more if the hidden document did not retain the startup selection.
        const seeded: unknown = await contents.executeJavaScriptInIsolatedWorld(
          NAVIGATION_CAPTURE_WORLD, [{ code: reconcileNavigation(navigation) }],
        ).catch((_error: unknown) => false)
        if (!this.isPending(pending)) return
        if (seeded === true) {
          await this.reloadWorkspace(owner, remote, origin, pending)
          return
        }
      }
      this.remoteReady = true
    } finally {
      pending.signal.removeEventListener('abort', cancelLoad)
    }
  }

  private async reloadWorkspace(
    owner: BrowserWindow, remote: WebContentsView, origin: string, pending: AbortController,
  ): Promise<void> {
    const contents = remote.webContents
    this.remoteReady = false
    const responseStatus = new Promise<number>((resolve) => {
      contents.once('did-navigate', (_event, _url, status) => { resolve(status) })
    })
    const cancelLoad = (): void => {
      if (this.remote === remote) this.dropRemote(owner)
    }
    pending.signal.addEventListener('abort', cancelLoad, { once: true })
    try {
      const status = await Promise.race([responseStatus, contents.loadURL(origin + '/').then(() => 0)])
      if (!this.isPending(pending)) return
      if (status !== 200) throw new Error('Cloud workspace did not reload')
      this.remoteReady = true
    } finally {
      pending.signal.removeEventListener('abort', cancelLoad)
    }
  }
}
