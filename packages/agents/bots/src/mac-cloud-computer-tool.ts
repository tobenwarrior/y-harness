/** Owner-approved observation and input for the Mac connected to a Cloud chat. */

import { randomUUID } from 'node:crypto'
import type { Agent } from '@yharness/agent'
import { AttachmentId } from '@yharness/attachment'
import type { Context } from '@yharness/cordis'
import type { ContentBlock } from '@yharness/llm'
import { defineTool, type PreToolDecision } from '@yharness/tools'
import type { MacCloudComputerRelay } from './mac-cloud-computer-relay.ts'

/** Explicit Cloud-to-Mac operation, distinct from the separate VPS display. */
export const MAC_CLOUD_COMPUTER_TOOL = 'mac_cloud_computer'

const IMAGE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    mediaType: { type: 'string', enum: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], required: true },
  },
} as const

function record(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
}

function dimension(input: unknown): input is number {
  return typeof input === 'number' && Number.isInteger(input) && input > 0 && input <= 16_384
}

function frame(input: unknown) {
  if (!record(input) || !dimension(input.width) || !dimension(input.height) || typeof input.jpeg !== 'string'
    || input.jpeg.length === 0 || input.jpeg.length > 1_450_000 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(input.jpeg)) {
    throw new Error('The Mac returned an invalid screen capture.')
  }
  return { width: input.width, height: input.height, data: Buffer.from(input.jpeg, 'base64') }
}

/**
 * Register a chat-owned Mac relay client. The model can neither pick a scope nor start control silently.
 * @param ctx - scoped tool, attachment and model services.
 * @param agent - operator Agent that owns this private scope.
 * @param relay - current authenticated Cloud transport.
 * @param canUse - checks the current preset even when it changes after creation.
 */
export function installMacCloudComputerTool(
  ctx: Context, agent: Agent, relay: Pick<MacCloudComputerRelay, 'request'>, canUse: () => boolean,
): void {
  const scope = randomUUID()
  ctx.effect(() => ctx.tools.guard(exec => exec.name === MAC_CLOUD_COMPUTER_TOOL && (exec.agent !== agent || !canUse())
    ? 'Mac control is unavailable in this chat.'
    : undefined))
  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    if (exec.name !== MAC_CLOUD_COMPUTER_TOOL || !record(exec.arguments) || exec.arguments.action !== 'request_control') return next()
    return { kind: 'ask', reason: 'Allow this chat to request temporary screen, mouse and keyboard control? Confirm the request on your Mac.' }
  })
  ctx.effect(() => ctx.tools.register(defineTool({
    name: MAC_CLOUD_COMPUTER_TOOL,
    description: 'Use the connected Mac from this private Cloud chat. Use status for connection and permissions. '
      + 'Request control only when the user asks to work on the Mac screen. The Mac owner must confirm, and sharing lasts up to ten minutes. '
      + 'Observe before sending input and verify each change with a fresh screenshot. Use mac_files for direct reads of an approved project folder. '
      + 'Release control when your Mac work is complete or the user asks you to stop.',
    parameters: {
      action: {
        type: 'string', required: true,
        enum: ['status', 'request_control', 'release', 'observe', 'move', 'click', 'drag', 'scroll', 'key', 'text'],
        description: 'Check access, request or release control, observe the primary display, or send one input action.',
      },
      purpose: { type: 'string', description: 'Short reason for the owner confirmation when requesting control.' },
      x: { type: 'integer', description: 'Horizontal display coordinate for pointer actions.' },
      y: { type: 'integer', description: 'Vertical display coordinate for pointer actions.' },
      toX: { type: 'integer', description: 'Destination horizontal coordinate for a drag.' },
      toY: { type: 'integer', description: 'Destination vertical coordinate for a drag.' },
      button: { type: 'integer', enum: [1, 2, 3], description: 'Pointer button. 1 is primary.' },
      delta: { type: 'integer', description: 'Scroll steps. Positive goes down and negative goes up.' },
      key: { type: 'string', description: 'Mac key or chord such as Return or cmd+a.' },
      text: { type: 'string', description: 'Literal text to type in the focused app.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { message: { type: 'string', required: true }, image: IMAGE },
      },
      render: (_args, value) => {
        const content: ContentBlock[] = [{ type: 'text', text: value.message }]
        if (value.image !== undefined) {
          content.push({ type: 'image', attachment: { ...value.image, attachmentId: AttachmentId(value.image.attachmentId) } })
        }
        return content
      },
    },
    presentCall: () => ({ card: 'generic', title: 'Mac Computer' }),
    async execute({ action, ...args }, exec) {
      if (action === 'observe') {
        const route = agent.session.requestHeader()?.config
        const provider = route?.provider ?? agent.options.provider
        const model = route?.model ?? agent.options.model
        if (provider === undefined || model === undefined) throw new Error('Select a model that accepts images to see the Mac screen.')
        const info = await ctx.llm.resolveModelInfo(provider, model, exec.signal)
        if (info.inputModalities?.includes('image') !== true) throw new Error('Select a model that accepts images to see the Mac screen.')
      }
      const payload = action === 'request_control'
        ? { kind: action, sessionId: agent.session.id, purpose: args.purpose?.trim().slice(0, 200) }
        : { ...args, kind: action }
      const result = await relay.request(scope, payload, exec.signal)
      exec.signal.throwIfAborted()
      if (!record(result) || !record(result.status) || typeof result.status.granted !== 'boolean'
        || typeof result.status.screenRecording !== 'boolean' || typeof result.status.accessibility !== 'boolean') {
        throw new Error('The Mac returned an invalid control status.')
      }
      const { status } = result
      if (action === 'observe') {
        if (!status.granted) throw new Error('Mac screen sharing ended.')
        const screenshot = frame(result.frame)
        const image = await ctx.attachments.saveImage({ data: screenshot.data, mediaType: 'image/jpeg', name: 'Mac Screen.jpg' })
        return {
          message: `Mac display coordinates are ${String(screenshot.width)}×${String(screenshot.height)}. `
            + `Scale positions from the ${String(image.width)}×${String(image.height)} image when sending input.`,
          image: {
            attachmentId: image.attachmentId, bytes: image.bytes, width: image.width, height: image.height, mediaType: image.mediaType,
          },
        }
      }
      if (action === 'release') return { message: 'This chat has released Mac control.' }
      if (!status.screenRecording || !status.accessibility) {
        return { message: 'Mac connected. Open macOS Privacy & Security and allow Y Harness to record the screen and control the device.' }
      }
      if (!status.granted) return { message: 'Mac connected. This chat has no active control approval.' }
      return { message: action === 'status' || action === 'request_control'
        ? 'Mac control is active. Observe the screen before sending input. Click Mac shared in the Mac menu bar to stop.'
        : 'Input sent to the Mac.' }
    },
  })), 'Mac Computer: private chat tool')
}
