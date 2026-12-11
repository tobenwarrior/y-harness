/** Browser-safe wire vocabulary for the native coding-worker desk. */
import { z } from 'zod'

const id = z.uuid().brand<'WorkerGenerationId'>()
const requestId = z.uuid().brand<'WorkerRequestId'>()
const pairId = z.uuid().brand<'WorkerPairId'>()
const signature = z.string().regex(/^[a-f0-9]{64}$/u)
const workspaceId = z.uuid().brand<'RegisteredWorkerWorkspaceId'>()
const sessionId = z.string().regex(/^session-[0-9a-f-]{36}$/u)
const name = z.string().trim().min(1).max(200)
const label = z.string().trim().min(1).max(80)
const task = z.string().trim().min(1).max(12_000)
const host = z.strictObject({ id, role: z.enum(['mac', 'cloud']) })
const project = z.strictObject({ id: workspaceId, name, revision: z.string().regex(/^[a-f0-9]{64}$/u) })
const model = z.strictObject({ provider: name, model: name, name, runtime: name })
const selection = z.strictObject({ provider: name, model: name })
const source = z.strictObject({ host, botId: name, sessionId: name })
const catalog = z.strictObject({ host, projects: project.array(), models: model.array(), defaultModel: selection.nullable() })
const address = z.strictObject({ host, sessionId })
const spec = z.strictObject({ host, project, model: selection, label, task })
const launch = z.strictObject({ id: requestId, spec })
const delegated = launch.extend({ source, pair: pairId })
const challenge = z.strictObject({ nonce: id, expires: z.number().int() })
const approved = delegated.extend({ challenge, approval: signature })
const receipt = address.extend({ branch: z.string().min(1), label })
const outcome = receipt.extend({ status: name, summary: z.string().max(12_000) })
const row = address.extend({
  label: z.string(),
  project: z.string(),
  branch: z.string(),
  worktree: z.string(),
  model: selection.nullable(),
  status: z.enum(['idle', 'running', 'starting', 'failed']),
})
const inventory = catalog.extend({ workers: row.array() })
const settlement = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('finished'), result: outcome }),
  z.strictObject({ state: z.literal('unconfirmed'), receipt: receipt.optional() }),
  z.strictObject({ state: z.literal('failed') }),
])
const pair = z.strictObject({ id: pairId, key: signature, host, peer: catalog })

/** Runtime validators for the two Hosts and the native desktop bridge. */
export const codingWorkerWire = {
  id, requestId, pairId, workspaceId, host, catalog, inventory, spec, launch, delegated, approved, address, receipt,
  settlement, outcome, pair, task, label, challenge,
  desk: z.strictObject({ mac: inventory.nullable(), cloud: inventory.nullable() }),
  queue: z.strictObject({ pending: requestId.array() }),
  readResult: z.strictObject({ result: outcome.nullable() }),
  operation: z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('catalog') }),
    z.strictObject({ op: z.literal('inventory') }),
    z.strictObject({ op: z.literal('sync'), pair }),
    z.strictObject({ op: z.literal('disconnect'), pair: pairId }),
    z.strictObject({ op: z.literal('prepare'), pair: pairId, id: requestId }),
    z.strictObject({ op: z.literal('authorize'), pair: pairId, id: requestId, challenge }),
    z.strictObject({ op: z.literal('launch'), launch }),
    z.strictObject({ op: z.literal('admit'), launch: approved }),
    z.strictObject({ op: z.literal('ack'), id: requestId, pair: pairId, receipt }),
    z.strictObject({ op: z.literal('result'), id: requestId, host }),
    z.strictObject({ op: z.literal('settle'), pair: pairId, id: requestId, settlement }),
    z.strictObject({ op: z.literal('open'), address }),
  ]),
}

/** Registered Git projects and advertised models on one Host generation. */
export type CodingWorkerCatalog = z.infer<typeof catalog>
/** Host catalog and visible worker Sessions. */
export type CodingWorkerInventory = z.infer<typeof inventory>
/** Host identity scoped to one running generation. */
export type CodingWorkerHostId = z.infer<typeof host>
/** Request identity reused for exact retries within the target generation. */
export type CodingWorkerRequestId = z.infer<typeof requestId>
/** Native lease with the shared signing key and the counterpart's catalog. */
export type CodingWorkerPair = z.infer<typeof pair>
/** Exact private Bot chat that requested the handoff. */
export type CodingWorkerSource = z.infer<typeof source>
/** Exact owner-directed worker launch on one registered project. */
export type CodingWorkerLaunch = z.infer<typeof launch>
/** Proposed handoff bound to one source chat and native pairing. */
export type CodingWorkerDelegation = z.infer<typeof delegated>
/** Live source attestation bound to a destination challenge. */
export type CodingWorkerApproval = z.infer<typeof approved>
/** Chat address that must be validated on its originating Host generation. */
export type CodingWorkerAddress = z.infer<typeof address>
/** Target acknowledgement identifying the Session and its branch. */
export type CodingWorkerReceipt = z.infer<typeof receipt>
/** First committed turn outcome on an acknowledged worker Session. */
export type CodingWorkerOutcome = z.infer<typeof outcome>
/** Source-visible outcome, including an unconfirmed handoff after connection loss. */
export type CodingWorkerSettlement = z.infer<typeof settlement>
/** Commands accepted by the authenticated native worker endpoint. */
export type CodingWorkerOperation = z.infer<typeof codingWorkerWire.operation>
/** Independent inventories, with null for an unreachable Host. */
export type CodingWorkerDesk = z.infer<typeof codingWorkerWire.desk>

/** Authenticated worker endpoint available to the native desktop process. */
export const CODING_WORKER_NATIVE_PATH = '/api/coding-workers/native'
/** Owner-only endpoint for a handoff result scoped to the originating Bot chat. */
export const CODING_WORKER_CHAT_PATH = '/api/coding-workers/chat'

/**
 * Compute a native navigation URL from a verified worker address.
 * @param address - worker Session on its originating Host generation.
 * @returns a path intercepted by the paired desktop application.
 */
export function codingWorkerLink(address: CodingWorkerAddress): string {
  return '/__yharness/coding-worker/' + address.host.role + '/' + address.host.id + '/' + address.sessionId
}
