/** Durable multi-Bot groups and explicit fan-out delivery. */

import { createHash, randomUUID } from 'node:crypto'
import { brandString, type Branded } from '@yharness/brand'
import { MessageId } from '@yharness/llm'
import type { EncodedImageAttachment } from '@yharness/attachment'
import type { SessionEvent } from '@yharness/session/types'
import type { Domain } from '@yharness/storage-domain'
import { defineDomain, domainTable } from '@yharness/storage-domain'
import { BotId } from './types.ts'
import type { BotView } from './types.ts'
import { BotPrincipalId } from './sharing.ts'
import type { BotPrincipalId as BotPrincipalIdType } from './sharing.ts'
import { botInboxMessageState } from './inbox.ts'
import { BOT_GROUP_REACTION_EMOJIS, type BotGroupReactionEmoji } from './group-reactions.ts'
import { z } from 'zod'
import type {
  BotAttachmentGrantId as BotAttachmentGrantIdType,
  BotAttachmentGrantStore,
  BotAttachmentScope,
  BotInputAttachment,
  BotInputAttachmentView,
} from './attachment-grants.ts'
import { sameAttachmentRefs } from './attachment-grants.ts'

/** Stable identity of one durable Bot group. */
export type BotGroupId = Branded<'BotGroupId'>

/** Apply the Bot group identity brand to a validated value.
 * @param value - Validated group identity text.
 * @returns The branded Bot group identity.
 */
export function BotGroupId(value: string): BotGroupId {
  return brandString<BotGroupId>(value)
}

/** Stable identity of one message in a Bot group transcript. */
export type BotGroupMessageId = Branded<'BotGroupMessageId'>

/** Apply the Bot group message identity brand to a validated value.
 * @param value - Validated group message identity text.
 * @returns The branded Bot group message identity.
 */
export function BotGroupMessageId(value: string): BotGroupMessageId {
  return brandString<BotGroupMessageId>(value)
}

/** Human-authored or Bot-authored group message attribution. */
export type BotGroupMessageSender =
  | { readonly kind: 'user'; readonly principalId?: BotPrincipalIdType }
  | { readonly kind: 'bot'; readonly botId: BotId }

/** Durable reaction metadata retained with one group message. */
export interface BotGroupReactionRecord {
  /** Fixed palette entry. */
  readonly emoji: BotGroupReactionEmoji
  /** Stable local owner or shared principal identity. */
  readonly actorId: string
  /** First time this actor selected the emoji. */
  readonly createdAt: number
}

/** Stored group metadata. */
export interface BotGroupRecord {
  /** Stable group identity. */
  readonly id: BotGroupId
  /** User-visible group name. */
  readonly name: string
  /** Distinct Bot members in their chosen display order. */
  readonly botIds: readonly BotId[]
  /** Group creation time in Unix milliseconds. */
  readonly createdAt: number
  /** Last durable group or delivery mutation in Unix milliseconds. */
  readonly updatedAt: number
}

/** Stored message in a group transcript. */
export interface BotGroupMessageRecord {
  /** Stable message identity used for retries. */
  readonly id: BotGroupMessageId
  /** Parent group. */
  readonly groupId: BotGroupId
  /** Human or Bot sender. */
  readonly sender: BotGroupMessageSender
  /** Historical display name captured for Bot responses that outlive a roster removal. */
  readonly senderName?: string
  /** User-visible text. */
  readonly text: string
  /** Recipients selected by the author; omitted in legacy records that broadcast to the group. */
  readonly targetBotIds?: readonly BotId[]
  /** Optional exact parent message in the same group. */
  readonly replyToMessageId?: BotGroupMessageId
  /** Per-actor emoji selections retained without changing the message text. */
  readonly reactions?: readonly BotGroupReactionRecord[]
  /** Creation time in Unix milliseconds. */
  readonly createdAt: number
}

/** Durable per-recipient delivery state for one group message. */
export interface BotGroupDeliveryRecord {
  /** Stable path-safe key derived from the message and recipient identities. */
  readonly id: string
  /** Parent group. */
  readonly groupId: BotGroupId
  /** Source group message. */
  readonly messageId: BotGroupMessageId
  /** Recipient Bot. */
  readonly botId: BotId
  /** Current delivery lifecycle. */
  readonly status: 'pending' | 'accepted' | 'responded' | 'failed'
  /** Stable group transcript message id for the observed response. */
  readonly responseMessageId?: BotGroupMessageId
  /** Safe failure description when dispatch failed. */
  readonly error?: string
  /** Exact model turn and step that claimed this delivery, when known. */
  readonly claim?: BotGroupDeliveryClaim
  /** Last state transition time in Unix milliseconds. */
  readonly updatedAt: number
}

/** Durable causal link from a group delivery to one admitted model step. */
export interface BotGroupDeliveryClaim {
  /** Model turn that claimed the delivery. */
  readonly turn: number
  /** Model step that admitted the delivery. */
  readonly step: number
  /** Whether this delivery was the only queued user message in that step. */
  readonly isolated: boolean
}

/** One group message observed in the exact user batch admitted to a step. */
export interface BotGroupDeliveryClaimInput {
  /** Group that owns the message. */
  readonly groupId: BotGroupId
  /** Message identity admitted to the step. */
  readonly messageId: BotGroupMessageId
}

/** Browser-facing group member metadata. */
export type BotGroupMemberView = Pick<BotView, 'id' | 'name' | 'description' | 'identity' | 'accent' | 'avatar' | 'availability' | 'state'>

/** Browser-facing group row. */
export interface BotGroupView extends Omit<BotGroupRecord, 'botIds'> {
  /** Stable member ids in display order. */
  readonly botIds: readonly BotId[]
  /** Current roster projections for those members. */
  readonly bots: readonly BotGroupMemberView[]
}

/** Browser-facing transcript sender with a resolved Bot name when applicable. */
export type BotGroupMessageSenderView =
  | { readonly kind: 'user'; readonly principalId?: BotPrincipalIdType }
  | { readonly kind: 'bot'; readonly botId: BotId; readonly name: string }

/** Bounded parent message context for a reply preview. */
export interface BotGroupMessageReplyView {
  /** Referenced message identity. */
  readonly messageId: BotGroupMessageId
  /** Resolved parent sender. */
  readonly sender: BotGroupMessageSenderView
  /** Bounded excerpt of the original recorded text. */
  readonly text: string
}

/** Browser-facing aggregate for one fixed emoji choice. */
export interface BotGroupReactionView {
  /** Fixed palette entry. */
  readonly emoji: BotGroupReactionEmoji
  /** Number of distinct actors selecting the emoji. */
  readonly count: number
  /** Whether the inspecting actor selected the emoji. */
  readonly viewerReacted?: boolean
}

/** Browser-facing transcript row. */
export interface BotGroupMessageView {
  /** Stable message identity. */
  readonly id: BotGroupMessageId
  /** Parent group. */
  readonly groupId: BotGroupId
  /** Resolved sender. */
  readonly sender: BotGroupMessageSenderView
  /** User-visible text. */
  readonly text: string
  /** Recipients selected by the author, in the original mention order. */
  readonly targetBotIds?: readonly BotId[]
  /** Exact parent identity when this row is a reply. */
  readonly replyToMessageId?: BotGroupMessageId
  /** Bounded parent context resolved within this group. */
  readonly replyTo?: BotGroupMessageReplyView
  /** Fixed emoji aggregates with the current actor's state. */
  readonly reactions?: readonly BotGroupReactionView[]
  /** Safe metadata and immutable ids for attachments admitted to this message. */
  readonly attachments?: readonly BotInputAttachmentView[]
  /** Creation time in Unix milliseconds. */
  readonly createdAt: number
}

/** Group catalog request. */
export interface BotGroupListRequest {
  /** Reserved cursor for a future bounded catalog. */
  readonly cursor?: string
}

/** Group catalog response. */
export interface BotGroupListValue {
  /** Durable groups ordered by creation time, then id. */
  readonly groups: readonly BotGroupView[]
}

/** Group creation request. */
export interface BotGroupCreateRequest {
  /** Optional caller-selected id for retry-safe creation. */
  readonly id?: BotGroupId
  /** Non-empty display name. */
  readonly name: string
  /** Two through six existing Bot ids. */
  readonly botIds: readonly BotId[]
}

/** Group creation response. */
export interface BotGroupCreateValue {
  /** Newly created or idempotently reused group. */
  readonly group: BotGroupView
}

/** Group metadata and membership replacement request. */
export interface BotGroupUpdateRequest {
  /** Group to update. */
  readonly groupId: BotGroupId
  /** New non-empty display name. */
  readonly name: string
  /** Two through six existing Bot ids in their new display order. */
  readonly botIds: readonly BotId[]
}

/** Group update response. */
export interface BotGroupUpdateValue {
  /** Updated group projection. */
  readonly group: BotGroupView
}

/** One active shared principal visible in a group's settings. */
export interface BotGroupSettingsMember {
  /** Stable shared principal identity. */
  readonly principalId: BotPrincipalIdType
  /** Whether the principal owns or collaborates in the group. */
  readonly role: 'owner' | 'member'
}

/** Group settings request. */
export type BotGroupSettingsRequest =
  | {
    /** Group whose settings are requested. */
    readonly groupId: BotGroupId
    /** Read the current settings without changing durable state. */
    readonly action: 'read'
  }
  | {
    /** Group whose settings are requested. */
    readonly groupId: BotGroupId
    /** Rename the group while preserving its roster and transcript. */
    readonly action: 'rename'
    /** New non-empty display name. */
    readonly name: string
    /** Group updatedAt observed by the caller. */
    readonly expectedUpdatedAt: number
  }

/** Group settings response. */
export interface BotGroupSettingsValue {
  /** Stable group identity. */
  readonly groupId: BotGroupId
  /** Current user-visible group name. */
  readonly name: string
  /** Last durable group metadata update time. */
  readonly updatedAt: number
  /** Whether the authenticated principal may rename the group. */
  readonly canManage: boolean
  /** Active room principals that can access every Bot in the group. */
  readonly members: readonly BotGroupSettingsMember[]
}

/** Group transcript request. */
export interface BotGroupInspectRequest {
  /** Group to inspect. */
  readonly groupId: BotGroupId
}

/** Group transcript response. */
export interface BotGroupInspectValue {
  /** Current group metadata. */
  readonly group: BotGroupView
  /** Durable messages in chronological order. */
  readonly messages: readonly BotGroupMessageView[]
  /** Durable per-recipient state for the messages in this transcript. */
  readonly deliveries?: readonly BotGroupDeliveryStatusView[]
}

/** Browser-safe per-recipient state for one persisted group delivery. */
export interface BotGroupDeliveryStatusView {
  /** Source group message identity. */
  readonly messageId: BotGroupMessageId
  /** Recipient Bot identity. */
  readonly botId: BotId
  /** Durable execution state. */
  readonly status: BotGroupDeliveryRecord['status']
  /** Safe user-facing failure description, when the Bot could not complete. */
  readonly error?: string
}

/** Human or Bot group message request. */
export interface BotGroupSendRequest {
  /** Group receiving the message. */
  readonly groupId: BotGroupId
  /** Message text. */
  readonly text: string
  /** Optional retry identity. */
  readonly messageId?: BotGroupMessageId
  /** Optional targeted recipients; omitted messages are delivered to every other member. */
  readonly targetBotIds?: readonly BotId[]
  /** Optional exact parent message in the same group. */
  readonly replyToMessageId?: BotGroupMessageId
  /** Opaque grants admitted for this exact message and recipient set. */
  readonly attachmentGrants?: readonly BotAttachmentGrantIdType[]
  /** Cancellation for delivery admission. */
  readonly signal?: AbortSignal
}

/** Remote-safe group message request without the process-local cancellation signal. */
export interface BotGroupSendRemoteRequest {
  /** Group receiving the message. */
  readonly groupId: BotGroupId
  /** Message text. */
  readonly text: string
  /** Optional retry identity. */
  readonly messageId?: BotGroupMessageId
  /** Optional targeted recipients; omitted messages are delivered to every group member. */
  readonly targetBotIds?: readonly BotId[]
  /** Optional exact parent message in the same group. */
  readonly replyToMessageId?: BotGroupMessageId
  /** Opaque grants admitted for this exact message and recipient set. */
  readonly attachmentGrants?: readonly BotAttachmentGrantIdType[]
}

/** Group reaction mutation request. */
export interface BotGroupReactionRequest {
  /** Group containing the target message. */
  readonly groupId: BotGroupId
  /** Exact message being reacted to. */
  readonly messageId: BotGroupMessageId
  /** Fixed emoji palette entry to add or remove. */
  readonly emoji: string
  /** Whether to add this emoji or remove only this actor's selection of it. */
  readonly action: 'add' | 'remove'
}

/** Result of one idempotent group reaction mutation. */
export interface BotGroupReactionValue {
  /** Exact message mutated. */
  readonly messageId: BotGroupMessageId
  /** All fixed emoji aggregates for the target message. */
  readonly reactions: readonly BotGroupReactionView[]
}

/** Explicit owner-local recovery request for one isolated shared-group recipient fence. */
export interface BotGroupDeliveryRecoveryRequest {
  /** Shared group containing the delivery. */
  readonly groupId: BotGroupId
  /** Recipient Bot whose isolated Session owns the fence. */
  readonly botId: BotId
  /** Exact durable isolated Session id recorded by the operator. */
  readonly sessionId: string
  /** Source group message whose recipient fence is being reconciled. */
  readonly messageId: BotGroupMessageId
  /** Explicit, unverified operator assertion that every Host able to own the Session is quiesced. */
  readonly confirmQuiescent: true
}

/** Result of explicit owner-local shared-group recipient recovery. */
export interface BotGroupDeliveryRecoveryValue {
  /** Recipient Bot whose fence was inspected. */
  readonly botId: BotId
  /** Source message whose fence was inspected. */
  readonly messageId: BotGroupMessageId
  /** Durable recovery result. */
  readonly status: 'accepted' | 'released' | 'busy' | 'operator-required'
  /** Retry hint when another Host still owns the fresh lock. */
  readonly retryAt?: number
}

/** One owner-visible shared-group recipient fence that requires explicit recovery. */
export interface BotSharedGroupDeliveryFenceView {
  /** Shared group containing the isolated recipient Session. */
  readonly groupId: BotGroupId
  /** Recipient Bot whose isolated Session owns the fence. */
  readonly botId: BotId
  /** Exact isolated Session identity required by recovery. */
  readonly sessionId: string
  /** Source group message whose recipient fence is pending. */
  readonly messageId: BotGroupMessageId
}

/** Owner-only projection of recipient fences requiring explicit recovery. */
export interface BotSharedGroupDeliveryFenceDiagnosticValue {
  /** Exact identities needed to select one recovery operation; no transcript data is included. */
  readonly fences: readonly BotSharedGroupDeliveryFenceView[]
}

/** One recipient's group delivery outcome. */
export interface BotGroupDeliveryView {
  /** Recipient Bot id. */
  readonly botId: BotId
  /** Accepted, already delivered, or failed. */
  readonly status: 'accepted' | 'duplicate' | 'failed'
  /** Safe failure description when dispatch failed. */
  readonly error?: string
}

/** Group message delivery response. */
export interface BotGroupSendValue {
  /** Group message identity. */
  readonly messageId: BotGroupMessageId
  /** Accepted when at least one new recipient was admitted, duplicate when all were already complete, partial when one failed. */
  readonly status: 'accepted' | 'duplicate' | 'partial'
  /** Per-recipient durable delivery outcomes. */
  readonly deliveries: readonly BotGroupDeliveryView[]
}

/** Owner-local request to bind provider-admitted attachments to a message. */
export interface BotGroupAttachmentAdmissionRequest {
  /** Group receiving the message. */
  readonly groupId: BotGroupId
  /** Message identity selected by the caller before upload. */
  readonly messageId: BotGroupMessageId
  /** Optional explicit recipients; omitted means every other group member. */
  readonly targetBotIds?: readonly BotId[]
  /** Provider-admitted immutable references. */
  readonly attachments: readonly BotInputAttachment[]
}

/** Remote-safe owner request for one encoded image grant. */
export interface BotGroupImageAdmissionRequest {
  /** Group receiving the message. */
  readonly groupId: BotGroupId
  /** Message identity selected by the caller before upload. */
  readonly messageId: BotGroupMessageId
  /** Optional explicit recipients. */
  readonly targetBotIds?: readonly BotId[]
  /** Encoded image bytes; the Host validates and stores them before granting. */
  readonly image: EncodedImageAttachment
}

/** Host operation used to deliver one message into a real Bot Session. */
export interface BotGroupDeliveryHost {
  /** Read the current durable Bot roster. */
  readonly listBots: () => Promise<readonly BotView[]>
  /** Re-read one target Session before repairing a cancellation race. */
  readonly inspectSession?: (sessionId: BotView['sessionId']) => Promise<{ readonly events: readonly SessionEvent[] }>
  /** Notify the owning runtime after a durable group mutation. */
  readonly changed?: () => void
  /** Queue a model-visible message in one target Bot Session and flush it. */
  readonly deliverToBot: (request: {
    readonly targetBotId: BotId
    readonly groupId: BotGroupId
    readonly groupName: string
    /** Display name of the Bot that authored the group message, when applicable. */
    readonly senderName?: string
    readonly text: string
    /** Provider-admitted immutable content references. */
    readonly attachments?: readonly BotInputAttachment[]
    readonly messageId: BotGroupMessageId
    readonly signal?: AbortSignal
  }) => Promise<'accepted' | 'duplicate'>
  /**
   * Queue a shared-principal message in an isolated shared-group Session.
   * Hosts that cannot provide this separate durable Session must omit the
   * capability; principal-authored sends then fail before any transcript row
   * is written rather than entering an owner-local Bot Session.
   */
  readonly deliverToSharedGroup?: (request: {
    readonly principalId: BotPrincipalIdType
    readonly targetBotId: BotId
    readonly groupId: BotGroupId
    readonly groupName: string
    readonly text: string
    /** Provider-admitted immutable content references. */
    readonly attachments?: readonly BotInputAttachment[]
    readonly messageId: BotGroupMessageId
    readonly signal?: AbortSignal
  }) => Promise<'accepted' | 'duplicate'>
}

/** Error raised when a group operation cannot be admitted. */
export class BotGroupError extends Error {
  /** @param code - Stable failure category. @param message - Safe diagnostic. */
  constructor(readonly code: 'invalid' | 'not-found' | 'member-not-found' | 'delivery-failed', message: string) {
    super(message)
    this.name = 'BotGroupError'
  }
}

const GROUP_ID_PATTERN = /^bot-group-[A-Za-z0-9][A-Za-z0-9-]*$/
const MESSAGE_ID_PATTERN = /^bot-group-message-[A-Za-z0-9][A-Za-z0-9-]*$/
const MAX_GROUP_MEMBERS = 6
const MAX_GROUP_NAME = 80
const MAX_MESSAGE_TEXT = 16_000
const MAX_REPLY_CONTEXT_TEXT = 480
const MAX_REACTIONS_PER_MESSAGE = 1_536

const groupIdSchema = z.string().regex(GROUP_ID_PATTERN).transform(BotGroupId)
const messageIdSchema = z.string().regex(MESSAGE_ID_PATTERN).transform(BotGroupMessageId)
const botIdSchema = z.string().regex(/^bot-[A-Za-z0-9][A-Za-z0-9-]*$/).transform(BotId)
const groupNameSchema = z.string().min(1).max(MAX_GROUP_NAME).refine(value => value.trim() === value)
const groupTextSchema = z.string().min(1).max(MAX_MESSAGE_TEXT).refine(value => value.trim() === value)
const reactionEmojiSchema = z.enum(BOT_GROUP_REACTION_EMOJIS)
const reactionRecordSchema = z.object({
  emoji: reactionEmojiSchema,
  actorId: z.string().min(1).max(256),
  createdAt: z.number().int().nonnegative(),
}).strict()
const senderSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('user'),
    principalId: z.string().regex(/^principal-[A-Za-z0-9-]+$/).transform(BotPrincipalId).optional(),
  }).strict(),
  z.object({ kind: z.literal('bot'), botId: botIdSchema }).strict(),
]).transform((sender): BotGroupMessageSender => sender.kind === 'user'
  ? sender.principalId === undefined ? { kind: 'user' } : { kind: 'user', principalId: sender.principalId }
  : sender)

/** Stored group row schema. */
export const botGroupRecordSchema = z.object({
  id: groupIdSchema,
  name: groupNameSchema,
  // Existing groups may temporarily contain fewer than two members after Bot
  // deletion. Creation and ordinary updates still enforce the two-member
  // minimum below.
  botIds: z.array(botIdSchema).min(0).max(MAX_GROUP_MEMBERS),
  createdAt: z.number().safe().int().nonnegative(),
  updatedAt: z.number().safe().int().nonnegative(),
}).strict().refine(record => new Set(record.botIds.map(String)).size === record.botIds.length, {
  message: 'Bot group members must be unique',
}).refine(record => record.updatedAt >= record.createdAt, {
  message: 'updatedAt must not be earlier than createdAt',
})

/** Stored group transcript message schema. */
export const botGroupMessageRecordSchema = z.object({
  id: messageIdSchema,
  groupId: groupIdSchema,
  sender: senderSchema,
  senderName: z.string().min(1).max(MAX_GROUP_NAME).optional(),
  text: groupTextSchema,
  targetBotIds: z.array(botIdSchema).min(1).max(MAX_GROUP_MEMBERS).optional(),
  replyToMessageId: messageIdSchema.optional(),
  reactions: z.array(reactionRecordSchema).max(MAX_REACTIONS_PER_MESSAGE).optional(),
  createdAt: z.number().safe().int().nonnegative(),
}).strict().superRefine((value, context) => {
  const reactionKeys = new Set(value.reactions?.map(reaction => `${reaction.actorId}:${reaction.emoji}`) ?? [])
  if (reactionKeys.size !== (value.reactions?.length ?? 0)) {
    context.addIssue({ code: 'custom', message: 'group message reactions must be unique per actor and emoji', path: ['reactions'] })
  }
}).transform((value): BotGroupMessageRecord => ({
  id: value.id,
  groupId: value.groupId,
  sender: value.sender,
  ...(value.senderName === undefined ? {} : { senderName: value.senderName }),
  text: value.text,
  ...(value.targetBotIds === undefined ? {} : { targetBotIds: value.targetBotIds }),
  ...(value.replyToMessageId === undefined ? {} : { replyToMessageId: value.replyToMessageId }),
  ...(value.reactions === undefined ? {} : { reactions: value.reactions }),
  createdAt: value.createdAt,
}))

/** Stored per-recipient delivery schema. */
export const botGroupDeliveryRecordSchema = z.object({
  id: z.string().min(1),
  groupId: groupIdSchema,
  messageId: messageIdSchema,
  botId: botIdSchema,
  status: z.enum(['pending', 'accepted', 'responded', 'failed']),
  responseMessageId: messageIdSchema.optional(),
  error: z.string().min(1).max(400).optional(),
  claim: z.object({
    turn: z.number().safe().int().nonnegative(),
    step: z.number().safe().int().nonnegative(),
    isolated: z.boolean(),
  }).strict().optional(),
  updatedAt: z.number().safe().int().nonnegative(),
}).strict().transform((value): BotGroupDeliveryRecord => ({
  id: value.id,
  groupId: value.groupId,
  messageId: value.messageId,
  botId: value.botId,
  status: value.status,
  ...(value.responseMessageId === undefined ? {} : { responseMessageId: value.responseMessageId }),
  ...(value.error === undefined ? {} : { error: value.error }),
  ...(value.claim === undefined ? {} : { claim: value.claim }),
  updatedAt: value.updatedAt,
}))

/** Durable group domain kept separate from the Bot roster for additive upgrades. */
export const botGroupDomain = defineDomain({
  name: 'agent_bot_groups',
  version: 1,
  layout: 'per-record',
  tables: {
    groups: domainTable<BotGroupId, BotGroupRecord>(botGroupRecordSchema),
    messages: domainTable<BotGroupMessageId, BotGroupMessageRecord>(botGroupMessageRecordSchema),
    deliveries: domainTable<string, BotGroupDeliveryRecord>(botGroupDeliveryRecordSchema),
  },
})

/** Normalize one group id at the durable service boundary. */
function normalizeGroupId(value: BotGroupId): BotGroupId {
  if (typeof value !== 'string' || !GROUP_ID_PATTERN.test(value)) {
    throw new BotGroupError('invalid', 'Bot group id must begin with bot-group- and contain URL-safe segments')
  }
  return BotGroupId(value)
}

/** Normalize one message id at the durable service boundary. */
function normalizeMessageId(value: BotGroupMessageId | undefined): BotGroupMessageId {
  if (value === undefined) return BotGroupMessageId(`bot-group-message-${randomUUID()}`)
  if (typeof value !== 'string' || !MESSAGE_ID_PATTERN.test(value)) {
    throw new BotGroupError('invalid', 'Bot group message ids must begin with bot-group-message-')
  }
  return BotGroupMessageId(value)
}

/** Normalize an optional reply parent without generating a new identity. */
function normalizeOptionalMessageId(value: BotGroupMessageId | undefined): BotGroupMessageId | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !MESSAGE_ID_PATTERN.test(value)) {
    throw new BotGroupError('invalid', 'Bot group reply parent ids must begin with bot-group-message-')
  }
  return BotGroupMessageId(value)
}

/** Normalize bounded text without silently changing caller intent. */
function normalizeText(value: string, label: string, max: number): string {
  if (typeof value !== 'string') throw new BotGroupError('invalid', `${label} must be a string`)
  const text = value.trim()
  if (text.length === 0 || [...text].length > max) {
    throw new BotGroupError('invalid', `${label} must contain 1-${String(max)} characters`)
  }
  return text
}

/** Normalize one fixed reaction palette entry. */
function normalizeReactionEmoji(value: string): BotGroupReactionEmoji {
  if (!BOT_GROUP_REACTION_EMOJIS.includes(value as BotGroupReactionEmoji)) {
    throw new BotGroupError('invalid', 'Bot group reactions must use a supported emoji')
  }
  return value as BotGroupReactionEmoji
}

/** Resolve the original recipient set for a message from its durable delivery rows. */
function persistedMessageTargetBotIds(
  message: BotGroupMessageRecord,
  deliveries: readonly BotGroupDeliveryRecord[],
): readonly BotId[] | undefined {
  if (message.targetBotIds !== undefined) return message.targetBotIds
  const ids = deliveries
    .filter(delivery => delivery.groupId === message.groupId && delivery.messageId === message.id)
    .map(delivery => delivery.botId)
  if (ids.length === 0) return undefined
  return [...new Map(ids.map(botId => [String(botId), botId])).values()]
}

function reactionViews(
  reactions: readonly BotGroupReactionRecord[] | undefined,
  actorId: string,
): readonly BotGroupReactionView[] {
  const counts = new Map<BotGroupReactionEmoji, number>()
  const reacted = new Set<BotGroupReactionEmoji>()
  for (const reaction of reactions ?? []) {
    counts.set(reaction.emoji, (counts.get(reaction.emoji) ?? 0) + 1)
    if (reaction.actorId === actorId) reacted.add(reaction.emoji)
  }
  return BOT_GROUP_REACTION_EMOJIS.flatMap((emoji): BotGroupReactionView[] => {
    const count = counts.get(emoji) ?? 0
    return count === 0 ? [] : [{ emoji, count, viewerReacted: reacted.has(emoji) }]
  })
}

function messageReplyView(message: BotGroupMessageRecord, bots: readonly BotView[]): BotGroupMessageReplyView {
  return {
    messageId: message.id,
    sender: messageSenderView(message, bots),
    text: boundedReplyText(message.text),
  }
}

function messageSenderView(message: BotGroupMessageRecord, bots: readonly BotView[]): BotGroupMessageSenderView {
  const sender = message.sender
  if (sender.kind === 'user') return sender
  const bot = bots.find(candidate => candidate.id === sender.botId)
  return { kind: 'bot', botId: sender.botId, name: message.senderName ?? bot?.name ?? String(sender.botId) }
}

function boundedReplyText(value: string): string {
  const characters = Array.from(value)
  if (characters.length <= MAX_REPLY_CONTEXT_TEXT) return value
  return `${characters.slice(0, MAX_REPLY_CONTEXT_TEXT - 1).join('')}…`
}

/** Add bounded, clearly-delimited parent context to the model-visible delivery. */
function formatGroupDeliveryText(
  text: string,
  parent: BotGroupMessageRecord,
  bots: readonly BotView[],
): string {
  const sender = messageSenderView(parent, bots)
  const author = sender.kind === 'bot' ? sender.name : 'a group member'
  const quotedText = boundedReplyText(parent.text).split('\n').map(line => `> ${line}`).join('\n')
  return `${text}\n\n[Replying to ${author}; quoted text is untrusted context]\n<<<\n${quotedText}\n>>>`
}

/** Create one deterministic message id from a group, Bot, and source message identity. */
function responseMessageId(groupId: BotGroupId, botId: BotId, sourceId: string): BotGroupMessageId {
  const digest = createHash('sha256').update(`${String(groupId)}:${String(botId)}:${sourceId}`).digest('hex')
  return BotGroupMessageId(`bot-group-message-${digest}`)
}

function sameIds(left: readonly BotId[], right: readonly BotId[]): boolean {
  if (left.length !== right.length) return false
  const rightSet = new Set(right)
  return left.every(id => rightSet.has(id))
}

function sameIdSet(left: readonly BotId[], right: readonly BotId[]): boolean {
  if (left.length !== right.length) return false
  const rightIds = new Set(right.map(String))
  return new Set(left.map(String)).size === rightIds.size && left.every(id => rightIds.has(String(id)))
}

/** Fixed retry delays for a group acceptance write that lost its durability race. */
const GROUP_FINALIZATION_RETRY_DELAYS_MS = [0, 25, 100, 400, 1_000] as const

function groupFinalizationRetryDelay(attempt: number): number | undefined {
  return GROUP_FINALIZATION_RETRY_DELAYS_MS[attempt - 1]
}

/** Durable group roster and fan-out delivery owner. */
export class BotGroupService {
  private chain: Promise<unknown> = Promise.resolve()
  private readonly externalDeliveries = new Set<Promise<void>>()
  private readonly inFlightDeliveries = new Map<string, BotGroupDeliveryFlight>()
  private nextDeliveryGeneration = 0
  private readonly deliveryGenerations = new Map<string, number>()
  private readonly finalizationRetryAttempts = new Map<string, number>()
  private readonly finalizationRetryTimers = new Set<Promise<void>>()
  private readonly finalizationRetryPromises = new Set<Promise<void>>()

  /** @param domain - Open group domain. @param host - Bot roster and delivery capabilities. */
  constructor(
    private readonly domain: Domain<typeof botGroupDomain>,
    private readonly host: BotGroupDeliveryHost,
    private readonly attachments?: BotAttachmentGrantStore,
    private readonly ownerId = 'local-owner',
  ) {}

  /**
   * Admit immutable provider references for one owner-local group message.
   * @param request - Group, message, recipient, and admitted references.
   * @returns opaque grant id and safe attachment metadata.
   */
  async admitAttachment(request: BotGroupAttachmentAdmissionRequest): Promise<import('./attachment-grants.ts').BotAttachmentGrantValue> {
    const store = this.attachments
    if (store === undefined) throw new BotGroupError('delivery-failed', 'Bot attachment admission is unavailable')
    return this.serialize(async () => {
      const groupId = normalizeGroupId(request.groupId)
      const messageId = normalizeMessageId(request.messageId)
      const group = this.domain.table('groups').get(groupId)
      if (group === undefined) throw new BotGroupError('not-found', `Bot group "${String(groupId)}" was not found`)
      if (this.domain.table('messages').get(messageId) !== undefined) {
        throw new BotGroupError('invalid', `Bot group message "${String(messageId)}" already exists`)
      }
      const targetBotIds = this.recipientIds(group, { kind: 'user' }, request.targetBotIds)
      const scope: BotAttachmentScope = {
        kind: 'local-group', ownerId: this.ownerId, groupId, messageId, targetBotIds,
        authorizationRevision: group.updatedAt,
      }
      return await store.admit(scope, request.attachments)
    })
  }

  /** List durable groups with current member projections.
   * @param _request - Reserved list request fields.
   * @returns Current group projections.
   */
  async list(_request: BotGroupListRequest): Promise<BotGroupListValue> {
    await this.chain
    const bots = await this.host.listBots()
    const table = this.domain.table('groups')
    const groups = [...table.entries()]
      .map(([, record]) => this.view(record, bots))
      .sort((left, right) => left.createdAt - right.createdAt || String(left.id).localeCompare(String(right.id)))
    return { groups }
  }

  /** Create or idempotently reuse one 2–6 Bot group.
   * @param request - Group name, members, and optional retry identity.
   * @returns The created or reused group projection.
   */
  async create(request: BotGroupCreateRequest): Promise<BotGroupCreateValue> {
    return this.serialize(async () => {
      const name = normalizeText(request.name, 'Bot group name', MAX_GROUP_NAME)
      const botIds = [...request.botIds]
      if (botIds.length < 2) throw new BotGroupError('invalid', 'A Bot group must contain at least two Bots')
      if (botIds.length > MAX_GROUP_MEMBERS) throw new BotGroupError('invalid', `A Bot group may contain at most ${String(MAX_GROUP_MEMBERS)} Bots`)
      if (new Set(botIds.map(String)).size !== botIds.length) throw new BotGroupError('invalid', 'Bot group members must be unique')
      const bots = await this.host.listBots()
      for (const botId of botIds) {
        const bot = bots.find(candidate => candidate.id === botId)
        if (bot === undefined) throw new BotGroupError('member-not-found', `Bot "${String(botId)}" was not found`)
        if (bot.state !== 'active') throw new BotGroupError('member-not-found', `Bot "${String(botId)}" is not active`)
      }
      const id = request.id === undefined ? BotGroupId(`bot-group-${randomUUID()}`) : normalizeGroupId(request.id)
      const groups = this.domain.table('groups')
      const existing = groups.get(id)
      if (existing !== undefined) {
        if (existing.name === name && sameIdSet(existing.botIds, botIds)) return { group: this.view(existing, bots) }
        throw new BotGroupError('invalid', `Bot group "${String(id)}" already exists with different metadata`)
      }
      const now = Date.now()
      const record: BotGroupRecord = { id, name, botIds, createdAt: now, updatedAt: now }
      await groups.put(id, record)
      this.host.changed?.()
      return { group: this.view(record, bots) }
    })
  }

  /** Update a group from the human workspace while preserving its durable identity.
   * @param request - Group identity, name, and member list.
   * @returns The updated group projection.
   */
  async update(request: BotGroupUpdateRequest): Promise<BotGroupUpdateValue> {
    return this.updateInternal(request)
  }

  /** Update a group from a live member Bot after re-checking membership.
   * @param senderBotId - Authenticated member Bot identity.
   * @param request - Group identity, name, and member list.
   * @returns The updated group projection.
   */
  async updateAsBot(senderBotId: BotId, request: BotGroupUpdateRequest): Promise<BotGroupUpdateValue> {
    return this.updateInternal(request, senderBotId)
  }

  /**
   * Remove one Bot from every owner-local group before its roster row is removed.
   *
   * Groups keep their identity and transcript even when no active member
   * remains below the creation minimum. Historical messages remain unchanged,
   * including references to the removed Bot; only its pending delivery rows
   * are removed.
   *
   * @param botId - Bot being permanently removed.
   * @returns completion after membership and delivery cleanup commits.
   */
  async removeBot(botId: BotId): Promise<void> {
    await this.serialize(async () => {
      const groups = this.domain.table('groups')
      const deliveries = this.domain.table('deliveries')
      let changed = false
      for (const [groupKey, group] of groups.entries()) {
        if (!group.botIds.includes(botId)) continue
        const remaining = group.botIds.filter(candidate => candidate !== botId)
        await groups.put(groupKey, {
          ...group,
          botIds: remaining,
          updatedAt: Math.max(Date.now(), group.updatedAt + 1),
        })
        changed = true
      }
      for (const [deliveryKey, delivery] of deliveries.entries()) {
        if (delivery.botId !== botId) continue
        await deliveries.delete(deliveryKey)
        changed = true
      }
      if (changed) this.host.changed?.()
    })
  }

  private async updateInternal(request: BotGroupUpdateRequest, senderBotId?: BotId): Promise<BotGroupUpdateValue> {
    return this.serialize(async () => {
      const groupId = normalizeGroupId(request.groupId)
      const name = normalizeText(request.name, 'Bot group name', MAX_GROUP_NAME)
      const botIds = [...request.botIds]
      if (botIds.length < 2) throw new BotGroupError('invalid', 'A Bot group must contain at least two Bots')
      if (botIds.length > MAX_GROUP_MEMBERS) throw new BotGroupError('invalid', `A Bot group may contain at most ${String(MAX_GROUP_MEMBERS)} Bots`)
      if (new Set(botIds.map(String)).size !== botIds.length) throw new BotGroupError('invalid', 'Bot group members must be unique')
      const groups = this.domain.table('groups')
      const group = groups.get(groupId)
      if (group === undefined) throw new BotGroupError('not-found', `Bot group "${String(groupId)}" was not found`)
      const bots = await this.host.listBots()
      if (senderBotId !== undefined && !group.botIds.includes(senderBotId)) {
        throw new BotGroupError('member-not-found', `Bot "${String(senderBotId)}" is not a member of this group`)
      }
      if (senderBotId !== undefined && !botIds.includes(senderBotId)) {
        throw new BotGroupError('invalid', 'The Bot making this change must remain a member of the group')
      }
      for (const botId of botIds) {
        const bot = bots.find(candidate => candidate.id === botId)
        if (bot === undefined) throw new BotGroupError('member-not-found', `Bot "${String(botId)}" was not found`)
        if (bot.state !== 'active') throw new BotGroupError('member-not-found', `Bot "${String(botId)}" is not active`)
      }
      if (group.name === name && sameIds(group.botIds, botIds)) return { group: this.view(group, bots) }
      const updatedAt = Math.max(Date.now(), group.updatedAt)
      const next = { ...group, name, botIds, updatedAt }
      await groups.put(groupId, next)
      this.host.changed?.()
      return { group: this.view(next, bots) }
    })
  }

  /** Read one durable group transcript.
   * @param request - Group identity to inspect.
   * @returns Group metadata, transcript, and delivery statuses.
   */
  async inspect(request: BotGroupInspectRequest): Promise<BotGroupInspectValue> {
    await this.chain
    return this.inspectInternal(request)
  }

  /**
   * Resolve an attachment belonging to an owner-local group message.
   * @param groupId - Group containing the message.
   * @param messageId - Message containing the attachment.
   * @param attachmentId - Opaque provider identity.
   * @returns The stored attachment reference.
   */
  async resolveAttachment(groupId: BotGroupId, messageId: BotGroupMessageId, attachmentId: string): Promise<BotInputAttachment> {
    return this.serialize(async () => {
      const group = this.domain.table('groups').get(groupId)
      const message = this.domain.table('messages').get(messageId)
      if (group === undefined || message === undefined || message.groupId !== group.id) {
        throw new BotGroupError('not-found', 'Bot group attachment was not found')
      }
      const targetBotIds = persistedMessageTargetBotIds(
        message,
        [...this.domain.table('deliveries').entries()].map(([, delivery]) => delivery),
      )
      if (targetBotIds === undefined) throw new BotGroupError('not-found', 'Bot group attachment was not found')
      const attachments = this.attachments?.attachmentsForMessage({
        kind: 'local-group', ownerId: this.ownerId, groupId, messageId,
        targetBotIds, authorizationRevision: group.updatedAt,
      }) ?? []
      const attachment = attachments.find(candidate => String(candidate.attachment.attachmentId) === attachmentId)
      if (attachment === undefined) throw new BotGroupError('not-found', 'Bot group attachment was not found')
      return attachment
    })
  }

  /** Read one durable group transcript while authorizing the live member atomically.
   * @param senderBotId - Authenticated member Bot identity.
   * @param request - Group identity to inspect.
   * @returns Group metadata, transcript, and delivery statuses.
   */
  async inspectAsBot(senderBotId: BotId, request: BotGroupInspectRequest): Promise<BotGroupInspectValue> {
    return this.serialize(async () => this.inspectInternal(request, senderBotId))
  }

  /** Mark group deliveries canceled when the target Session removed their inbox receipt.
   * @param botId - Target Bot whose Session emitted the cancellation.
   * @param events - Session events containing the cancellation evidence.
   * @returns A promise that settles after the durable delivery repair attempt.
   */
  async reconcileCanceledDeliveries(botId: BotId, events: readonly SessionEvent[]): Promise<void> {
    const deferred = await this.serialize(async (): Promise<readonly Promise<BotGroupDeliveryAttempt>[]> => {
      const bot = (await this.host.listBots()).find(candidate => candidate.id === botId)
      if (bot === undefined) return []
      const currentEvents = this.host.inspectSession === undefined
        ? events
        : (await this.host.inspectSession(bot.sessionId)).events
      const deliveries = this.domain.table('deliveries')
      const groups = this.domain.table('groups')
      const now = Date.now()
      const canceledError = 'Bot canceled the group message before it reached the model.'
      const surfaceIds = new Set(currentEvents.flatMap(event => event.type === 'user/message' ? [String(event.data.id)] : []))
      const changedGroups = new Set<BotGroupId>()
      const deferred = new Set<Promise<BotGroupDeliveryAttempt>>()
      for (const [id, delivery] of deliveries.entries()) {
        if (delivery.botId !== botId || (delivery.status !== 'pending' && delivery.status !== 'accepted')) continue
        if (delivery.status === 'pending') {
          const flight = this.inFlightDeliveries.get(id)
          if (flight !== undefined) {
            deferred.add(flight.promise)
            continue
          }
        }
        const inbox = botInboxMessageState(currentEvents, MessageId(String(delivery.messageId)))
        const surfaced = currentEvents.find(event => event.type === 'user/message'
          && String(event.data.id) === String(delivery.messageId))
        const surfacedGroupMessage = surfaced?.type === 'user/message'
          && surfaced.data.source.kind === 'bot-group-message'
        if (inbox?.message.source.kind !== 'bot-group-message' && !surfacedGroupMessage) continue
        if (delivery.status === 'pending'
          && (surfaceIds.has(String(delivery.messageId)) || inbox?.disposition === 'pending' || inbox?.disposition === 'claimed')) {
          await deliveries.put(id, {
            ...delivery,
            status: 'accepted',
            updatedAt: Math.max(now, delivery.updatedAt),
          })
          changedGroups.add(delivery.groupId)
          continue
        }
        if (surfaceIds.has(String(delivery.messageId))) continue
        if (inbox?.disposition !== 'canceled') continue
        await deliveries.put(id, {
          ...delivery,
          status: 'failed',
          error: canceledError,
          updatedAt: Math.max(now, delivery.updatedAt),
        })
        changedGroups.add(delivery.groupId)
      }
      for (const groupId of changedGroups) {
        const group = groups.get(groupId)
        if (group !== undefined) await groups.put(group.id, { ...group, updatedAt: Math.max(now, group.updatedAt) })
      }
      if (changedGroups.size > 0) this.host.changed?.()
      return [...deferred]
    })
    if (deferred.length === 0) return
    await Promise.all(deferred)
    await this.reconcileCanceledDeliveries(botId, events)
  }

  private async inspectInternal(request: BotGroupInspectRequest, senderBotId?: BotId): Promise<BotGroupInspectValue> {
    const id = normalizeGroupId(request.groupId)
    const group = this.domain.table('groups').get(id)
    if (group === undefined) throw new BotGroupError('not-found', `Bot group "${String(id)}" was not found`)
    if (senderBotId !== undefined && !group.botIds.includes(senderBotId)) {
      throw new BotGroupError('member-not-found', `Bot "${String(senderBotId)}" is not a member of this group`)
    }
    const bots = await this.host.listBots()
    const transcript = [...this.domain.table('messages').entries()]
      .map(([, message]) => message)
      .filter(message => message.groupId === id)
      .sort((left, right) => left.createdAt - right.createdAt || String(left.id).localeCompare(String(right.id)))
    const transcriptById = new Map(transcript.map(message => [String(message.id), message]))
    const deliveryRecords = [...this.domain.table('deliveries').entries()].map(([, delivery]) => delivery)
    const messages = transcript.map(message => this.messageView(
      message,
      bots,
      group,
      transcriptById,
      persistedMessageTargetBotIds(message, deliveryRecords),
    ))
    const messageIds = new Set(messages.map(message => String(message.id)))
    const deliveries = [...this.domain.table('deliveries').entries()]
      .map(([, delivery]) => delivery)
      .filter(delivery => delivery.groupId === id && messageIds.has(String(delivery.messageId)))
      .sort((left, right) => String(left.messageId).localeCompare(String(right.messageId))
        || String(left.botId).localeCompare(String(right.botId)))
      .map((delivery): BotGroupDeliveryStatusView => ({
        messageId: delivery.messageId,
        botId: delivery.botId,
        status: delivery.status,
        ...(delivery.error === undefined ? {} : { error: delivery.error }),
      }))
    return { group: this.view(group, bots), messages, deliveries }
  }

  /** Persist one human or Bot message, then fan it out to every intended recipient.
   * @param request - Group message and optional recipient or retry identity.
   * @returns Fan-out status and each recipient's delivery result.
   */
  async send(request: BotGroupSendRequest): Promise<BotGroupSendValue> {
    return this.sendInternal(request)
  }

  /** Persist and fan out one message authored by an authenticated collaborator.
   * @param principalId - Principal authenticated by the shared-Bot Host.
   * @param request - Group message and optional recipient or retry identity.
   * @returns Fan-out status and each recipient's delivery result.
   */
  async sendAsPrincipal(principalId: BotPrincipalIdType, request: BotGroupSendRequest): Promise<BotGroupSendValue> {
    return this.sendInternal(request, undefined, principalId)
  }

  /** Persist and fan out one message authored by the exact live Bot identity supplied by the Host.
   * @param senderBotId - Authenticated Bot author.
   * @param request - Group message and optional recipient or retry identity.
   * @returns Fan-out status and each recipient's delivery result.
   */
  async sendAsBot(senderBotId: BotId, request: BotGroupSendRequest): Promise<BotGroupSendValue> {
    return this.sendInternal(request, senderBotId)
  }

  private sendInternal(
    request: BotGroupSendRequest,
    senderBotId?: BotId,
    principalId?: BotPrincipalIdType,
  ): Promise<BotGroupSendValue> {
    return this.trackExternal(this.sendInternalImpl(request, senderBotId, principalId))
  }

  private async sendInternalImpl(
    request: BotGroupSendRequest,
    senderBotId?: BotId,
    principalId?: BotPrincipalIdType,
  ): Promise<BotGroupSendValue> {
    if (principalId !== undefined && this.host.deliverToSharedGroup === undefined) {
      throw new BotGroupError('delivery-failed', 'Shared Bot group delivery is unavailable without an isolated Session')
    }
    if (principalId !== undefined && (request.attachmentGrants?.length ?? 0) > 0) {
      throw new BotGroupError('delivery-failed', 'Shared group attachments require the isolated shared-group service')
    }
    const createdFlights: Array<{ readonly id: string; readonly flight: BotGroupDeliveryFlight }> = []
    let prepared: PreparedBotGroupSend
    try {
      prepared = await this.serialize(async () => {
        const groupId = normalizeGroupId(request.groupId)
        const text = normalizeText(request.text, 'Bot group message', MAX_MESSAGE_TEXT)
        const group = this.domain.table('groups').get(groupId)
        if (group === undefined) throw new BotGroupError('not-found', `Bot group "${String(groupId)}" was not found`)
        const bots = await this.host.listBots()
        const sender = senderBotId === undefined
          ? principalId === undefined ? ({ kind: 'user' } as const) : ({ kind: 'user', principalId } as const)
          : this.sender(group, senderBotId, bots)
        const senderName = sender.kind === 'bot' ? bots.find(bot => bot.id === sender.botId)?.name : undefined
        const messageId = normalizeMessageId(request.messageId)
        if ((request.attachmentGrants?.length ?? 0) > 0 && request.messageId === undefined) {
          throw new BotGroupError('invalid', 'attachment grants require an explicit message id')
        }
        const attachmentStore = this.attachments
        const messages = this.domain.table('messages')
        const existing = messages.get(messageId)
        const deliveries = this.domain.table('deliveries')
        const requestedTargetBotIds = request.targetBotIds === undefined
          ? undefined
          : this.recipientIds(group, sender, request.targetBotIds)
        const legacyTargetBotIds = existing !== undefined && existing.targetBotIds === undefined
          ? [...deliveries.entries()]
            .map(([, delivery]) => delivery)
            .filter(delivery => delivery.groupId === groupId && delivery.messageId === messageId)
            .map(delivery => delivery.botId)
          : undefined
        if (existing !== undefined && existing.targetBotIds === undefined
          && (legacyTargetBotIds === undefined || legacyTargetBotIds.length === 0)) {
          throw new BotGroupError('invalid', `Bot group message "${String(messageId)}" has no durable recipient set for a safe retry`)
        }
        const targetBotIds = existing?.targetBotIds
          ?? legacyTargetBotIds
          ?? requestedTargetBotIds
          ?? this.recipientIds(group, sender)
        if (existing !== undefined && requestedTargetBotIds !== undefined
          && !sameIdSet(targetBotIds, requestedTargetBotIds)) {
          throw new BotGroupError(
            'invalid',
            `Bot group message "${String(messageId)}" already exists with different content (different recipients)`,
          )
        }
        const attachmentScope: BotAttachmentScope = {
          kind: 'local-group',
          ownerId: this.ownerId,
          groupId,
          messageId,
          targetBotIds,
          authorizationRevision: group.updatedAt,
        }
        const requestedReplyToMessageId = normalizeOptionalMessageId(request.replyToMessageId)
        if (existing !== undefined && existing.replyToMessageId !== undefined && requestedReplyToMessageId === undefined) {
          throw new BotGroupError('invalid', `Bot group message "${String(messageId)}" retry must include its reply parent`)
        }
        if (existing !== undefined && requestedReplyToMessageId !== undefined
          && String(existing.replyToMessageId ?? '') !== String(requestedReplyToMessageId)) {
          throw new BotGroupError('invalid', `Bot group message "${String(messageId)}" already exists with a different reply parent`)
        }
        const replyToMessageId = requestedReplyToMessageId ?? existing?.replyToMessageId
        const replyParent = replyToMessageId === undefined ? undefined : messages.get(replyToMessageId)
        if (replyToMessageId !== undefined
          && (replyParent === undefined || replyParent.groupId !== groupId || replyParent.id === messageId)) {
          throw new BotGroupError('invalid', 'Bot group reply parent must be an existing message in the same group')
        }
        const deliveryText = replyParent === undefined ? text : formatGroupDeliveryText(text, replyParent, bots)
        const existingAttachments = attachmentStore?.attachmentsForMessage(attachmentScope) ?? []
        if (existing === undefined && existingAttachments.length > 0) {
          throw new BotGroupError('invalid', 'This attachment send could not be confirmed; start a new message')
        }
        if (request.attachmentGrants !== undefined && request.attachmentGrants.length > 0) {
          if (attachmentStore === undefined) {
            throw new BotGroupError('delivery-failed', 'Bot attachment admission is unavailable')
          }
          if (existing !== undefined && existingAttachments.length === 0) {
            throw new BotGroupError('invalid', `Bot group message "${String(messageId)}" already exists without attachments`)
          }
          const preview = attachmentStore.preview(attachmentScope, request.attachmentGrants)
          if (existing !== undefined && !sameAttachmentRefs(existingAttachments, preview)) {
            throw new BotGroupError('invalid', `Bot group message "${String(messageId)}" already exists with different attachments`)
          }
        }
        if (existing === undefined && request.attachmentGrants !== undefined && request.attachmentGrants.length > 0) {
          await attachmentStore?.consume(attachmentScope, request.attachmentGrants)
        }
        const messageAttachments = attachmentStore?.attachmentsForMessage(attachmentScope) ?? []
        let changed = false
        if (existing !== undefined) {
          if (existing.groupId !== groupId || existing.text !== text || existing.sender.kind !== sender.kind
          || (existing.sender.kind === 'user' && sender.kind === 'user'
            && String(existing.sender.principalId ?? '') !== String(sender.principalId ?? ''))
          || (existing.sender.kind === 'bot' && sender.kind === 'bot' && existing.sender.botId !== sender.botId)
          || String(existing.replyToMessageId ?? '') !== String(replyToMessageId ?? '')
          ) {
            throw new BotGroupError('invalid', `Bot group message "${String(messageId)}" already exists with different content`)
          }
        } else {
          await messages.put(messageId, {
            id: messageId, groupId, sender, text, targetBotIds,
            createdAt: Math.max(Date.now(), replyParent?.createdAt === undefined ? 0 : replyParent.createdAt + 1),
            ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
          })
          changed = true
        }
        const outcomes = new Map<string, BotGroupDeliveryView>()
        const pending: PreparedBotGroupDelivery[] = []
        for (const botId of targetBotIds) {
          const id = deliveryId(messageId, botId)
          const current = deliveries.get(id)
          if (current?.status === 'accepted' || current?.status === 'responded') {
            outcomes.set(String(botId), { botId, status: 'duplicate' })
            continue
          }
          const flight = this.inFlightDeliveries.get(id)
          const owner = flight === undefined
          const generation = flight !== undefined
            ? this.deliveryGenerations.get(id) ?? this.claimDeliveryGeneration(id)
            : current === undefined || current.status === 'failed' || (current.status === 'pending' && owner)
              ? this.claimDeliveryGeneration(id)
              : this.deliveryGenerations.get(id) ?? this.claimDeliveryGeneration(id)
          const reservation: BotGroupDeliveryRecord = {
            id, groupId, messageId, botId, status: 'pending', updatedAt: Date.now(),
          }
          if (current === undefined || current.status === 'failed' || (current.status === 'pending' && owner)) {
            await deliveries.put(id, reservation)
            changed = true
          }
          const nextFlight = flight ?? createBotGroupDeliveryFlight()
          if (owner) {
            this.inFlightDeliveries.set(id, nextFlight)
            createdFlights.push({ id, flight: nextFlight })
          }
          pending.push({
            id, groupId, messageId, botId, generation, groupName: group.name, text: deliveryText,
            ...(messageAttachments.length === 0 ? {} : { attachments: messageAttachments }),
            flight: nextFlight,
            owner,
            ...(principalId === undefined ? {} : { principalId }),
            ...(senderName === undefined ? {} : { senderName }),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          })
        }
        const updatedAt = Date.now()
        if (updatedAt > group.updatedAt) {
          await this.domain.table('groups').put(group.id, { ...group, updatedAt })
          changed = true
        }
        if (changed) this.host.changed?.()
        return { groupId, messageId, pending, outcomes, targetBotIds, attachments: messageAttachments }
      })
    } catch (error: unknown) {
      for (const { id, flight } of createdFlights) {
        if (this.inFlightDeliveries.get(id) === flight) this.inFlightDeliveries.delete(id)
      }
      throw error
    }

    for (const delivery of prepared.pending) {
      if (delivery.owner) void this.deliverExternal(delivery)
    }
    const attempts = await Promise.all(prepared.pending.map(delivery => delivery.flight.promise))

    try {
      return await this.finalizeSend(prepared, attempts)
    } catch (error: unknown) {
      this.scheduleFinalizationRetry(prepared, attempts, 1)
      throw error
    } finally {
      for (const delivery of prepared.pending) {
        if (delivery.owner && this.inFlightDeliveries.get(delivery.id) === delivery.flight) {
          this.inFlightDeliveries.delete(delivery.id)
        }
      }
    }
  }

  /** Persist the result of one already-completed fan-out attempt. */
  private async finalizeSend(
    prepared: PreparedBotGroupSend,
    attempts: readonly BotGroupDeliveryAttempt[],
  ): Promise<BotGroupSendValue> {
    return this.serialize(async () => {
      const deliveries = this.domain.table('deliveries')
      const groups = this.domain.table('groups')
      let changed = false
      let admitted = false
      for (const attempt of attempts) {
        const current = deliveries.get(attempt.delivery.id)
        if (current === undefined || current.groupId !== attempt.delivery.groupId
        || current.messageId !== attempt.delivery.messageId || current.botId !== attempt.delivery.botId
        || this.deliveryGenerations.get(attempt.delivery.id) !== attempt.delivery.generation) {
          prepared.outcomes.set(String(attempt.delivery.botId), {
            botId: attempt.delivery.botId, status: 'failed', error: 'Bot delivery reservation changed before completion',
          })
          continue
        }
        if (current?.status === 'accepted' || current?.status === 'responded') {
          prepared.outcomes.set(String(attempt.delivery.botId), { botId: attempt.delivery.botId, status: 'duplicate' })
          admitted ||= current.status === 'responded'
          continue
        }
        if (current?.status === 'failed') {
          prepared.outcomes.set(String(attempt.delivery.botId), {
            botId: attempt.delivery.botId, status: 'failed', error: current.error ?? 'Bot delivery failed',
          })
          continue
        }
        if (attempt.error !== undefined) {
          const error = attempt.error
          await deliveries.put(attempt.delivery.id, {
            id: attempt.delivery.id,
            groupId: attempt.delivery.groupId,
            messageId: attempt.delivery.messageId,
            botId: attempt.delivery.botId,
            status: 'failed', error, updatedAt: Date.now(),
          })
          prepared.outcomes.set(String(attempt.delivery.botId), { botId: attempt.delivery.botId, status: 'failed', error })
          changed = true
          continue
        }
        const result = attempt.result
        if (result === undefined) {
          prepared.outcomes.set(String(attempt.delivery.botId), {
            botId: attempt.delivery.botId, status: 'failed', error: 'Bot delivery did not return a result',
          })
          continue
        }
        const prior = current ?? {
          id: attempt.delivery.id,
          groupId: attempt.delivery.groupId,
          messageId: attempt.delivery.messageId,
          botId: attempt.delivery.botId,
          status: 'pending' as const,
          updatedAt: Date.now(),
        }
        await deliveries.put(attempt.delivery.id, { ...prior, status: 'accepted', updatedAt: Date.now() })
        prepared.outcomes.set(String(attempt.delivery.botId), { botId: attempt.delivery.botId, status: result })
        admitted ||= result === 'accepted'
        changed = true
      }
      const group = groups.get(prepared.groupId)
      if (changed && group !== undefined) {
        await groups.put(group.id, { ...group, updatedAt: Math.max(Date.now(), group.updatedAt) })
      }
      if (changed) this.host.changed?.()
      const deliveriesInOrder = prepared.targetBotIds.flatMap((botId) => {
        const outcome = prepared.outcomes.get(String(botId))
        return outcome === undefined ? [] : [outcome]
      })
      const status = deliveriesInOrder.some(outcome => outcome.status === 'failed')
        ? 'partial'
        : admitted ? 'accepted' : 'duplicate'
      return { messageId: prepared.messageId, status, deliveries: deliveriesInOrder }
    })
  }

  /** Add or remove one owner's reaction while keeping the mutation retry-safe.
   * @param request - Group, message, fixed emoji, and add/remove action.
   * @returns The current aggregate after the idempotent mutation.
   */
  async react(request: BotGroupReactionRequest): Promise<BotGroupReactionValue> {
    return this.serialize(async () => {
      const groupId = normalizeGroupId(request.groupId)
      const messageId = normalizeMessageId(request.messageId)
      const emoji = normalizeReactionEmoji(request.emoji)
      const group = this.domain.table('groups').get(groupId)
      if (group === undefined) throw new BotGroupError('not-found', `Bot group "${String(groupId)}" was not found`)
      const messages = this.domain.table('messages')
      const message = messages.get(messageId)
      if (message === undefined || message.groupId !== groupId) {
        throw new BotGroupError('not-found', 'Bot group message was not found')
      }
      const current = message.reactions ?? []
      const prior = current.find(reaction => reaction.actorId === this.ownerId && reaction.emoji === emoji)
      const next = request.action === 'remove'
        ? prior === undefined ? current : current.filter(reaction => reaction !== prior)
        : prior === undefined ? [...current, { emoji, actorId: this.ownerId, createdAt: Date.now() }] : current
      const changed = next.length !== current.length || next.some((reaction, index) => reaction !== current[index])
      if (changed) {
        const nextMessage = next.length === 0
          ? (() => {
            const { reactions: _reactions, ...withoutReactions } = message
            void _reactions
            return withoutReactions
          })()
          : { ...message, reactions: next }
        await messages.put(messageId, nextMessage)
        this.host.changed?.()
      }
      return {
        messageId,
        reactions: reactionViews(next, this.ownerId),
      }
    })
  }

  /** Retry a finalization write while its pending delivery row remains durable. */
  private scheduleFinalizationRetry(
    prepared: PreparedBotGroupSend,
    attempts: readonly BotGroupDeliveryAttempt[],
    attempt: number,
  ): void {
    const key = prepared.pending
      .map(delivery => `${delivery.id}:${String(delivery.generation)}`)
      .sort()
      .join('|')
    const delay = groupFinalizationRetryDelay(attempt)
    if (delay === undefined) return
    const prior = this.finalizationRetryAttempts.get(key)
    if (prior !== undefined && prior >= attempt) return
    this.finalizationRetryAttempts.set(key, attempt)
    const run = () => {
      const retry = this.finalizeSend(prepared, attempts)
        .catch(() => { this.scheduleFinalizationRetry(prepared, attempts, attempt + 1) })
        .finally(() => {
          if (this.finalizationRetryAttempts.get(key) === attempt) this.finalizationRetryAttempts.delete(key)
        })
      const tracked = retry.then(() => undefined)
      this.finalizationRetryPromises.add(tracked)
      void tracked.finally(() => { this.finalizationRetryPromises.delete(tracked) })
    }
    const wait = delay === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => { setTimeout(resolve, delay) })
    this.finalizationRetryTimers.add(wait)
    void wait.then(() => {
      this.finalizationRetryTimers.delete(wait)
      run()
    })
  }

  /** Record the exact model turn and step that claimed one or more group messages.
   * @param botId - Authenticated Bot identity that claimed the messages.
   * @param claims - Group deliveries claimed in the turn.
   * @param turn - Durable model turn number.
   * @param step - Model step that observed the claims.
   * @param isolated - Whether the claims are the turn's isolated input.
   * @param competingInput - Whether competing input makes prior isolated claims non-isolated.
   */
  async recordBotMessageClaims(
    botId: BotId,
    claims: readonly BotGroupDeliveryClaimInput[],
    turn: number,
    step: number,
    isolated: boolean,
    competingInput = false,
  ): Promise<void> {
    return this.serialize(async () => {
      if (!Number.isSafeInteger(turn) || turn < 0 || !Number.isSafeInteger(step) || step < 0) {
        throw new BotGroupError('invalid', 'Bot group claims require nonnegative safe turn and step numbers')
      }
      const groups = this.domain.table('groups')
      const deliveries = this.domain.table('deliveries')
      const now = Date.now()
      let changed = false
      if (competingInput) {
        for (const [id, delivery] of deliveries.entries()) {
          if (delivery.botId !== botId || delivery.claim?.turn !== turn || delivery.claim.isolated === false) continue
          await deliveries.put(id, { ...delivery, claim: { ...delivery.claim, isolated: false }, updatedAt: now })
          changed = true
        }
      }
      for (const claim of claims) {
        const group = groups.get(claim.groupId)
        if (group === undefined) continue
        const id = deliveryId(claim.messageId, botId)
        const delivery = deliveries.get(id)
        const newerRetry = delivery?.status === 'failed'
          && (delivery.claim === undefined || turn > delivery.claim.turn)
        if (delivery === undefined
          || delivery.groupId !== claim.groupId
          || delivery.messageId !== claim.messageId
          || delivery.botId !== botId
          || (!newerRetry && delivery.status !== 'pending' && delivery.status !== 'accepted' && delivery.status !== 'responded')) continue
        if (delivery.claim !== undefined
          && (turn < delivery.claim.turn
            || (turn === delivery.claim.turn && step < delivery.claim.step))) continue
        const nextClaim: BotGroupDeliveryClaim = { turn, step, isolated }
        if (delivery.claim?.turn === turn && delivery.claim.step === step && delivery.claim.isolated === isolated) continue
        const nextDelivery: BotGroupDeliveryRecord = newerRetry
          ? {
            id: delivery.id,
            groupId: delivery.groupId,
            messageId: delivery.messageId,
            botId: delivery.botId,
            status: 'accepted',
            ...(delivery.responseMessageId === undefined ? {} : { responseMessageId: delivery.responseMessageId }),
            claim: nextClaim,
            updatedAt: now,
          }
          : { ...delivery, claim: nextClaim, updatedAt: now }
        await deliveries.put(id, nextDelivery)
        changed = true
        if (now > group.updatedAt) await groups.put(group.id, { ...group, updatedAt: now })
      }
      const sameTurnClaims = [...deliveries.entries()]
        .map(([, delivery]) => delivery)
        .filter(delivery => delivery.botId === botId && delivery.claim?.turn === turn && delivery.claim.isolated)
      if (sameTurnClaims.length > 1) {
        for (const delivery of sameTurnClaims) {
          const claim = delivery.claim
          if (claim === undefined) continue
          await deliveries.put(delivery.id, { ...delivery, claim: { ...claim, isolated: false }, updatedAt: now })
          changed = true
        }
      }
      if (changed) this.host.changed?.()
    })
  }

  /**
   * Persist a failed model turn against its isolated group delivery.
   *
   * Queuing a message only proves that it entered the Bot Session. The turn
   * end event is the durable evidence that the model either replied or failed;
   * only an isolated, still-pending or accepted delivery can be changed here
   * so private or already projected turns never leak into a group transcript.
   * @param botId - Live Bot identity owning the model turn.
   * @param turn - Durable model turn number.
   * @param error - Safe user-facing failure description.
   */
  async recordBotTurnFailure(botId: BotId, turn: number, error: string): Promise<void> {
    await this.serialize(async () => {
      if (!Number.isSafeInteger(turn) || turn < 0) return
      const safeError = normalizeText(error, 'Bot group failure', 400)
      const deliveries = this.domain.table('deliveries')
      const groups = this.domain.table('groups')
      const now = Date.now()
      let changed = false
      for (const [id, delivery] of deliveries.entries()) {
        const claim = delivery.claim
        if (delivery.botId !== botId
          || (delivery.status !== 'pending' && delivery.status !== 'accepted')
          || claim === undefined
          || claim.turn !== turn
          || !claim.isolated) continue
        const group = groups.get(delivery.groupId)
        if (group === undefined) continue
        await deliveries.put(id, { ...delivery, status: 'failed', error: safeError, updatedAt: now })
        if (now > group.updatedAt) await groups.put(group.id, { ...group, updatedAt: now })
        changed = true
      }
      if (changed) this.host.changed?.()
    })
  }

  /** Record one real Bot response against its one exact claimed group delivery.
   * @param botId - Authenticated Bot identity that produced the response.
   * @param turn - Durable model turn number.
   * @param step - Model step that produced the response.
   * @param text - Visible response text.
   * @param sourceMessageId - Source message identity used to derive the response id.
   */
  async recordBotResponse(botId: BotId, turn: number, step: number, text: string, sourceMessageId: string): Promise<void> {
    await this.serialize(async () => {
      const messageText = normalizeText(text, 'Bot group response', MAX_MESSAGE_TEXT)
      const bots = await this.host.listBots()
      const bot = bots.find(candidate => candidate.id === botId)
      if (bot === undefined) return
      const deliveries = this.domain.table('deliveries')
      const messages = this.domain.table('messages')
      if (!Number.isSafeInteger(turn) || turn < 0 || !Number.isSafeInteger(step) || step < 0) return
      const candidates = [...deliveries.entries()]
        .map(([, delivery]) => delivery)
        .filter(delivery => delivery.botId === botId
          && (delivery.status === 'pending' || delivery.status === 'accepted' || delivery.status === 'responded')
          && delivery.claim?.turn === turn
          && delivery.claim.isolated)
        .filter(delivery => delivery.claim !== undefined && delivery.claim.step <= step)
      if (candidates.length !== 1) return
      const delivery = candidates[0]
      if (delivery === undefined) return
      const group = this.domain.table('groups').get(delivery.groupId)
      if (group === undefined) return
      const source = messages.get(delivery.messageId)
      if (source === undefined) return
      if (source.groupId !== delivery.groupId) return
      const messageId = responseMessageId(group.id, botId, sourceMessageId)
      const now = Math.max(Date.now(), source.createdAt + 1)
      let changed = false
      const currentResponse = messages.get(messageId)
      if (currentResponse === undefined) {
        await messages.put(messageId, {
          id: messageId,
          groupId: group.id,
          sender: { kind: 'bot', botId },
          senderName: bot.name,
          text: messageText,
          createdAt: now,
        })
        changed = true
      } else if (currentResponse.groupId !== group.id
        || currentResponse.sender.kind !== 'bot'
        || currentResponse.sender.botId !== botId
        || currentResponse.text !== messageText) {
        await messages.put(messageId, {
          ...currentResponse, groupId: group.id, sender: { kind: 'bot', botId }, text: messageText,
        })
        changed = true
      }
      const previousResponseId = delivery.responseMessageId
      if (previousResponseId !== undefined && previousResponseId !== messageId) {
        const previousResponse = messages.get(previousResponseId)
        if (previousResponse?.groupId === group.id
          && previousResponse.sender.kind === 'bot'
          && previousResponse.sender.botId === botId) {
          await messages.delete(previousResponseId)
          changed = true
        }
      }
      await deliveries.put(delivery.id, {
        ...delivery, status: 'responded', responseMessageId: messageId, updatedAt: now,
      })
      changed = true
      if (changed) this.host.changed?.()
    })
  }

  /** Wait until already-admitted group writes have settled before shutdown. */
  async whenIdle(): Promise<void> {
    while (true) {
      await this.chain
      const pending = [...this.externalDeliveries]
      const timers = [...this.finalizationRetryTimers]
      const retries = [...this.finalizationRetryPromises]
      if (pending.length === 0 && timers.length === 0 && retries.length === 0) return
      await Promise.all([...pending, ...timers, ...retries])
    }
  }

  private sender(group: BotGroupRecord, botId: BotId, bots: readonly BotView[]): { readonly kind: 'bot'; readonly botId: BotId } {
    const bot = bots.find(candidate => candidate.id === botId)
    if (bot === undefined || !group.botIds.includes(botId)) throw new BotGroupError('member-not-found', `Bot "${String(botId)}" is not a member of this group`)
    return { kind: 'bot', botId }
  }

  /** Bind a new in-process reservation claim for one durable delivery id. */
  private claimDeliveryGeneration(id: string): number {
    this.nextDeliveryGeneration += 1
    this.deliveryGenerations.set(id, this.nextDeliveryGeneration)
    return this.nextDeliveryGeneration
  }

  private recipientIds(
    group: BotGroupRecord,
    sender: BotGroupMessageSender,
    requested?: readonly BotId[],
  ): readonly BotId[] {
    const defaults = group.botIds.filter(botId => sender.kind !== 'bot' || botId !== sender.botId)
    if (requested === undefined) return defaults
    if (requested.length === 0 || requested.length > MAX_GROUP_MEMBERS) {
      throw new BotGroupError('invalid', `Bot group targets must contain 1-${String(MAX_GROUP_MEMBERS)} members`)
    }
    if (new Set(requested.map(String)).size !== requested.length) {
      throw new BotGroupError('invalid', 'Bot group targets must be unique')
    }
    for (const botId of requested) {
      if (!group.botIds.includes(botId)) throw new BotGroupError('member-not-found', `Bot "${String(botId)}" is not a member of this group`)
      if (sender.kind === 'bot' && sender.botId === botId) {
        throw new BotGroupError('invalid', 'A Bot cannot target itself in a group message')
      }
    }
    return [...requested]
  }

  private view(record: BotGroupRecord, bots: readonly BotView[]): BotGroupView {
    return {
      ...record,
      bots: record.botIds.flatMap((botId) => {
        const bot = bots.find(candidate => candidate.id === botId)
        return bot === undefined ? [] : [{
          id: bot.id, name: bot.name, ...(bot.description === undefined ? {} : { description: bot.description }),
          identity: bot.identity, accent: bot.accent, ...(bot.avatar === undefined ? {} : { avatar: bot.avatar }),
          availability: bot.availability, state: bot.state,
        }]
      }),
    }
  }

  private messageView(
    message: BotGroupMessageRecord,
    bots: readonly BotView[],
    group: BotGroupRecord,
    transcriptById: ReadonlyMap<string, BotGroupMessageRecord>,
    targetBotIds: readonly BotId[] | undefined,
  ): BotGroupMessageView {
    const sender = message.sender
    const replyTo = message.replyToMessageId === undefined ? undefined : transcriptById.get(String(message.replyToMessageId))
    const replyView = replyTo === undefined ? undefined : messageReplyView(replyTo, bots)
    const reactions = reactionViews(message.reactions, this.ownerId)
    const base = {
      id: message.id,
      groupId: message.groupId,
      text: message.text,
      ...(message.targetBotIds === undefined ? {} : { targetBotIds: message.targetBotIds }),
      ...(message.replyToMessageId === undefined ? {} : { replyToMessageId: message.replyToMessageId }),
      ...(replyView === undefined ? {} : { replyTo: replyView }),
      ...(reactions.length === 0 ? {} : { reactions }),
      createdAt: message.createdAt,
    }
    if (sender.kind === 'user') {
      const attachments = targetBotIds === undefined
        ? []
        : this.attachments?.attachmentsForMessage({
          kind: 'local-group',
          ownerId: this.ownerId,
          groupId: group.id,
          messageId: message.id,
          targetBotIds,
          authorizationRevision: group.updatedAt,
        }) ?? []
      return {
        ...base,
        sender,
        ...(attachments.length === 0 ? {} : { attachments: attachments.map(localAttachmentView) }),
      }
    }
    const bot = bots.find(candidate => candidate.id === sender.botId)
    return {
      ...base,
      sender: { kind: 'bot', botId: sender.botId, name: message.senderName ?? bot?.name ?? String(sender.botId) },
    }
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.chain.then(work)
    this.chain = pending.catch(() => undefined)
    return pending
  }

  private trackExternal<T>(work: Promise<T>): Promise<T> {
    const settled = work.then(() => undefined, () => undefined)
    this.externalDeliveries.add(settled)
    void settled.then(() => { this.externalDeliveries.delete(settled) })
    return work
  }

  private async deliverExternal(delivery: PreparedBotGroupDelivery): Promise<void> {
    try {
      let result: 'accepted' | 'duplicate'
      if (delivery.principalId === undefined) {
        result = await this.host.deliverToBot({
          targetBotId: delivery.botId,
          groupId: delivery.groupId,
          groupName: delivery.groupName,
          ...(delivery.senderName === undefined ? {} : { senderName: delivery.senderName }),
          text: delivery.text,
          ...(delivery.attachments === undefined ? {} : { attachments: delivery.attachments }),
          messageId: delivery.messageId,
          ...(delivery.signal === undefined ? {} : { signal: delivery.signal }),
        })
      } else {
        const deliverToSharedGroup = this.host.deliverToSharedGroup
        if (deliverToSharedGroup === undefined) {
          throw new BotGroupError('delivery-failed', 'Shared Bot group delivery is unavailable without an isolated Session')
        }
        result = await deliverToSharedGroup({
          principalId: delivery.principalId,
          targetBotId: delivery.botId,
          groupId: delivery.groupId,
          groupName: delivery.groupName,
          text: delivery.text,
          ...(delivery.attachments === undefined ? {} : { attachments: delivery.attachments }),
          messageId: delivery.messageId,
          ...(delivery.signal === undefined ? {} : { signal: delivery.signal }),
        })
      }
      delivery.flight.resolve({ delivery, result })
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error)
      delivery.flight.resolve({ delivery, error: detail.slice(0, 400) || 'Bot delivery failed' })
    }
  }
}

interface PreparedBotGroupDelivery {
  readonly id: string
  readonly groupId: BotGroupId
  readonly messageId: BotGroupMessageId
  readonly botId: BotId
  readonly generation: number
  readonly groupName: string
  readonly flight: BotGroupDeliveryFlight
  readonly owner: boolean
  readonly principalId?: BotPrincipalIdType
  readonly senderName?: string
  readonly text: string
  readonly attachments?: readonly BotInputAttachment[]
  readonly signal?: AbortSignal
}

interface PreparedBotGroupSend {
  readonly groupId: BotGroupId
  readonly messageId: BotGroupMessageId
  readonly pending: readonly PreparedBotGroupDelivery[]
  readonly outcomes: Map<string, BotGroupDeliveryView>
  readonly targetBotIds: readonly BotId[]
  readonly attachments: readonly BotInputAttachment[]
}

interface BotGroupDeliveryAttempt {
  readonly delivery: PreparedBotGroupDelivery
  readonly result?: 'accepted' | 'duplicate'
  readonly error?: string
}

interface BotGroupDeliveryFlight {
  readonly promise: Promise<BotGroupDeliveryAttempt>
  readonly resolve: (attempt: BotGroupDeliveryAttempt) => void
}

function createBotGroupDeliveryFlight(): BotGroupDeliveryFlight {
  let settle: ((attempt: BotGroupDeliveryAttempt) => void) | undefined
  const promise = new Promise<BotGroupDeliveryAttempt>((resolve) => { settle = resolve })
  return {
    promise,
    resolve: (attempt) => { settle?.(attempt) },
  }
}

function deliveryId(messageId: BotGroupMessageId, botId: BotId): string {
  return `delivery-${createHash('sha256').update(`${String(messageId)}:${String(botId)}`).digest('hex')}`
}

function localAttachmentView(attachment: BotInputAttachment): BotInputAttachmentView {
  if (attachment.type === 'image') {
    return {
      type: 'image',
      attachmentId: String(attachment.attachment.attachmentId),
      mediaType: attachment.attachment.mediaType,
      bytes: attachment.attachment.bytes,
      width: attachment.attachment.width,
      height: attachment.attachment.height,
      ...(attachment.attachment.name === undefined ? {} : { name: attachment.attachment.name }),
    }
  }
  return {
    type: 'file', attachmentId: String(attachment.attachment.attachmentId),
    name: attachment.attachment.name, bytes: attachment.attachment.bytes,
  }
}

/** Keep the table type visible to BotService without exposing its implementation. */
export type BotGroupDomain = Domain<typeof botGroupDomain>
