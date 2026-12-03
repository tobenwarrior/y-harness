import { describe, expect, it } from 'vitest'
import { cloudBotStartupPhases } from '../src/cloud-bot-startup-phases.ts'

describe('Cloud Bot startup phases', () => {
  it('keeps the latest valid measurement for each known phase', () => {
    expect(cloudBotStartupPhases([
      { type: 'info', args: ['bots: cloud startup phase initialized 14ms'] },
      { type: 'info', args: ['bots: cloud startup phase agent-setup 0ms'] },
      { type: 'info', args: ['bots: cloud startup phase initialized 22ms'] },
    ])).toEqual([
      'bots: cloud startup phase initialized 22ms',
      'bots: cloud startup phase agent-setup 0ms',
    ])
  })

  it('omits arbitrary logger arguments and unknown phase names', () => {
    expect(cloudBotStartupPhases([
      { type: 'info', args: ['bots: cloud startup phase initialized 9ms', 'secret'] },
      { type: 'warn', args: ['bots: cloud startup phase initialized 9ms'] },
      { type: 'info', args: ['bots: cloud startup phase unknown 9ms'] },
      { type: 'info', args: ['bots: cloud startup phase initialized 9ms\nsecret'] },
      { type: 'info', args: [{ text: 'secret' }] },
    ])).toEqual([])
  })
})
