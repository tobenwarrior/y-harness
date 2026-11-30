import { describe, expect, it } from 'vitest'
import { Context } from '@yharness/cordis'
import { installCapabilityGuide } from '../src/capability-guide.ts'
import SystemPrompt, { renderPrompt } from '@yharness/system-prompt'
import ToolRuntime, { defineTool } from '@yharness/tools'

function tool(name: string) {
  return defineTool({
    name,
    description: `${name} fixture`,
    parameters: {},
    output: { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] },
    execute: () => Promise.resolve('ok'),
  })
}

async function harness(id: string, preset?: string) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  installCapabilityGuide(ctx)
  const agent = {
    id,
    session: { header: { ...(preset === undefined ? {} : { agentPreset: preset }), delegationDepth: 0 } },
  } as never
  const mount = async (names: readonly string[]): Promise<Array<() => void>> =>
    names.map(name => ctx.tools.register(tool(name)))
  return { ctx, agent, mount }
}

describe('capability guide prompt', () => {
  it('renders the owner handoff and only the capabilities mounted in a regular Code scope', async () => {
    const { ctx, agent, mount } = await harness('session-code-guide')
    const registrations = await mount([
      'live_edit_ui', 'mac_files', 'schedule_create', 'apply_patch', 'skill', 'search_skills',
    ])
    const prompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent }))

    expect(prompt).toContain('Y Harness capability guide:')
    expect(prompt).toContain('live_edit_ui')
    expect(prompt).toContain('Keep')
    expect(prompt).toContain('Undo')
    expect(prompt).toContain('mac_files')
    expect(prompt).toContain('read-only folder grant')
    expect(prompt).toContain('schedule_create')
    expect(prompt).toContain('Workspace → Check for workspace updates…')
    expect(prompt).toContain('Approve deploy')
    expect(prompt).toContain('Compound Skills')
    expect(prompt).not.toContain('vps_computer')
    expect(prompt).not.toContain('request_vps_secret')
    expect(prompt).not.toContain('paper_worker_status')

    for (const dispose of registrations) dispose()
    const removed = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent }))
    expect(removed).not.toContain('live_edit_ui')
    expect(removed).not.toContain('mac_files')
    expect(removed).not.toContain('schedule_create')
    expect(removed).toContain('Workspace → Check for workspace updates…')
    await ctx.fiber.dispose()
  })

  it('does not leak owner handoffs or unrelated tools into a restricted Bot prompt', async () => {
    const { ctx, agent, mount } = await harness('bot-session-paper-guide', 'paper-desk')
    await mount(['paper_worker_status'])
    const prompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent }))

    expect(prompt).toContain('Y Harness capability guide:')
    expect(prompt).not.toContain('live_edit_ui')
    expect(prompt).not.toContain('mac_files')
    expect(prompt).not.toContain('schedule_create')
    expect(prompt).not.toContain('Workspace → Check for workspace updates…')
    expect(prompt).not.toContain('vps_computer')
    expect(prompt).not.toContain('paper_worker_status')
    await ctx.fiber.dispose()
  })

  it('explains VPS and Vault only when their exact tools are visible', async () => {
    const { ctx, agent, mount } = await harness('session-owner-vps-guide')
    const [vps, vault] = await mount(['vps_computer', 'request_vps_secret']) as [() => void, () => void]
    const prompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent }))
    expect(prompt).toContain('vps_computer')
    expect(prompt).toContain('connected desktop')
    expect(prompt).toContain('Vault')
    expect(prompt).toContain('never ask for or echo plaintext secrets')
    vps()
    vault()
    const removed = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent }))
    expect(removed).not.toContain('vps_computer')
    expect(removed).not.toContain('request_vps_secret')
    await ctx.fiber.dispose()
  })
})

it('distinguishes partial skill and schedule tool bundles', async () => {
  const { ctx, agent, mount } = await harness('session-partial-guide')
  let disposers = await mount(['search_skills'])
  let prompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent }))
  expect(prompt).toContain('only to discover skill metadata')
  expect(prompt).not.toContain('load the exact body')
  for (const dispose of disposers) dispose()

  disposers = await mount(['skill'])
  prompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent }))
  expect(prompt).toContain('load that exact body')
  expect(prompt).not.toContain('search_skills')
  for (const dispose of disposers) dispose()

  disposers = await mount(['schedule_list'])
  prompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent }))
  expect(prompt).toContain('only to inspect existing background routines')
  expect(prompt).not.toContain('schedule_create')
  for (const dispose of disposers) dispose()

  disposers = await mount(['schedule_create'])
  prompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent }))
  expect(prompt).toContain('this scope cannot list existing routines')
  expect(prompt).not.toContain('schedule_list')
  for (const dispose of disposers) dispose()
  await ctx.fiber.dispose()
})

describe('capability guide scope regressions', () => {
  it('does not advertise Live Edit when the installed scope lacks it', async () => {
    const { ctx, agent, mount } = await harness('session-no-live-edit')
    await mount(['apply_patch'])
    const prompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent }))
    expect(prompt).toContain('Live Edit is not available in this scope')
    expect(prompt).toContain('do not suggest rebuilding or refreshing')
    expect(prompt).not.toContain('Keep')
    await ctx.fiber.dispose()
  })

  it('leaves a complete prescribed persona as the sole prompt section', async () => {
    const { ctx, agent } = await harness('session-complete-persona')
    ctx.systemPrompt.section({ name: 'fixture:complete-persona', order: 0, complete: true, text: 'Prescribed persona only.' })
    const prompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent }))
    expect(prompt).toBe('Prescribed persona only.')
    expect(prompt).not.toContain('Y Harness capability guide:')
    await ctx.fiber.dispose()
  })
})
