/** Propose reversible changes to the active Y Harness interface. */
import type { Context } from '@yharness/cordis'
import type {} from '@yharness/cordis-host-runner'
import { defineTool } from '@yharness/tools'

/** Stable preset entry name. */
export const name = 'tool-live-edit-ui'
/** Services required to propose a change. */
export const inject = ['tools', 'systemPrompt', 'dynamicCordisRunner']

/**
 * Build model-facing capability guidance from the tools visible in one scope.
 *
 * The text deliberately distinguishes a reversible UI preview from profile
 * configuration and installed code. The tool list is supplied by the caller
 * so a scoped prompt never promises an inspection, skill, or install route
 * that the current preset cannot use.
 *
 * @param toolNames - model-facing tool names visible to the current agent.
 * @returns concise guidance for choosing and verifying Y Harness capabilities.
 */
export function capabilityGuidance(toolNames: readonly string[]): string {
  const visible = new Set(toolNames)
  const lines = [
    'Y Harness capability guide:',
    'Use the tools and loaded skill instructions visible in this session as the source of truth. Do not claim a capability unless the corresponding tool or skill is visible; inspect or load it before acting.',
  ]

  if (visible.has('live_edit_ui')) {
    lines.push(
      'For an explicit request to change the open Y Harness UI, call `live_edit_ui` with `action: "inspect"` first, then preview one complete patch. The preview appears in the open window immediately and does not require a restart.',
      'Live Edit changes are available from a private main conversation. The person using the window controls `Keep` and `Undo`. Do not claim that a preview was kept until the person selects `Keep`. A preview replaces the previous preview, so include every change that should remain in the complete patch.',
      'Live Edit accepts supported exact UI marker names and plain text with bounded style values; it is not arbitrary source-file, CSS-selector, or business-service execution. Report an unsupported target instead of guessing.',
    )
  }

  if (visible.has('cordis_inspect_list') && visible.has('cordis_inspect_query')) {
    lines.push(
      'Before writing or configuring a plugin, call `cordis_inspect_list`, then use the exact provider and method from its result with `cordis_inspect_query`. Inspection is read-only and cannot invoke business services or modify the runtime.',
    )
  }

  if (visible.has('skill')) {
    lines.push(
      'When a request names or clearly matches a skill, load it with `skill` before taking task actions. If `search_skills` is visible and the shortlist omits a likely match, search its metadata first; do not infer instructions from a summary.',
      'For Compound Skills updates, a 404 or forbidden upstream response is an access or endpoint-status problem, not a reason to restart Y Harness. Check the exact upstream URL/ref and the authorized read-only repository credential when one is configured; do not guess or expose credentials. After a verified overlay update, the refreshed overlay skills are available to the next catalog or skill load without restarting the app. If access or the exact source is unknown, report that status instead of claiming the update succeeded.',
    )
  }

  if (visible.has('plugin_manager')) {
    lines.push(
      'Use `plugin_manager` for persistent plugin or profile changes and verify its result. A configuration or overlay update may apply through the running profile when the runtime reports success; installed plugin code or rebuilt plugin code still needs the normal plugin reload or restart boundary unless the active runtime explicitly reports it live. A failed update-status check is a diagnostic state, not proof that restarting will fix it.',
    )
  } else {
    lines.push(
      'Treat a configuration or overlay update differently from installed plugin code or rebuilt plugin code: it can be live only when the active runtime reports success, while new plugin code normally needs the plugin reload or restart boundary. Never promise completion from a status message alone; verify the result with the capabilities available in this scope.',
    )
  }

  return lines.join('\n')
}

// A provider can encode a nested JSON argument as text. The Host still
// validates the resulting object and every operation before publishing it.
function decodePreviewPatch(value: unknown): unknown {
  if (typeof value !== 'string') return value
  if (value.length > 128 * 1024) throw new TypeError('Live Edit patch text is too large')
  try {
    return JSON.parse(value)
  } catch (_invalidJSON) {
    throw new TypeError('Live Edit patch text must contain a JSON object')
  }
}

/**
 * Register the Live Edit proposal tool in an interactive agent preset.
 * @param ctx - preset context carrying the tools and UI preview service.
 */
export function apply(ctx: Context): void {
  ctx.systemPrompt.section({
    name: 'tool:live-edit-ui:capability-guide',
    order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK') + 10,
    text: ({ scope }) => capabilityGuidance(ctx.tools.schemas(scope).map(tool => tool.name)),
  })

  ctx.tools.register(defineTool({
    name: 'live_edit_ui',
    description: 'Preview reversible changes to the open Y Harness interface without restarting. Use only when the user explicitly asks to change the app UI. Inspect before previewing to see the current patch and supported targets. A preview replaces the previous patch, so include earlier edits the user wants to keep. The window offers Keep and Undo, which only the user can select.',
    parameters: {
      action: { type: 'string', required: true, enum: ['inspect', 'preview'], description: 'Inspect the current patch or preview a complete new one.' },
      patch: { type: 'json', description: 'For preview, provide {title, operations}. Operations: {kind:"hide",target}; {kind:"add",target,id,position:"before"|"after"|"start"|"end",title,text?}; {kind:"style",target,color?,background?,radius?,padding?,order?}. Colors are six-digit hex strings. Radius and padding are pixels. Targets are exact UI marker names, not CSS selectors. Added content is plain text.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('Live Edit requires a conversation')
      if (agent.id.startsWith('shared-session-') || agent.id.startsWith('bot-session-')
        || (agent.session.header.delegationDepth ?? 0) > 0) {
        throw new Error('Live Edit is available from a private main conversation')
      }
      const runner = ctx.dynamicCordisRunner
      exec.signal.throwIfAborted()
      if (args.action === 'inspect') {
        return JSON.stringify({
          state: runner.liveEditState(),
          targets: [
            'sidebar-brand', 'sidebar-modes', 'new-session', 'sidebar-workspaces',
            'sidebar-panel-plugins', 'sidebar-panel-skills', 'sidebar-panel-schedules',
            'conversation-breadcrumbs', 'assistant-prose', 'user-bubble', 'provider-model-label',
          ],
          hint: 'Target availability follows the visible view. Keep and Undo are in the window.',
        })
      }
      const preview = await runner.stageLiveEdit(decodePreviewPatch(args.patch))
      return JSON.stringify({ revision: preview.revision, message: 'Preview sent to the open window. Ask the user to review it with Keep or Undo.' })
    },
    presentCall: args => ({ card: 'generic', title: 'Live Edit', kind: args.action === 'inspect' ? 'read' : 'other', rawInput: args }),
  }))
}
