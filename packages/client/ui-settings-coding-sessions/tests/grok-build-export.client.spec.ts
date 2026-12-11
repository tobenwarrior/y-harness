import { describe, expect, it } from 'vitest'
import { GrokBuildExportError, parseGrokBuildExport } from '../src/client/grok-build-export.ts'

describe('Grok Build Markdown export', () => {
  it('parses the official User, Assistant, and Tools sections', () => {
    const conversation = parseGrokBuildExport([
      '## User', '', 'Inspect this task.', '', '## Assistant', '', 'I found the issue.', '', '## Tools', '', '- Read: src/index.ts', '', '## Assistant', '', 'The fix is ready.',
    ].join('\n'))
    expect(conversation).toEqual({
      key: 'grok-build:export', title: '', events: [
        { role: 'user', text: 'Inspect this task.' },
        { role: 'assistant', text: 'I found the issue.' },
        { role: 'assistant', text: 'The fix is ready.' },
      ],
    })
  })

  it('keeps role-looking headings inside fenced Markdown', () => {
    const conversation = parseGrokBuildExport([
      '# Fix parser', '', '## User', 'Use this example:', '', '```markdown', '## Assistant', 'This is source text.', '## Tools', '- not a tool section', '```', '', '## Assistant', 'Done.',
    ].join('\n'))
    expect(conversation.events).toEqual([
      { role: 'user', text: 'Use this example:\n\n```markdown\n## Assistant\nThis is source text.\n## Tools\n- not a tool section\n```' },
      { role: 'assistant', text: 'Done.' },
    ])
    expect(conversation.title).toBe('Fix parser')
    expect(conversation.key).toBe('grok-build:Fix parser')
  })

  it('preserves nested Markdown headings and ignores tool and system sections', () => {
    const conversation = parseGrokBuildExport([
      '## User', '## Inner task', '- Keep this Markdown.', '', '## System', 'hidden metadata', '', '## Tools', '- Execute: echo hidden', '', '## Assistant', 'Final answer.',
    ].join('\n'))
    expect(conversation.events).toEqual([
      { role: 'user', text: '## Inner task\n- Keep this Markdown.' },
      { role: 'assistant', text: 'Final answer.' },
    ])
  })

  it('rejects oversized files and transcripts without text turns', () => {
    expect(() => parseGrokBuildExport('x'.repeat(32 * 1024 * 1024 + 1))).toThrow(new GrokBuildExportError('tooLarge'))
    expect(() => parseGrokBuildExport('## Tools\n\n- Read: src/index.ts')).toThrow(new GrokBuildExportError('noMessages'))
  })
})
