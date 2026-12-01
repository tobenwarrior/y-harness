/**
 * Connection supervisor: owns the MCP client/transport generations for one
 * plugin instance, keeps the harness tool registry in sync with the live
 * generation, and — when the connection drops or a Streamable HTTP session
 * expires — restarts the configured server with bounded exponential backoff.
 *
 * One outage shares one attempt budget (`maxAttempts` consecutive failed
 * attempts, delays doubling from `initialDelayMs` up to `maxDelayMs`). A
 * connection that stays up past the stability window closes the outage, so
 * the next disconnect starts a fresh budget while a crash-looping server —
 * even one whose connects briefly succeed — still exhausts the cap instead of
 * restarting forever. Exhaustion unregisters the server's tools and stops;
 * disposal (including HMR) is the general way back, while an exact configured
 * bearer-token reference update or GitHub App owner-change event also starts a
 * fresh authentication transition. A missing GitHub login stays idle instead
 * of consuming the reconnect budget.
 *
 * @module
 */

import { Client, type Transport } from '@modelcontextprotocol/client'
import type { Context } from '@yharness/cordis'
import { assertNever, type JsonValue } from '@yharness/util-values'
import type { ServerContext } from './server-context.ts'
import { MAX_TIMER_DELAY_MS } from '@yharness/timeout'
import { credentialRef } from '@yharness/credentials'
import { createTransport } from './transport.ts'
import type GitHubAppAuth from '@yharness/github-app-auth'
import { syncTools } from './tools.ts'
import type { ToolBridgeOptions, ToolDisposers } from './tools.ts'
import type { Config } from './index.ts'
import { createMcpActionCatalog, loaderEntryId } from './action-catalog.ts'
import type { McpActionCatalog, McpActionCatalogAction } from './action-catalog.ts'
import { eventStreamRefused, SESSION_EXPIRED_MESSAGE, sessionRejected } from './diagnostic.ts'

type GitHubAppAuthService = Pick<GitHubAppAuth, 'status' | 'tokenFor'>

/** Automatic reconnect policy for one MCP server connection. */
export interface ReconnectConfig {
  /** Reconnect automatically after a lost connection (default true). */
  enabled?: boolean
  /** First reconnect delay in milliseconds; doubles per consecutive failed attempt (default 500). */
  initialDelayMs?: number
  /** Backoff ceiling in milliseconds; also the uptime after which the attempt budget resets (default 30000). */
  maxDelayMs?: number
  /** Consecutive failed attempts per outage before giving up for good (default 10). */
  maxAttempts?: number
}

/** Defaults shared by the Config schema and {@link resolveReconnectPolicy}. */
export const RECONNECT_DEFAULTS: Required<ReconnectConfig> = Object.freeze({
  enabled: true,
  initialDelayMs: 500,
  maxDelayMs: 30_000,
  maxAttempts: 10,
})

/** Default UTF-8 byte limit for attributed server instructions. */
export const DEFAULT_MAX_INSTRUCTION_BYTES = 32_768

// The SDK's stdio transport owns two two-second termination grace periods.
// Keep one additional second for the process-close event that proves the old
// generation is gone; timing out fails closed instead of overlapping children.
const GENERATION_CLOSE_TIMEOUT_MS = 5_000

/** Fully resolved reconnect policy captured at plugin load. */
export type ResolvedReconnectPolicy = Readonly<Required<ReconnectConfig>>

/**
 * The one explicit resolve step from raw reconnect config to the policy the
 * supervisor runs. Programmatic construction may bypass Schemastery
 * normalization, so every default and bound is re-judged here — misconfiguration
 * fails the plugin instance at load.
 *
 * @param config - Raw `reconnect` config; omission uses the defaults.
 * @param path - Diagnostic prefix naming the config location in thrown messages.
 * @returns The frozen resolved policy.
 */
export function resolveReconnectPolicy(config: ReconnectConfig | undefined, path: string): ResolvedReconnectPolicy {
  if (config !== undefined) {
    for (const key of Object.keys(config)) {
      if (!Object.hasOwn(RECONNECT_DEFAULTS, key)) throw new Error(`${path}.${key} is not a reconnect option`)
    }
  }
  const enabled = config?.enabled ?? RECONNECT_DEFAULTS.enabled
  const initialDelayMs = config?.initialDelayMs ?? RECONNECT_DEFAULTS.initialDelayMs
  const maxDelayMs = config?.maxDelayMs ?? RECONNECT_DEFAULTS.maxDelayMs
  const maxAttempts = config?.maxAttempts ?? RECONNECT_DEFAULTS.maxAttempts
  /* jscpd:ignore-start — domain-specific delay validation parallels llm retry-policy; not extractable */
  if (!Number.isFinite(initialDelayMs) || initialDelayMs <= 0 || initialDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`${path}.initialDelayMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0 || maxDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`${path}.maxDelayMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (initialDelayMs > maxDelayMs) {
    throw new Error(`${path}.initialDelayMs must be less than or equal to maxDelayMs`)
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`${path}.maxAttempts must be a positive integer`)
  }
  /* jscpd:ignore-end */
  return Object.freeze({ enabled, initialDelayMs, maxDelayMs, maxAttempts })
}

/**
 * Resolve the optional list of exact remote MCP tool names to suppress.
 *
 * The names are compared before public-name normalization, so punctuation,
 * separators, and other names accepted by an MCP server remain usable here.
 * Only an empty name is rejected because it cannot identify a remote action.
 *
 * @param disabledTools - Raw names advertised by the remote MCP server.
 * @param path - Diagnostic prefix naming the config location.
 * @returns A copied list safe for the connection generation to retain.
 */
export function resolveDisabledTools(disabledTools: unknown, path: string): string[] {
  if (disabledTools == null) return []
  if (!Array.isArray(disabledTools) || !disabledTools.every(name => typeof name === 'string')) {
    throw new Error(`${path} must be an array of MCP tool names`)
  }
  for (const [index, name] of disabledTools.entries()) {
    if (name.length === 0) {
      throw new Error(`${path}[${index}] must be a non-empty MCP tool name`)
    }
  }
  return disabledTools.slice()
}

/** Result from the initial connection attempt, for startup-await semantics. */
export interface ConnectionOutcome {
  /** If the initial connection or tool sync failed, the error; otherwise absent. */
  error?: unknown
}

/** Handle for one plugin instance's supervised connection. */
export interface ConnectionHandle extends ServerContext {
  /**
   * Settles when the first connection attempt completes (success or failure).
   * The supervisor enters its reconnect loop regardless; the caller decides
   * whether a failed startup is fatal via `failOnStartupError`.
   */
  ready: Promise<ConnectionOutcome>
  /**
   * Stop reconnection, close the negotiating transport or live client, wait
   * for the in-flight attempt and queued tool syncs to quiesce, then
   * unregister every tool this server still owns.
   */
  dispose(): Promise<void>
  /** Read this connection's Host action catalog, when it is loader-owned and unscoped. */
  actionCatalog(): McpActionCatalog | undefined
}

/**
 * Start the supervised connection for one MCP server and keep it alive per
 * the reconnect policy.
 *
 * @param ctx - Cordis context providing the `tools` registry and logger.
 * @param config - Resolved plugin config selecting the transport and server identity.
 * @param policy - Resolved reconnect policy from {@link resolveReconnectPolicy}.
 * @returns Handle with a `ready` promise for startup-await and a `dispose` for teardown.
 */
export function startConnection(ctx: Context, config: Config, policy: ResolvedReconnectPolicy): ConnectionHandle {
  const label = `mcp-client(${config.serverName})`
  const disabledTools = new Set(resolveDisabledTools(config.disabledTools, `${label}.disabledTools`))
  const entryId = loaderEntryId(ctx)
  const githubAppAuthorization = config.transport === 'streamable-http' && config.githubAppAuthorization === true
  const actionCatalog = entryId === undefined
    ? undefined
    : createMcpActionCatalog(config.serverName, entryId, githubAppAuthorization ? 'github-app' : undefined)
  const incompleteDisposalMessage = `${label}: transport closure could not be confirmed during disposal — server shutdown may be incomplete`
  /** Generations marked here fail their already-started calls without replay. */
  const expiredGenerations = new WeakSet<Client>()
  /** Avoid sending concurrent session probes for repeated event-stream errors. */
  const sessionPings = new WeakSet<Client>()
  const opts: ToolBridgeOptions = {
    registrationFailure: 'contain',
    serverName: config.serverName,
    toolCallTimeoutMs: config.toolCallTimeoutMs,
    disabledTools,
    mapCallError: (generation, error) => {
      // The SDK normally reports this through Client.onerror first. Keep the
      // request path defensive for transports that only reject the promise.
      if (!expiredGenerations.has(generation) && sessionRejected(error)) sessionDown(generation)
      return expiredGenerations.has(generation)
        ? new Error(SESSION_EXPIRED_MESSAGE, { cause: error })
        : undefined
    },
    ...(actionCatalog === undefined
      ? {}
      : { onToolsDiscovered: (actions: readonly McpActionCatalogAction[]) => { actionCatalog.discovered(actions) } }),
  }
  // The initial sync uses 'throw' when failOnStartupError is configured, so
  // a registration conflict propagates to the startup-await path. Re-syncs
  // and reconnect syncs always contain conflicts.
  const startupOpts: ToolBridgeOptions = config.failOnStartupError
    ? { ...opts, registrationFailure: 'throw' }
    : opts

  let disposed = false
  const maxInstructionBytes = config.maxInstructionBytes ?? DEFAULT_MAX_INSTRUCTION_BYTES
  let serverInstructions = ''
  /** Current generation: the connecting or connected client; undefined during backoff waits and after final failure. */
  let client: Client | undefined
  /** Transport-aware close operation paired with {@link client}. */
  let closeClient: (() => Promise<boolean>) | undefined
  /** Live tool registrations owned by this server; only {@link enqueueSync} and dispose swap it. */
  let disposers: ToolDisposers = new Map()
  let reconnectTimer: NodeJS.Timeout | undefined
  /** Consecutive failed connection attempts within the current outage. */
  let failedAttempts = 0
  /** When the current generation finished connect + initial sync; undefined while down. */
  let connectedAt: number | undefined
  /** The real error from the first connection attempt, for startup-await diagnostics. */
  let firstAttemptError: unknown
  /** Serializes provider-triggered retire/reconnect transitions. */
  let authRefreshChain: Promise<void> = Promise.resolve()
  /** The in-flight (or last settled) connection attempt; dispose awaits it for quiescence. */
  let settling: Promise<void> = Promise.resolve()
  /** Only configured HTTP authentication reacts to owner/credential changes. */
  const bearerTokenRef = config.transport === 'streamable-http' ? config.bearerTokenRef : undefined
  let authRevision = 0
  /** A replacement must never overlap a transport whose closure was unconfirmed. */
  let transportCloseUnconfirmed = false

  /** A generation may act only while it is the current one on a live plugin. */
  const isCurrent = (generation: Client): boolean => !disposed && client === generation
  /** Read disposal state without retaining a narrowing across an await. */
  const isDisposed = (): boolean => disposed

  /**
   * Serializes every syncTools call — initial syncs and notification re-syncs
   * across all generations — so two syncs can never interleave their
   * dispose-previous/register-next swap (which would double-dispose one
   * generation and leak another).
   */
  let syncChain: Promise<void> = Promise.resolve()
  function enqueueSync(generation: Client, syncOpts: ToolBridgeOptions = opts): Promise<void> {
    const run = syncChain.then(async () => {
      if (!isCurrent(generation)) return
      const previous = disposers
      const next = await syncTools(generation, ctx, syncOpts, previous, () => isCurrent(generation))
      if (!isCurrent(generation)) {
        if (next !== previous) for (const dispose of next.values()) dispose()
        return
      }
      disposers = next
    })
    // The chain tail must survive a failed sync; the enqueuing caller owns reporting.
    syncChain = run.catch(() => {})
    return run
  }

  /** Retire a generation before an authentication change is allowed to reconnect. */
  function retireCurrentGeneration(): (() => Promise<boolean>) | undefined {
    const close = closeClient
    client = undefined
    closeClient = undefined
    connectedAt = undefined
    serverInstructions = ''
    actionCatalog?.setConnected(false)
    for (const dispose of disposers.values()) dispose()
    disposers = new Map()
    return close
  }

  /** Take the current close operation across an async teardown step. */
  function takeCloseClient(): (() => Promise<boolean>) | undefined {
    const close = closeClient
    closeClient = undefined
    return close
  }

  /** One disconnect decision per generation: the isCurrent guard makes racing close/error signals idempotent. */
  function generationDown(generation: Client): void {
    if (!isCurrent(generation)) return
    client = undefined
    closeClient = undefined
    actionCatalog?.setConnected(false)
    scheduleReconnect()
  }

  /**
   * Retire an established HTTP generation whose server forgot its session.
   * Existing requests fail through their original promises; the generation is
   * closed before the reconnect timer starts, and no request is replayed.
   *
   * @param generation - Current MCP client generation reported as expired.
   */
  function sessionDown(generation: Client): void {
    if (!isCurrent(generation) || expiredGenerations.has(generation)) return
    expiredGenerations.add(generation)
    const wasEstablished = connectedAt !== undefined
    const close = closeClient
    client = undefined
    closeClient = undefined
    connectedAt = undefined
    actionCatalog?.setConnected(false)
    const closing = (async (): Promise<void> => {
      const quiesced = close === undefined ? true : await close()
      if (isDisposed()) return
      if (!quiesced) {
        transportCloseUnconfirmed = true
        closeClient = close
        ctx.logger.error(`${label}: expired session transport could not close; reconnect stopped to avoid overlapping generations`)
        return
      }
      scheduleReconnect(wasEstablished, 'server session expired')
    })()
    settling = closing
  }

  /** Decide retry ownership after a failed connection's close barrier settles. */
  function settleFailedGeneration(
    generation: Client,
    quiesced: boolean,
    close: (() => Promise<boolean>) | undefined,
  ): void {
    if (!isCurrent(generation)) return
    if (!quiesced) {
      transportCloseUnconfirmed = true
      client = undefined
      closeClient = close
      actionCatalog?.setConnected(false)
      ctx.logger.error(`${label}: failed generation could not confirm transport closure — reconnect stopped to avoid overlapping server processes; reload the plugin or restart the Host to retry`)
      return
    }
    generationDown(generation)
  }

  /** Wait for the transport-owned close signal without letting a broken transport wedge teardown forever. */
  function waitForClose(closed: Promise<void>): Promise<boolean> {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => { resolve(false) }, GENERATION_CLOSE_TIMEOUT_MS)
      timeout.unref()
      void closed.then(() => {
        clearTimeout(timeout)
        resolve(true)
      })
    })
  }

  /** Read whether one bearer reference currently has a value. */
  async function hasBearerCredential(refName: string): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    try {
      const credentials = ctx.get('credentials', false)
      if (credentials === undefined) return false
      const timeout = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => { resolve(undefined) }, GENERATION_CLOSE_TIMEOUT_MS)
        timer.unref()
      })
      const result = await Promise.race([credentials.describe(credentialRef(refName)), timeout])
      if (result === undefined) {
        if (!isDisposed()) ctx.logger.warn(`${label}: bearer credential status did not respond before the reconnect deadline`)
        return false
      }
      return result.configured
    } catch (_error) {
      if (!isDisposed()) ctx.logger.warn(`${label}: could not read the bearer credential status`)
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  /** Retire the current generation synchronously when its authentication changes. */
  function prepareCredentialRefresh(): {
    close: (() => Promise<boolean>) | undefined
    previousAttempt: Promise<void>
  } {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    failedAttempts = 0
    const previousAttempt = settling
    const close = retireCurrentGeneration()
    return { close, previousAttempt }
  }

  /** Reconnect one authentication generation after its predecessor quiesces. */
  async function refreshAfterAuthChange(
    revision: number,
    ready: () => Promise<boolean>,
    retired: { close: (() => Promise<boolean>) | undefined; previousAttempt: Promise<void> },
  ): Promise<void> {
    const { close, previousAttempt } = retired
    if (close !== undefined && !await close()) {
      transportCloseUnconfirmed = true
      closeClient = close
      if (!isDisposed()) {
        ctx.logger.error(`${label}: authentication changed but the previous transport did not close; staying disconnected to avoid overlapping generations`)
      }
      return
    }
    // A failed connect may still be unwinding after its transport close. Do not
    // start a replacement until it has returned and all queued tool swaps have
    // stopped using the retired client.
    await previousAttempt
    await syncChain
    if (isDisposed() || transportCloseUnconfirmed || revision !== authRevision) return
    if (!await ready()) return
    if (isDisposed() || revision !== authRevision) return
    await beginConnection(false)
  }

  /** Read the optional provider without making it a required plugin dependency. */
  function githubAppAuthService(): GitHubAppAuthService | undefined {
    return ctx.get('githubAppAuth')
  }

  /** Read GitHub App availability without exposing or resolving an access token. */
  async function hasGithubAppAuthorization(auth: GitHubAppAuthService): Promise<boolean> {
    try {
      return await auth.status() === 'connected'
    } catch (_error) {
      if (!isDisposed()) ctx.logger.warn(`${label}: could not read GitHub App authorization status`)
      return false
    }
  }

  function scheduleAuthRefresh(ready: () => Promise<boolean>): Promise<void> {
    const revision = ++authRevision
    const retired = prepareCredentialRefresh()
    authRefreshChain = authRefreshChain.then(() => refreshAfterAuthChange(revision, ready, retired))
    return authRefreshChain
  }

  /** Restart this exact connector without exposing credentials to the caller. */
  const reconnectReady = (): Promise<boolean> => {
    if (bearerTokenRef !== undefined) return hasBearerCredential(bearerTokenRef)
    if (githubAppAuthorization) {
      const auth = githubAppAuthService()
      return auth === undefined ? Promise.resolve(false) : hasGithubAppAuthorization(auth)
    }
    return Promise.resolve(true)
  }

  if (entryId !== undefined) {
    ctx.on('mcp/actions/reconnect', (request) => {
      if (disposed || request.serverName !== config.serverName || request.entryId !== entryId) return
      const settled = scheduleAuthRefresh(reconnectReady)
      request.onSettled(settled)
    })
  }

  if (bearerTokenRef !== undefined) {
    ctx.on('credentials/reference-updated', (ref) => {
      if (disposed || ref !== bearerTokenRef) return
      void scheduleAuthRefresh(reconnectReady)
    })
  } else if (githubAppAuthorization) {
    ctx.on('github-app-auth/connection-changed', () => {
      const auth = githubAppAuthService()
      if (disposed || auth === undefined) return
      void scheduleAuthRefresh(reconnectReady)
    })
  }

  function scheduleReconnect(
    lostEstablishedConnection = connectedAt !== undefined,
    lossReason = 'connection lost',
  ): void {
    if (!policy.enabled) {
      const message = lostEstablishedConnection
        ? 'connection lost and reconnect is disabled — registered tools will fail until an HMR reload or Host restart'
        : 'connection failed and reconnect is disabled — no tools were registered; reload the plugin or restart the Host to connect'
      ctx.logger.error(`${label}: ${message}`)
      return
    }
    // A connection that stayed up past the stability window (= maxDelayMs, the
    // longest backoff spacing) ended the previous outage: start a fresh budget.
    if (connectedAt !== undefined && Date.now() - connectedAt >= policy.maxDelayMs) failedAttempts = 0
    connectedAt = undefined
    failedAttempts += 1
    if (failedAttempts > policy.maxAttempts) {
      // Enqueue the give-up disposal so it cannot race an in-flight sync's
      // phase-2 swap (which checks isCurrent inside the queue).
      syncChain = syncChain.then(() => {
        for (const dispose of disposers.values()) dispose()
        disposers = new Map()
        serverInstructions = ''
      })
      ctx.logger.error(`${label}: giving up after ${policy.maxAttempts} consecutive failed reconnect attempts — tools unregistered; reload the plugin or restart the Host to reconnect`)
      return
    }
    const delayMs = Math.min(policy.maxDelayMs, policy.initialDelayMs * 2 ** (failedAttempts - 1))
    const action = lostEstablishedConnection ? `${lossReason}; reconnecting` : 'connection failed; retrying'
    ctx.logger.warn(`${label}: ${action} in ${delayMs}ms (attempt ${failedAttempts}/${policy.maxAttempts})`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      settling = beginConnection(false)
    }, delayMs)
    // An armed reconnect timer must never hold the process open on its own.
    reconnectTimer.unref()
  }

  /**
   * One connection attempt: fresh transport + client (the MCP SDK binds a
   * Protocol to one transport for life), connect, then queue the initial tool
   * sync. The startup flag belongs to the attempt rather than the shared sync
   * queue, so an early notification cannot consume strict startup semantics.
   * Every failure funnels through {@link generationDown}; success arms the
   * onclose-driven disconnect path. Never rejects.
   *
   * @param startup - Whether this is the plugin's activation attempt.
   */
  async function connectGeneration(startup: boolean): Promise<void> {
    const githubAuth = githubAppAuthorization ? githubAppAuthService() : undefined
    if (githubAppAuthorization) {
      try {
        if (githubAuth === undefined) throw new Error(`${label}: githubAppAuthorization requires the host github-app-auth service`)
        if (await githubAuth.status() === 'needs-auth') {
          // A missing login is an intentional idle state, not a failed attempt:
          // do not spend reconnect budget or emit a warning until the provider's
          // owner-change event says that authorization may be retried.
          return
        }
      } catch (error) {
        if (firstAttemptError === undefined) firstAttemptError = error
        if (!isDisposed()) ctx.logger.warn(`${label}: connection attempt failed: ${String(error)}`)
        scheduleReconnect()
        return
      }
    }
    const generation = new Client(
      { name: 'dsh-mcp-client', version: '0.0.1' },
      {
        capabilities: {},
        versionNegotiation: { mode: 'auto' },
        listChanged: {
          tools: {
            autoRefresh: false,
            debounceMs: 0,
            onChanged: () => { void refreshTools() },
          },
        },
      },
    )
    const closed: PromiseWithResolvers<void> = Promise.withResolvers()
    let attemptSettled = false
    let closeObserved = false
    let transport: Transport | undefined
    const hasClosed = (): boolean => closeObserved
    client = generation
    closeClient = closeGeneration
    generation.onclose = () => {
      closeObserved = true
      closed.resolve()
      // A failed connect owns its close barrier in the catch path below. An
      // established generation can transition down directly from this signal.
      if (attemptSettled) generationDown(generation)
    }
    generation.onerror = (error) => {
      if (!isCurrent(generation) || connectedAt === undefined || generation.transport?.sessionId === undefined) return
      if (sessionRejected(error)) {
        sessionDown(generation)
        return
      }
      if (!eventStreamRefused(error)) return
      // A refused event stream does not establish that a session is gone. A
      // ping makes that decision; its rejection arrives through this handler
      // or the catch below, depending on the SDK transport implementation.
      if (sessionPings.has(generation)) return
      sessionPings.add(generation)
      void generation.ping({ timeout: config.toolCallTimeoutMs })
        .catch((pingError: unknown) => {
          if (sessionRejected(pingError)) sessionDown(generation)
        })
        .finally(() => { sessionPings.delete(generation) })
    }
    /** Unattached probes close through their transport; attached clients must also report transport closure. */
    async function closeGeneration(): Promise<boolean> {
      const attached = generation.transport !== undefined
      try {
        await (attached ? generation.close() : transport?.close())
      } catch (_error) {
        if (!attached) return hasClosed()
      }
      return !attached || hasClosed() || await waitForClose(closed.promise)
    }
    async function refreshTools(): Promise<void> {
      if (!isCurrent(generation)) return
      ctx.logger.info(`${label}: tool list changed, re-syncing`)
      try {
        await enqueueSync(generation)
      } catch (error) {
        if (!disposed) ctx.logger.error(`${label}: tool re-sync failed: ${String(error)}`)
      }
    }
    let instructions: string
    try {
      transport = createTransport(config, ctx.get('credentials'), githubAuth)
      await generation.connect(transport)
      if (hasClosed()) {
        attemptSettled = true
        generationDown(generation)
        return
      }
      if (!isCurrent(generation)) {
        if (!await closeGeneration()) ctx.logger.error(incompleteDisposalMessage)
        return
      }
      const serverText = generation.getInstructions()?.trimEnd() ?? ''
      instructions = serverText ? `### MCP server: ${config.serverName}\n\n${serverText}` : ''
      if (Buffer.byteLength(instructions) > maxInstructionBytes) {
        throw new Error(`${label}: server instructions exceed maxInstructionBytes (${maxInstructionBytes})`)
      }
      await enqueueSync(generation, startup ? startupOpts : opts)
    } catch (error) {
      if (firstAttemptError === undefined) firstAttemptError = error
      // Disposal clears current ownership before it closes the generation, so
      // only a live supervisor reports an attempt failure.
      if (isCurrent(generation)) ctx.logger.warn(`${label}: connection attempt failed: ${String(error)}`)
      const close = closeClient
      const quiesced = await closeGeneration()
      attemptSettled = true
      settleFailedGeneration(generation, quiesced, close)
      return
    }
    attemptSettled = true
    if (hasClosed()) {
      generationDown(generation)
      return
    }
    if (!isCurrent(generation)) return
    serverInstructions = instructions
    actionCatalog?.setConnected(true)
    connectedAt = Date.now()
    if (failedAttempts > 0) ctx.logger.info(`${label}: reconnected and re-synced tools (attempt ${failedAttempts}/${policy.maxAttempts})`)
  }

  /** Publish an attempt before running its synchronous setup side effects. */
  function beginConnection(startup: boolean): Promise<void> {
    const pending = Promise.withResolvers<void>()
    settling = pending.promise
    const attempt = connectGeneration(startup)
    settling = attempt
    void attempt.then(pending.resolve, pending.resolve)
    return attempt
  }

  settling = beginConnection(true)

  // The ready promise settles when the first attempt finishes (regardless of
  // success). If the first attempt fails and reconnect is enabled, the
  // supervisor is already scheduling a retry — ready just reports the outcome.
  const ready: Promise<ConnectionOutcome> = settling.then(() => {
    // After settling: if client is set the initial connect+sync succeeded.
    // If not, the supervisor either scheduled a retry (error logged) or gave
    // up (error logged). Either way the outcome is reported with the real error.
    // Note: settling.then() is a microtask; stdio onclose is a macrotask — so
    // a server that crashes AFTER a successful initial sync cannot flip client
    // to undefined before this continuation runs.
    if (client !== undefined || (githubAppAuthorization && firstAttemptError === undefined)) return {}
    /* v8 ignore next -- defensive: firstAttemptError is always set when connect/sync fails */
    return { error: firstAttemptError ?? new Error(`${label}: initial connection failed`) }
  })

  return {
    ready,
    instructions: () => serverInstructions,
    actionCatalog: () => actionCatalog?.snapshot(),
    resources: {
      async request(request, exec): Promise<JsonValue> {
        const generation = client
        if (!generation || connectedAt === undefined) throw new Error(`${label}: server is disconnected`)
        const options = { signal: exec.signal, timeout: config.toolCallTimeoutMs }
        switch (request.method) {
          case 'resources/list':
            return await generation.listResources(
              request.cursor === undefined ? undefined : { cursor: request.cursor }, options,
            ) as JsonValue
          case 'resources/templates/list':
            return await generation.listResourceTemplates(
              request.cursor === undefined ? undefined : { cursor: request.cursor }, options,
            ) as JsonValue
          case 'resources/read':
            return await generation.readResource({ uri: request.uri }, options) as JsonValue
          /* v8 ignore next 2 -- resource requests are the closed, typed tool operation union */
          default:
            return assertNever(request)
        }
      },
    },
    async dispose(): Promise<void> {
      disposed = true
      serverInstructions = ''
      actionCatalog?.setConnected(false)
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
      }
      const close = takeCloseClient()
      client = undefined
      if (close !== undefined && !await close()) {
        ctx.logger.error(incompleteDisposalMessage)
      }
      // Quiesce, don't just request it: the in-flight attempt enqueues its
      // sync before settling, so awaiting both leaves `disposers` final.
      await settling
      await syncChain
      await authRefreshChain
      // An authentication rotation may have finished its close timeout after
      // this disposer captured the original handle. Retry that preserved handle
      // so teardown still gets one chance to confirm the retired transport.
      const retryClose = takeCloseClient()
      if (retryClose !== undefined && !await retryClose()) {
        ctx.logger.error(incompleteDisposalMessage)
      }
      for (const dispose of disposers.values()) dispose()
      disposers = new Map()
    },
  }
}
