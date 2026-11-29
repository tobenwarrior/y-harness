import { describe, expect, it } from 'vitest'
import { Context } from '@yharness/cordis'
import SystemPrompt, { renderPrompt } from '@yharness/system-prompt'
import ToolRuntime from '@yharness/tools'
import * as liveEdit from '../src/live-edit.ts'

describe('live-edit capability guidance', () => {
  it('registers the guide in the model-visible system prompt', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    liveEdit.apply(ctx)

    const prompt = renderPrompt(await ctx.systemPrompt.assemble())
    expect(prompt).toContain('Y Harness capability guide:')
    expect(prompt).toContain('live_edit_ui')
    expect(prompt).toContain('Keep')
    expect(prompt).toContain('Undo')

    await ctx.fiber.dispose()
  })

  it('teaches the model the reversible edit lifecycle and the restart boundary', () => {
    const guidance = liveEdit.capabilityGuidance([
      'live_edit_ui',
      'cordis_inspect_list',
      'cordis_inspect_query',
      'skill',
      'search_skills',
    ])

    expect(guidance).toContain('live_edit_ui')
    expect(guidance).toContain('inspect')
    expect(guidance).toContain('Keep')
    expect(guidance).toContain('Undo')
    expect(guidance).toContain('does not require a restart')
    expect(guidance).toContain('configuration or overlay update')
    expect(guidance).toContain('installed plugin code')
    expect(guidance).toContain('cordis_inspect_list')
    expect(guidance).toContain('cordis_inspect_query')
    expect(guidance).toContain('search_skills')
    expect(guidance).toContain('Compound Skills')
    expect(guidance).toContain('404')
    expect(guidance).toContain('read-only')
    expect(guidance).toContain('overlay skills')
  })

  it('does not describe tools that are not visible in the current scope', () => {
    const guidance = liveEdit.capabilityGuidance(['live_edit_ui'])

    expect(guidance).toContain('live_edit_ui')
    expect(guidance).not.toContain('cordis_inspect_list')
    expect(guidance).not.toContain('cordis_inspect_query')
    expect(guidance).not.toContain('search_skills')
    expect(guidance).toContain('Do not claim a capability unless the corresponding tool or skill is visible')
  })
})
