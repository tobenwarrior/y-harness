/** Model-facing app capability guidance assembled from each session’s visible tools. */
export interface CapabilityGuidanceOptions {
  /** True only in a private interactive owner Code scope. */
  readonly ownerInteractive?: boolean
}

/**
 * Build model-facing capability guidance from the tools visible in one scope.
 * The text deliberately distinguishes a reversible UI preview from profile
 * configuration and installed code. The tool list is supplied by the caller
 * so a scoped prompt never promises an inspection, skill, or install route
 * that the current preset cannot use.
 *
 * @param toolNames - model-facing tool names visible to the current agent.
 * @param options - interactive owner scope facts that are not tools.
 * @returns concise guidance for choosing and verifying Y Harness capabilities.
 */
export function capabilityGuidance(
  toolNames: readonly string[],
  options: CapabilityGuidanceOptions = {},
): string {
  const visible = new Set(toolNames)
  const lines = [
    'Y Harness capability guide:',
    'Use the tools and loaded skill instructions visible in this session as the source of truth. Do not claim a capability unless the corresponding tool or skill is visible; inspect or load it before acting. Do not infer access from a deployment name, another Bot, or the app.',
  ]

  if (visible.has('live_edit_ui')) {
    lines.push(
      'For an explicit request to change the open Y Harness UI, call `live_edit_ui` with `action: "inspect"` first, then preview one complete patch. The preview appears in the open window immediately and does not require a restart.',
      'Live Edit is an installed-scope feature for a private main conversation. The person using the window controls `Keep` and `Undo`. Do not claim that a preview was kept until the person selects `Keep`. A preview replaces the previous preview, so include every change that should remain in the complete patch.',
      'Live Edit accepts supported exact UI marker names and plain text with bounded style values; it is not arbitrary source-file, CSS-selector, or business-service execution. Report an unsupported target instead of guessing.',
    )
  } else if (options.ownerInteractive === true) {
    lines.push('Live Edit is not available in this scope; do not suggest rebuilding or refreshing as a way to gain it.')
  }

  if (visible.has('cordis_inspect_list') && visible.has('cordis_inspect_query')) {
    lines.push(
      'Before writing or configuring a plugin, call `cordis_inspect_list`, then use the exact provider and method from its result with `cordis_inspect_query`. Inspection is read-only and cannot invoke business services or modify the runtime.',
    )
  }

  if (visible.has('skill') && visible.has('search_skills')) {
    lines.push('When a request names or clearly matches a skill, use `search_skills` to discover actual skills, then `skill` to load the exact body before acting; do not infer instructions from metadata or invent a Compound skill name.')
  } else if (visible.has('skill')) {
    lines.push('When a request names or clearly matches a skill, load that exact body with `skill` before acting; do not infer instructions from a summary or invent a Compound skill name.')
  } else if (visible.has('search_skills')) {
    lines.push('Use `search_skills` only to discover skill metadata; this scope has no skill-body loader, so do not claim a skill is loaded or follow unloaded instructions.')
  }
  if (visible.has('skill') || visible.has('search_skills')) {
    lines.push(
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

  if (visible.has('apply_patch') || visible.has('edit') || visible.has('write')) {
    lines.push('Workspace updates use the visible file-editing tools against the current workspace. That is different from changing the running Y Harness app or its installed code; verify the edited files before reporting completion.')
  }

  if (visible.has('mac_files')) {
    lines.push('For a Mac folder, call `mac_files` `status` first. The owner-approved read-only folder grant does not permit writes; do not ask for paths outside the approved folder.')
  }
  if (visible.has('mac_computer')) {
    lines.push('Mac Computer sharing is owner-started and owner-controlled. Observe only while it is shared; do not claim control when it is unavailable.')
  }
  if (visible.has('vps_computer')) {
    lines.push('`vps_computer` is a connected desktop, not a Host or Cloud administration route. Use only the desktop this scope exposes and do not infer another session\'s desktop or grants.')
  }
  if (visible.has('request_vps_secret')) {
    lines.push('Vault credentials are owner-added and owner-granted. Ask the owner to use the in-app Vault flow, and never ask for or echo plaintext secrets.')
  }
  if (visible.has('schedule_create') && visible.has('schedule_list')) {
    lines.push('Use `schedule_list` to inspect existing routines and `schedule_create` to add recurring background work; the owner can pause or remove it. Do not promise 24/7 operation beyond the Host process that serves it.')
  } else if (visible.has('schedule_create')) {
    lines.push('Use `schedule_create` to add recurring background work; this scope cannot list existing routines. The owner can pause or remove it, and the work does not outlive the Host process by itself.')
  } else if (visible.has('schedule_list')) {
    lines.push('Use `schedule_list` only to inspect existing background routines; this scope cannot create or change them.')
  }
  if (visible.has('job_list') || visible.has('job_output')) {
    lines.push('Background jobs are bounded to the current Host process; report their actual status instead of assuming they survive a restart.')
  }

  if (options.ownerInteractive === true) {
    lines.push('For an exact staged Cloud update, do not treat deployment as a chat tool or claim it happened. The owner uses the Mac app menu **Workspace → Check for workspace updates…**, reviews the exact release and SHA-256, and chooses **Approve deploy**. Never offer this handoff in a restricted, shared, or Bot chat.')
  }

  return lines.join('\n')
}
