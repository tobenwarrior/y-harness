import type { ProductEventMap, ProductEvent } from '@yharness/client-product-analytics/types'
import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts'
/** Electron shell: desktop project ownership, custom protocol, windows, and lifecycle. */

import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  powerMonitor,
  nativeImage,
  nativeTheme,
  net,
  protocol,
  session,
  shell,
  Tray,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from 'electron'
import { resolveDesktopPaths } from './paths.ts'
import { DesktopProjectManager } from './project-manager.ts'
import { DesktopHostFatalError, DesktopHostProcess, DesktopHostUncleanExitError } from './host-process.ts'
import { DesktopPlatformView, PLATFORM_IPC, platformBounds } from './platform-view.ts'
import { installDesktopDirectoryPicker } from './directory-picker.ts'
import { installMicrophonePermissions } from './microphone-permissions.ts'
import { DesktopBackendController } from './backend-controller.ts'
import { DESKTOP_IPC, SCHEME, assertDesktopSender, type DesktopUpdateState } from './ipc.ts'
import { readDeviceInfo } from './device-info.ts'
import { desktopUpdateReadyConfirmation, formatDesktopMessage, resolveDesktopLocale, resolveDesktopStartupLocale } from './locale.ts'
import { claimDesktopSingleInstance } from './single-instance.ts'
import { DesktopUpdateCoordinator } from './update-coordinator.ts'
import { createCheckoutProbe, detectCheckoutUpdate, detectManagedGithubUpdate, findCheckoutRoot,
  watchManagedGithubStatus,
  requestManagedGithubRestart, type CheckoutUpdateState } from './update-checkout.ts'
import { DesktopCommandManager } from './command-management.ts'
import { serveWebDocument, authenticateWebHost, forwardWebRequest } from './web-document.ts'
import { DesktopFatalRecovery } from './fatal-recovery.ts'
import { pruneCrashReports, RendererConsoleTail, writeCrashReport, type CrashReportSource } from './crash-report.ts'
import { connectDesktopWelcome, type DesktopWelcomeBackend } from './welcome-backend.ts'
import { DesktopUpdateJournal } from './update-journal.ts'
import { DesktopUpdatePreparationError } from './update-error.ts'
import { DesktopUpdateSchedule, resolveDesktopUpdateScheduleConfig } from './update-schedule.ts'
import { desktopUpdateErrorSummary, presentDesktopUpdate } from './update-presentation.ts'
import { desktopErrorState } from './startup-error.ts'
import { readDesktopLoginShellEnvironment, resolveDesktopLoginShellConfig } from './login-shell-environment.ts'
import { DesktopMandatoryUpdatePolicy, resolveDesktopPolicyConfig, type DesktopPolicyState } from './mandatory-update-policy.ts'
import { desktopClientMetadata, desktopClientVersion } from './client-metadata.ts'
import { DesktopMandatoryUpdateWindow } from './mandatory-update-window.ts'
import { DesktopPolicyTestAuth } from './policy-test-auth.ts'
import { DesktopUpdateDialog, type UpdateDialogOptions } from './update-dialog.ts'
import { readDesktopRuntime } from './runtime-tree.ts'
import { DesktopCloudWorkspace, type CloudAutoDeployStatus } from './cloud-workspace.ts'
import { CODING_WORKER_NATIVE_PATH, type CodingWorkerAddress } from '@yharness/bots/coding-worker-wire'
import { codingWorkerEndpoint, DesktopCodingWorkers, workerLinkAddress } from './coding-workers.ts'
import { DesktopCloudVault } from './cloud-vault-window.ts'
import { MacComputer } from './mac-computer.ts'
import { MacCloudComputer } from './mac-cloud-computer.ts'
import { MacCloudComputerRelay } from './mac-cloud-computer-relay.ts'
import { MacFilesHost } from './mac-files.ts'
import { chooseMacFolder, discoverObsidianVault } from './obsidian-vault.ts'
import { macDesktop } from './mac-desktop.ts'
import { DesktopBrowserGuests } from './browser-guests.ts'
import { installDesktopShortcuts } from './keyboard.ts'
import { DesktopUpdateOverlays } from './update-overlay.ts'
import { DesktopQuitConfirmation } from './quit-confirmation.ts'
import { DesktopTray } from './tray.ts'
import { DesktopBackgroundNotice } from './background-notice.ts'
import { applyDesktopCodexEnvironment, desktopCodexNodePath, resolveDesktopCodexEnvironment } from './codex-environment.ts'

let focusPrimaryWindow = (): void => {}
let stopForRecovery = async (): Promise<void> => {}
let shuttingDown = false
/**
 * Set by quit entries that must not ask: crash recovery exit and restart, and the
 * development restart command. The installer handoff has its own before-quit branch.
 */
let skipQuitConfirmation = false
let windowsLanguage: string | undefined
/**
 * Whether the backend has reached ready: false until the first ready, back to
 * false when a restart returns it to starting, frozen during shutdown so a
 * failure while tearing down a ready backend still reads as `running`.
 */
let backendReady = false
/** Error-level console output of the primary window, attached to crash reports. */
const rendererConsole = new RendererConsoleTail()

// Platform-conventional logs directory (macOS ~/Library/Logs/<name>, otherwise under userData);
// set before ready so the first fatal report already resolves under it.
app.setAppLogsPath()

function currentDesktopLocale(): ReturnType<typeof resolveDesktopLocale> {
  return resolveDesktopLocale(windowsLanguage ?? app.getLocale())
}
/** Quit without the task confirmation; the caller has already decided the application must stop. */
function quitWithoutConfirmation(): void {
  skipQuitConfirmation = true
  app.quit()
}
const recovery = new DesktopFatalRecovery({
  messages: () => currentDesktopLocale().messages,
  show: options => dialog.showMessageBox(options),
  stop: () => { shuttingDown = true; return stopForRecovery() },
  disablePlugins: async () => {
    const manager = new DesktopProjectManager(resolveDesktopPaths(), runtimeResources())
    const backupPath = await manager.disableAllPlugins()
    console.info('Desktop profile recovery completed:', { profilePatchBackup: backupPath ?? null, homePatch: 'unchanged' })
  },
  exit: () => { quitWithoutConfirmation() },
  restart: () => { app.relaunch(); quitWithoutConfirmation() },
  writeReport: (error, source) => persistCrashReport(error, source),
})

function persistCrashReport(error: unknown, source: CrashReportSource): Promise<string | undefined> {
  return writeCrashReport(app.getPath('logs'), {
    source,
    phase: backendReady ? 'running' : 'startup',
    error,
    ...(error instanceof DesktopHostFatalError && error.diagnostic !== undefined ? { hostDiagnostic: error.diagnostic } : {}),
    rendererConsole: rendererConsole.snapshot(),
    app: {
      name: app.name, version: app.getVersion(), platform: process.platform, arch: process.arch,
      electron: process.versions.electron, node: process.versions.node, locale: currentDesktopLocale().id,
    },
    time: new Date(),
  })
}

function reportFatal(error: unknown, source: CrashReportSource): void {
  console.error(error)
  if (shuttingDown) {
    // No dialog during shutdown, but the report still records what failed on the way out.
    void persistCrashReport(error, source)
    return
  }
  void recovery.report(error, source).catch((failure: unknown) => { console.error(failure); app.exit(1) })
}

protocol.registerSchemesAsPrivileged([{
  scheme: SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
    codeCache: true,
  },
}])

interface RuntimeResources {
  readonly nodeBin: string
  readonly node: string
  readonly pnpm: string
  readonly dsh: string
}

function runtimeResources(): RuntimeResources {
  const development = !app.isPackaged
  const node = process.execPath
  const nodeBin = development ? join(app.getAppPath(), 'scripts', 'node-bin') : join(process.resourcesPath, 'runtime', 'bin')
  const pnpm = (development ? process.env.DSH_DESKTOP_PNPM_ENTRY : undefined)
    ?? (development ? join(app.getAppPath(), 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')
      : join(process.resourcesPath, 'runtime', 'pnpm', 'bin', 'pnpm.mjs'))
  const dsh = (development ? process.env.DSH_DESKTOP_DSH_DIR : undefined)
    ?? (development ? join(app.getAppPath(), '.desktop-build', 'development', 'project') : join(app.getAppPath(), 'dsh'))
  return { node, nodeBin, pnpm, dsh }
}

function packagedCodexRuntimeDirectory(): string {
  return join(process.resourcesPath, 'app.asar.unpacked', 'dsh')
}

function desktopWebFrontendDirectory(runtime: string): string {
  const canonical = join(runtime, 'node_modules', '@yharness', 'web-frontend', 'dist')
  if (existsSync(canonical)) return canonical
  return join(runtime, 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist')
}

function developmentPrimaryRuntime(): string {
  const directory = process.env.DSH_DESKTOP_PRIMARY_RUNTIME_DIR
  if (directory === undefined || directory === '') {
    throw new Error('Y Harness could not find its desktop runtime. Open Y Harness using its launcher and try again.')
  }
  return directory
}

function developmentHostInspectPort(enabled: boolean): number | undefined {
  const configured = process.env.DSH_DESKTOP_HOST_INSPECT_PORT
  if (!enabled || configured === undefined || configured === '') return undefined
  const port = Number(configured)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('Y Harness desktop host inspection port must be an integer from 1 through 65535')
  }
  return port
}

/**
 * Opaque chrome fallback matching the built-in sidebar palette (the resolved
 * `--yh-static-neutral-bluish-900` / `-50` tokens). An approximation for
 * custom themes: Windows swaps in the renderer's measured palette over the
 * windowsAppearance IPC, and macOS shows it only while minimized or hidden.
 * @returns the sidebar fill hex for the active system color scheme.
 */
function chromeFallbackFill(): string {
  return nativeTheme.shouldUseDarkColors ? '#1b1b1c' : '#f9fafb'
}

/**
 * Add the effective Desktop palette to a Platform authorization URL so the
 * login page opens in the application's theme. `system` resolves through
 * `nativeTheme.shouldUseDarkColors`, which follows the theme source the
 * application preload publishes.
 * @param authorizeUrl - validated Platform authorization URL.
 * @returns the authorization URL carrying `theme=light` or `theme=dark`.
 */
function platformLoginUrl(authorizeUrl: string): string {
  const url = new URL(authorizeUrl)
  url.searchParams.set('theme', nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
  return url.href
}

function createWindow(preload: string, show = false, primary = false): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 520,
    minHeight: 600,
    show,
    ...(process.platform === 'win32' && primary ? {
      titleBarStyle: 'hidden' as const,
      titleBarOverlay: { height: WINDOWS_TITLEBAR_HEIGHT, color: chromeFallbackFill(),
        symbolColor: nativeTheme.shouldUseDarkColors ? '#f9fafb' : '#0f1115' },
    } : {}),
    // hiddenInset places traffic lights inside the sidebar; sidebar vibrancy
    // needs a transparent window background to show through the page.
    ...(process.platform === 'darwin' ? {
      titleBarStyle: 'hiddenInset' as const,
      trafficLightPosition: { x: 16, y: 18 },
      vibrancy: 'sidebar' as const,
      // 'active' keeps the vibrancy material stable when the window blurs;
      // 'followWindow' washes the sidebar out behind an unfocused window.
      visualEffectState: 'active' as const,
      backgroundColor: '#00000000',
    } : {}),
    webPreferences: {
      preload,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: primary,
      devTools: true,
    },
  })
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (['http:', 'https:'].includes(new URL(url).protocol)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.platform === 'darwin' || process.platform === 'win32') {
    // Fullscreen hides native window controls; overlays drop their caption clearance.
    const sendFullscreen = (): void => {
      if (!window.isDestroyed()) window.webContents.send(DESKTOP_IPC.windowFullscreen, window.isFullScreen())
    }
    window.on('enter-full-screen', sendFullscreen)
    window.on('leave-full-screen', sendFullscreen)
    // Reloads and navigations re-register the preload listener; resend the
    // current state so a fullscreen reload does not fall back to windowed CSS.
    window.webContents.on('did-finish-load', sendFullscreen)
  }
  if (process.platform === 'darwin') {
    // Deminiaturize reattaches the NSVisualEffectView material late
    // (electron/electron#25368), so a transparent window shows the desktop
    // through the sidebar until then. Paint an opaque base while minimized or
    // hidden so the deminiaturize animation and the reattachment gap show a
    // solid fill; restoring flips back, and the null -> 'sidebar' transition
    // forces the material to reattach.
    const applyBackdrop = (): void => {
      if (window.isDestroyed()) return
      if (window.isMinimized() || !window.isVisible()) {
        window.setVibrancy(null)
        window.setBackgroundColor(chromeFallbackFill())
      } else {
        window.setVibrancy('sidebar')
        window.setBackgroundColor('#00000000')
      }
    }
    window.on('minimize', applyBackdrop)
    window.on('hide', applyBackdrop)
    window.on('restore', applyBackdrop)
    window.on('show', applyBackdrop)
  }
  window.webContents.on('context-menu', (_event, { isEditable, selectionText, editFlags }) => {
    const items: MenuItemConstructorOptions[] = []
    if (isEditable) {
      items.push(
        { role: 'undo', enabled: editFlags.canUndo },
        { role: 'redo', enabled: editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: editFlags.canCut },
        { role: 'copy', enabled: editFlags.canCopy },
        { role: 'paste', enabled: editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', enabled: editFlags.canSelectAll },
      )
    } else if (selectionText.length > 0) {
      items.push({ role: 'copy', enabled: editFlags.canCopy })
    }
    // Empty accelerators suppress Electron's default shortcut labels for native roles.
    if (items.length > 0) {
      const messages = currentDesktopLocale().messages
      Menu.buildFromTemplate(items.map(item => ({
        ...item,
        ...(process.platform === 'win32' && item.role !== undefined && item.role in messages
          ? { label: messages[item.role as keyof typeof messages] } : {}),
        accelerator: '',
      }))).popup({ window })
    }
  })
  window.webContents.on('will-navigate', (event, url) => {
    const destination = new URL(url)
    const current = new URL(window.webContents.getURL())
    if (destination.protocol !== `${SCHEME}:`
      && !(destination.protocol === 'http:' && destination.origin === current.origin)) {
      event.preventDefault()
      if (['http:', 'https:'].includes(destination.protocol)) void shell.openExternal(url)
    }
  })
  return window
}

async function main(): Promise<void> {
  void pruneCrashReports(app.getPath('logs'))
  const journalDirectory = process.env.DSH_DESKTOP_UPDATE_JOURNAL_DIR
  const updateJournal = journalDirectory === undefined ? undefined : new DesktopUpdateJournal(journalDirectory, app.getVersion())
  const resources = runtimeResources()
  const paths = resolveDesktopPaths()
  const development = !app.isPackaged
  const primaryRuntime = development
    ? developmentPrimaryRuntime()
    : join(process.resourcesPath, 'runtime', 'primary-runtime')
  const activeProject = paths.profile
  const manager = new DesktopProjectManager(paths, resources)
  const configuredTargetArch = development ? process.env.DSH_DESKTOP_TARGET_ARCH : undefined
  const codexTargetArch = configuredTargetArch === 'arm64' || configuredTargetArch === 'x64'
    ? configuredTargetArch
    : process.arch
  const codexEnvironment = resolveDesktopCodexEnvironment({
    runtimeDir: resources.dsh,
    ...(development ? {} : { unpackedRuntimeDir: packagedCodexRuntimeDirectory() }),
    ...(development ? { trustedDevelopmentRoot: resolve(app.getAppPath(), '..', '..') } : {}),
    dshHome: resolve(activeProject, '..', '..'),
    cwd: activeProject,
    nodePath: desktopCodexNodePath(primaryRuntime),
    targetPlatform: process.platform,
    targetArch: codexTargetArch,
  })
  if (codexEnvironment.reason !== undefined) console.warn(`desktop Codex backend unavailable: ${codexEnvironment.reason}`)
  // Dock and Finder launches inherit only launchd's environment; every Host shares one login-shell read.
  const loginShellRead = new AbortController()
  // The probe runs in its own process group, which outlives Desktop unless the read is aborted.
  app.on('will-quit', () => { loginShellRead.abort() })
  const loginShell = readDesktopLoginShellEnvironment(process.env, resolveDesktopLoginShellConfig(process.env), {
    signal: loginShellRead.signal,
  }).then((result) => {
    for (const failure of result.failures) console.warn(`desktop login shell: ${failure.shell} failed (${failure.reason})`)
    return result.environment
  })
  let hostEnvironment: NodeJS.ProcessEnv = process.env
  const prepareHostEnvironment = async (): Promise<void> => { hostEnvironment = await loginShell }
  let quitting = false
  let startup: Promise<void> | undefined
  let workspaceRecovery: Promise<void> | undefined
  let mainWindow: BrowserWindow | undefined
  const mac = process.platform === 'darwin'
    ? macDesktop(() => mainWindow, () => currentDesktopLocale().messages, resolveMacBotName)
    : undefined
  const macComputer = mac === undefined ? undefined : new MacComputer(mac)
  const cloudMac = mac === undefined ? undefined : new MacCloudComputer({
    permissions: mac.permissions,
    capture: mac.capture,
    input: mac.input,
    confirm: async (_scope, sessionId, purpose, signal) => {
      const owner = mainWindow
      if (signal.aborted || owner === undefined || owner.isDestroyed() || !owner.isVisible()
        || !cloudWorkspace?.isCloudOnline()) return false
      const t = currentDesktopLocale().messages
      const reason = purpose === undefined ? '' : formatDesktopMessage(t.macCloudComputerPurpose, { purpose })
      const answer = await dialog.showMessageBox(owner, {
        type: 'question', message: t.macCloudComputerConsent,
        detail: formatDesktopMessage(t.macCloudComputerConsentDetail, { sessionId, reason }),
        buttons: [t.cancel, t.macComputerShare], defaultId: 0, cancelId: 0, signal,
      })
      return answer.response === 1 && !signal.aborted && cloudWorkspace.isCloudOnline()
    },
  })
  const cloudMacRelay = cloudMac === undefined ? undefined : new MacCloudComputerRelay(cloudMac)
  let cloudMacIndicator: Tray | undefined
  cloudMac?.subscribe(({ granted }) => {
    if (!granted) {
      cloudMacIndicator?.destroy()
      cloudMacIndicator = undefined
      return
    }
    try {
      const t = currentDesktopLocale().messages
      const indicator = new Tray(nativeImage.createFromNamedImage('NSStopProgressTemplate'))
      cloudMacIndicator = indicator
      indicator.setTitle(t.macCloudComputerIndicator)
      indicator.setToolTip(t.macCloudComputerStop)
      indicator.on('click', () => { cloudMac.revoke() })
    } catch {
      // Visible local stop control is required before a grant can be used.
      cloudMac.revoke()
    }
  })
  if (macComputer !== undefined) {
    powerMonitor.on('lock-screen', () => { macComputer.revoke() })
    powerMonitor.on('suspend', () => { macComputer.revoke() })
    app.on('will-quit', () => { macComputer.revoke() })
  }
  const macFiles = process.platform === 'darwin'
    ? new MacFilesHost({
      pickFolder: async (request) => {
        const window = mainWindow
        if (window !== undefined && !window.isDestroyed()) {
          if (window.isMinimized()) window.restore()
          window.show()
          window.focus()
        }
        const discovery = await discoverObsidianVault({
          configFile: join(app.getPath('appData'), 'obsidian', 'obsidian.json'),
          conventionPath: join(homedir(), 'Documents', 'memory'),
        })
        return chooseMacFolder(discovery, request, {
          chooseVault: async (vault, context) => {
            const messages = currentDesktopLocale().messages
            const source = vault.source === 'config'
              ? messages.macFilesObsidianSourceConfig
              : messages.macFilesObsidianSourceConvention
            const purpose = context.purpose === undefined
              ? ''
              : `\n\nCloud chat purpose (context only): ${context.purpose}`
            const options: Electron.MessageBoxOptions = {
              type: 'question',
              title: messages.macFilesObsidianTitle,
              message: messages.macFilesObsidianPrompt,
              detail: formatDesktopMessage(messages.macFilesObsidianDetail, {
                folder: vault.path, purpose, scope: context.scope, source,
              }),
              buttons: [messages.macFilesObsidianUse, messages.macFilesChooseAnother, messages.macFilesCancel],
              defaultId: 0,
              cancelId: 2,
            }
            const result = window === undefined || window.isDestroyed()
              ? await dialog.showMessageBox(options)
              : await dialog.showMessageBox(window, options)
            return result.response === 0 ? 'vault' : result.response === 1 ? 'manual' : 'cancel'
          },
          chooseManual: async (problem, context) => {
            const messages = currentDesktopLocale().messages
            const reason = problem === 'not-directory'
              ? messages.macFilesObsidianNotDirectory
              : problem === 'not-vault'
                ? messages.macFilesObsidianNotVault
                : problem === 'config-invalid'
                  ? messages.macFilesObsidianConfigInvalid
                  : problem === 'config-unreadable'
                    ? messages.macFilesObsidianConfigUnreadable
                    : messages.macFilesObsidianMissing
            const options: Electron.MessageBoxOptions = {
              type: 'warning',
              title: messages.macFilesObsidianUnavailableTitle,
              message: messages.macFilesObsidianUnavailable,
              detail: formatDesktopMessage(messages.macFilesObsidianUnavailableDetail, { reason, scope: context.scope }),
              buttons: [messages.macFilesChooseFolder, messages.macFilesCancel],
              defaultId: 0,
              cancelId: 1,
            }
            const result = window === undefined || window.isDestroyed()
              ? await dialog.showMessageBox(options)
              : await dialog.showMessageBox(window, options)
            return result.response === 0 ? 'manual' : 'cancel'
          },
          pickFolder: async () => {
            const options: Electron.OpenDialogOptions = {
              title: currentDesktopLocale().messages.macFilesTitle,
              defaultPath: join(homedir(), 'Documents'),
              properties: ['openDirectory'],
            }
            const result = window === undefined || window.isDestroyed()
              ? await dialog.showOpenDialog(options)
              : await dialog.showOpenDialog(window, options)
            return result.canceled ? undefined : result.filePaths[0]
          },
        })
      },
      confirm: async (folder, purpose, scope) => {
        const messages = currentDesktopLocale().messages
        const options: Electron.MessageBoxOptions = {
          type: 'question',
          title: messages.macFilesTitle,
          message: messages.macFilesConfirm,
          detail: purpose === undefined
            ? formatDesktopMessage(messages.macFilesConfirmDetail, { folder, scope })
            : formatDesktopMessage(messages.macFilesConfirmDetailPurpose, { folder, purpose, scope }),
          buttons: [messages.macFilesCancel, messages.macFilesAllow],
          defaultId: 0,
          cancelId: 0,
        }
        const window = mainWindow
        const result = window === undefined || window.isDestroyed()
          ? await dialog.showMessageBox(options)
          : await dialog.showMessageBox(window, options)
        return result.response === 1
      },
    })
    : undefined
  if (mac !== undefined) {
    powerMonitor.on('lock-screen', () => { cloudWorkspace?.suspendMacRelays() })
    powerMonitor.on('suspend', () => { cloudWorkspace?.suspendMacRelays() })
    app.on('will-quit', () => { cloudWorkspace?.suspendMacRelays() })
  }
  let enteredWorkspace = false
  // NSIS passes --updated when it launches the application after installation.
  let raiseAfterUpdate = process.platform === 'win32' && process.argv.includes('--updated')
  let shellInstallerOwnsQuit = false
  let requireCleanStop = false
  let updateStoppedHost = false
  let updateStopFailure: DesktopHostUncleanExitError | undefined
  let updateState: DesktopUpdateState = { phase: 'idle' }
  let managedGithubRestartRequest: CheckoutUpdateState | undefined
  const systemLanguages = app.getPreferredSystemLanguages()
  let locale = resolveDesktopStartupLocale(null, systemLanguages)
  windowsLanguage = locale.id
  let mandatoryPolicy: DesktopMandatoryUpdatePolicy | undefined
  let mandatoryUI: DesktopMandatoryUpdateWindow | undefined
  let policyAuth: DesktopPolicyTestAuth | undefined
  let tray: DesktopTray | undefined
  /**
   * The operating system is ending the session: the quit skips its confirmation. Windows sets it
   * on the definitive session-end message. macOS sets it on the power-off notification, which
   * another application can still cancel, so the next focus or show of the main window clears it.
   */
  let sessionEnding = false
  const isQuitting = (): boolean => quitting
  const currentMainWindow = (): BrowserWindow | undefined => mainWindow
  const ordinaryDialogs = new Set<AbortController>()
  const currentDialogWindow = (): BrowserWindow | undefined => mainWindow
  const updateOverlays = new DesktopUpdateOverlays()
  const updateDialog = new DesktopUpdateDialog(fileURLToPath(new URL('./preload-update-dialog.cjs', import.meta.url)), () => locale, updateOverlays)
  const isMandatory = (): boolean => mandatoryPolicy?.state.blocking === true
  const ordinaryMessageBox = async (options: UpdateDialogOptions): Promise<Electron.MessageBoxReturnValue> => {
    const controller = new AbortController()
    ordinaryDialogs.add(controller)
    try {
      const parent = currentDialogWindow()
      if (parent === undefined) return { response: options.cancelId ?? 0, checkboxChecked: false }
      return await updateDialog.show(parent, { ...options, signal: controller.signal })
    }
    finally { ordinaryDialogs.delete(controller) }
  }
  // Copy comes from the same locale as the update prompts so the dialog
  // chrome and its content never mix languages.
  const showAbout = async (): Promise<void> => {
    await ordinaryMessageBox({ type: 'info', title: locale.messages.aboutMenu, message: locale.messages.aboutProduct,
      detail: formatDesktopMessage(locale.messages.aboutVersion, { version: app.getVersion() }),
      buttons: [locale.messages.updateAcknowledge], cancelId: 0 })
  }
  const commandManager = new DesktopCommandManager({
    resources: process.resourcesPath,
    isPackaged: app.isPackaged,
    isInstalledLocation: () => process.platform !== 'darwin' || app.isInApplicationsFolder(),
    isInstalling: () => updateState.phase === 'installing',
    isQuitting,
    messages: () => currentDesktopLocale().messages,
    show: ordinaryMessageBox,
  })
  const appPreload = fileURLToPath(new URL('./preload-app.cjs', import.meta.url))
  const applicationUrl = `${SCHEME}://app/`
  let hostUrl: string | undefined
  let hostCookie: string | undefined
  async function resolveMacBotName(sessionId: string, signal: AbortSignal): Promise<string | undefined> {
    if (hostUrl === undefined || hostCookie === undefined) return undefined
    const method = 'bots/list'
    const response = await fetch(new URL('/api/' + method, hostUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: hostCookie },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args: { request: {} } } }),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    })
    if (!response.ok) return undefined
    const reply: unknown = await response.json()
    if (typeof reply !== 'object' || reply === null || !('result' in reply)) return undefined
    const result = reply.result
    if (typeof result !== 'object' || result === null || !('value' in result)) return undefined
    const value = result.value
    if (typeof value !== 'object' || value === null || !('bots' in value) || !Array.isArray(value.bots)) return undefined
    const bots: readonly unknown[] = value.bots
    for (const bot of bots) {
      if (typeof bot === 'object' && bot !== null && 'sessionId' in bot && bot.sessionId === sessionId
        && 'state' in bot && bot.state === 'active' && 'name' in bot && typeof bot.name === 'string') return bot.name
    }
    return undefined
  }
  const browserGuests = new DesktopBrowserGuests(() => hostUrl)
  let injections: readonly unknown[] = []
  /** Whether one automatic reload may still answer a failed page boot. */
  let bootRetryAvailable = false
  /** Whether the page boot that just ran ended in a reported failure. */
  let previousBootFailed = false
  let welcomeBackend: DesktopWelcomeBackend | undefined
  let reportedLaunch = false
  let analyticsEnabled = false
  const track = async <K extends keyof ProductEventMap>(eventName: K, attributes: ProductEventMap[K]): Promise<void> => {
    const event = { eventName, attributes, timestamp: Date.now() } as ProductEvent
    try {
      if (analyticsEnabled) await welcomeBackend?.report(event)
    } catch (_error) { /* Analytics cannot interrupt native actions. */ }
  }
  let stopAccount: (() => void) | undefined
  let openedAttempt: string | undefined
  let returnedAttempt: string | undefined
  const assertProductSender = (event: IpcMainInvokeEvent): void => {
    assertDesktopSender(event, ['app'])
    if (mainWindow === undefined || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents
      || event.senderFrame === null || event.senderFrame !== mainWindow.webContents.mainFrame) {
      throw new Error('Y Harness desktop: rejected IPC from an unowned renderer')
    }
  }
  let navigation: { window: BrowserWindow; url: string; promise: Promise<void> } | undefined
  const navigateMain = (url: string): Promise<void> => {
    const window = mainWindow
    if (quitting || window === undefined || window.isDestroyed()) return Promise.resolve()
    if (navigation?.window === window && navigation.url === url) return navigation.promise
    const next = { window, url, promise: Promise.resolve() }
    next.promise = window.loadURL(url).catch((error: unknown) => {
      if (quitting || shuttingDown || window.isDestroyed() || navigation !== next
        || (error instanceof Error && 'code' in error && error.code === 'ERR_ABORTED')) return
      navigation = undefined
      throw error
    })
    navigation = next
    return next.promise
  }
  const platformView = new DesktopPlatformView(join(app.getAppPath(), 'lib', 'preload-platform-account.cjs'),
    () => 'en_US', process.platform === 'win32' ? 'win32' : 'darwin')
  const backend = new DesktopBackendController((onFailure) => {
    macComputer?.revoke()
    const hostInspectPort = developmentHostInspectPort(development)
    const launchEnvironment = {
      ...applyDesktopCodexEnvironment(hostEnvironment, codexEnvironment),
      DSH_CLIENT_VERSION: desktopClientVersion(),
      YH_MAC_COMPUTER: macComputer === undefined ? undefined : '1',
    }
    const host = new DesktopHostProcess(resources.node, resources.dsh, activeProject,
      hostInspectPort, launchEnvironment, (error) => { macComputer?.revoke(); onFailure(error) },
      primaryRuntime,
      resources, (next) => { platformView.setSession(next) },
      macComputer === undefined ? undefined : request => macComputer.bot(request))
    return {
      start: async () => {
        const ready = await host.start()
        hostCookie = await authenticateWebHost(ready.url)
        hostUrl = ready.url
        if (ready.injections === undefined) throw new Error('Desktop Host did not provide boot injections')
        injections = ready.injections
        welcomeBackend = await connectDesktopWelcome(ready.url, (input, init) => net.fetch(input, init), async () => (await session.defaultSession.cookies.get({ url: ready.url })).map(cookie => `${cookie.name}=${cookie.value}`).join('; '))
        analyticsEnabled = await welcomeBackend.analyticsEnabled().catch(() => false)
        if (!reportedLaunch) { reportedLaunch = true; void track('desktop_app_launch', {}) }
        stopAccount?.()
        const accountBackend = welcomeBackend.account
        stopAccount = accountBackend.watch((state) => {
          if (quitting) return
          const attempt = state.attempt
          if (attempt?.phase === 'waiting-browser' && attempt.authorizeUrl !== undefined && openedAttempt !== attempt.id) {
            openedAttempt = attempt.id
            void shell.openExternal(platformLoginUrl(attempt.authorizeUrl)).catch(() => undefined)
          }
          if ((attempt?.phase === 'failed' || attempt?.phase === 'expired') && returnedAttempt !== attempt.id) {
            returnedAttempt = attempt.id
            focusPrimaryWindow()
          }
        }, () => {
          // The stream reconnects; a transport failure does not change account state.
        }, () => undefined, (enabled) => { analyticsEnabled = enabled })
      },
      stop: async () => {
        analyticsEnabled = false
        stopAccount?.()
        try { await host.stop(requireCleanStop) }
        catch (error) {
          if (!requireCleanStop || !(error instanceof DesktopHostUncleanExitError)) throw error
          // Backend cleanup succeeded; installation still rejects the unsuccessful task teardown.
          updateStopFailure = error
        }
      },
      updateTasks: (action: 'inspect' | 'lock' | 'unlock') => host.updateTasks(action),
      inspectQuit: () => host.inspectQuit(),
      bootInjections: () => host.bootInjections(),
    }
  }, (state) => {
    if (state.phase === 'error') reportFatal(state.failure, 'host')
    else if (!shuttingDown) backendReady = state.phase === 'ready'
  })

  const updateErrors = new WeakMap<DesktopUpdateState, Promise<void>>()
  const showUpdateFailure = (state: DesktopUpdateState): Promise<void> => {
    if (state.phase !== 'error') return Promise.resolve()
    if (isMandatory()) { mandatoryUI?.sync(); return Promise.resolve() }
    let shown = updateErrors.get(state)
    if (shown === undefined) {
      shown = ordinaryMessageBox({ type: 'error', title: locale.messages.updateFailedTitle,
        message: desktopUpdateErrorSummary(state, locale.messages),
        technicalDetails: state.technicalDetails ?? state.message ?? '' }).then(() => {})
      updateErrors.set(state, shown)
    }
    return shown
  }
  const publishUpdate = (state: DesktopUpdateState): DesktopUpdateState => {
    updateJournal?.state(state)
    updateState = state
    mandatoryUI?.sync()
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send(DESKTOP_IPC.updatesPresentation, presentDesktopUpdate(state))
    }
    if (state.phase === 'error' && state.failedOperation !== 'check') {
      const restoreHost = state.failedOperation === 'install' && updateStoppedHost && !quitting
      shellInstallerOwnsQuit = false
      updateStoppedHost = false
      if (restoreHost) {
        // Only confirmed process exit permits replacement before another installation confirmation.
        const hostReady = backend.start(prepareHostEnvironment)
        startup = hostReady
        const recovery = hostReady.then(async () => {
          if (quitting) return
          // A replacement Host can have a new port, cookie, or boot injections even at the same URL.
          navigation = undefined
          await navigateMain(applicationUrl)
          if (backend.host !== undefined) updateJournal?.action('workspace-ready')
        })
        workspaceRecovery = recovery
        void recovery.catch((error: unknown) => { reportFatal(error, 'main') }).finally(() => {
          if (startup === hostReady) startup = undefined
          if (workspaceRecovery === recovery) workspaceRecovery = undefined
        })
      }
      void showUpdateFailure(state).catch((error: unknown) => { console.error(error) })
    }
    return state
  }

  const readWelcomeState = async () => {
    if (backend.host === undefined || welcomeBackend === undefined) throw new Error('desktop welcome: backend unavailable')
    return welcomeBackend.read()
  }
  stopForRecovery = () => backend.close()

  const reconcileBackend = (): Promise<void> => {
    startup ??= (async () => {
      await navigateMain(applicationUrl)
      await backend.start(async () => {
        await Promise.all([manager.applyRelease(), prepareHostEnvironment()])
      })
      if (backend.host !== undefined) await openInitialWindow()
      if (backend.host !== undefined) updateJournal?.action('workspace-ready')
      // The existing Web document resumes through the boot IPC response.
    })().catch((error: unknown) => {
      updateJournal?.action('workspace-failed')
      reportFatal(error, 'main')
      throw error
    }).finally(() => { startup = undefined })
    return startup
  }

  // The fork's daily app runs from a checkout, where "an update" is a new
  // commit rather than a feed release. The checkout is resolved lazily: this
  // scope need not await, and it only matters once a check actually runs.
  let checkoutProbe: Promise<ReturnType<typeof createCheckoutProbe> | null> | undefined
  const detectPendingCheckoutUpdate = async (): Promise<CheckoutUpdateState | null> => {
    if (process.env.DSH_DESKTOP_GITHUB_MANAGED === '1') return detectManagedGithubUpdate()
    checkoutProbe ??= findCheckoutRoot(app.getAppPath())
      .then(root => root === null ? null : createCheckoutProbe(root))
      .catch(() => null)
    const probe = await checkoutProbe
    return probe === null ? null : detectCheckoutUpdate(probe)
  }

  const updates = new DesktopUpdateCoordinator(
    publishUpdate,
    async () => {
      await commandManager.idle()
      await workspaceRecovery
      await startup?.catch(() => undefined)
      const host = backend.host
      if (host === undefined) throw new DesktopUpdatePreparationError('tasks-unavailable', locale.messages.updateTasksUnavailable)
      const active = await host.updateTasks('inspect')
      const ready = desktopUpdateReadyConfirmation(locale.messages, updates.state.version ?? '', process.platform)
      const confirmation: Electron.MessageBoxOptions = {
        type: active ? 'warning' : 'info', title: locale.messages.updateTitle,
        message: active ? locale.messages.updateActiveTasks : ready.message,
        detail: active ? locale.messages.updateActiveTasksDetail : ready.detail,
        buttons: active ? [locale.messages.updateStopTasks, locale.messages.updateLater] : [locale.messages.installAndRestart],
        defaultId: 1, cancelId: 1,
      }
      if (isMandatory()) {
        if (!await mandatoryUI?.confirm(updates.state.version ?? '', active)) return false
      } else {
        const parent = currentDialogWindow()
        if (parent === undefined) return false
        const result = await updateDialog.show(parent, confirmation)
        if (result.response !== 0 || isMandatory()) return false
      }
      // The update lock rejects new HTTP requests, including analytics intake.
      await track('desktop_upgrade_install_restart_click', {})
      if (backend.host !== host) throw new DesktopUpdatePreparationError('tasks-unavailable', locale.messages.updateTasksUnavailable)
      try {
        const stillActive = await host.updateTasks('lock')
        if (stillActive && !active) throw new DesktopUpdatePreparationError('tasks-changed', locale.messages.updateTasksChanged)
        mandatoryUI?.preparingRestart(stillActive)
        // The embedded Platform document holds credentials issued by the Host that is about to stop.
        await platformView.closeAndWait()
        requireCleanStop = true
        updateStopFailure = undefined
        await backend.stop()
        updateStoppedHost = true
        // The backend's async cleanup callback can assign this after the reset above.
        const stopFailure = updateStopFailure as DesktopHostUncleanExitError | undefined
        if (stopFailure !== undefined) throw new DesktopUpdatePreparationError('stop-failed', locale.messages.updateStopFailed, stopFailure.message)
        await cloudWorkspace?.saveNavigation()
        updateJournal?.action('install-confirmed')
        shellInstallerOwnsQuit = true
      } catch (error) {
        if (!updateStoppedHost) await host.updateTasks('unlock').catch((unlockError: unknown) => { console.error(unlockError) })
        throw error
      } finally {
        requireCleanStop = false
      }
      return true
    },
    undefined, undefined, undefined,
    (success, reason) => { void track('desktop_upgrade_download_result', { is_success: success, ...reason === undefined ? {} : { error_reason: reason } }) },

    detectPendingCheckoutUpdate,
  )

  const updateSchedule = new DesktopUpdateSchedule(updates, resolveDesktopUpdateScheduleConfig(process.env))
  const managedStatusWatcher = process.env.DSH_DESKTOP_GITHUB_MANAGED === '1'
    ? watchManagedGithubStatus(process.env.DSH_DESKTOP_GITHUB_STATUS, () => {
      if (!quitting) void updateSchedule.check(false, true).catch((error: unknown) => { console.error(error) })
    })
    : undefined

  const downloadUpdate = async (version: string): Promise<DesktopUpdateState> => {
    void track('desktop_upgrade_click', {})
    updateJournal?.action('download-requested')
    const state = await updates.download(version)
    if (state.phase !== 'ready' || quitting) return state
    // Only a completed user-driven download opens this prompt; cancelling installation does not reopen it.
    // A confirmation on a hidden window would go unseen, so it waits for the next show; the mandatory
    // flow keeps its own taskbar and Dock attention instead.
    if (!isMandatory()) await windowShown()
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- A quit can begin while the show is awaited.
    if (quitting) return state
    return updates.install(version)
  }
  const windowShown = (): Promise<void> => new Promise((resolve) => {
    const window = currentDialogWindow()
    if (window === undefined || window.isDestroyed() || window.isVisible()) { resolve(); return }
    window.once('show', () => { resolve() })
    window.once('closed', () => { resolve() })
  })

  protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url)
    // Shell-owned documents live in the application bundle and never pass through the Host.
    if (url.hostname === 'shell') return serveWebDocument(request, join(app.getAppPath(), 'renderer'))
    if (url.hostname === 'app') {
      if (url.pathname === CODING_WORKER_NATIVE_PATH) return Promise.resolve(new Response(null, { status: 404 }))
      if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname.startsWith('/assets/')
        || ['/favicon.svg', '/manifest.webmanifest'].includes(url.pathname)) {
        return serveWebDocument(request, desktopWebFrontendDirectory(resources.dsh))
      }
      if (macComputer !== undefined && request.method === 'POST') {
        if (url.pathname === '/api/computer/status') return Response.json({ available: true, kind: 'mac' })
        const operation = /^\/api\/computer\/mac\/([a-z-]+)$/u.exec(url.pathname)?.[1]
        if (operation !== undefined) {
          return (async () => {
            const origin = request.headers.get('origin')
            if ((origin !== null && origin !== 'dsh-app://app') || request.headers.get('content-type') !== 'application/json'
              || cloudWorkspace?.isCloudSelected() === true || mainWindow?.isVisible() !== true) {
              return Response.json({ error: 'mac-workspace-inactive' }, { status: 403 })
            }
            try {
              const body: unknown = await request.json()
              if (cloudWorkspace?.isCloudSelected() === true || mainWindow?.isVisible() !== true) {
                return Response.json({ error: 'mac-workspace-inactive' }, { status: 403 })
              }
              return Response.json(await macComputer.panel(operation, body), { headers: { 'cache-control': 'no-store' } })
            } catch (error) {
              void error
              return Response.json({ error: 'computer-unavailable' }, { status: 409 })
            }
          })()
        }
      }
      if (backend.host === undefined || hostUrl === undefined || hostCookie === undefined) {
        return Promise.resolve(new Response(null, { status: 503 }))
      }
      return forwardWebRequest(request, hostUrl, hostCookie)
    }
    return Promise.resolve(new Response(null, { status: 404 }))
  })

  installDesktopDirectoryPicker(() => mainWindow)
  installMicrophonePermissions(session.defaultSession, () => mainWindow?.webContents)
  const shortcuts = installDesktopShortcuts(() => mainWindow, app.getPath('userData'),
    process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux', () => { refreshApplicationMenu() }, window => updateOverlays.input(window))
  app.on('will-quit', () => { shortcuts.dispose() })

  ipcMain.handle(DESKTOP_IPC.boot, async (event) => {
    assertDesktopSender(event, ['app'])
    await startup
    const host = backend.host
    if (host === undefined || hostUrl === undefined) throw new Error('Desktop Host is unavailable')
    // A failed boot spends the retry; a boot that follows any other attempt
    // restores it, so one stale revision cannot reload the window forever.
    if (!previousBootFailed) bootRetryAvailable = true
    previousBootFailed = false
    // Plugin bundle revisions follow the built artifacts, so injections are read
    // per boot: the revisions captured at Host start can name an artifact the
    // Host has already replaced, and a page that cannot load one never registers
    // the root slot. The startup list remains the fallback for a Host that
    // cannot answer.
    let current = injections
    try {
      current = await host.bootInjections()
    } catch (_error) { /* A Host that cannot answer keeps the startup list; the boot retry covers a stale one. */ }
    return { injections: current, streamBaseUrl: new URL(hostUrl).origin }
  })

  ipcMain.handle(DESKTOP_IPC.bootFailed, (event, message: unknown) => {
    assertDesktopSender(event, ['app'])
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Y Harness desktop: rejected startup failure from a non-primary frame')
    }
    if (typeof message !== 'string') throw new Error('Y Harness desktop: startup failure must be text')
    // A rebuild between the injection read and the script fetch leaves the page
    // holding a revision the Host refuses. One reload boots a fresh document
    // that re-reads them; a second failure is a real one.
    previousBootFailed = true
    if (bootRetryAvailable && !mainWindow.isDestroyed()) {
      bootRetryAvailable = false
      mainWindow.webContents.reload()
      return
    }
    reportFatal(new Error(message), 'web-boot')
  })

  ipcMain.handle(DESKTOP_IPC.browserAcquire, (event, workspace: unknown) => {
    assertProductSender(event)
    return browserGuests.acquire(event.sender, workspace)
  })
  ipcMain.handle(DESKTOP_IPC.browserRelease, (event, lease: unknown) => {
    assertProductSender(event)
    return browserGuests.release(event.sender, lease)
  })

  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['ws://127.0.0.1/*'] }, (details, callback) => {
    if (hostUrl === undefined || hostCookie === undefined || details.webContentsId !== mainWindow?.webContents.id) {
      callback({})
      return
    }
    const target = new URL(hostUrl)
    const requested = new URL(details.url)
    if (requested.host !== target.host) { callback({}); return }
    const headers = Object.fromEntries(Object.entries(details.requestHeaders).map(([name, value]) => [name.toLowerCase(), value]))
    if (headers.origin !== 'dsh-app://app') { callback({ cancel: true }); return }
    callback({ requestHeaders: { ...headers, origin: target.origin, cookie: hostCookie, 'sec-fetch-site': 'same-origin' } })
  })

  const assertMainApplication = (event: IpcMainInvokeEvent): BrowserWindow => {
    const owner = mainWindow
    if (owner === undefined || event.sender !== owner.webContents || event.senderFrame !== owner.webContents.mainFrame
      || !event.senderFrame.url.startsWith('dsh-app://app/')) throw new Error('Rejected Platform command')
    return owner
  }
  ipcMain.on(PLATFORM_IPC.bootstrap, (event) => {
    try { event.returnValue = platformView.bootstrap(event) }
    catch { event.returnValue = null }
  })
  ipcMain.handle(PLATFORM_IPC.open, (event, page: unknown, bounds: unknown) => {
    const owner = assertMainApplication(event)
    if (page !== 'usage' && page !== 'top-up') throw new Error('Invalid Platform page')
    return platformView.open(owner, page, platformBounds(bounds))
  })
  ipcMain.handle(PLATFORM_IPC.bounds, (event, bounds: unknown) => {
    assertMainApplication(event)
    platformView.setBounds(platformBounds(bounds))
  })
  ipcMain.handle(PLATFORM_IPC.close, (event) => { assertMainApplication(event); platformView.close() })
  // Only the main window may synchronize its palette with the native material.
  ipcMain.on(DESKTOP_IPC.nativeThemeSet, (event, source: unknown) => {
    if (mainWindow === undefined || event.sender !== mainWindow.webContents) return
    if (source === 'light' || source === 'dark' || source === 'system') nativeTheme.themeSource = source
  })
  ipcMain.handle(DESKTOP_IPC.localeBootstrap, async (event) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== mainWindow.webContents.mainFrame
      || new URL(event.senderFrame.url).origin !== new URL(applicationUrl).origin) {
      throw new Error('desktop welcome: rejected locale request from an unowned frame')
    }
    if (welcomeBackend === undefined) throw new Error('desktop welcome: backend unavailable')
    return { languages: systemLanguages, preference: await welcomeBackend.readLocalePreference() }
  })
  ipcMain.on(DESKTOP_IPC.localeChanged, (event, next: unknown) => {
    const window = mainWindow
    if (window === undefined || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame
      || typeof next !== 'string') return
    const current = resolveDesktopStartupLocale(next, systemLanguages)
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- Keep the guard when additional locales are enabled.
    if (current.id === locale.id) return
    locale = current
    platformView.notifyLocaleChanged()
    windowsLanguage = locale.id
    refreshApplicationMenu()
  })
  ipcMain.handle(DESKTOP_IPC.updatesStatus, (event) => {
    assertProductSender(event)
    return presentDesktopUpdate(updates.state)
  })
  ipcMain.handle(DESKTOP_IPC.deviceInfo, (event) => {
    assertProductSender(event)
    return readDeviceInfo()
  })
  ipcMain.handle(DESKTOP_IPC.onboardingApiKey, async (event) => {
    assertProductSender(event)
    return (await readWelcomeState()).hasApiKey
  })
  ipcMain.on(DESKTOP_IPC.onboardingActive, (event, active: unknown) => {
    const window = mainWindow
    if (window === undefined || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame
      || !event.senderFrame.url.startsWith(`${SCHEME}://app/`) || typeof active !== 'boolean') return
    window.setMinimumSize(active ? 960 : 520, 600)
    if (active) {
      const { width, height } = window.getBounds()
      if (width < 960) window.setSize(960, height)
    }
  })
  // The external launcher applies the update after a clean shutdown. Check
  // the target again because the supervisor can stage a new commit at any time.
  const quitForCheckoutUpdate = async (version: string | undefined): Promise<void> => {
    let restartRequest: CheckoutUpdateState | undefined
    if (process.env.DSH_DESKTOP_GITHUB_MANAGED === '1') {
      const pending = await detectManagedGithubUpdate()
      const latest = updates.state
      if (pending?.available !== true || pending.shortHead !== version
        || latest.phase !== 'available' || latest.version !== version) {
        await updateSchedule.check(true)
        return
      }
      restartRequest = pending
    }
    updateJournal?.action('quit-requested')
    managedGithubRestartRequest = restartRequest
    app.quit()
  }

  ipcMain.handle(DESKTOP_IPC.updatesOpen, async (event) => {
    assertProductSender(event)
    if (updates.state.phase === 'available' && !updates.hasUpdateSource()) return quitForCheckoutUpdate(updates.state.version)
    await openUpdatePrompt()
  })

  let promptOperation: Promise<void> | undefined
  let policyAuthenticationQueued = false
  const openUpdatePrompt = (manual = false): Promise<void> => {
    if (authenticationOperation !== undefined) {
      policyAuth?.focus(); updateDialog.focus()
    }
    let failedOperation: 'check' | 'download' | 'install' = 'check'
    promptOperation ??= Promise.resolve().then(async () => {
      if (manual) updateJournal?.action('check-requested')
      const joinedPolicyAuthentication = authenticationOperation !== undefined
      if (joinedPolicyAuthentication) await authenticatePolicy()
      if (isMandatory()) {
        mandatoryUI?.focus()
        if (manual) await Promise.all([checkPolicyManually(), updateSchedule.check(true)])
        return
      }
      let controller: AbortController | undefined
      let progress: Promise<unknown> | undefined
      try {
        if (!updates.hasUpdateSource()) {
          const state = await updateSchedule.check(true)
          if (!manual || process.env.DSH_DESKTOP_GITHUB_MANAGED !== '1') return
          if (state.phase === 'available' && state.version !== undefined) {
            const consent = await ordinaryMessageBox({ type: 'info', title: locale.messages.updateCheckTitle,
              message: formatDesktopMessage(locale.messages.updateDownloadedTitle, { version: state.version }),
              detail: locale.messages.updateDownloadedDetail,
              buttons: [locale.messages.updateInstallAndRestart, locale.messages.updateLater], defaultId: 1, cancelId: 1 })
            if (consent.response === 0 && !isMandatory()) await quitForCheckoutUpdate(state.version)
          } else if (state.phase === 'error') await showUpdateFailure(state)
          else {
            const currentBuild = await detectManagedGithubUpdate()
            await ordinaryMessageBox({ type: 'info', title: locale.messages.updateCheckTitle,
              ...(currentBuild !== null && !currentBuild.available && currentBuild.managedFailure === undefined
                ? { message: locale.messages.updateCurrent,
                  detail: formatDesktopMessage(locale.messages.updateCurrentDetail, { version: currentBuild.shortHead }) }
                : { message: locale.messages.updateManagedNotReady }) })
          }
          return
        }
        let state = updates.state
        if (manual || state.phase === 'idle' || (state.phase === 'error' && state.failedOperation === 'check')) {
          controller = new AbortController()
          ordinaryDialogs.add(controller)
          const parent = currentDialogWindow()
          progress = parent === undefined ? Promise.resolve() : updateDialog.show(parent, { type: 'info', title: locale.messages.updateCheckTitle,
            message: locale.messages.updateChecking, buttons: [locale.messages.later], cancelId: 0, signal: controller.signal })
          if (!joinedPolicyAuthentication) {
            void checkPolicyManually('deferred').catch((error: unknown) => { console.error(error) })
          }
          state = await updateSchedule.check(true)
        }
        if (isMandatory()) { mandatoryUI?.focus(); return }
        if (state.phase === 'unavailable') return
        if (state.phase === 'error' && state.failedOperation === 'check') { await showUpdateFailure(state); return }
        if (state.phase === 'idle') {
          await ordinaryMessageBox({ type: 'info', title: locale.messages.updateCheckTitle,
            message: locale.messages.updateCurrent,
            detail: formatDesktopMessage(locale.messages.updateCurrentDetail, { version: app.getVersion() }) })
          return
        }
        if (state.phase === 'ready' || (state.phase === 'error' && state.failedOperation === 'install')) {
          if (state.version !== undefined) {
            failedOperation = 'install'
            await showUpdateFailure(await updates.install(state.version))
          }
          return
        }
        if (state.phase !== 'available' && !(state.phase === 'error' && state.failedOperation === 'download')) return
        if (manual) {
          const result = await ordinaryMessageBox({ title: locale.messages.updateCheckTitle,
            message: formatDesktopMessage(locale.messages.updateAvailable, { version: state.version ?? '' }),
            detail: locale.messages.updateDetail,
            buttons: [locale.messages.updateDownload], cancelId: 1 })
          if (result.response !== 0) return
        }
        if (!isMandatory() && state.version !== undefined) {
          controller?.abort()
          failedOperation = 'download'
          await showUpdateFailure(await downloadUpdate(state.version))
        }
      } finally {
        controller?.abort()
        if (controller !== undefined) ordinaryDialogs.delete(controller)
        await progress
      }
    }).catch((error: unknown) => showUpdateFailure({ phase: 'error', failedOperation,
      message: desktopErrorState(error).message }))
      .finally(() => { promptOperation = undefined; flushQueuedPolicyAuthentication() })
    return promptOperation
  }

  let authenticationOperation: Promise<DesktopPolicyState | undefined> | undefined
  const authenticatePolicy = () => {
    if (authenticationOperation !== undefined) { policyAuth?.focus(); updateDialog.focus() }
    authenticationOperation ??= runPolicyAuthentication().finally(() => { authenticationOperation = undefined })
    return authenticationOperation
  }
  const flushQueuedPolicyAuthentication = (): void => {
    if (!policyAuthenticationQueued || promptOperation !== undefined || authenticationOperation !== undefined
      || isMandatory() || quitting) return
    policyAuthenticationQueued = false
    void authenticatePolicy().catch((error: unknown) => { console.error(error) })
  }
  const queuePolicyAuthentication = (): void => {
    if (authenticationOperation !== undefined) {
      policyAuth?.focus(); updateDialog.focus()
      return
    }
    policyAuthenticationQueued = true
    flushQueuedPolicyAuthentication()
  }
  const runPolicyAuthentication = async () => {
    if (policyAuth === undefined || mandatoryPolicy === undefined || quitting) return undefined
    const parent = mandatoryUI?.confirmationWindow ?? currentDialogWindow()
    if (parent === undefined) return undefined
    const consent = await updateDialog.show(parent, { type: 'info', title: locale.messages.policyLoginTitle,
      message: locale.messages.policyLoginRequired, buttons: [locale.messages.policyLogin, locale.messages.later], cancelId: 1 })
    if (consent.response !== 0 || isQuitting()) return undefined
    const outcome = await policyAuth.login()
    if (isQuitting() || outcome === 'cancelled') return undefined
    if (outcome === 'failed') {
      await updateDialog.show(parent, { type: 'error', title: locale.messages.policyLoginTitle,
        message: locale.messages.policyLoginFailed, buttons: [locale.messages.updateAcknowledge], cancelId: 0 })
      return undefined
    }
    // Drain a pre-login request before asking the server to evaluate the new cookies.
    await mandatoryPolicy.check('login-return')
    if (isQuitting()) return undefined
    return mandatoryPolicy.check('login-return', true)
  }

  const checkPolicyManually = async (authentication: 'immediate' | 'deferred' = 'immediate') => {
    if (authenticationOperation !== undefined) return authenticatePolicy()
    const policy = await mandatoryPolicy?.check('manual', true)
    if (policy?.error !== 'authentication-required') return policy
    if (authentication === 'immediate') return authenticatePolicy()
    queuePolicyAuthentication()
    return policy
  }

  const syncAutoDeploy = (enabled: boolean): void => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('cloud-auto-deploy')
    if (item !== undefined && item !== null) item.checked = enabled
  }
  const syncAutoDeployStatus = (status: CloudAutoDeployStatus): void => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('cloud-auto-deploy-status')
    if (item === undefined || item === null) return
    item.visible = status.state !== 'idle'
    if (status.state === 'idle') return
    const messages = currentDesktopLocale().messages
    if (status.state === 'rejected') {
      item.label = messages.cloudAutoDeployProtected
      return
    }
    const maxDateSeconds = 8_640_000_000_000_000 / 1_000
    if (status.retryAt > maxDateSeconds || status.retryAt <= Math.floor(Date.now() / 1_000)) {
      item.label = messages.cloudAutoDeployMonitoring
      return
    }
    const time = new Date(status.retryAt * 1_000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    item.label = formatDesktopMessage(messages.cloudAutoDeployWaiting, { time })
  }
  const showWorker = async (value: unknown): Promise<void> => {
    const address = await codingWorkers?.validateAddress(value)
    const window = mainWindow
    if (address === undefined || window === undefined || window.isDestroyed()) throw new Error('The worker chat is unavailable.')
    if (address.host.role === 'cloud') {
      cloudWorkspace?.openCodingWorker(address.sessionId)
    } else {
      cloudWorkspace?.showMac()
      window.webContents.send(DESKTOP_IPC.workerNavigate, address.sessionId)
    }
  }
  const showWorkerLink = (address: CodingWorkerAddress): void => {
    void showWorker(address).catch(() => {
      const messages = currentDesktopLocale().messages
      void ordinaryMessageBox({ type: 'info', title: messages.workerChatUnavailable, message: messages.workerChatUnavailable,
        buttons: [messages.updateAcknowledge] })
    })
  }
  const cloudWorkspace: DesktopCloudWorkspace | undefined = process.platform === 'darwin'
    ? new DesktopCloudWorkspace(join(app.getPath('userData'), 'cloud-workspace.json'),
      () => currentDesktopLocale().messages, () => {
        void dialog.showMessageBox({ type: 'warning', message: currentDesktopLocale().messages.cloudPreferenceError })
      }, new DesktopCloudVault(fileURLToPath(new URL('./preload-cloud-vault.cjs', import.meta.url)),
        join(app.getAppPath(), 'renderer'), () => currentDesktopLocale().messages), () => { macComputer?.revoke() }, macFiles,
      syncAutoDeploy, syncAutoDeployStatus, undefined, cloudMacRelay, () => {
        codingWorkers?.connectionChanged()
      }, showWorkerLink)
    : undefined
  const codingWorkers = cloudWorkspace === undefined ? undefined : new DesktopCodingWorkers((role) => {
    if (role === 'cloud') return cloudWorkspace.codingWorkerEndpoint()
    const host = backend.host
    const url = hostUrl
    const cookie = hostCookie
    if (host === undefined || url === undefined || cookie === undefined) return undefined
    return codingWorkerEndpoint(host, url, cookie, () => backend.host === host && hostUrl === url && hostCookie === cookie)
  })
  if (codingWorkers !== undefined) {
    const assertWorkerDesk = (event: Electron.IpcMainInvokeEvent): void => {
      assertDesktopSender(event, ['app'])
      if (mainWindow === undefined || event.sender !== mainWindow.webContents
        || event.senderFrame !== mainWindow.webContents.mainFrame || cloudWorkspace?.isCloudSelected() === true
        || !mainWindow.isVisible()) throw new Error('The Mac worker desk is inactive.')
    }
    ipcMain.handle(DESKTOP_IPC.workerInventory, (event) => {
      assertWorkerDesk(event)
      return codingWorkers.inventory()
    })
    ipcMain.handle(DESKTOP_IPC.workerLaunch, (event, request: unknown) => {
      assertWorkerDesk(event)
      return codingWorkers.launch(request)
    })
    ipcMain.handle(DESKTOP_IPC.workerOpen, (event, address: unknown) => {
      assertWorkerDesk(event)
      return showWorker(address)
    })
    app.on('will-quit', () => { codingWorkers.dispose() })
  }

  const automaticCheck = (): void => {
    if (!quitting) void mandatoryPolicy?.check('foreground-or-resume').catch((error: unknown) => { console.error(error) })
    if (!quitting) void updateSchedule.check().catch((error: unknown) => { console.error(error) })
  }
  powerMonitor.on('resume', automaticCheck)
  powerMonitor.on('resume', () => { cloudWorkspace?.resumeMacRelays() })
  powerMonitor.on('unlock-screen', () => { cloudWorkspace?.resumeMacRelays() })
  app.on('will-quit', () => {
    managedStatusWatcher?.close()
    updateSchedule.dispose()
    powerMonitor.off('resume', automaticCheck)
    updates.dispose()
    void cloudWorkspace?.dispose()
  })

  const applicationIconPath = development ? join(app.getAppPath(), 'resources', 'icon-windows.png')
    : join(process.resourcesPath, 'icon.png')
  app.setAboutPanelOptions({
    applicationName: currentDesktopLocale().messages.aboutProduct,
    applicationVersion: app.getVersion(),
    // The release has no separate build number; omit Electron's bundle version.
    version: '',
    copyright: '',
    iconPath: applicationIconPath,
  })
  // A custom application menu replaces Electron's default menu, so macOS needs
  // its standard menus and application hide commands declared explicitly.
  // Keep app.name stable: Electron derives its default userData directory from it.
  const darwin = process.platform === 'darwin'
  const platformMenus = (): MenuItemConstructorOptions[] => darwin
    ? [shortcuts.fileMenu(currentDesktopLocale().messages), { role: 'editMenu' }, {
      label: currentDesktopLocale().messages.cloudWorkspace,
      submenu: [
        { label: currentDesktopLocale().messages.workspaceOpenMac, click: () => { cloudWorkspace?.showMacWorkspace() } },
        { label: currentDesktopLocale().messages.workspaceOpenCloud, click: () => { cloudWorkspace?.showCloudWorkspace() } },
        { label: currentDesktopLocale().messages.workspaceCheckUpdates, click: () => {
          if (cloudWorkspace?.isCloudSelected()) void cloudWorkspace.deployCloudUpdate()
          else void openUpdatePrompt(true)
        } },
        { id: 'cloud-auto-deploy', label: currentDesktopLocale().messages.cloudAutoDeploy, type: 'checkbox',
          checked: cloudWorkspace?.isAutoDeployEnabled() ?? false, click: (item) => {
            const enabling = cloudWorkspace?.setAutoDeploy(item.checked)
            if (enabling === undefined) item.checked = false
            else void enabling.then((enabled) => { item.checked = enabled })
          } },
        { id: 'cloud-auto-deploy-status', label: currentDesktopLocale().messages.cloudAutoDeployMonitoring,
          enabled: false, visible: false },
        { label: currentDesktopLocale().messages.cloudSettings, click: () => { cloudWorkspace?.showSettings() } },
        { label: currentDesktopLocale().messages.cloudVault, click: () => {
          if (cloudWorkspace?.showVault() === false) {
            void dialog.showMessageBox({ message: currentDesktopLocale().messages.cloudVaultConnectionRequired })
          }
        } },
        { type: 'separator' },
        {
          label: currentDesktopLocale().messages.macCloudComputerMenu,
          submenu: [
            { label: currentDesktopLocale().messages.macCloudComputerStop, click: () => { cloudMac?.revoke() } },
            { label: currentDesktopLocale().messages.macCloudComputerScreenSettings, click: () => {
              void mac?.openSettings('screenRecording').catch((error: unknown) => { console.error(error) })
            } },
            { label: currentDesktopLocale().messages.macCloudComputerInputSettings, click: () => {
              void mac?.openSettings('accessibility').catch((error: unknown) => { console.error(error) })
            } },
          ],
        },
        { label: currentDesktopLocale().messages.macFilesRevoke, click: () => {
          const revoked = macFiles?.revoke() ?? false
          void dialog.showMessageBox({
            message: revoked
              ? currentDesktopLocale().messages.macFilesRevoked
              : currentDesktopLocale().messages.macFilesNoGrant,
          })
        } },
      ],
    }, { role: 'windowMenu' }]
    : [{ role: 'editMenu' }]
  const hideCommands: MenuItemConstructorOptions[] = darwin
    ? [{ role: 'hide', label: currentDesktopLocale().messages.hideApplication },
      { role: 'hideOthers', label: currentDesktopLocale().messages.hideOtherApplications },
      { role: 'unhide', label: currentDesktopLocale().messages.showAllApplications }, { type: 'separator' }]
    : []
  const applicationItems = (): MenuItemConstructorOptions[] => [
    // Windows has no system About panel; Electron's fallback is a plain
    // message box, so the shell shows its own dimmed dialog instead.
    process.platform === 'win32'
      ? { label: currentDesktopLocale().messages.aboutMenu,
        click: () => { void showAbout().catch((error: unknown) => { console.error(error) }) } }
      : { label: currentDesktopLocale().messages.aboutMenu, role: 'about' },
    { type: 'separator' },
    { label: currentDesktopLocale().messages.checkUpdatesMenu, click: () => { void openUpdatePrompt(true) } },
    ...process.platform === 'darwin' || process.platform === 'win32'
      ? [{ label: currentDesktopLocale().messages.cliCommandMenu, click: () => { void commandManager.show() } }] : [],
    ...development ? [
      { type: 'separator' as const },
      { label: currentDesktopLocale().messages.reloadPageMenu, role: 'reload' as const },
      { label: currentDesktopLocale().messages.restartAppHostMenu, click: () => {
        if (quitting) return
        app.relaunch()
        quitWithoutConfirmation()
      } },
    ] : [],
    { type: 'separator' },
    ...hideCommands,
    { role: 'quit', ...(darwin ? { label: currentDesktopLocale().messages.quitApplication }
      : process.platform === 'win32' ? { label: currentDesktopLocale().messages.exitApplication } : {}) },
  ]
  const devToolsItems: MenuItemConstructorOptions[] = [
    { role: 'toggleDevTools', visible: false },
    { role: 'toggleDevTools', visible: false, accelerator: 'F12' },
  ]
  const refreshApplicationMenu = (): void => {
    Menu.setApplicationMenu(Menu.buildFromTemplate(process.platform === 'win32' ? devToolsItems : [{
      label: darwin ? process.env.DSH_CLIENT_DISPLAY_NAME ?? app.name : currentDesktopLocale().messages.application,
      submenu: [...applicationItems(), ...devToolsItems],
    }, ...platformMenus()]))
    syncAutoDeployStatus(cloudWorkspace?.getAutoDeployStatus() ?? { state: 'idle' })
    tray?.relabel()
  }
  refreshApplicationMenu()
  const trayIconPath = development ? join(app.getAppPath(), 'resources', 'tray-windows.ico') : join(process.resourcesPath, 'tray.ico')
  if (process.platform === 'win32') {
    // The tray is the way back to a hidden window; without it, relaunching the application still focuses it.
    try {
      tray = new DesktopTray({ iconPath: trayIconPath, locale: currentDesktopLocale,
        open: () => { focusPrimaryWindow() }, quit: () => { app.quit() } })
    } catch (error) { console.warn('desktop tray: unavailable', error) }
  }
  const backgroundNotice = process.platform === 'win32'
    ? new DesktopBackgroundNotice({ markerPath: join(app.getPath('userData'), 'background-close-confirmed'),
      locale: () => locale, show: ordinaryMessageBox, focus: () => { updateDialog.focus() } })
    : undefined
  const quitConfirmation = new DesktopQuitConfirmation({
    locale: () => locale,
    inspect: () => backend.host?.inspectQuit(),
    // No owner window: a hidden window stays hidden and the native box is its own top-level window.
    show: options => dialog.showMessageBox(options),
    // macOS raises the open alert with the application; Electron exposes no handle to the Windows task
    // dialog, so a repeated request there only joins the open decision.
    focus: () => { if (process.platform === 'darwin') app.focus({ steal: true }) },
    // The task dialog draws its main icon at the system icon size; the multi-size ICO yields that
    // size directly, where the 1024 px PNG would be scaled down by GDI.
    ...(process.platform === 'win32' ? { icon: nativeImage.createFromPath(trayIconPath) } : {}),
  })

  if (process.platform === 'win32') {
    ipcMain.handle(DESKTOP_IPC.windowsMenu, (event, name: unknown, x: unknown, y: unknown) => {
      assertDesktopSender(event, ['app'])
      if (mainWindow === undefined || event.sender !== mainWindow.webContents
        || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('desktop menu: rejected sender')
      if ((name !== 'application' && name !== 'edit')
        || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)
        || x < 0 || y < 0 || x > 100_000 || y > 100_000) throw new Error('desktop menu: invalid popup request')
      const window = mainWindow
      // Editor-owned history listens to key events rather than Chromium's native undo stack.
      const editItem = (label: string, keyCode: string, modifiers: Array<'control'>, accelerator?: string): MenuItemConstructorOptions => ({
        label,
        ...(accelerator === undefined ? {} : { accelerator }),
        click: () => {
          shortcuts.sendEditingKey(keyCode, modifiers)
        },
      })
      const items: MenuItemConstructorOptions[] = name === 'application' ? applicationItems() : [
        editItem(currentDesktopLocale().messages.undo, 'Z', ['control'], 'Ctrl+Z'),
        editItem(currentDesktopLocale().messages.redo, 'Y', ['control'], 'Ctrl+Y'),
        { type: 'separator' },
        editItem(currentDesktopLocale().messages.cut, 'X', ['control'], 'Ctrl+X'),
        editItem(currentDesktopLocale().messages.copy, 'C', ['control'], 'Ctrl+C'),
        editItem(currentDesktopLocale().messages.paste, 'V', ['control'], 'Ctrl+V'),
        editItem(currentDesktopLocale().messages.delete, 'Delete', []),
        { type: 'separator' },
        editItem(currentDesktopLocale().messages.selectAll, 'A', ['control'], 'Ctrl+A'),
      ]
      const zoom = mainWindow.webContents.getZoomFactor()
      return new Promise<void>((resolve) => {
        Menu.buildFromTemplate(items).popup({ window, x: Math.round(x * zoom), y: Math.round(y * zoom), callback: resolve })
      })
    })
    ipcMain.on(DESKTOP_IPC.windowsAppearance, (event, language: unknown, color: unknown, symbolColor: unknown) => {
      if (mainWindow === undefined || event.sender !== mainWindow.webContents
        || event.senderFrame !== mainWindow.webContents.mainFrame) return
      if (!event.senderFrame.url.startsWith(`${SCHEME}://app/`)) return
      if (typeof language === 'string' && /^[a-zA-Z]+(?:-[a-zA-Z0-9]+)*$/u.test(language)) {
        windowsLanguage = language
      }
      // Empty colors precede client stylesheet installation; only CSS color values cross IPC.
      const validColor = (value: unknown): value is string => typeof value === 'string'
        && /^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\))$/iu.test(value)
      if (validColor(color) && validColor(symbolColor)) mainWindow.setTitleBarOverlay({ color, symbolColor })
    })
  }

  const hideMainWindow = (window: BrowserWindow): void => {
    if (process.platform === 'darwin' && window.isFullScreen()) {
      // Hiding a fullscreen window leaves an empty black space; leave fullscreen first.
      window.once('leave-full-screen', () => { if (!window.isDestroyed()) window.hide() })
      window.setFullScreen(false)
    } else {
      window.hide()
    }
  }
  const createMainWindow = (): BrowserWindow => {
    const window = createWindow(appPreload, false, true)
    mainWindow = window
    if (codingWorkers !== undefined) window.webContents.on('will-navigate', (event, url) => {
      if (cloudWorkspace?.isCloudSelected() === true || !window.isVisible()) return
      const worker = workerLinkAddress(`${SCHEME}://app`, url)
      if (worker === undefined) return
      event.preventDefault()
      showWorkerLink(worker)
    })
    browserGuests.bind(window, (guest, name) => shortcuts.attachGuest(window, guest, name))
    shortcuts.attach(window)
    window.on('focus', automaticCheck)
    if (macComputer !== undefined) {
      window.on('close', () => { cloudMac?.revoke() })
      window.on('hide', () => { cloudMac?.revoke() })
      window.on('minimize', () => { cloudMac?.revoke() })
      window.on('close', () => { macComputer.revoke() })
      window.on('hide', () => { macComputer.revoke() })
      window.on('minimize', () => { macComputer.revoke() })
      window.webContents.on('render-process-gone', () => { macComputer.revoke() })
      window.webContents.on('did-start-navigation', (navigation) => {
        if (navigation.isMainFrame && !navigation.isSameDocument) macComputer.revoke()
      })
    }
    // Closing hides: the page and the Host keep running, and the next show resumes the same document.
    window.on('close', (event) => {
      if (quitting || shellInstallerOwnsQuit || sessionEnding) return
      event.preventDefault()
      if (updateDialog.isOpen) { updateDialog.focus(); return }
      const hide = (): void => {
        if (!quitting && !shellInstallerOwnsQuit && !sessionEnding && !window.isDestroyed()) hideMainWindow(window)
      }
      if (backgroundNotice === undefined) hide()
      else backgroundNotice.close(hide)
    })
    if (process.platform === 'win32') {
      // Shutdown, restart, and log-off must not wait on a confirmation. query-session-end is only a
      // question that another application can veto without any follow-up message, so it does not count.
      window.on('session-end', () => { sessionEnding = true })
    } else {
      // The macOS power-off notification arrives before the terminate request; a cancelled shutdown
      // leaves the process running, and user attention on the window shows the session continues.
      window.on('focus', () => { sessionEnding = false })
      window.on('show', () => { sessionEnding = false })
    }
    window.on('closed', () => { if (mainWindow === window) mainWindow = undefined })
    window.webContents.on('console-message', (details) => {
      if (details.level !== 'error') return
      rendererConsole.push(`${details.sourceId}:${String(details.lineNumber)} ${details.message}`)
    })
    window.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (isMainFrame && code !== -3 && !quitting && !window.isDestroyed()) {
        reportFatal(new Error(`Desktop page failed to load: ${url} (${String(code)}: ${description})`), 'renderer')
      }
    })
    window.webContents.on('preload-error', (_event, _path, error) => {
      if (!quitting && !window.isDestroyed()) reportFatal(error, 'renderer')
    })
    window.webContents.on('render-process-gone', (_event, details) => {
      navigation = undefined
      if (!quitting && !window.isDestroyed() && details.reason !== 'clean-exit') {
        reportFatal(new Error(`Desktop renderer exited: ${details.reason}`), 'renderer')
      }
    })
    return window
  }
  const enterWorkspace = async (): Promise<void> => {
    if (quitting) return
    const window = mainWindow ?? createMainWindow()
    await navigateMain(applicationUrl)
    if (isQuitting() || recovery.active || window.isDestroyed()) return
    cloudWorkspace?.attach(window)
    window.show()
    enteredWorkspace = true
    if (raiseAfterUpdate) {
      raiseAfterUpdate = false
      window.moveTop()
      window.focus()
    }
    if (development && process.env.DSH_DESKTOP_OPEN_DEVTOOLS !== '0') {
      window.webContents.openDevTools({ mode: 'detach' })
    }
  }

  const openInitialWindow = async (): Promise<void> => {
    if (quitting || recovery.active) return
    if (welcomeBackend === undefined) throw new Error('desktop startup: backend unavailable')
    const preference = await welcomeBackend.readLocalePreference()
    if (isQuitting() || backend.state.phase !== 'ready') return
    locale = resolveDesktopStartupLocale(preference, systemLanguages)
    windowsLanguage = locale.id
    refreshApplicationMenu()
    await enterWorkspace()
  }
  focusPrimaryWindow = () => {
    if (quitting) return
    if (isMandatory()) { mandatoryUI?.focus(); return }
    const window = mainWindow
    if (window === undefined || window.isDestroyed()) {
      try { createMainWindow() } catch (error) { reportFatal(error, 'main'); return }
      void (backend.state.phase === 'ready' ? openInitialWindow() : navigateMain(applicationUrl)).catch((error: unknown) => { reportFatal(error, 'main') })
      return
    }
    // Do not reveal the workspace before startup finishes.
    if (window === mainWindow && !enteredWorkspace) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }

  if (app.isPackaged || process.env.DSH_DESKTOP_DEV_APP === '1') app.setAsDefaultProtocolClient('dsh')
  app.on('open-url', (event, url) => {
    event.preventDefault()
    if (url === 'dsh://open' || url === 'dsh://open/') focusPrimaryWindow()
  })

  app.on('activate', (_event, hasVisibleWindows) => {
    if (!hasVisibleWindows) focusPrimaryWindow()
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  if (process.platform !== 'win32') powerMonitor.on('shutdown', () => { sessionEnding = true })
  const finishQuit = (): void => {
    const restartRequest = managedGithubRestartRequest
    managedGithubRestartRequest = undefined
    quitting = true
    shuttingDown = true
    managedStatusWatcher?.close()
    updateJournal?.action('quit-requested')
    quitConfirmation.dispose()
    const closeCloud = cloudWorkspace?.dispose()
    backgroundNotice?.dispose()
    tray?.dispose()
    stopAccount?.()
    if (mainWindow !== undefined && !mainWindow.isDestroyed()) mainWindow.hide()
    updateSchedule.dispose()
    updateDialog.dispose()
    mandatoryUI?.dispose()
    const writeRestartRequest = restartRequest === undefined
      ? Promise.resolve()
      : requestManagedGithubRestart(restartRequest).catch((error: unknown) => { console.error(error) })
    void writeRestartRequest.then(() => Promise.all([
      closeCloud, Promise.resolve(mandatoryPolicy?.dispose()).then(() => policyAuth?.dispose()), backend.close(),
      // A Platform cleanup failure is logged without cutting the remaining Host shutdown short.
      platformView.dispose().catch((error: unknown) => { console.error(error) }),
    ])).catch((error: unknown) => { console.error(error) }).finally(() => { app.quit() })
  }
  app.on('before-quit', (event) => {
    if (shellInstallerOwnsQuit) {
      managedGithubRestartRequest = undefined
      shuttingDown = true
      managedStatusWatcher?.close()
      quitConfirmation.dispose()
      backgroundNotice?.dispose()
      updateJournal?.action('quit-requested')
      tray?.dispose()
      updateDialog.dispose()
      mandatoryUI?.dispose()
      // Installation preparation already awaited Platform storage cleanup.
      void platformView.dispose().catch((error: unknown) => { console.error(error) })
      return
    }
    if (quitting) return
    event.preventDefault()
    if (skipQuitConfirmation || sessionEnding) { finishQuit(); return }
    void quitConfirmation.confirm().then((approved) => {
      if (quitting || shellInstallerOwnsQuit) { managedGithubRestartRequest = undefined; return }
      if (approved) { finishQuit(); return }
      managedGithubRestartRequest = undefined
    }).catch((error: unknown) => { console.error(error); if (!quitting && !shellInstallerOwnsQuit) finishQuit() })
  })

  mainWindow = createMainWindow()
  const manifest: unknown = JSON.parse(await readFile(join(app.getAppPath(), 'package.json'), 'utf8'))
  if (typeof manifest !== 'object' || manifest === null) throw new Error('desktop policy: invalid application manifest')
  const developmentPolicy = app.isPackaged ? undefined : process.env.DSH_DESKTOP_MANDATORY_UPDATE_CONFIG
  const policyInput: unknown = app.isPackaged
    ? ('dshMandatoryUpdatePolicy' in manifest ? manifest.dshMandatoryUpdatePolicy : undefined)
    : developmentPolicy === undefined ? undefined : JSON.parse(developmentPolicy) as unknown
  const policyConfig = resolveDesktopPolicyConfig(policyInput, !app.isPackaged)
  if (policyConfig !== undefined) {
    if (policyConfig.authentication === 'feishu-test') {
      policyAuth = new DesktopPolicyTestAuth(policyConfig.origin, policyConfig.allowedAuthOrigins, locale,
        () => mandatoryUI?.confirmationWindow ?? currentDialogWindow(),
        (event) => { console.info(`desktop policy authentication: ${event}`); updateJournal?.action(`policy-login-${event}`) })
    }
    if (!['win32', 'darwin'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch)) throw new Error('desktop policy: unsupported platform')
    let wasBlocking = false
    mandatoryPolicy = new DesktopMandatoryUpdatePolicy(policyConfig, {
      platform: process.platform as 'win32' | 'darwin', arch: process.arch as 'x64' | 'arm64',
      bundledDshVersion: app.isPackaged ? readDesktopRuntime(resources.dsh).release.version : app.getVersion(),
    }, (state) => {
      if (state.error !== 'authentication-required') policyAuthenticationQueued = false
      if (state.blocking) {
        for (const controller of ordinaryDialogs) controller.abort()
        if (!wasBlocking) updateDialog.cancel()
      }
      mandatoryUI?.sync()
      if (state.blocking && !wasBlocking) void updateSchedule.check(false, true).catch((error: unknown) => { console.error(error) })
      wasBlocking = state.blocking
    }, policyAuth?.request, () => desktopClientMetadata(locale.id))
    const policy = mandatoryPolicy
    mandatoryUI = new DesktopMandatoryUpdateWindow({
      overlays: updateOverlays,
      preload: fileURLToPath(new URL('./preload-mandatory.cjs', import.meta.url)), locale,
      allowedPageOrigins: policyConfig.allowedPageOrigins, parent: () => mainWindow,
      policy: () => policy.state, update: () => updates.state,
      refresh: async () => { await Promise.all([checkPolicyManually(), updateSchedule.check(true)]) },
      download: downloadUpdate, install: version => updates.install(version),
    })
    void mandatoryPolicy.check('launch').then((state) => {
      if (app.isPackaged && state.error === 'authentication-required' && !isQuitting()) queuePolicyAuthentication()
    }).catch((error: unknown) => { console.error(error) })
  }
  automaticCheck()
  await reconcileBackend().catch(() => undefined)
  // Window lifecycle callbacks run while backend startup is pending.
  if (isQuitting()) return
  const window = currentMainWindow()
  if (window !== undefined && development && process.env.DSH_DESKTOP_OPEN_DEVTOOLS !== '0') {
    window.webContents.openDevTools({ mode: 'detach' })
  }
  publishUpdate(updateState)
}

const ownsDesktopInstance = claimDesktopSingleInstance(app, () => { focusPrimaryWindow() })

if (ownsDesktopInstance) void app.whenReady().then(main).catch(async (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(error)
  const diagnosticFile = process.env.DSH_DESKTOP_DIAGNOSTIC_FILE
  if (diagnosticFile !== undefined) {
    await writeFile(diagnosticFile, `${error instanceof Error ? error.stack ?? message : message}\n`).catch(() => undefined)
  }
  reportFatal(error, 'main')
}).catch((error: unknown) => {
  console.error(error)
  app.exit(1)
})
