/**
 * @yharness/web-app — the browser-surface bundle's runtime glue plugin
 * plus the bundle patch (`cordis.patch.yml`, declared by the `dsh.bundle.patch`
 * manifest field). The plugin owns the browser-surface glue: it resolves
 * the built frontend dist (workspace knowledge of this bundle, never user
 * config), mounts the `frontend-static` fallback owner over it, registers the
 * harness-source and web-surface prompt sections, the bash-visible web runtime
 * variable, the process-token URL line, and the default-browser handoff. An
 * advertised `publicUrl` replaces the published root — the loopback URL
 * otherwise. App command-line values arrive through the `webStartup` service
 * expressions in the bundle patch.
 * @module @yharness/web-app
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { networkInterfaces } from 'node:os'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import type { Context } from '@yharness/cordis'
import z from '@yharness/schemastery'
import { addHarnessSourceSection, auditStartupEntries } from '@yharness/app-boot'
import type {} from '@yharness/agent-preset-registry'
import type {} from '@yharness/client-connection'
import * as FrontendStatic from '@yharness/host-frontend-static'
import { launchedThroughSsh, launchEnvironmentOf } from '@yharness/launch-environment'
import { scrubbedParentEnv } from '@yharness/subprocess'
import type { Entry } from '@yharness/cordis-plugin-loader'
import type {} from '@yharness/host-webserver'
import type {} from '@yharness/shell-env'
import { parsePublicUrl } from './public-url.ts'
import { computerRoutes } from './computer-api.ts'
import * as ComputerTool from './computer-tool.ts'
import { VpsComputer } from './computer.ts'
import { MacComputerBridge } from './mac-computer.ts'
import { MacFilesRelay, MacFilesRelayClient, macFilesPresetAllowed, macFilesRoutes, registerMacFilesTool } from './mac-files.ts'
import { mountVpsBots } from './vps-bots.ts'
import type { VpsServiceAccess } from './vps-services.ts'
import type { VpsJournalConfig } from './vps-journal.ts'
import { mountVpsVaultRequests, submitAutomaticVpsLogin, VPS_VAULT_REQUEST_SOCKET, vpsVaultAccessRoute } from './vps-vault-requests.ts'
import { mountProviderKeyCopy } from './provider-key-copy.ts'
import type { VpsVaultRequestsConfig } from './vps-vault-requests.ts'
import type { VpsIsolatedBrowserConfig } from './vps-isolated-browser.ts'
import type { AutomaticVpsBrowserLogin } from './vps-browser-login.ts'

/** Stable Cordis plugin name. */
export const name = 'web-app'

/** This Y Harness installation's root, from either this package's source or built entry. */
const SOURCE_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
const ANNOUNCED_ROOTS = new WeakSet<Context>()
const CLOUD_STARTUP_TIMING_INTERVAL_MS = 1_000
const CLOUD_STARTUP_TIMING_SLOW_MS = 2_000
const CLOUD_STARTUP_TIMING_MAX_ENTRIES = 8
const SAFE_CLOUD_ENTRY_NAME = /^@yharness\/[a-z0-9][a-z0-9-]{0,63}$/u

/** Runtime service that releases Web rows after bind-dependent values resolve. */
const WEB_RUNTIME_SERVICE = 'webRuntime'
const COMPUTER_PRESETS = /^(?:standard|cordis|ptc)$/u

/** Services required before the web runtime can mount. */
export const inject = ['webServer']

/** Plugin config: composed deployment settings plus per-invocation command-line values. */
export interface Config {
  /** Permit default-browser handoff after the Loader tree settles; an SSH launch suppresses it. */
  openBrowser: boolean
  /** Print the URL line on activation; a non-interactive layer can turn it off. */
  printUrl: boolean
  /**
   * Register the model-visible surface context (the `app:web-surface` prompt
   * section and the `DSH_WEB_URL` bash variable). A one-shot non-interactive
   * layer can turn it off when its user is not in the GUI, so the
   * orientation text would be false.
   */
  surfaceContext: boolean
  /**
   * Canonical HTTP(S) root to advertise in the printed and opened URL,
   * `DSH_WEB_URL`, and the web-surface orientation, e.g.
   * `https://app.example/ui/`, normalized to end in `/`. Advertisement only;
   * see [public deployments](../README.md#public-deployments). Absent or YAML
   * `null` advertises the loopback URL.
   */
  publicUrl?: string
  /** Explicit `--trusted-host` authorities from this invocation. */
  trustedHosts: string[]
  /** Rootless computers assigned to Bots by the private VPS installation. */
  botComputers?: {
    /** Owner-only runtime root for the installation. */
    root: string
    /** Locally built desktop image. */
    image: string
    /** Exact Bot ids assigned isolated VPS Computers. Omit or use null to assign every Bot. */
    bots?: string[] | null
    /** Exact selected Bot ids that receive only a private Computer, not a VPS workspace. */
    desktopOnlyBots?: string[]
    /** Give Bots outside an explicit allowlist a private desktop, terminal, and file panel while preserving their Session workspace. */
    desktopForUnlistedBots?: boolean
    /** Default shared workspace access. Omit to default off, or set null to disable sharing and owner changes. */
    sharedWorkspace?: {
      /** Exact default participants. Omit or use null for the Bots selected by botComputers.bots. */
      bots?: string[] | null
    } | null
    /** Direct file transfer limits for Bot workspaces. */
    uploads?: {
      /** Largest allowed file in bytes. */
      maxBytes?: number
      /** Free destination space to retain in bytes. */
      reserveBytes?: number
      /** Maximum transfer lifetime in milliseconds. */
      timeoutMs?: number
    }
    /** Exact private Computer Bots with outbound network access. Omit or use null to keep the Firefox defaults. */
    network?: {
      /** Private Computer Bot ids. An empty list keeps all private desktops and terminals offline. */
      bots: string[]
    } | null
    /** Firefox for selected private Computer Bots. */
    browser?: {
      /** Exact Bot ids allowed to run the browser desktop. */
      bots: string[]
      /** Locally built browser desktop image. */
      image: string
      /** Absolute path to the prepared owner-only browser policy. */
      seccompProfile: string
    } | null
    /** Cloud-managed browser broker for selected private Computer Bots. */
    isolatedBrowser?: VpsIsolatedBrowserConfig | null
  } | null
  /** Exact Linux service grants, selected by the VPS owner. */
  vpsServices?: VpsServiceAccess[]
  /** Private read-only journal socket and its owner Bot allowlist. */
  vpsJournal?: VpsJournalConfig | null
  /** Vault request broker configuration. Linux with managed Bot computers uses the local Vault unless explicitly disabled. */
  vpsVaultRequests?: VpsVaultRequestsConfig | null
  /** Opt in to the private Linux desktop using its X display and owner-only authority file. */
  computer?: {
    /** Local X11 display identifier for the private desktop. */
    display: string
    /** Absolute path to the file that authenticates the private display. */
    authorityPath: string
  } | null
}

export const Config: z<Config> = z.object({
  openBrowser: z.boolean().default(true),
  printUrl: z.boolean().default(true),
  surfaceContext: z.boolean().default(true),
  publicUrl: z.transform(z.string(), value => parsePublicUrl(value).href),
  trustedHosts: z.array(String).default([]),
  botComputers: z.union([
    z.object({
      root: z.string().required(),
      image: z.string().required(),
      bots: z.union([z.array(String), z.const(null)]),
      desktopOnlyBots: z.array(String),
      desktopForUnlistedBots: z.boolean(),
      sharedWorkspace: z.union([z.object({ bots: z.union([z.array(String), z.const(null)]) }), z.const(null)]),
      network: z.union([z.object({ bots: z.array(String).required() }), z.const(null)]),
      uploads: z.object({ maxBytes: z.number(), reserveBytes: z.number(), timeoutMs: z.number() }),
      browser: z.union([
        z.object({
          bots: z.array(String).required(),
          image: z.string().required(),
          seccompProfile: z.string().required(),
        }),
        z.const(null),
      ]),
      isolatedBrowser: z.union([
        z.object({
          socketPath: z.string().required(),
          bots: z.array(String).required(),
          ownerRosterPath: z.string(),
          sharedBots: z.array(String),
          savedLogins: z.boolean(),
        }),
        z.const(null),
      ]),
    }),
    z.const(null),
  ]),
  vpsServices: z.array(z.object({
    unit: z.string().required(),
    scope: z.union(['system', 'user'] as const).required(),
    bots: z.array(String).required(),
    restart: z.boolean(),
  })),
  vpsVaultRequests: z.union([
    z.object({
      socketPath: z.string().required(),
      sharedRequests: z.boolean(),
      grants: z.union([
        z.array(z.object({
          bot: z.string().required(),
          unit: z.string().required(),
          name: z.string().required(),
        })),
        z.const(null),
      ]).default(null),
    }),
    z.const(null),
  ]),
  vpsJournal: z.union([
    z.object({
      socketPath: z.string().required(),
      bots: z.array(String).required(),
      timeoutMs: z.number(),
      maxBytes: z.number(),
      maxEntries: z.number(),
    }),
    z.const(null),
  ]),
  computer: z.union([
    z.object({
      display: z.string().required(),
      authorityPath: z.string().required(),
    }),
    z.const(null),
  ]),
})

/** Bind-dependent Web values shared by the trust fence and URL display. */
export interface WebRuntimeValues {
  /** LAN IPv4 literals sampled once when the server binds all interfaces. */
  lanAddresses: string[]
  /** LAN literals followed by explicit invocation authorities. */
  trustedHosts: string[]
}

/** Environment variable naming the advertised URL of this Web GUI. */
const DSH_WEB_URL = 'DSH_WEB_URL' as const

// Display-only mirror of the webserver schema's loopback host: the address the
// local URL always prints. Not a source of truth — the schema is.
const LOOPBACK_HOST = '127.0.0.1'
/** The webserver schema's all-interfaces bind literal. */
const ALL_INTERFACES_HOST = '0.0.0.0'

const BROWSER_OPENER_MODULE = import.meta.resolve('open')

const BROWSER_OPENER_PROGRAM = `
try {
  const { default: open } = await import(${JSON.stringify(BROWSER_OPENER_MODULE)})
  const launcher = await open(process.argv[1])
  if (process.platform === 'win32') {
    // open resolves at PowerShell spawn; keep it referenced until that launcher hands the URL to Windows.
    const code = launcher.exitCode ?? await new Promise((resolve, reject) => {
      function onError(error) {
        launcher.off('close', onClose)
        reject(error)
      }
      function onClose(code) {
        launcher.off('error', onError)
        resolve(code)
      }
      launcher.ref()
      launcher.once('error', onError)
      launcher.once('close', onClose)
    })
    if (code !== 0) throw new Error('browser operating-system launcher exited with code ' + String(code))
  }
  process.exitCode = 0
} catch (error) {
  // The parent turns this exit into the manual-URL warning.
  console.error(error)
  process.exitCode = 1
}
`

/**
 * Resolve one LAN-trust snapshot from the active server bind.
 *
 * Derived entries are port-less IP literals: DNS rebinding needs an
 * attacker-controlled name, while an IP-literal Host is safe on any port and
 * an OS-assigned port is unknowable before bind.
 * @param bindHost - the active webserver bind host.
 * @param extra - explicit `--trusted-host` values, in argument order.
 * @returns the LAN display addresses and invocation-derived fence authorities.
 */
export function resolveLanTrust(bindHost: string, extra: readonly string[]): WebRuntimeValues {
  const lanAddresses = bindHost === ALL_INTERFACES_HOST
    ? Object.values(networkInterfaces()).flat()
      .filter((iface): iface is NonNullable<typeof iface> => iface !== undefined && iface.family === 'IPv4' && !iface.internal)
      .map(iface => iface.address)
    : []
  return { lanAddresses, trustedHosts: [...lanAddresses, ...extra] }
}

/** Model-visible orientation and acceptance boundary for sessions created through `yharness web`. */
function webSurfacePrompt(webUrl: string): string {
  const updateContract = 'The client-plugin HMR receiver is active, but client-plugin changes reload without a refresh only while '
    + '`pnpm run dev:web` is also running from this same checkout to rebuild their bundles; verify that watcher before promising automatic updates. '
    + 'Every other change — the apps/web shell and plain packages — requires rebuilding the affected Web artifacts and verifying this existing URL after a page refresh. '
  return `You are interacting with the user through the Y Harness Web GUI at ${webUrl}. `
    + 'When the user refers to "this page", "this GUI", or "this app" without naming another target, they mean this GUI. '
    + 'The browser provides no implicit DOM, route, or screenshot context. '
    + updateContract
    + 'Starting another server does not update this GUI. '
    + 'The apps/web Vite entry builds the shell but is not a standalone application because only yharness web injects window.__DSH_BOOT__. '
    + 'Do not start a replacement server unless the user asks; if one is needed, use a managed background job and verify its exact URL.'
}

/** Resolve the canonical loopback URL from the active Web server. */
function localWebUrl(ctx: Context): string {
  const port = ctx.get('webServer')?.port
  if (port === undefined) throw new Error('web-app: webServer service missing while resolving Web runtime')
  return `http://${LOOPBACK_HOST}:${String(port)}`
}

function appRootUrl(ctx: Context, publicUrl: string | undefined): string {
  if (publicUrl !== undefined) return publicUrl
  return localWebUrl(ctx)
}

/**
 * Dist location is workspace knowledge of this bundle: anchored on the
 * frontend package manifest, not configured. Existence is a request-time
 * concern — the fallback owner reads files per request, so a composition
 * whose page never reaches the fallback seat (the static worker preview
 * ships its own page and carries no dist) boots without one.
 */
function resolveDistIndex(): string {
  const require = createRequire(import.meta.url)
  try {
    return join(dirname(require.resolve('@yharness/web-frontend/package.json')), 'dist', 'index.html')
  } catch {
    /* v8 ignore next 2 -- reachable only when the frontend package is absent from the checkout */
    throw new Error('web-app: @yharness/web-frontend is not resolvable from this composition')
  }
}

/** Start the maintained platform opener without forwarding Harness credentials. */
function spawnBrowserLauncher(url: string): ChildProcess {
  return spawn(process.execPath, [
    '--input-type=module',
    '--eval', BROWSER_OPENER_PROGRAM,
    '--', url,
  ], {
    env: scrubbedParentEnv(),
    stdio: ['ignore', 'inherit', 'pipe'],
  })
}

/** Hand one URL to the operating system's default browser. */
async function openBrowser(url: string): Promise<void> {
  const launcher = spawnBrowserLauncher(url)
  let launcherStderr = ''
  launcher.stderr?.setEncoding('utf8')
  launcher.stderr?.on('data', (chunk: string) => { launcherStderr += chunk })
  await new Promise<void>((resolve, reject) => {
    function onError(error: Error): void {
      launcher.off('close', onClose)
      reject(error)
    }
    function onClose(code: number | null): void {
      launcher.off('error', onError)
      if (code !== 0) {
        const firstLine = launcherStderr.trim().split(/\r?\n/u)[0]
        const reason = firstLine === undefined || firstLine === ''
          ? `browser launcher exited with code ${String(code)}`
          : firstLine.replace(/^(?:[A-Za-z]*Error):\s*/u, '')
        reject(new Error(reason))
        return
      }
      if (launcherStderr !== '') process.stderr.write(launcherStderr)
      resolve()
    }
    launcher.once('error', onError)
    launcher.once('close', onClose)
  })
}

/** Test hooks for the built dist and native browser handoff; production never mutates them. */
export const internals: {
  resolveDistIndex: () => string
  openBrowser: (url: string) => Promise<void>
} = { resolveDistIndex, openBrowser }

function canUseComputer(ctx: Context, agentContext: Context): boolean {
  const preset = ctx.get('agentPresets')?.composedPreset(agentContext)
  return preset !== undefined && COMPUTER_PRESETS.test(preset)
}

interface CloudStartupTiming {
  report(): void
  dispose(): void
}

interface PendingCloudEntry {
  startedAt: number
  lastSeenAt: number
}

function cloudStartupTimingEnabled(ctx: Context, loader: Context['loader'] | undefined): boolean {
  return process.platform === 'linux'
    && process.env.YH_VPS_BOT_ROOT !== undefined
    && ctx.get('profileContext')?.name === 'web'
    && loader !== undefined
}

function safeCloudEntryName(entry: Entry): string | undefined {
  const name = entry.options.name
  return SAFE_CLOUD_ENTRY_NAME.test(name) ? name : undefined
}

function entryHasPendingStartupWork(entry: Entry): boolean {
  return entry._initTask !== undefined || entry.fiber?.inertia !== undefined
}

/**
 * Track slow Cloud-only Loader work without retaining startup payloads or
 * emitting credentials, paths, or custom entry ids.
 * @param ctx - Web context whose Loader owns startup work.
 * @returns a one-shot timing reporter, or undefined outside the dedicated Cloud Web profile.
 */
function createCloudStartupTiming(ctx: Context, loader = ctx.get('loader')): CloudStartupTiming | undefined {
  if (loader === undefined || !cloudStartupTimingEnabled(ctx, loader)) return undefined
  const startedAt = performance.now()
  const active = new Map<string, PendingCloudEntry>()
  const prolonged = new Map<string, number>()
  const observedTasks = new WeakSet<Promise<void>>()
  let timer: ReturnType<typeof setInterval> | undefined
  let disposed = false

  const remember = (name: string, duration: number): void => {
    if (duration < CLOUD_STARTUP_TIMING_SLOW_MS) return
    prolonged.set(name, Math.max(prolonged.get(name) ?? 0, duration))
  }

  const observeTask = (name: string, task: Promise<void>, now: number): void => {
    if (observedTasks.has(task)) return
    observedTasks.add(task)
    void task.then(
      () => { if (!disposed) remember(name, performance.now() - now) },
      () => { if (!disposed) remember(name, performance.now() - now) },
    )
  }

  const sample = (): void => {
    if (disposed) return
    const now = performance.now()
    const pending = new Set<string>()
    for (const entry of loader.entries()) {
      if (!entryHasPendingStartupWork(entry)) continue
      const name = safeCloudEntryName(entry)
      if (name === undefined) continue
      pending.add(name)
      if (entry._initTask !== undefined) observeTask(name, entry._initTask, now)
      if (entry.fiber?.inertia !== undefined) observeTask(name, entry.fiber.inertia, now)
      const previous = active.get(name)
      if (previous === undefined) active.set(name, { startedAt: now, lastSeenAt: now })
      else previous.lastSeenAt = now
    }
    for (const [name, observation] of active) {
      if (pending.has(name)) continue
      remember(name, observation.lastSeenAt - observation.startedAt)
      active.delete(name)
    }
    for (const [name, observation] of active) {
      remember(name, now - observation.startedAt)
    }
  }

  const stop = (): void => {
    if (disposed) return
    disposed = true
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }

  const report = (): void => {
    if (disposed) return
    sample()
    const elapsed = Math.round(performance.now() - startedAt)
    const slowEntries = [...prolonged.entries()]
      .sort(([firstName, firstDuration], [secondName, secondDuration]) =>
        secondDuration - firstDuration || firstName.localeCompare(secondName))
      .slice(0, CLOUD_STARTUP_TIMING_MAX_ENTRIES)
      .map(([name, duration]) => `${name} ${String(Math.round(duration))}ms`)
    stop()
    console.info(`yharness cloud boot: ready in ${String(elapsed)}ms${slowEntries.length === 0 ? '' : `; approximate prolonged entries: ${slowEntries.join(', ')}`}`)
  }

  sample()
  timer = setInterval(sample, CLOUD_STARTUP_TIMING_INTERVAL_MS)
  timer.unref()
  return { report, dispose: stop }
}

/**
 * Mount the Web runtime: dist serving, surface prompt, the bash runtime
 * variable, the URL line, and the default-browser handoff.
 * @param ctx - plugin context carrying the webServer service.
 * @param config - validated {@link Config}.
 */
export function apply(ctx: Context, config: Config): void {
  const runtime = resolveLanTrust(ctx.webServer.host, config.trustedHosts)
  // The schema validates a present string; an explicit YAML `null` bypasses
  // the string transform and reaches here, meaning unset.
  const publicUrl = config.publicUrl ?? undefined
  // The loopback URL belongs to this host. Under SSH, the operator reaches it
  // through a local forwarding address that this process cannot derive.
  const handoffBrowser = config.openBrowser && !launchedThroughSsh(launchEnvironmentOf(ctx))
  // Release dependent rows only after bind-dependent trust has been sampled once.
  ctx.provide(WEB_RUNTIME_SERVICE, runtime)
  ctx.plugin(FrontendStatic, { distIndex: internals.resolveDistIndex() })
  mountProviderKeyCopy(ctx)
  if (process.platform === 'darwin' && process.connected && process.env.YH_MAC_COMPUTER === '1'
    && ctx.get('profileContext')?.name === 'desktop') {
    const computer = new MacComputerBridge()
    ctx.effect(() => () => { computer.dispose() }, 'mac-computer: local desktop')
    ctx.on('agent/created', ({ agent }) => {
      if (!canUseComputer(ctx, agent.ctx)) return
      agent.ctx.inject(['tools', 'attachments', 'llm'], (scope) => {
        ComputerTool.applyMacComputer(scope, computer)
        scope.effect(() => scope.tools.guard(exec => exec.name === 'mac_computer' && !canUseComputer(ctx, agent.ctx)
          ? 'This Agent preset cannot access the Mac Computer.'
          : undefined))
      })
    })
  }
  if (process.platform === 'linux' && ctx.get('profileContext')?.name === 'web') {
    const relay = new MacFilesRelay()
    ctx.inject(['connection'], (relayCtx) => {
      for (const route of macFilesRoutes(relay)) {
        relayCtx.effect(() => relayCtx.connection.fetch.register(route), 'mac-files: owner route')
      }
    })
    ctx.on('agent/created', ({ agent }) => {
      const allowed = (): boolean => macFilesPresetAllowed(ctx.get('agentPresets')?.composedPreset(agent.ctx))
      if (!allowed()) return
      agent.ctx.inject(['tools'], (scope) => {
        // Each chat owns one random relay scope; another chat never sees its grant.
        registerMacFilesTool(scope, new MacFilesRelayClient(relay))
        scope.effect(() => scope.tools.guard(exec => exec.name === 'mac_files' && !allowed()
          ? 'This Agent preset cannot access a Mac folder.'
          : undefined))
      })
    })
  }
  const legacyComputer = config.computer === undefined || config.computer === null
    ? undefined
    : new VpsComputer(config.computer)
  const vaultRequests = config.vpsVaultRequests === undefined && config.botComputers != null && process.platform === 'linux'
    ? { socketPath: VPS_VAULT_REQUEST_SOCKET }
    : config.vpsVaultRequests
  if (vaultRequests != null) mountVpsVaultRequests(ctx, vaultRequests)
  ctx.inject(['connection'], (scope) => {
    scope.effect(() => scope.connection.fetch.register(vpsVaultAccessRoute(vaultRequests)), 'vps-vault: Bot access mode')
  })
  if (config.vpsJournal !== undefined && config.vpsJournal !== null && config.botComputers == null) {
    throw new Error('VPS journal grants require managed Bot computers.')
  }
  if (legacyComputer !== undefined) {
    ctx.provide('vpsComputer', legacyComputer)
    ctx.effect(() => () => legacyComputer.dispose(), 'vps-computer: private desktop')
  }
  if (config.botComputers !== undefined && config.botComputers !== null) {
    if (process.platform !== 'linux') throw new Error('Managed VPS Bot computers require Linux.')
    const automaticLogin: AutomaticVpsBrowserLogin | undefined =
      vaultRequests?.socketPath === VPS_VAULT_REQUEST_SOCKET && vaultRequests.grants == null
        ? (bot, session, id, signal) => submitAutomaticVpsLogin(vaultRequests.socketPath, bot, session, id, signal)
        : undefined
    mountVpsBots(ctx, config.botComputers, config.vpsServices ?? [], legacyComputer, config.vpsJournal ?? undefined, automaticLogin)
  } else if (legacyComputer !== undefined) {
    const computer = legacyComputer
    ctx.on('agent/created', ({ agent }) => {
      if (!canUseComputer(ctx, agent.ctx)) return
      agent.ctx.inject(ComputerTool.inject, (scope) => {
        ComputerTool.apply(scope)
        scope.effect(() => scope.tools.guard(exec => exec.name === 'vps_computer' && !canUseComputer(ctx, agent.ctx)
          ? 'This Agent preset cannot access the private Computer.'
          : undefined))
      })
    })
    ctx.inject(['connection'], (computerCtx) => {
      for (const route of computerRoutes(computer)) {
        computerCtx.effect(() => computerCtx.connection.fetch.register(route), 'vps-computer: owner route')
      }
    })
  }
  if (config.surfaceContext) {
    ctx.inject(['systemPrompt'], (promptCtx) => {
      addHarnessSourceSection(promptCtx, SOURCE_ROOT)
      promptCtx.systemPrompt.section({
        name: 'app:web-surface',
        order: promptCtx.systemPrompt.getSectionOrder('WEB_SURFACE'),
        text: () => webSurfacePrompt(appRootUrl(promptCtx, publicUrl)),
      })
    })
    ctx.inject(['shellEnv'], (runtimeCtx) => {
      runtimeCtx.shellEnv.register({
        name: 'web-runtime',
        variables: {
          [DSH_WEB_URL]: { description: 'Advertised URL of the Y Harness Web GUI serving this session.' },
        },
        resolve: () => ({ [DSH_WEB_URL]: appRootUrl(runtimeCtx, publicUrl) }),
      })
    })
  }
  if (config.printUrl || handoffBrowser) {
    ctx.inject(['connection'], (connectionCtx) => {
      // The URL line and browser handoff are readiness signals: supervisors RPC
      // as soon as they observe the line, while a browser requests the page as
      // soon as it opens. Neither may run while sibling rows such as the /api
      // route owner are still mounting. Await Loader settlement first; a
      // hand-built tree without a Loader is already the complete tree.
      const loader = connectionCtx.get('loader')
      const cloudStartupTiming = createCloudStartupTiming(connectionCtx, loader)
      if (cloudStartupTiming !== undefined) {
        connectionCtx.effect(() => () => { cloudStartupTiming.dispose() }, 'web-app: Cloud startup timing')
      }
      const announceReady = (): void => {
        if (ANNOUNCED_ROOTS.has(connectionCtx.root)) {
          cloudStartupTiming?.dispose()
          return
        }
        cloudStartupTiming?.report()
        const webUrl = appRootUrl(connectionCtx, publicUrl)
        const authenticatedUrl = connectionCtx.connection.authenticatedUrl(webUrl)
        // Reuse the exact LAN snapshot provided to the /api trust fence.
        const lanCandidate = runtime.lanAddresses[0]
        const port = connectionCtx.webServer.port
        const lanUrl = lanCandidate === undefined
          ? undefined
          : connectionCtx.connection.authenticatedUrl(`http://${lanCandidate}:${String(port)}`)
        ANNOUNCED_ROOTS.add(connectionCtx.root)
        if (config.printUrl) {
          console.log(`yharness web: ${authenticatedUrl}${lanUrl === undefined ? '' : ` (LAN: ${lanUrl})`}`)
        }
        if (handoffBrowser) {
          console.log('yharness web: opening the default browser; pass --no-open to disable')
          void internals.openBrowser(authenticatedUrl).catch((error: unknown) => {
            const reason = error instanceof Error ? error.message : String(error)
            console.error(`web-app: could not open the default browser because ${reason}; use the yharness web URL printed at startup`)
          })
        }
      }
      // This row's own activation can precede a sibling failure. The app owns
      // readiness by waiting for its Loader tree, or announces at once in a
      // hand-built tree without Loader.
      const settled = loader?.await()
      if (settled === undefined) {
        announceReady()
      }
      else {
        void settled.then(async () => {
          await auditStartupEntries(connectionCtx.root, 'yharness web', () => {})
          // The tree can be disposed while the boot was in flight (early
          // SIGTERM); a URL line or browser tab for a dead server would only
          // mislead, and reading torn-down services would turn a clean shutdown
          // into a crash.
          if (connectionCtx.get('webServer') !== undefined
            && connectionCtx.get('connection') !== undefined) announceReady()
        }).catch(() => {
          // Boot owns the failure diagnostic; readiness remains unpublished.
          cloudStartupTiming?.dispose()
        })
      }
    })
  }
}
