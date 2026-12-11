/** Opt-in normal root Claude turns over a long-lived, confined official SDK query. */
import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'
import type { Context } from '@yharness/cordis'
import { query as officialQuery, type Query, type SDKMessage, type SDKUserMessage, type CanUseTool, type PermissionResult, type ModelInfo } from '@anthropic-ai/claude-agent-sdk'
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from '@yharness/llm'
import type { Agent } from '@yharness/agent'
import type { Session, SessionId } from '@yharness/session'
import type { SandboxExecutionPolicy } from '@yharness/sandbox'
import type {} from '@yharness/sandbox-policy'
import type {} from '@yharness/user-approval'
import type {} from '@yharness/workspace'
import { scrubbedParentEnv } from '@yharness/subprocess'
import { MAX_TIMER_DELAY_MS } from '@yharness/timeout'
import z from '@yharness/schemastery'
import { z as jsonSchema } from 'zod'
import { brandString } from '@yharness/brand'
import type { SkillNativeConnectionId, SkillClaudeSessionId, SkillClaudeSendId } from '@yharness/skill-library/types'
import type { ClaudeRootProtocolRecord } from './root-types.ts'
import { nativeProfile } from './root-profile.ts'
import { ClaudeRootProcess } from './root-process.ts'
import { ClaudeRootObservations, nativeIdentity } from './root-observations.ts'

export const name = 'llm-claude-code-native'
const providerName = 'claude-code-native'
export const inject = ['llm', 'agents', 'sessions', 'sandbox', 'sandboxPolicy', 'approval', 'subprocess', 'workspaceRegistry']
/** Explicit native profile and model; all retained or pending work is deployment bounded. */
export interface ClaudeCodeRootConfig {
  /** Stable configured connection identity, distinct from SDK sessions. */
  connectionId: string
  /** Native model/alias used as the deployment fallback until the SDK catalog is available. */
  model: string
  /** Maximum live or shutting-down native root sessions; defaults to 4. */
  maxSessions?: number
  /** Maximum tool identities retained for one send; defaults to 64. */
  maxItems?: number
  /** Maximum pending SDK frames for one send; defaults to 256. */
  maxPendingFrames?: number
  /** Complete serialized root prompt and system byte bound; defaults to 65536. */
  maxInputBytes?: number
  /** Complete SDK-frame byte bound per send; defaults to 1048576. */
  maxOutputBytes?: number
  /** Maximum native send lifetime; defaults to 300000 milliseconds. */
  maxTurnMs?: number
  /** Maximum pre-turn SDK model-catalog probe lifetime; defaults to 10000 milliseconds. */
  modelDiscoveryMs?: number
  /** Complete retained public protocol byte bound per native session; defaults to 8388608. */
  maxSessionBytes?: number
  /** Managed process termination grace; defaults to 3000 milliseconds. */
  disposeGraceMs?: number
}
export const Config: z<ClaudeCodeRootConfig> = z.object({
  connectionId: z.string().min(1).max(256).required(), model: z.string().min(1).max(256).required(),
  maxSessions: z.natural().min(1).default(4), maxItems: z.natural().min(1).max(256).default(64),
  maxPendingFrames: z.natural().min(1).default(256), maxInputBytes: z.natural().min(1).default(65536),
  maxSessionBytes: z.natural().min(1).default(8388608),
  maxOutputBytes: z.natural().min(1).default(1048576), maxTurnMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(300000),
  modelDiscoveryMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(10000),
  disposeGraceMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(3000),
})

class InputQueue implements AsyncIterable<SDKUserMessage> {
  private pending: SDKUserMessage | undefined
  private wake: (() => void) | undefined
  private stopped = false
  push(message: SDKUserMessage): void {
    if (this.stopped || this.pending !== undefined) throw new Error('Claude root input queue is unavailable.')
    this.pending = message; this.wake?.()
  }
  close(): void { this.stopped = true; this.wake?.() }
  private isStopped(): boolean { return this.stopped }
  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (!this.isStopped()) {
      if (this.pending === undefined) await new Promise<void>((resolve) => { this.wake = resolve })
      this.wake = undefined
      if (this.isStopped()) return
      const message = this.pending; this.pending = undefined
      if (message !== undefined) yield message
    }
  }
}
interface Active {
  readonly agent: Agent
  readonly sendId: string
  readonly signal: AbortSignal
  readonly frames: SDKMessage[]
  readonly observations: ClaudeRootObservations
  readonly permissionIds: Set<string>
  readonly receiptWaiters: Map<string, () => void>
  readonly project?: { readonly id: string; readonly path: string } | undefined
  wake?: (() => void) | undefined
  bound: boolean
  terminal: boolean
  bytes: number
  failure?: Error
}
interface Entry {
  readonly input: InputQueue
  readonly query: Query
  readonly lifetime: AbortController
  readonly nativeSession: string
  model: string
  readonly system: string
  readonly policyKey: string
  readonly startupFrames: SDKMessage[]
  bytes: number
  answer: string
  readonly cwd: string
  readonly profile: ClaudeRootProtocolRecord['profile']
  readonly permissions: Set<Promise<unknown>>
  pump: Promise<void>
  process?: ClaudeRootProcess
  active?: Active | undefined
  last?: Active | undefined
  inputHistory: string
  marker: string
  closing?: Promise<void>
}
const nativeTools = ['Read', 'Glob', 'Grep', 'Bash', 'Edit', 'Write']

/**
 * Build detached LLM metadata from the SDK's model catalog row.
 *
 * The native route intentionally exposes only text input and no inferred
 * reasoning or service-tier controls. The SDK remains the authority for the
 * accepted model id and display metadata.
 *
 * @param provider - registered LLM provider route.
 * @param model - SDK model catalog row.
 * @returns detached metadata for the native route.
 */
function nativeModelInfo(provider: string, model: Pick<ModelInfo, 'value' | 'displayName' | 'description'>): LlmResolvedModelInfo {
  return { provider, id: model.value, name: model.displayName, ...model.description.length === 0 ? {} : { description: model.description }, inputModalities: ['text'] }
}

function fallbackModelInfo(provider: string, model: string): LlmResolvedModelInfo {
  return nativeModelInfo(provider, { value: model, displayName: model, description: '' })
}

function validModel(provider: string, model: ModelInfo): LlmResolvedModelInfo | undefined {
  if (typeof model.value !== 'string' || model.value.length === 0 || model.value.length > 256
    || typeof model.displayName !== 'string' || model.displayName.length === 0 || model.displayName.length > 256
    || typeof model.description !== 'string' || model.description.length > 4096) return undefined
  return nativeModelInfo(provider, model)
}

function permissionEnded(active: Active, signal: AbortSignal): boolean {
  return signal.aborted || active.terminal
}
function assertSendNotFailed(active: Active): void {
  if (active.failure !== undefined) throw active.failure
}
function assertSendActive(active: Active, signal: AbortSignal): void {
  assertSendNotFailed(active)
  signal.throwIfAborted()
}
function textHistory(options: GenerateOptions): string {
  return JSON.stringify(options.messages.map(message => ({ role: message.role, text: message.content.map((block) => {
    if (block.type !== 'text') throw new Error('Claude root route accepts only text history.')
    return block.text
  }).join('\n') })))
}
function correlated(message: { user_message_uuid?: string; user_message_uuids?: string[] }, send: string): boolean {
  return message.user_message_uuid === send && (message.user_message_uuids === undefined
    || message.user_message_uuids.length === 1 && message.user_message_uuids[0] === send)
}

class ClaudeRootAdapter extends LlmAdapter {
  private readonly entries = new Map<SessionId, Entry>()
  private readonly discoveredModels = new Map<string, LlmResolvedModelInfo>()
  private discoveryGeneration = 0
  private discoveryProbe: Promise<readonly LlmResolvedModelInfo[] | undefined> | undefined
  private closed = false
  private readonly starting = new Set<SessionId>()
  private readonly processes = new Set<ClaudeRootProcess>()
  constructor(
    private readonly ctx: Context, private readonly config: Required<ClaudeCodeRootConfig>,
    private readonly writableRoots: (policy: SandboxExecutionPolicy) => readonly string[],
  ) { super() }
  override providerInfo(provider: string) { return { id: provider, name: 'Claude Code (native root)', auxiliaryGeneration: 'native' as const } }
  override listModels(provider: string) {
    const fallback = fallbackModelInfo(provider, this.config.model)
    return Promise.resolve([fallback, ...[...this.discoveredModels.values()].filter(model => model.id !== this.config.model)])
  }
  override resolveModel(provider: string, id: string) {
    if (id === this.config.model) return Promise.resolve(fallbackModelInfo(provider, id))
    const discovered = this.discoveredModels.get(id)
    if (discovered !== undefined) return Promise.resolve({ ...discovered, provider })
    return Promise.reject(new Error('Claude root model must match the explicit deployment model. Discovered SDK models are also accepted.'))
  }
  override async discoverModelsForSession(provider: string, request: { readonly sessionId: SessionId }, signal?: AbortSignal) {
    if (provider !== providerName) return []
    signal?.throwIfAborted()
    const activeProbe = this.discoveryProbe
    if (activeProbe !== undefined) return this.advertisedModels(provider)
    const session = this.ctx.sessions.get(request.sessionId)
    if (session === undefined || session.header.parentSession !== undefined || session.header.origin === 'subagent'
      || session.header.isSeeded || (session.header.delegationDepth ?? 0) !== 0) {
      throw new Error('Claude root model discovery requires the exact live ordinary root Session.')
    }
    const cwd = session.header.cwd
    const project = cwd === undefined
      ? undefined
      : this.ctx.workspaceRegistry.list().find(candidate => candidate.path === cwd)
    if (project === undefined) throw new Error('Claude root model discovery requires the exact registered project.')
    const policy = this.ctx.sandboxPolicy.resolve({ session })
    if (policy.workspaceRoot !== project.path) throw new Error('Claude root model discovery requires the registered project policy.')
    const generation = ++this.discoveryGeneration
    const probe = this.probeModels(session, project, policy, signal).then((discovered) => {
      if (discovered === undefined || generation !== this.discoveryGeneration) return undefined
      this.replaceDiscoveredModels(provider, discovered)
      return this.advertisedModels(provider)
    })
    this.discoveryProbe = probe
    try {
      return (await probe) ?? []
    } finally {
      if (this.discoveryProbe === probe) this.discoveryProbe = undefined
    }
  }
  private advertisedModels(provider: string): LlmResolvedModelInfo[] {
    return [...this.discoveredModels.values()].map(model => ({ ...model, provider }))
  }
  private replaceDiscoveredModels(provider: string, models: readonly ModelInfo[]): void {
    const discovered = new Map<string, LlmResolvedModelInfo>()
    for (const model of models) {
      const info = validModel(provider, model)
      if (info === undefined || info.id === this.config.model || discovered.has(info.id)) continue
      discovered.set(info.id, info)
      if (discovered.size >= this.config.maxItems) break
    }
    const previous = [...this.discoveredModels]
    const next = [...discovered]
    const changed = next.length !== previous.length
      || next.some(([id, model], index) => {
        const [previousId, previousModel] = previous[index] ?? []
        return previousId !== id || previousModel === undefined
          || previousModel.name !== model.name || previousModel.description !== model.description
      })
    if (!changed) return
    this.discoveredModels.clear()
    for (const [id, model] of discovered) this.discoveredModels.set(id, model)
    this.ctx.emit('llm/adapters-updated')
  }
  private async probeModels(
    session: Session,
    project: { readonly id: string; readonly path: string },
    policy: SandboxExecutionPolicy,
    signal?: AbortSignal,
  ): Promise<readonly ModelInfo[] | undefined> {
    const nativeEnv = scrubbedParentEnv()
    const profile = nativeProfile(nativeEnv, policy, this.writableRoots(policy))
    const input = new InputQueue()
    const lifetime = new AbortController()
    const probeSignal = AbortSignal.any([lifetime.signal, ...signal === undefined ? [] : [signal]])
    const nativeSession = randomUUID()
    const sessionId = session.id
    let process: ClaudeRootProcess | undefined
    let query: Query | undefined
    const current = () => !this.closed && !lifetime.signal.aborted
      && this.ctx.sessions.get(sessionId) === session
      && this.ctx.workspaceRegistry.list().some(candidate => candidate.id === project.id && candidate.path === project.path)
      && JSON.stringify(this.ctx.sandboxPolicy.resolve({ session })) === JSON.stringify(policy)
    const onAbort = () => { lifetime.abort(probeSignal.reason) }
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) lifetime.abort(signal.reason)
    const timer = setTimeout(() => { lifetime.abort(new Error('Claude root model discovery exceeded its configured duration.')) }, this.config.modelDiscoveryMs)
    try {
      query = officialQuery({ prompt: input, options: {
        abortController: lifetime, sessionId: nativeSession, cwd: project.path,
        model: this.config.model, systemPrompt: '', persistSession: false, permissionMode: 'default',
        settingSources: [], tools: [], mcpServers: {}, strictMcpConfig: true, plugins: [], skills: [], env: nativeEnv,
        spawnClaudeCodeProcess: (options) => {
          if (process !== undefined) throw new Error('Claude root model discovery cannot spawn a second process.')
          if (JSON.stringify(nativeProfile(options.env, policy, this.writableRoots(policy))) !== JSON.stringify(profile)) {
            throw new Error('Claude root SDK discovery changed its declared native profile.')
          }
          process = new ClaudeRootProcess(this.ctx, options, policy, this.config.disposeGraceMs, lifetime.signal, current,
            { lineBytes: this.config.maxOutputBytes, lifetimeBytes: this.config.maxSessionBytes })
          this.processes.add(process)
          const spawned = process
          const release = () => { if (spawned.quiescent) this.processes.delete(spawned) }
          void spawned.done.then(release, release)
          return spawned
        },
      } })
      const supportedModels = typeof query.supportedModels === 'function' ? query.supportedModels.bind(query) : undefined
      if (supportedModels === undefined) return undefined
      const models = await supportedModels()
      probeSignal.throwIfAborted()
      if (!current()) return undefined
      return models.length === 0 ? undefined : models
    } catch (error: unknown) {
      if (probeSignal.aborted) throw error
      return undefined
    } finally {
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      input.close(); lifetime.abort()
      try { query?.close() } catch (_error: unknown) { /* Probe teardown still owns the process below. */ }
      const spawned = process
      if (spawned !== undefined) {
        spawned.kill('SIGTERM')
        await Promise.allSettled([spawned.done])
        if (!spawned.quiescent) { this.closed = true; throw new Error('Claude root model discovery shutdown could not be confirmed.') }
      }
    }
  }
  private discoverModels(provider: string, query: Query): void {
    const supportedModels = typeof query.supportedModels === 'function' ? query.supportedModels.bind(query) : undefined
    if (supportedModels === undefined) return
    const generation = ++this.discoveryGeneration
    void Promise.resolve().then(() => supportedModels()).then((models) => {
      if (this.closed || generation !== this.discoveryGeneration) return
      this.replaceDiscoveredModels(provider, models)
    }).catch(() => {
      // The configured model remains the safe fallback when SDK discovery is
      // unavailable because auth or the installed CLI is not ready.
    })
  }
  private async selectModel(entry: Entry, model: string): Promise<void> {
    if (entry.model === model) return
    if (model !== this.config.model && !this.discoveredModels.has(model)) {
      throw new Error('Claude native turn requested a model absent from the live SDK catalog.')
    }
    if (typeof entry.query.setModel !== 'function') throw new Error('Claude root SDK cannot switch models in the retained query.')
    await entry.query.setModel(model)
    entry.model = model
  }
  private authority(entry: Entry, active: Active): boolean {
    try {
      if (!this.closed && !entry.lifetime.signal.aborted && !active.signal.aborted && entry.active === active
        && this.ctx.agents.get(active.agent.id) === active.agent && this.ctx.sessions.get(active.agent.session.id) === active.agent.session
        && active.agent.session.header.cwd === entry.cwd
        && JSON.stringify(this.ctx.sandboxPolicy.resolve({ session: active.agent.session })) === entry.policyKey
        && (active.project === undefined || this.ctx.get('workspaceRegistry')?.list().some(project => project.id === active.project?.id && project.path === active.project.path))) return true
    } catch (_error: unknown) { /* A stale service or policy has no continuing native authority. */ }
    this.fail(entry, new Error('Claude root initiating identity or policy changed.'))
    return false
  }
  private validateInit(entry: Entry, message: Extract<SDKMessage, { subtype: 'init' }>): void {
    if (message.session_id !== entry.nativeSession || message.cwd !== entry.cwd || message.permissionMode !== 'default'
      || message.tools.length === 0 || message.tools.some(tool => !nativeTools.includes(tool))
      || (message.agents?.length ?? 0) > 0 || message.mcp_servers.length > 0 || message.plugins.length > 0 || message.skills.length > 0) throw new Error('Claude root native initialization contains unsupported sources or permissions.')
  }
  private async permission(
    entry: Entry, active: Active, toolName: string, toolInput: Record<string, unknown>, request: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> {
    const controlBytes = Buffer.byteLength(JSON.stringify({
      toolName, input: toolInput, toolUseID: request.toolUseID, requestId: request.requestId, agentID: request.agentID,
    }))
    active.bytes += controlBytes; entry.bytes += controlBytes
    if (active.bytes > this.config.maxOutputBytes || entry.bytes > this.config.maxSessionBytes) { this.fail(entry, new Error('Claude root permission request exceeds its configured bounds.')) }
    const deny: PermissionResult = { behavior: 'deny', message: 'This request has no live root action authority.' }
    if (active.terminal || request.agentID !== undefined || request.signal.aborted || !nativeTools.includes(toolName)
      || !nativeIdentity(request.toolUseID) || !nativeIdentity(request.requestId)
      || active.permissionIds.has(request.requestId) || active.permissionIds.size >= this.config.maxItems
      || !this.authority(entry, active)) return deny
    active.permissionIds.add(request.requestId)
    const signal = AbortSignal.any([active.signal, request.signal, entry.lifetime.signal])
    // SDK control callbacks run independently of its output iterator. Wait for
    // the actual source receipt rather than inventing authority from a request.
    while (!active.observations.matches(request.toolUseID, toolName, toolInput)) {
      if (permissionEnded(active, signal) || active.observations.isInvalid || active.observations.starts.has(request.toolUseID)) return deny
      let wake: (() => void) | undefined
      try {
        await new Promise<void>((resolve) => {
          wake = () => { resolve() }; active.receiptWaiters.set(request.requestId, wake)
          signal.addEventListener('abort', wake, { once: true })
        })
      } finally {
        active.receiptWaiters.delete(request.requestId)
        if (wake !== undefined) signal.removeEventListener('abort', wake)
      }
    }
    if (permissionEnded(active, signal) || !this.authority(entry, active)) return deny
    const outcome = await this.ctx.approval.request({ agent: active.agent, toolName: `claude-code/${toolName}`,
      reason: JSON.stringify({ toolUseID: request.toolUseID, requestId: request.requestId, input: toolInput }), signal })
    if (permissionEnded(active, signal) || !this.authority(entry, active)
      || !active.observations.matches(request.toolUseID, toolName, toolInput)) return deny
    return outcome === 'allowed-once' ? { behavior: 'allow', updatedInput: toolInput, toolUseID: request.toolUseID }
      : { behavior: 'deny', message: 'The initiating user did not approve this action.' }
  }
  private fail(entry: Entry, error: Error): void {
    entry.lifetime.abort(error); entry.input.close(); entry.process?.kill('SIGTERM')
    try { entry.query.close() } catch (_error: unknown) { /* Managed process ownership still closes the complete range. */ }
    if (entry.active !== undefined) {
      entry.active.failure = error
      // A policy notification can run inside Session.append's publication.
      // Its reentry guard must never prevent process cancellation.
      try { entry.active.observations.invalidate() } catch (_error: unknown) { /* The failed turn grants no learning authority. */ }
      entry.active.wake?.()
    }
  }
  private close(entry: Entry): Promise<void> {
    entry.closing ??= (async () => {
      this.fail(entry, new Error('Claude root session closed.'))
      await Promise.allSettled([entry.pump, ...entry.process === undefined ? [] : [entry.process.done]])
      while (entry.permissions.size > 0) await Promise.allSettled([...entry.permissions])
      if (entry.process !== undefined && !entry.process.quiescent) { this.closed = true; throw new Error('Claude root process shutdown could not be confirmed.') }
    })()
    return entry.closing
  }
  private async create(
    agent: Agent, system: string, policy: SandboxExecutionPolicy, project: { readonly id: string; readonly path: string }, model: string,
  ): Promise<Entry> {
    const nativeEnv = scrubbedParentEnv(); const profile = nativeProfile(nativeEnv, policy, this.writableRoots(policy))
    const input = new InputQueue(); const lifetime = new AbortController(); const nativeSession = randomUUID()
    const publication: { entry?: Entry } = {}
    let process: ClaudeRootProcess | undefined
    let query: Query
    try { query = officialQuery({ prompt: input, options: {
      abortController: lifetime, sessionId: nativeSession, cwd: agent.session.header.cwd ?? policy.workspaceRoot,
      model, systemPrompt: system, persistSession: false, permissionMode: 'default',
      settingSources: [], tools: nativeTools, mcpServers: {}, strictMcpConfig: true, plugins: [], skills: [], env: nativeEnv,
      hooks: { PreToolUse: [{ hooks: [(input, toolUseId, hook) => {
        const owned = publication.entry; const active = owned?.active
        const deny = { hookSpecificOutput: {
          hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const,
          permissionDecisionReason: 'The exact initiating root policy is unavailable.',
        } }
        if (owned !== undefined && active !== undefined) {
          const bytes = Buffer.byteLength(JSON.stringify(input)); active.bytes += bytes; owned.bytes += bytes
          if (active.bytes > this.config.maxOutputBytes || owned.bytes > this.config.maxSessionBytes) {
            this.fail(owned, new Error('Claude root native tool hook exceeds its configured bound.'))
            return Promise.resolve(deny)
          }
        }
        if (owned === undefined || active === undefined || active.terminal || hook.signal.aborted || input.hook_event_name !== 'PreToolUse'
          || input.session_id !== owned.nativeSession || input.cwd !== owned.cwd || input.agent_id !== undefined
          || !nativeIdentity(input.tool_use_id) || toolUseId !== input.tool_use_id || !nativeTools.includes(input.tool_name)
          || !this.authority(owned, active)) return Promise.resolve(deny)
        return Promise.resolve({})
      }] }] },
      canUseTool: (toolName, toolInput, request) => {
        const owned = publication.entry; const active = owned?.active
        if (owned === undefined || active === undefined) return Promise.resolve({ behavior: 'deny', message: 'This request has no live root action authority.' })
        const work = this.permission(owned, active, toolName, toolInput, request)
        owned.permissions.add(work)
        void work.then(() => { owned.permissions.delete(work) }, () => { owned.permissions.delete(work) })
        return work
      },
      onElicitation: () => Promise.resolve({ action: 'decline' as const }),
      onUserDialog: () => Promise.resolve({ behavior: 'cancelled' as const }),
      spawnClaudeCodeProcess: (options) => {
        if (process !== undefined) throw new Error('Claude root query cannot spawn a second process.')
        if (JSON.stringify(nativeProfile(options.env, policy, this.writableRoots(policy))) !== JSON.stringify(profile)) {
          throw new Error('Claude root SDK spawn changed its declared native profile.')
        }
        process = new ClaudeRootProcess(this.ctx, options, policy, this.config.disposeGraceMs, lifetime.signal, () =>
          !this.closed && this.ctx.workspaceRegistry.list().some(candidate =>
            candidate.id === project.id && candidate.path === project.path)
          && this.ctx.agents.get(agent.id) === agent && this.ctx.sessions.get(agent.session.id) === agent.session
          && agent.session.header.cwd === policy.workspaceRoot
          && JSON.stringify(this.ctx.sandboxPolicy.resolve({ session: agent.session })) === JSON.stringify(policy),
        { lineBytes: this.config.maxOutputBytes, lifetimeBytes: this.config.maxSessionBytes })
        this.processes.add(process)
        const spawned = process
        const release = () => { if (spawned.quiescent) this.processes.delete(spawned) }
        void process.done.then(release, release)
        void process.done.then(() => {
          if (publication.entry !== undefined && !lifetime.signal.aborted) {
            this.fail(publication.entry, new Error('Claude root process exited.'))
          }
        }, () => {
          if (!spawned.quiescent) this.closed = true
          if (publication.entry !== undefined) {
            this.fail(publication.entry, new Error('Claude root process failed under the initiating policy.'))
          }
        })
        if (publication.entry !== undefined) publication.entry.process = process
        return process
      },
    } }) } catch (_error: unknown) {
      lifetime.abort(); input.close()
      const spawned = (): ClaudeRootProcess | undefined => process
      const child = spawned(); child?.kill('SIGTERM')
      if (child !== undefined) { await Promise.allSettled([child.done]); if (!child.quiescent) { this.closed = true; throw new Error('Claude root startup shutdown could not be confirmed.') } }
      throw new Error('Claude root SDK startup failed.')
    }
    const entry: Entry = { input, query, lifetime, nativeSession, model, system, policyKey: JSON.stringify(policy),
      cwd: agent.session.header.cwd ?? policy.workspaceRoot,
      profile, inputHistory: '', marker: '', bytes: 0, answer: '', startupFrames: [], permissions: new Set(), pump: Promise.resolve(), ...process === undefined ? {} : { process } }
    publication.entry = entry
    this.discoverModels(providerName, query)
    const owned = entry
    owned.pump = (async () => {
      try {
        for await (const message of query) {
          if (message.type === 'system' && message.subtype === 'background_tasks_changed' && message.tasks.length > 0
            || message.type === 'system' && message.subtype === 'memory_recall') {
            // Rejected raw wire bytes were already bounded before SDK decoding.
            owned.bytes += Buffer.byteLength(JSON.stringify(message))
            throw new Error('Claude root does not retain background tasks or recalled native memory.')
          }
          const active = owned.active
          if (active === undefined) {
            const prior = owned.last
            if (prior !== undefined && message.type === 'system' && (message.subtype === 'session_state_changed' && message.state === 'idle' || message.subtype === 'status' && message.status === null || message.subtype === 'background_tasks_changed' && message.tasks.length === 0)) {
              if (message.session_id !== owned.nativeSession) throw new Error('Claude root idle frame has a different native session.')
              const protocol: ClaudeRootProtocolRecord = { provider: 'claude-code', profile: owned.profile, connectionId: brandString<SkillNativeConnectionId>(this.config.connectionId),
                sessionId: brandString<SkillClaudeSessionId>(owned.nativeSession), sendId: brandString<SkillClaudeSendId>(prior.sendId), phase: 'frame', message: jsonSchema.json().parse(JSON.parse(JSON.stringify(message))) }
              owned.bytes += Buffer.byteLength(JSON.stringify(protocol))
              if (owned.bytes > this.config.maxSessionBytes) throw new Error('Claude root native session exceeds its configured protocol bound.')
              prior.agent.session.append('claude-code/root-protocol', protocol, { ignorable: true })
              if (!await this.ctx.sessions.flush(prior.agent.session)) throw new Error('Claude root idle metadata is not durable.')
              continue
            }
            owned.bytes += Buffer.byteLength(JSON.stringify(message))
            if (owned.bytes > this.config.maxSessionBytes || message.type !== 'system' || message.subtype !== 'init'
              || owned.startupFrames.length >= this.config.maxPendingFrames || prior !== undefined) throw new Error('Claude root received an unsupported idle frame.')
            this.validateInit(owned, message); owned.startupFrames.push(message); continue
          }
          const protocol: ClaudeRootProtocolRecord = { provider: 'claude-code', profile: owned.profile, connectionId: brandString<SkillNativeConnectionId>(this.config.connectionId),
            sessionId: brandString<SkillClaudeSessionId>(owned.nativeSession), sendId: brandString<SkillClaudeSendId>(active.sendId), phase: 'frame',
            message: jsonSchema.json().parse(JSON.parse(JSON.stringify(message))) }
          const frameBytes = Buffer.byteLength(JSON.stringify(protocol)); active.bytes += frameBytes; owned.bytes += frameBytes
          if (owned.bytes > this.config.maxSessionBytes) throw new Error('Claude root native session exceeds its configured protocol bound.')
          if (active.bytes > this.config.maxOutputBytes) throw new Error('Claude root frames exceed the configured output bound.')
          if (message.type === 'conversation_reset') throw new Error('Claude root does not continue after a native conversation reset.')
          if (message.type === 'system' && message.subtype === 'init') this.validateInit(owned, message)
          if (message.type === 'system' && (message.subtype === 'compact_boundary' || message.subtype === 'status' && message.status === 'compacting' || message.subtype === 'model_refusal_fallback')) throw new Error('Claude root does not retain unsupported compaction or background work.')
          if ('session_id' in message && message.session_id !== owned.nativeSession) throw new Error('Claude root frame has a different native session.')
          const replayed: unknown = 'isReplay' in message ? message.isReplay : false
          if ('parent_tool_use_id' in message && message.parent_tool_use_id !== null
            || 'isSynthetic' in message && message.isSynthetic || Boolean(replayed)) {
            throw new Error('Claude root does not retain nested, synthetic or replayed native state.')
          }
          if (active.terminal && message.type !== 'system') throw new Error('Claude root received native work after its terminal result.')
          if (message.type === 'assistant') {
            if (message.supersedes !== undefined || message.resumed_from_incomplete_thinking === true) throw new Error('Claude root does not continue unverifiable native context replacement.')
            if (message.aborted === true) throw new Error('Claude root assistant frame was interrupted.')
            if (message.user_message_uuid !== undefined && !correlated(message, active.sendId)) throw new Error('Claude root frame does not match the current send.')
            if (correlated(message, active.sendId)) active.bound = true
            if (!active.bound) throw new Error('Claude root assistant frame lacks the actual send correlation.')
          } else if (message.type === 'result') {
            if (!correlated(message, active.sendId)) throw new Error('Claude root terminal frame is not attributable to the current send.')
          }
          active.agent.session.append('claude-code/root-protocol', protocol, { ignorable: true })
          if (!await this.ctx.sessions.flush(active.agent.session)) throw new Error('Claude root public SDK frame is not durable.')
          if (message.type === 'system' && ['task_started', 'task_progress', 'task_notification', 'task_updated'].includes(message.subtype)) {
            active.observations.observe(message)
            if (active.observations.isInvalid) throw new Error('Claude root task metadata is not direct foreground Bash work.')
            continue
          }
          if (active.terminal || message.type === 'system' && !active.bound) continue
          if (active.frames.length >= this.config.maxPendingFrames) throw new Error('Claude root frames exceed the configured pending bound.')
          if (!this.authority(owned, active)) continue
          if (message.type === 'result') active.terminal = true
          active.observations.observe(message)
          if (active.observations.isInvalid) throw new Error('Claude root direct native action could not be attributed safely.')
          for (const wake of active.receiptWaiters.values()) wake()
          active.frames.push(message); active.wake?.()
        }
        if (!lifetime.signal.aborted) this.fail(owned, new Error('Claude root SDK stream ended.'))
      } catch (_error: unknown) { this.fail(owned, new Error('Claude root SDK stream failed or exceeded its attribution bounds.')) }
    })()
    return owned
  }
  private sessionProject(session: Session): { readonly id: string; readonly path: string } | undefined {
    const projects = this.ctx.workspaceRegistry.list()
    const direct = projects.find(candidate => candidate.path === session.header.cwd)
    if (direct !== undefined) return direct
    const checkout = session.snapshotEvents().findLast(event => String(event.type) === 'session/worktree')?.data
    if (typeof checkout !== 'object' || checkout === null
      || !('workerBotId' in checkout) || typeof checkout.workerBotId !== 'string'
      || !('workspaceId' in checkout) || !('path' in checkout) || checkout.path !== session.header.cwd
      || !('repositoryRoot' in checkout) || typeof checkout.repositoryRoot !== 'string'
      || !isAbsolute(checkout.repositoryRoot)) return undefined
    const project = projects.find(candidate => candidate.id === checkout.workspaceId)
    if (project === undefined) return undefined
    const offset = relative(checkout.repositoryRoot, project.path)
    return isAbsolute(offset) || offset === '..' || offset.startsWith('..' + sep) ? undefined : project
  }

  override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const agent = this.ctx.agents.currentInitiator()
    if (this.closed || options.purpose !== undefined
      || options.reasoningEffort !== undefined || options.serviceTier !== undefined || options.maxTokens !== undefined
      || agent === undefined || this.ctx.agents.get(agent.id) !== agent || options.sessionId !== agent.session.id
      || agent.session.header.parentSession !== undefined || agent.session.header.origin === 'subagent' || agent.session.header.isSeeded
      || (agent.session.header.delegationDepth ?? 0) !== 0) throw new Error('Claude native turns require the exact live root session and configured route.')
    if (options.model !== this.config.model && !this.discoveredModels.has(options.model)) {
      throw new Error('Claude native turn requested a model absent from the live SDK catalog.')
    }
    options.signal?.throwIfAborted()
    const project = this.sessionProject(agent.session)
    if (this.ctx.sessions.get(agent.session.id) !== agent.session || project === undefined) throw new Error('Claude root route requires the exact registered project and Session.')
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    if (policy.workspaceRoot !== agent.session.header.cwd) throw new Error('Claude root policy must use the active Session directory.')
    const system = [options.system, ...options.messages.filter(message => message.role === 'system').flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : [])),
      'Use the configured native tools within the current project instructions. Native results do not verify task quality.'].filter(Boolean).join('\n\n')
    const history = textHistory(options)
    if (Buffer.byteLength(JSON.stringify({ system, history })) > this.config.maxInputBytes) throw new Error('Claude root prompt exceeds the configured input bound.')
    const key = agent.session.id
    let entry = this.entries.get(key)
    if (entry !== undefined && entry.lifetime.signal.aborted && entry.active === undefined) {
      await this.close(entry); this.entries.delete(key); entry = undefined
    }
    if (entry?.active !== undefined || entry?.closing !== undefined) throw new Error('Finish the current Claude root session operation first.')
    const markerIndex = entry === undefined ? -1 : options.messages.findLastIndex(message => message.role === 'assistant'
      && typeof message.source.replayState === 'object' && message.source.replayState !== null
      && 'response' in message.source.replayState && typeof message.source.replayState.response === 'object'
      && message.source.replayState.response !== null && 'claudeRootMarker' in message.source.replayState.response
      && message.source.replayState.response.claudeRootMarker === entry?.marker)
    const continuing = entry !== undefined && markerIndex >= 0
      && textHistory({ ...options, messages: options.messages.slice(markerIndex, markerIndex + 1) }) === entry.answer
      && entry.system === system && entry.policyKey === JSON.stringify(policy)
      && textHistory({ ...options, messages: options.messages.slice(0, markerIndex) }) === entry.inputHistory
    if (entry !== undefined && !continuing) { await this.close(entry); this.entries.delete(key); entry = undefined }
    if (entry === undefined) {
      if (this.starting.has(key) || this.entries.size + this.starting.size >= this.config.maxSessions) throw new Error('Claude root native session limit reached.')
      this.starting.add(key)
      try {
        entry = await this.create(agent, system, policy, project, options.model)
        this.entries.set(key, entry)
      } finally { this.starting.delete(key) }
    }
    const owned = entry
    try {
      await this.selectModel(owned, options.model)
    } catch (error) {
      await this.close(owned).catch(() => {})
      if (this.entries.get(key) === owned) this.entries.delete(key)
      throw error
    }
    const turn = new AbortController()
    const signal = AbortSignal.any([turn.signal, owned.lifetime.signal, ...options.signal === undefined ? [] : [options.signal]])
    const sendId = randomUUID()
    const observations = new ClaudeRootObservations(this.config.connectionId, owned.nativeSession, sendId, this.config.maxItems,
      (item) => { agent.session.append('skill/native-item', item, { ignorable: true }) }, policy.workspaceRoot)
    const active: Active = {
      agent, sendId, signal, observations, frames: [], permissionIds: new Set(), receiptWaiters: new Map(),
      project, bound: false, terminal: false, bytes: 0,
    }
    owned.active = active
    const onAbort = () => { this.fail(owned, new Error('Claude root turn was cancelled.')) }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => { this.fail(owned, new Error('Claude root turn exceeded its configured duration.')) }, this.config.maxTurnMs)
    let complete = false; let index = 0; const answer: string[] = []
    try {
      const suffix = continuing ? textHistory({ ...options, messages: options.messages.slice(markerIndex + 1) }) : history
      signal.throwIfAborted()
      const message: SDKUserMessage = { type: 'user', uuid: sendId, session_id: owned.nativeSession, parent_tool_use_id: null,
        message: { role: 'user', content: `Conversation context from Harness (quoted roles):\n${suffix}` } }
      const request: ClaudeRootProtocolRecord = { provider: 'claude-code', profile: owned.profile, connectionId: brandString<SkillNativeConnectionId>(this.config.connectionId),
        sessionId: brandString<SkillClaudeSessionId>(owned.nativeSession), sendId: brandString<SkillClaudeSendId>(sendId), phase: 'request', system,
        message: jsonSchema.json().parse(JSON.parse(JSON.stringify(message))) }
      const requestBytes = Buffer.byteLength(JSON.stringify(request)); owned.bytes += requestBytes
      if (requestBytes > this.config.maxInputBytes || owned.bytes > this.config.maxSessionBytes) throw new Error('Claude root complete SDK request exceeds its configured byte bound.')
      agent.session.append('claude-code/root-protocol', request, { ignorable: true })
      if (!await this.ctx.sessions.flush(agent.session)) throw new Error('Claude root SDK request is not durable.')
      signal.throwIfAborted()
      if (!this.authority(owned, active)) throw new Error('Claude root initiating authority changed before dispatch.')
      for (const frame of owned.startupFrames.splice(0)) {
        const protocol: ClaudeRootProtocolRecord = { provider: 'claude-code', profile: owned.profile, connectionId: request.connectionId, sessionId: request.sessionId, sendId: request.sendId,
          phase: 'frame', message: jsonSchema.json().parse(JSON.parse(JSON.stringify(frame))) }
        const bytes = Buffer.byteLength(JSON.stringify(protocol)); active.bytes += bytes; owned.bytes += bytes
        if (active.bytes > this.config.maxOutputBytes || owned.bytes > this.config.maxSessionBytes) throw new Error('Claude root startup protocol exceeds its configured bound.')
        agent.session.append('claude-code/root-protocol', protocol, { ignorable: true })
      }
      if (!await this.ctx.sessions.flush(agent.session)) throw new Error('Claude root startup protocol is not durable.')
      signal.throwIfAborted(); owned.input.push(message)
      while (!complete) {
        assertSendActive(active, signal)
        if (active.frames.length === 0) await new Promise<void>((resolve) => { active.wake = resolve })
        active.wake = undefined
        assertSendActive(active, signal)
        const message = active.frames.shift()
        if (message?.type === 'assistant') {
          for (const block of message.message.content) if (block.type === 'text') {
            answer.push(block.text)
            yield { type: 'block-start', index, blockType: 'text' }; yield { type: 'text-delta', index, text: block.text }
            yield { type: 'block-end', index: index++, block: { type: 'text', text: block.text } }
          }
        } else if (message?.type === 'result') {
          if (message.subtype !== 'success' || message.is_error) throw new Error('Claude root native turn did not complete successfully.')
          turn.abort()
          while (owned.permissions.size > 0) await Promise.allSettled([...owned.permissions])
          assertSendNotFailed(active)
          if (index === 0 && message.result.length > 0) {
            answer.push(message.result)
            yield { type: 'block-start', index, blockType: 'text' }; yield { type: 'text-delta', index, text: message.result }
            yield { type: 'block-end', index: index++, block: { type: 'text', text: message.result } }
          }
          owned.inputHistory = history; owned.answer = JSON.stringify([{ role: 'assistant', text: answer.join('\n') }]); owned.marker = randomUUID(); complete = true
          yield { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { claudeRootMarker: owned.marker } } }
        }
      }
    } finally {
      turn.abort()
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (complete) owned.last = active
      if (owned.active === active) owned.active = undefined
      if (!complete) {
        try { observations.invalidate() } catch (_error: unknown) { /* Closing still drains the exact native owner. */ }
        await this.close(owned); this.entries.delete(key)
      }
    }
  }
  async dispose(): Promise<void> {
    this.closed = true
    for (const process of this.processes) process.kill('SIGTERM')
    await Promise.all([...this.entries.values()].map(entry => this.close(entry)))
    await Promise.allSettled([...this.processes].map(process => process.done))
    if ([...this.processes].some(process => !process.quiescent)) throw new Error('Claude root process shutdown could not be confirmed.')
    this.entries.clear()
  }
  policyChanged(id: SessionId): void {
    const entry = this.entries.get(id)
    if (entry !== undefined) {
      this.fail(entry, new Error('Claude root policy changed.'))
      void this.close(entry).then(() => { if (this.entries.get(id) === entry) this.entries.delete(id) }, () => {})
    }
  }
  async disposeSession(id: SessionId): Promise<void> {
    const entry = this.entries.get(id)
    if (entry !== undefined) { await this.close(entry); this.entries.delete(id) }
  }
}

export async function apply(ctx: Context, config: ClaudeCodeRootConfig): Promise<void> {
  const resolved = Config(config) as Required<ClaudeCodeRootConfig>
  if (!nativeIdentity(resolved.connectionId)) throw new Error('Claude root connection identity must be bounded alphanumeric metadata.')
  const { writableRoots } = await import('@yharness/sandbox').catch((error: unknown) => {
    throw new Error('The enabled Claude root route requires the sandbox package.', { cause: error })
  })
  const adapter = new ClaudeRootAdapter(ctx, resolved, writableRoots)
  ctx.effect(() => ctx.llm.registerAdapter([providerName], adapter))
  ctx.on('session/disposed', (session) => {
    void adapter.disposeSession(session.id).catch((error: unknown) => {
      ctx.logger.warn('Claude root session disposal failed: %o', error)
    })
  })
  ctx.on('session/event', (session, event) => { if (event.type === 'sandbox/mode') adapter.policyChanged(session.id) })
  ctx.effect(() => () => adapter.dispose())
}
