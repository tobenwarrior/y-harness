/** Run a Bot's coding task in an ordinary, isolated worktree Session. */

import type { Agent, ModelSelection } from '@yharness/agent'
import { appendDelegatedPolicyOverrides } from '@yharness/subagent'
import type { Context } from '@yharness/cordis'
import { createUserMessage, type ToolCallId, type UserMessage } from '@yharness/llm'
import { defineTool } from '@yharness/tools'
import { setApprovalPolicy } from '@yharness/user-approval'

/** Stable action name shared by the scoped and native Bot runtimes. */
export const BOT_WORKER_TOOL = 'run_bot_worker'

/** Model instructions shared by both worker tool registrations. */
export const BOT_WORKER_DESCRIPTION = 'Delegate a coding task the user asks you to hand off. By default, use this Bot’s current project on this Host. For an explicit handoff to the other paired Host, pass targetWorkspace with its registered project name or id. Use an exact provider and model together to override the destination default. Every paired handoff requires owner approval. The worker runs in an isolated Git worktree and returns its first result. Do not use for shared chats, routines, or requests from other Bots.'

const parameters = {
  label: { type: 'string', required: true, description: 'Short name shown under this Bot.' },
  task: { type: 'string', required: true, description: 'Self-contained coding task, including relevant constraints and verification.' },
  provider: { type: 'string', description: 'Exact provider id, such as codex-backend or claude-code-native.' },
  model: { type: 'string', description: 'Exact model id on that provider.' },
  targetWorkspace: { type: 'string', description: 'Exact registered project name or opaque id on the other paired Host. Omit for this Bot’s local project.' },
} as const

/** Strict native JSON input derived from the scoped tool fields. */
export const botWorkerInputSchema = {
  type: 'object',
  properties: Object.fromEntries(Object.entries(parameters).map(([name, { type, description }]) =>
    [name, { type, description }])),
  required: ['label', 'task'],
  additionalProperties: false,
}

const resultSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    label: { type: 'string', required: true },
    branch: { type: 'string', required: true },
    status: { type: 'string', required: true },
    summary: { type: 'string', required: true },
    workerLink: { type: 'string' },
  },
} as const

interface WorkerResult {
  readonly sessionId: string
  readonly label: string
  readonly branch: string
  readonly status: string
  readonly summary: string
  readonly workerLink?: string
}

/** Owner Bot callback shared by scoped and Codex-native calls. */
export type RunBotWorker = (
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
  approve?: (reason: string) => Promise<boolean>,
  callId?: ToolCallId,
) => Promise<WorkerResult>

function requiredText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim() === '' || value.trim().length > maxLength) {
    throw new Error(label + ' must contain between 1 and ' + maxLength + ' characters.')
  }
  return value.trim()
}

function resolveModel(parent: Agent, args: Readonly<Record<string, unknown>>): ModelSelection | undefined {
  if (args.provider !== undefined || args.model !== undefined) {
    return {
      provider: requiredText(args.provider, 'Provider', 200),
      model: requiredText(args.model, 'Model', 200),
    }
  }
  const current = parent.session.requestHeader()?.config
  if (current === undefined) return undefined
  return {
    provider: current.provider,
    model: current.model,
    ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
    ...(current.serviceTier === undefined ? {} : { serviceTier: current.serviceTier }),
  }
}

function workerOutcome(worker: Agent, message: UserMessage): Pick<WorkerResult, 'status' | 'summary'> {
  const events = worker.session.snapshotEvents()
  const input = events.find(event => event.type === 'user/message' && event.data.id === message.id)
  const start = input === undefined ? undefined : events.findLast(event => event.type === 'turn/start' && event.seq < input.seq)
  if (start === undefined || start.type !== 'turn/start') {
    return { status: 'not-admitted', summary: 'The worker did not admit the queued task. Open its chat to inspect it.' }
  }
  const turn = start.data.turn
  const end = events.find(event => event.type === 'turn/end' && event.data.turn === turn)
  const response = events.findLast(event => event.type === 'assistant/message' && event.data.turn === turn)
  const answer = response?.type === 'assistant/message'
    ? response.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
    : ''
  const reason = end?.type === 'turn/end' ? end.data.reason : undefined
  return {
    status: reason?.kind ?? 'interrupted',
    summary: (reason?.kind === 'error' ? reason.error.message : answer).slice(0, 12_000)
      || 'The worker returned no final text. Open its chat to see the turn and its tool activity.',
  }
}

/**
 * Queue a task in a live worker and observe the turn that actually admits it.
 * @param ctx - Host observing the worker's Session.
 * @param worker - isolated worker Agent.
 * @param task - exact owner-submitted task.
 * @param signal - lifetime that may cancel the worker turn.
 * @returns the first task outcome derived from committed Session events.
 */
export async function runWorkerTask(
  ctx: Context, worker: Agent, task: string, signal: AbortSignal,
): Promise<Pick<WorkerResult, 'status' | 'summary'>> {
  signal.throwIfAborted()
  const message = createUserMessage({ content: [{ type: 'text', text: task }], source: { kind: 'user' } })
  const completed = Promise.withResolvers<void>()
  let currentTurn: number | undefined
  let taskTurn: number | undefined
  let settled = false
  const stop = ctx.on('session/event', (session, event) => {
    if (session !== worker.session) return
    if (event.type === 'turn/start') currentTurn = event.data.turn
    if (event.type === 'user/message' && event.data.id === message.id) taskTurn = currentTurn
    if (event.type === 'turn/end' && event.data.turn === taskTurn) {
      settled = true
      completed.resolve()
    }
  })
  const cancel = (): void => {
    if (!settled) worker.cancel({ kind: 'parent' })
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    worker.followup(message)
    await Promise.race([completed.promise, worker.whenIdle()])
    return workerOutcome(worker, message)
  } finally {
    stop()
    signal.removeEventListener('abort', cancel)
  }
}

/**
 * Start and observe exactly one worker task. Creation uses the ordinary Session Controller,
 * which validates Bot ownership before allocating the worktree.
 * @param ctx - Host context owning the Session Controller and approval service.
 * @param parent - live, owner-authenticated Bot Agent whose turn requested the handoff.
 * @param botId - Bot id bound to the parent Agent.
 * @param cwd - source directory from the active owner Bot record.
 * @param args - arguments supplied by the model.
 * @param signal - caller lifetime, including the worker task once admitted.
 * @param approve - native provider's approval callback when scoped tool policy is absent.
 * @returns the worker identity and the observed first-turn result.
 */
export async function runBotWorker(
  ctx: Context,
  parent: Agent,
  botId: string,
  cwd: string,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
  approve?: (reason: string) => Promise<boolean>,
): Promise<WorkerResult> {
  const label = requiredText(args.label, 'Worker name', 80)
  const task = requiredText(args.task, 'Worker task', 12_000)
  const modelSelection = resolveModel(parent, args)
  const approval = ctx.get('approval')
  if (approval === undefined) throw new Error('Worker delegation requires the Host approval service.')
  const ownerPolicy = approval.overrideOf(parent.session) ?? approval.config.policy ?? 'ask'
  const sandbox = ctx.get('sandboxPolicy')?.resolve({ session: parent.session })
  if (sandbox === undefined) throw new Error('Worker delegation requires the Host sandbox policy.')
  const mode = sandbox.mode === 'read-only' ? 'read-only' : 'workspace-write'
  if (approve !== undefined && !await approve('Create an isolated worker to run “' + label + '”.')) {
    throw new Error('Worker creation was not approved.')
  }
  signal.throwIfAborted()
  const created = await ctx.sessionController.create({
    cwd,
    ...(parent.session.header.agentPreset === undefined ? {} : { agentPreset: parent.session.header.agentPreset }),
    ...(modelSelection === undefined ? {} : { modelSelection }),
    worktree: { label, workerBotId: botId, workerParentSessionId: parent.id },
  }, signal)
  const branch = created.worktree?.branch
  if (branch === undefined) throw new Error('The Session Controller did not return the worker checkout.')
  const receipt = { sessionId: created.sessionId, label, branch }
  const worker = ctx.agents.get(created.sessionId)
  if (worker === undefined) return { ...receipt, status: 'not-admitted', summary: 'Worker is offline. Open its chat to run the task.' }
  try {
    // Pin both knobs synchronously before admitting the task.
    appendDelegatedPolicyOverrides(worker.session, {
      sandboxMode: mode, approvalPolicy: undefined, permissionPreset: undefined,
    })
    setApprovalPolicy(worker.session, ownerPolicy)
    return { ...receipt, ...await runWorkerTask(ctx, worker, task, signal) }
  } catch (error: unknown) {
    return { ...receipt, status: 'error', summary: String(error).slice(0, 12_000) }
  }
}

/**
 * Install the isolated coding-worker action in one owner Bot's Agent scope.
 * @param scope - exact Bot effects scope.
 * @param run - owner-validated worker execution.
 */
export function installBotWorkerTool(scope: Context, run: RunBotWorker): void {
  scope.effect(() => scope.tools.register(defineTool({
    name: BOT_WORKER_TOOL,
    description: BOT_WORKER_DESCRIPTION,
    parameters,
    output: {
      schema: resultSchema,
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    presentCall: args => ({ card: 'generic', title: 'Run coding worker', content: [{ type: 'text', text: args.label }] }),
    execute: (args, exec) => run(args, exec.signal, undefined, exec.callId),
  })))
  scope.on('tools/pre-execute', (exec, next) => {
    if (exec.name !== BOT_WORKER_TOOL || exec.agent === undefined) return next()
    const args = exec.arguments
    if (typeof args === 'object' && args !== null && 'targetWorkspace' in args && args.targetWorkspace !== undefined) return next()
    const approval = scope.get('approval')
    const policy = approval?.overrideOf(exec.agent.session) ?? approval?.config.policy
    if (policy === 'never') return next()
    return Promise.resolve({ kind: 'ask', reason: 'Create an isolated worker for this Bot’s coding task.' })
  })
}
