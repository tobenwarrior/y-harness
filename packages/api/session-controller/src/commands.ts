/** Session commands whose activation policy is explicit at each Remote method. */

import { modelAvailable } from './catalog.ts'
import { realpath, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from '@yharness/cordis'
import { brandString } from '@yharness/brand'
import type { Agent, ModelSelection as AgentModelSelection } from '@yharness/agent'
import { AttachmentError } from '@yharness/attachment'
import type {
  AttachmentAdmissionPart, FileAttachmentRef, ImageAttachmentRef,
} from '@yharness/attachment'
import type { FileUploadReceiptId } from '@yharness/client-file-upload/types'
import type {} from '@yharness/client-file-upload'
import {
  ReasoningEffortId, ServiceTierId, assistantStreamChunks, createUserMessage, freezeMessage,
} from '@yharness/llm'
import type { MessageSource } from '@yharness/llm'
import { buildForkSeed } from '@yharness/session/fork'
import { SessionLogOffset, SessionSeq } from '@yharness/session'
import type { SessionEvent, SessionHeader, SessionId, UserMessage } from '@yharness/session'
import { SessionQueryError, type SessionObservation } from '@yharness/session-query'
import { SessionTitleInvalidError } from '@yharness/session-title'
import { canonicalClientTimeZone } from '@yharness/util-time'
import { assertNever } from '@yharness/util-values'
import { RemoteError, remoteErrorOf } from '@yharness/typert-protocol'
import type { Workspace } from '@yharness/workspace'
import {
  ApiSessionAgentController,
  ApiSessionCwdConflict,
  ApiSessionNotFound,
  ApiSessionPresetConflict,
  ApiSessionSubagentOwnership,
  apiSessionSubagentOwnershipError,
  hasApiSessionSubagentOwner,
  inspectApiSession,
} from './agent.ts'
import type {
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionCreateRequest,
  SessionCreateValue,
  SessionForkRequest,
  SessionForkValue,
  SessionPromptRequest,
  SessionPromptValue,
  SessionRenameRequest,
  SessionRenameValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  ModelSelection,
  SessionWorktreeValue,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
  SessionRequestId,
} from './types.ts'
import type { SessionWorktreeCreated, SessionWorktreeManager } from './worktree.ts'

interface SessionReadState {
  readonly id: SessionId
  readonly header: SessionHeader
  readonly events: readonly SessionEvent[]
}

type PromptContentCandidate =
  | SessionPromptRequest['content'][number]
  | Extract<SessionUpdateQueueRequest['action'], { readonly kind: 'edit' }>['content'][number]

function hasPromptContent(content: readonly PromptContentCandidate[]): boolean {
  return content.some(part => part.type !== 'text' || part.text.trim().length > 0)
}

/**
 * Resolve the omitted-`atSeq` default to the latest completed-turn prefix,
 * including standalone events before the next turn begins.
 */
function latestCompletedPrefixBoundary(events: readonly SessionEvent[]): SessionSeq | undefined {
  const lastTurnEnd = events.findLast(event => event.type === 'turn/end')
  if (lastTurnEnd === undefined) return undefined
  let boundary = lastTurnEnd.seq
  for (const next of events.slice(boundary + 1)) {
    if (next.type === 'turn/start' || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced') break
    boundary = next.seq
  }
  return boundary
}

/**
 * Resolve one selected source directory inside its newly-created checkout.
 *
 * Both paths are canonicalized before calculating the relative directory so a
 * symlink cannot make a source outside the repository appear to be a child.
 * @param sourceCwd - canonical source directory selected by the caller.
 * @param worktree - newly-created checkout returned by the worktree manager.
 * @returns the matching directory in the child checkout.
 */
async function worktreeCwd(
  sourceCwd: string,
  worktree: SessionWorktreeCreated,
): Promise<string> {
  const [repositoryRoot, checkoutRoot] = await Promise.all([
    canonicalDirectory(worktree.repositoryRoot),
    canonicalDirectory(worktree.path),
  ])
  const sourceRelativePath = relative(repositoryRoot, sourceCwd)
  if (isAbsolute(sourceRelativePath)
    || sourceRelativePath === '..'
    || sourceRelativePath.startsWith(`..${sep}`)) {
    throw new Error(`selected directory is outside repository root "${repositoryRoot}"`)
  }
  const selected = sourceRelativePath === ''
    ? checkoutRoot
    : resolve(checkoutRoot, sourceRelativePath)
  if (selected !== checkoutRoot && !selected.startsWith(`${checkoutRoot}${sep}`)) {
    throw new Error(`selected directory escapes worktree "${checkoutRoot}"`)
  }
  const canonicalSelected = await canonicalDirectory(selected)
  const checkoutRelativePath = relative(checkoutRoot, canonicalSelected)
  if (isAbsolute(checkoutRelativePath)
    || checkoutRelativePath === '..'
    || checkoutRelativePath.startsWith(`..${sep}`)) {
    throw new Error(`selected directory escapes worktree "${checkoutRoot}"`)
  }
  return canonicalSelected
}

/**
 * Canonicalize and verify a directory before using it as a Session cwd.
 * @param path - path selected by the caller or returned by a worktree helper.
 * @returns an absolute canonical directory path.
 */
async function canonicalDirectory(path: string): Promise<string> {
  const canonical = await realpath(path)
  const details = await stat(canonical)
  if (!details.isDirectory()) throw new Error(`path is not a directory: ${canonical}`)
  return canonical
}

/** Implements Session business commands delegated by the Session Controller Remote service. */
export class SessionCommandController {
  /**
   * @param ctx - Host context carrying Agent, model, attachment, title, and Workspace services.
   * @param agents - sole owner of create, resume, and Session-local model selection.
   * @param defaultCwd - project directory used when create names neither a Workspace nor a cwd.
   * @param worktrees - optional lifecycle for explicitly isolated Session creation.
   */
  constructor(
    private readonly ctx: Context,
    private readonly agents: ApiSessionAgentController,
    private readonly defaultCwd: string,
    private readonly worktrees?: SessionWorktreeManager,
  ) {}

  /** Resolve the optional worktree provider for one create request. */
  private currentWorktrees(): SessionWorktreeManager | undefined {
    return this.worktrees
  }

  /**
   * Probe a registered project's worktree eligibility without creating a Session.
   * @param workspace - current registered project.
   * @param signal - cancellation for Git discovery.
   * @returns whether the active provider can isolate this project.
   */
  async canCreateWorktree(workspace: Workspace, signal: AbortSignal): Promise<boolean> {
    return await this.currentWorktrees()?.canCreate?.(workspace.path, signal) ?? false
  }

  /**
   * Create or idempotently adopt one ordinary Session.
   * @param request - requested identity, location, Agent preset, and optional Session-local model route.
   * @param signal - optional caller cancellation for Agent activation.
   * @param admitWorker - revalidate a Host-admitted worker's project immediately before worktree creation.
   * @returns the Session identity and resolved preset when configured.
   */
  async create(request: SessionCreateRequest, signal?: AbortSignal, admitWorker?: () => Promise<void>): Promise<SessionCreateValue> {
    signal?.throwIfAborted()
    if (request.workspaceId !== undefined && request.cwd !== undefined) {
      throw new RemoteError('gateway/bad-request', 'session.create accepts workspaceId or cwd, not both', {})
    }
    if (request.sessionId !== undefined && request.modelSelection !== undefined) {
      throw new RemoteError(
        'gateway/bad-request',
        'session.create accepts modelSelection only when creating a new Session, not adopting an explicit id',
        {},
      )
    }
    if (request.sessionId !== undefined && request.worktree !== undefined) {
      throw new RemoteError(
        'gateway/bad-request',
        'session.create accepts worktree only when creating a new Session, not adopting an explicit id',
        {},
      )
    }
    const modelSelection = request.modelSelection === undefined
      ? undefined
      : await this.resolveCreateModelSelection(request.modelSelection, signal)
    const sessionId = request.sessionId ?? brandString<SessionId>(`session-${randomUUID()}`)
    let workspace: Workspace | undefined
    if (request.workspaceId !== undefined) {
      workspace = this.ctx.workspaceRegistry.get(request.workspaceId)
      if (workspace === undefined) {
        throw new RemoteError('workspace/not-found', `workspace "${request.workspaceId}" not found`, {
          workspaceId: request.workspaceId,
        })
      }
    }
    const sourceCwd = workspace?.path ?? request.cwd ?? this.defaultCwd
    let canonicalSourceCwd = sourceCwd
    let cwd = sourceCwd
    let materializedWorktree: SessionWorktreeCreated | undefined
    let validatedWorkerBotId: string | undefined
    const requestedWorkerBotId = request.worktree?.workerBotId
    const requestedWorkerParentSessionId = request.worktree?.workerParentSessionId
    if (requestedWorkerBotId !== undefined || requestedWorkerParentSessionId !== undefined) {
      if (request.worktree === undefined || requestedWorkerBotId === undefined
        || requestedWorkerParentSessionId === undefined || requestedWorkerBotId.trim() === '') {
        throw new RemoteError(
          'session/worktree-unavailable',
          'Bot worker worktrees require a Bot id and its root Session id',
          { reason: 'worker-owner-invalid' },
        )
      }
      signal?.throwIfAborted()
      const owner = this.ctx.get('sessionWorkerOwner')
      if (owner === undefined) {
        throw new RemoteError(
          'session/worktree-unavailable',
          'Bot worker worktrees are unavailable in this Host deployment',
          { reason: 'worker-owner-unavailable' },
        )
      }
      const resolvedOwner = await owner.ownerForSession(requestedWorkerParentSessionId)
      signal?.throwIfAborted()
      let sourceMatchesOwner = false
      if (resolvedOwner !== undefined) {
        try {
          const [canonicalSource, canonicalOwner] = await Promise.all([
            canonicalDirectory(sourceCwd),
            canonicalDirectory(resolvedOwner.cwd),
          ])
          sourceMatchesOwner = canonicalSource === canonicalOwner
        } catch {
          signal?.throwIfAborted()
          sourceMatchesOwner = false
        }
      }
      if (resolvedOwner === undefined || resolvedOwner.botId !== requestedWorkerBotId || !sourceMatchesOwner) {
        throw new RemoteError(
          'session/worktree-unavailable',
          'The requested Bot does not own the selected source directory',
          { reason: 'worker-owner-mismatch' },
        )
      }
      validatedWorkerBotId = resolvedOwner.botId
    }
    if (request.worktree !== undefined) {
      if (this.worktrees === undefined) {
        throw new RemoteError(
          'session/worktree-unavailable',
          'session worktree isolation is unavailable in this Host deployment',
          { reason: 'unsupported' },
        )
      }
      try {
        canonicalSourceCwd = await canonicalDirectory(sourceCwd)
      } catch (error) {
        signal?.throwIfAborted()
        throw new RemoteError(
          'session/worktree-unavailable',
          `cannot use "${sourceCwd}" as a worktree source: ${String(error)}`,
          { reason: 'source-unavailable' },
        )
      }
      const worktreeSignal = signal ?? new AbortController().signal
      if (admitWorker !== undefined) {
        if (canonicalSourceCwd !== sourceCwd) throw new Error('The worker project changed its canonical location.')
        await admitWorker()
        worktreeSignal.throwIfAborted()
      }
      let outcome: Awaited<ReturnType<SessionWorktreeManager['create']>>
      try {
        outcome = await this.worktrees.create(
          canonicalSourceCwd,
          request.worktree.label,
          sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId,
          worktreeSignal,
        )
      } catch (error) {
        signal?.throwIfAborted()
        throw new RemoteError(
          'session/worktree-unavailable',
          `failed to create a worktree for session "${sessionId}": ${String(error)}`,
          { reason: 'git-unavailable' },
        )
      }
      if (outcome.kind !== 'created') {
        signal?.throwIfAborted()
        const reason = outcome.kind === 'refused' ? outcome.reason : `git-${outcome.stage}`
        const detail = outcome.kind === 'refused' ? outcome.detail : outcome.stderr
        throw new RemoteError(
          'session/worktree-unavailable',
          `failed to create a worktree for session "${sessionId}": ${detail}`,
          { reason },
        )
      }
      materializedWorktree = outcome
      try {
        signal?.throwIfAborted()
        cwd = await worktreeCwd(canonicalSourceCwd, outcome)
        signal?.throwIfAborted()
      } catch (error) {
        await this.cleanupWorktree(outcome)
        signal?.throwIfAborted()
        throw new RemoteError(
          'session/worktree-unavailable',
          `cannot preserve the selected worktree subdirectory for "${sourceCwd}": ${String(error)}`,
          { reason: 'source-outside-repository' },
        )
      }
    }
    const sourceWorkspaceId = request.workspaceId ?? (validatedWorkerBotId === undefined
      ? undefined
      : this.ctx.workspaceRegistry.list().find(candidate => candidate.path === canonicalSourceCwd)?.id)
    let adopted: Agent
    const worktreeValue: SessionWorktreeValue | undefined = materializedWorktree === undefined
      ? undefined
      : {
        path: cwd,
        branch: materializedWorktree.branch,
        repositoryRoot: materializedWorktree.repositoryRoot,
        baseCommit: materializedWorktree.baseCommit,
        ...(sourceWorkspaceId === undefined ? {} : { workspaceId: sourceWorkspaceId }),
        ...(validatedWorkerBotId === undefined ? {} : { workerBotId: validatedWorkerBotId }),
        ...((admitWorker === undefined && validatedWorkerBotId === undefined) || request.worktree === undefined
          ? {}
          : { workerLabel: request.worktree.label }),
      }
    try {
      if (modelSelection === undefined) {
        adopted = worktreeValue === undefined
          ? await this.agents.ensureSession(
            sessionId,
            cwd,
            request.sessionId !== undefined,
            request.agentPreset,
            signal,
          )
          : await this.agents.ensureSession(
            sessionId,
            cwd,
            false,
            request.agentPreset,
            signal,
            undefined,
            worktreeValue,
          )
      } else {
        adopted = worktreeValue === undefined
          ? await this.agents.ensureSession(
            sessionId,
            cwd,
            false,
            request.agentPreset,
            signal,
            modelSelection,
          )
          : await this.agents.ensureSession(
            sessionId,
            cwd,
            false,
            request.agentPreset,
            signal,
            modelSelection,
            worktreeValue,
          )
      }
    } catch (error) {
      // Once the Session was published, its checkout belongs to that durable
      // identity even if the caller loses the create response. Only remove a
      // checkout while the Agent setup still failed before publication.
      if (materializedWorktree !== undefined && this.ctx.sessions.get(sessionId) === undefined) {
        await this.cleanupWorktree(materializedWorktree)
      }
      this.rejectCreation(sessionId, error)
    }
    signal?.throwIfAborted()
    if (workspace !== undefined && materializedWorktree === undefined) {
      try {
        await workspace.attachSession(sessionId)
      } catch (error) {
        throw new RemoteError(
          'session/workspace-attach-failed',
          `session "${sessionId}" was created but could not attach to workspace "${workspace.id}": ${String(error)}`,
          { sessionId, workspaceId: workspace.id },
        )
      }
      signal?.throwIfAborted()
    }
    const agentPreset = this.agents.presetForSession(adopted.session)
    return {
      sessionId,
      ...(agentPreset === undefined ? {} : { agentPreset }),
      ...(modelSelection === undefined ? {} : { modelSelection }),
      ...(worktreeValue === undefined ? {} : { worktree: worktreeValue }),
    }
  }

  /**
   * Validate and install one Session-local model selection; save the default in the background.
   * @param request - Session identity and requested model selection.
   * @returns the normalized selection installed for the Session, without waiting for default persistence.
   */
  async selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    const agent = await this.resolveAgent(request.sessionId)
    return this.agents.serializeImageAdmission(agent, async () => {
      try {
        await this.requireModel(request)
        const resolved = await this.ctx.llm.resolveCallConfig({
          provider: request.provider,
          model: request.model,
          ...(request.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: ReasoningEffortId(request.reasoningEffort) }),
          ...(request.serviceTier === undefined
            ? {}
            : { serviceTier: ServiceTierId(request.serviceTier) }),
        })
        const selected: AgentModelSelection = {
          provider: resolved.provider,
          model: resolved.model,
          ...(resolved.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: resolved.reasoningEffort }),
          ...(resolved.serviceTier === undefined
            ? {}
            : { serviceTier: resolved.serviceTier }),
        }
        this.agents.selectForNextRequest(agent, selected)
        void this.ctx.agentDefaultModel.saveSelection(selected).catch((error: unknown) => {
          this.ctx.logger.warn(
            `session-controller: model selection changed for the Session but the default was not saved: ${String(error)}`,
          )
        })
        return { selected: { ...selected } }
      } catch (error) {
        if (remoteErrorOf(error) !== undefined) throw error
        throw new RemoteError(
          'session/model-unavailable',
          error instanceof Error ? error.message : String(error),
          { provider: request.provider, model: request.model },
        )
      }
    })
  }

  /**
   * Normalize and append a user-owned Session title.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  async rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    const agent = await this.resolveAgent(request.sessionId)
    const titles = this.ctx.get('sessionTitle')
    if (titles === undefined) {
      throw new RemoteError('gateway/internal', 'renaming is unavailable: this deployment mounts no session-title service', {})
    }
    try {
      const accepted = titles.rename(agent.session, request.title)
      return { title: accepted.title, seq: accepted.eventSeq }
    } catch (error) {
      if (error instanceof SessionTitleInvalidError) {
        throw new RemoteError('session/title-invalid', error.message, { sessionId: request.sessionId })
      }
      throw new RemoteError(
        'gateway/internal',
        `failed to rename session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
  }

  /**
   * Create a new ordinary Session from an exact event prefix. An explicit
   * `atSeq` is the inclusive cut; an omitted value selects the latest
   * completed-turn prefix. An open cut receives synthetic fork closers.
   * @param request - source Session and optional exact event boundary.
   * @returns the new Session identity.
   */
  async fork(request: SessionForkRequest): Promise<SessionForkValue> {
    let atSeq: ReturnType<typeof SessionSeq> | undefined
    try {
      atSeq = request.atSeq === undefined ? undefined : SessionSeq(request.atSeq)
    } catch {
      throw new RemoteError('gateway/bad-request', 'atSeq must be a non-negative safe integer', {})
    }
    let observed: SessionObservation
    try {
      observed = await this.ctx.sessionQuery.observeSession(request.sessionId)
    } catch (error) {
      if (error instanceof SessionQueryError
        && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${request.sessionId}" not found`, {
          sessionId: request.sessionId,
        })
      }
      throw new RemoteError(
        'gateway/internal',
        `fork source unavailable for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    using source = observed
    const boundary = atSeq ?? latestCompletedPrefixBoundary(source.events)
    if (boundary === undefined || source.events[boundary]?.seq !== boundary) {
      throw new RemoteError(
        'session/fork-unavailable',
        request.atSeq === undefined
          ? `session "${request.sessionId}" has no completed turn to fork from`
          : `event ${String(request.atSeq)} does not exist in session "${request.sessionId}" (last seq: ${String(source.events.at(-1)?.seq ?? 'none')})`,
        { sessionId: request.sessionId },
      )
    }
    const seed = buildForkSeed(source.events, boundary)
    let workspace: Workspace | undefined
    try {
      workspace = await this.forkWorkspace(source.header)
    } catch (error) {
      throw new RemoteError(
        'gateway/internal',
        `failed to resolve fork workspace for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    const childId = brandString<SessionId>(`session-${randomUUID()}`)
    const composition = await this.agents.composeAgent(this.agents.presetForObservation(source))
    try {
      const { provider, model } = this.ctx.agentDefaultModel.currentSelection()
      await this.ctx.agents.create({
        sessionId: childId,
        seed,
        inheritedEventCount: SessionLogOffset(boundary + 1),
        meta: {
          ...(source.header.cwd === undefined ? {} : { cwd: source.header.cwd }),
          parentSession: source.header.id,
          isSeeded: true,
          ...(composition.agentPreset === undefined
            ? {}
            : { agentPreset: composition.agentPreset }),
        },
        agentOptions: { provider, model },
        setup: composition.setup,
      })
    } catch (error) {
      throw new RemoteError(
        'gateway/internal',
        `failed to fork session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    if (workspace !== undefined) {
      try {
        await workspace.attachSession(childId)
      } catch (error) {
        throw new RemoteError(
          'session/workspace-attach-failed',
          `session "${childId}" was forked but could not attach to workspace "${workspace.id}": ${String(error)}`,
          { sessionId: childId, workspaceId: workspace.id },
        )
      }
    }
    return { sessionId: childId }
  }

  /**
   * Reject empty content, then admit one prompt after Agent and attachment validation.
   * @param request - Session identity, prompt content, source metadata, and delivery mode.
   * @returns acknowledgement that the Agent accepted the prompt.
   */
  async prompt(request: SessionPromptRequest): Promise<SessionPromptValue> {
    if (!hasPromptContent(request.content)) {
      throw new RemoteError(
        'gateway/bad-request',
        'prompt content must include non-whitespace text or an attachment',
        {},
      )
    }
    const clientTimeZone = request.clientTimeZone === undefined
      ? undefined
      : canonicalClientTimeZone(request.clientTimeZone)
    if (request.clientTimeZone !== undefined && clientTimeZone === undefined) {
      throw new RemoteError(
        'session/invalid-time-zone',
        'clientTimeZone must be UTC or a valid IANA Area/Location name',
        { value: request.clientTimeZone },
      )
    }
    const agent = await this.resolveAgent(request.sessionId)
    if (hasPromptRequest(agent, request.requestId)) return { accepted: true }
    const source: MessageSource = {
      kind: 'user',
      rpcId: request.requestId,
      ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
    }
    const hasImage = request.content.some(part => part.type === 'image')
    const admit = async (): Promise<SessionPromptValue> => {
      try {
        if (hasImage) {
          const current = this.agents.selectionFor(agent).current
          const model = await this.ctx.llm.resolveModelInfo(current.provider, current.model)
          if (model.inputModalities !== undefined && !model.inputModalities.includes('image')) {
            throw new RemoteError(
              'session/attachment-invalid',
              `Model "${current.model}" does not support image input.`,
              { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
            )
          }
        }
        const admission = resolvePromptFileReceipts(
          request.content,
          receiptId => this.ctx.fileUploads.resolve(agent, receiptId),
        )
        const content = await this.ctx.attachments.admitPromptContent(admission.content)
        const message: UserMessage = createUserMessage({ content, source })
        if (this.ctx.agents.get(agent.id) !== agent) {
          throw new RemoteError(
            'session/not-found',
            `session "${agent.id}" was disposed during prompt admission`,
            { sessionId: agent.id },
          )
        }
        using binding = this.ctx.fileUploads.bindPrompt(agent, admission.receiptIds, request.requestId)
        if (request.mode === 'steer') agent.steer(message)
        else agent.followup(message)
        binding.commit()
      } catch (error) {
        if (remoteErrorOf(error) !== undefined) throw error
        if (error instanceof AttachmentError) {
          throw new RemoteError('session/attachment-invalid', error.message, { reason: error.code })
        }
        throw new RemoteError('session/agent-busy', 'prompt rejected', { reason: String(error) })
      }
      return { accepted: true }
    }
    return hasImage ? this.agents.serializeImageAdmission(agent, admit) : admit()
  }

  private async requireModel(selection: Pick<AgentModelSelection, 'provider' | 'model'>): Promise<void> {
    if (!await modelAvailable(this.ctx, selection)) {
      throw new RemoteError('session/model-unavailable', 'Select an available model before sending a message.',
        { provider: selection.provider, model: selection.model })
    }
  }

  /**
   * Validate a create-time route without persisting it as the deployment default.
   * @param selection - provider route requested for the new Session.
   * @param signal - optional cancellation for provider catalog resolution.
   * @returns the adapter-normalized Session-local route.
   */
  private async resolveCreateModelSelection(
    selection: ModelSelection,
    signal?: AbortSignal,
  ): Promise<ModelSelection> {
    try {
      await this.requireModel(selection)
      const resolved = await this.ctx.llm.resolveCallConfig({
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: ReasoningEffortId(selection.reasoningEffort) }),
        ...(selection.serviceTier === undefined
          ? {}
          : { serviceTier: ServiceTierId(selection.serviceTier) }),
      }, signal)
      return {
        provider: resolved.provider,
        model: resolved.model,
        ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }),
        ...(resolved.serviceTier === undefined ? {} : { serviceTier: resolved.serviceTier }),
      }
    } catch (error) {
      signal?.throwIfAborted()
      if (remoteErrorOf(error) !== undefined) throw error
      throw new RemoteError(
        'session/model-unavailable',
        error instanceof Error ? error.message : String(error),
        { provider: selection.provider, model: selection.model },
      )
    }
  }

  /**
   * Read one durable image after proving the Session log references it.
   * @param request - Session and attachment identities used for authorization.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  async attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    let source: SessionReadState
    try {
      source = await this.readSessionState(request.sessionId)
    } catch (error) {
      if (error instanceof ApiSessionNotFound) {
        throw new RemoteError('session/not-found', error.message, { sessionId: request.sessionId })
      }
      throw new RemoteError(
        'gateway/internal',
        `attachment authorization unavailable for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    const ref = referencedImage(source.events, String(request.attachmentId))
    if (ref === undefined) {
      throw new RemoteError(
        'session/attachment-invalid',
        'Image is not referenced by this session.',
        { reason: 'ATTACHMENT_NOT_REFERENCED' },
      )
    }
    try {
      const stored = await this.ctx.attachments.readImage(ref)
      return {
        attachment: stored.ref,
        data: Buffer.from(stored.data).toString('base64'),
      }
    } catch (error) {
      if (error instanceof AttachmentError) {
        throw new RemoteError('session/attachment-invalid', error.message, { reason: error.code })
      }
      throw new RemoteError('gateway/internal', 'Unable to read image attachment.', {})
    }
  }

  /**
   * Mutate one pending Inbox occurrence, restoring an ordinary cold Agent when needed.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  async updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    if (request.action.kind === 'edit') {
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- Remote callers can submit untyped JSON.
      if (request.action.content.some(block => block.type !== 'text')) {
        throw new RemoteError(
          'session/attachment-invalid',
          'queue edits accept text content only',
          { reason: 'QUEUE_EDIT_NON_TEXT' },
        )
      }
      if (!hasPromptContent(request.action.content)) {
        throw new RemoteError(
          'gateway/bad-request',
          'queue edit content must include non-whitespace text',
          {},
        )
      }
    }
    let agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      const found = await this.agents.resolveAgent(request.sessionId)
      if ('error' in found) {
        if (found.error.code !== 'session/not-found') throw found.error
        throw new RemoteError('session/queue-item-not-found', 'queued item is no longer pending', { itemId: request.itemId })
      }
      agent = found.agent
    }
    if (hasApiSessionSubagentOwner(this.ctx, agent.session, agent)) {
      const identity = this.ctx.sessionProjections
        .snapshot(agent.session, ['subagent'])
        .values.subagent
      if (identity?.mode !== 'continuable'
        || !agent.session.isOwnSeq(identity.seq)) {
        throw apiSessionSubagentOwnershipError(request.sessionId)
      }
    }
    const nextTurn = agent.inbox.nextTurn.find(message => message.id === request.itemId)
    const nextStep = agent.inbox.nextStep.find(message => message.id === request.itemId)
    const located = nextTurn === undefined
      ? nextStep === undefined ? undefined : { target: 'next-step' as const, message: nextStep }
      : { target: 'next-turn' as const, message: nextTurn }
    if (located === undefined) {
      throw new RemoteError('session/queue-item-not-found', 'queued item is no longer pending', { itemId: request.itemId })
    }
    const { target, message } = located
    if (request.action.kind === 'steer' && (target !== 'next-turn' || agent.status !== 'running')) {
      throw new RemoteError('session/steer-unavailable', 'current turn no longer accepts steering', { itemId: request.itemId })
    }
    switch (request.action.kind) {
      case 'edit':
        agent.inbox.replace(request.itemId, freezeMessage<UserMessage>({
          ...message,
          content: [...request.action.content],
        }))
        break
      case 'remove': {
        agent.inbox.remove(request.itemId)
        const source = message.source
        if (source.kind === 'user' && 'rpcId' in source) {
          this.ctx.fileUploads.retirePrompt(agent, source.rpcId)
        }
        break
      }
      case 'steer':
        agent.inbox.remove(request.itemId)
        agent.steer(message)
        break
      /* v8 ignore next 2 -- closed-union exhaustiveness guard */
      default:
        assertNever(request.action, 'queue action')
    }
    return { accepted: true }
  }

  /**
   * Cancel one live ordinary Agent while retaining pending inbox work.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  cancel(request: SessionCancelRequest): SessionCancelValue {
    const agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      throw new RemoteError(
        'session/not-found',
        `session "${request.sessionId}" not found (not attached)`,
        { sessionId: request.sessionId },
      )
    }
    if (hasApiSessionSubagentOwner(this.ctx, agent.session, agent)) {
      throw apiSessionSubagentOwnershipError(request.sessionId)
    }
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    return { accepted: true }
  }

  private async resolveAgent(sessionId: SessionId): Promise<Agent> {
    const found = await this.agents.resolveAgent(sessionId)
    if ('error' in found) throw found.error
    return found.agent
  }

  private rejectCreation(sessionId: SessionId, error: unknown): never {
    if (remoteErrorOf(error) !== undefined) throw error
    if (error instanceof Error && error.name === 'SessionAlreadyOwnedError') {
      throw new RemoteError('session/writer-held', error.message, { sessionId })
    }
    if (error instanceof ApiSessionPresetConflict) {
      throw new RemoteError('agent-preset/conflict', error.message, {
        sessionId: error.sessionId,
        requestedPreset: error.requestedPreset,
        ...(error.existingPreset === undefined ? {} : { existingPreset: error.existingPreset }),
      })
    }
    if (error instanceof ApiSessionCwdConflict) {
      throw new RemoteError('session/conflict', error.message, {
        sessionId: error.sessionId,
        requestedCwd: error.requestedCwd,
        ...(error.existingCwd === undefined ? {} : { existingCwd: error.existingCwd }),
      })
    }
    if (error instanceof ApiSessionSubagentOwnership) {
      throw apiSessionSubagentOwnershipError(error.sessionId)
    }
    throw new RemoteError('gateway/internal', `failed to create session "${sessionId}": ${String(error)}`, {})
  }

  /**
   * Remove a worktree that was materialized before Agent creation failed.
   * Cleanup deliberately uses a fresh signal so caller cancellation cannot
   * leave the newly-created checkout behind.
   * @param worktree - child checkout owned by this create attempt.
   */
  private async cleanupWorktree(worktree: SessionWorktreeCreated): Promise<void> {
    if (this.worktrees === undefined) return
    try {
      const result = await this.worktrees.remove(worktree, new AbortController().signal)
      if (result.kind === 'failed') {
        this.ctx.logger.warn(
          `session-controller: failed to clean up worktree "${worktree.path}": ${result.stderr}`,
        )
      }
    } catch (error) {
      this.ctx.logger.warn(
        `session-controller: failed to clean up worktree "${worktree.path}": ${String(error)}`,
      )
    }
  }

  private async readSessionState(sessionId: SessionId): Promise<SessionReadState> {
    const attached = this.ctx.sessions.get(sessionId)
    if (attached !== undefined) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      return { id: attached.id, header: attached.header, events: attached.snapshotEvents() }
    }
    const inspected = await inspectApiSession(this.ctx, sessionId)
    return { id: inspected.meta.id, header: inspected.meta, events: inspected.events }
  }

  private async forkWorkspace(source: SessionHeader): Promise<Workspace | undefined> {
    const workspaces = this.ctx.workspaceRegistry.list()
    const direct = workspaces.find(workspace => workspace.sessionIds.includes(source.id))
    if (direct !== undefined || source.origin !== 'subagent') return direct
    const lineage = await this.ctx.sessionQuery.traceSession(source.id)
    for (const ancestor of lineage.ancestors) {
      const workspace = workspaces.find(candidate => candidate.sessionIds.includes(ancestor.header.id))
      if (workspace !== undefined) return workspace
    }
    return undefined
  }
}

function resolvePromptFileReceipts(
  content: SessionPromptRequest['content'],
  stagedFile: (receiptId: FileUploadReceiptId) => FileAttachmentRef | undefined,
): { readonly content: AttachmentAdmissionPart[]; readonly receiptIds: readonly FileUploadReceiptId[] } {
  const receiptIds = new Set<FileUploadReceiptId>()
  const resolved = content.map((part): AttachmentAdmissionPart => {
    if (part.type !== 'file') return part
    const attachment = stagedFile(part.receiptId)
    if (attachment === undefined) {
      throw new RemoteError(
        'session/attachment-invalid',
        'File was not uploaded for this session.',
        { reason: 'FILE_NOT_STAGED' },
      )
    }
    receiptIds.add(part.receiptId)
    return { type: 'file', attachment }
  })
  return { content: resolved, receiptIds: [...receiptIds] }
}

function hasPromptRequest(agent: Agent, requestId: SessionRequestId): boolean {
  const matches = (message: UserMessage): boolean => {
    const source = message.source
    return source.kind === 'user' && 'rpcId' in source && source.rpcId === requestId
  }
  if (agent.inbox.nextTurn.some(matches) || agent.inbox.nextStep.some(matches)) return true
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  return agent.session.snapshotEvents().some((event) => {
    if (event.type !== 'user/message') return false
    const source = event.data.source
    return source.kind === 'user' && 'rpcId' in source && source.rpcId === requestId
  })
}
function imageBlockIn(
  content: unknown,
  match: (ref: ImageAttachmentRef) => boolean,
): ImageAttachmentRef | undefined {
  if (!Array.isArray(content)) return undefined
  for (const value of content) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const block = value as { readonly type?: unknown; readonly attachment?: unknown }
    if (block.type === 'image' && typeof block.attachment === 'object' && block.attachment !== null) {
      const ref = block.attachment as ImageAttachmentRef
      if (match(ref)) return ref
    }
  }
  return undefined
}

/** Read only first-party declared content fields; unknown event payloads stay opaque. */
function imageInEvent(
  event: SessionEvent,
  match: (ref: ImageAttachmentRef) => boolean,
): ImageAttachmentRef | undefined {
  const data = event.data as {
    readonly content?: unknown
    readonly message?: { readonly content?: unknown }
    readonly inserted?: unknown
    readonly summary?: unknown
    readonly rawOutput?: unknown
  }
  // First-party event payloads can be present without their producer plugin mounted.
  const type: string = event.type
  switch (type) {
    case 'user/message':
    case 'tool/ptc-dispatch':
      return imageBlockIn(data.content, match)
    case 'system/message':
    case 'developer/message':
    case 'tool/result':
    case 'team/message/queued':
      return imageBlockIn(data.message?.content, match)
    case 'agent/inbox/spliced': {
      const messages = data.inserted
      if (!Array.isArray(messages)) return undefined
      for (const message of messages as readonly unknown[]) {
        if (typeof message !== 'object' || message === null || Array.isArray(message)) continue
        const found = imageBlockIn((message as { readonly content?: unknown }).content, match)
        if (found !== undefined) return found
      }
      return undefined
    }
    case 'compaction/summary':
      return imageBlockIn(data.summary, match) ?? imageBlockIn(data.rawOutput, match)
    case 'assistant/message': {
      const found = imageBlockIn(data.message?.content, match)
      if (found !== undefined) return found
      break
    }
    case 'assistant/attempt': break
    default: return undefined
  }
  const assistant = event as SessionEvent<'assistant/message' | 'assistant/attempt'>
  for (const chunk of assistantStreamChunks(assistant.data.stream, 'block-end')) {
    const found = imageBlockIn([chunk.block], match)
    if (found !== undefined) return found
  }
  return undefined
}

function referencedImage(
  events: readonly SessionEvent[],
  attachmentId: string,
): ImageAttachmentRef | undefined {
  for (const event of events) {
    const found = imageInEvent(event, ref => String(ref.attachmentId) === attachmentId)
    if (found !== undefined) return found
  }
  return undefined
}
