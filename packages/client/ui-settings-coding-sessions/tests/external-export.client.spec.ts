import { describe, expect, it } from 'vitest'
import { ChatGptExportError, formatExternalContext, parseChatGptExport, parseCursorExport } from '../src/client/external-export.ts'

describe('browser ChatGPT export picker', () => {
  it('returns one local picker entry per readable conversation', () => {
    const contents = JSON.stringify([
      { conversation_id: 'one', title: 'First', mapping: {
        root: { parent: null, children: ['message'], message: null },
        message: { parent: 'root', children: [], message: { author: { role: 'user' }, content: { parts: ['First message'] } } },
      } },
      { conversation_id: 'two', title: 'Second', mapping: {
        root: { parent: null, children: ['message'], message: null },
        message: { parent: 'root', children: [], message: { author: { role: 'assistant' }, content: { parts: ['Second message'] } } },
      } },
    ])
    const entries = parseChatGptExport(contents)
    expect(entries.map(entry => entry.title)).toEqual(['First', 'Second'])
    expect(entries[0]!.events).toEqual([{ role: 'user', text: 'First message' }])
  })

  it('follows the selected ChatGPT branch instead of replaying regenerated siblings', () => {
    const contents = JSON.stringify({ conversation_id: 'branch', title: 'Branch', current_node: 'answer-b', mapping: {
      root: { parent: null, children: ['user'], message: null },
      user: { parent: 'root', children: ['answer-a', 'answer-b'], message: { author: { role: 'user' }, content: { parts: ['Question'] } } },
      'answer-a': { parent: 'user', children: [], message: { author: { role: 'assistant' }, content: { parts: ['Old answer'] } } },
      'answer-b': { parent: 'user', children: [], message: { author: { role: 'assistant' }, content: { parts: ['Current answer'] } } },
    } })
    expect(parseChatGptExport(contents)[0]!.events).toEqual([
      { role: 'user', text: 'Question' }, { role: 'assistant', text: 'Current answer' },
    ])
  })

  it('rejects invalid or unrelated JSON before any Host request', () => {
    expect(() => parseChatGptExport('{')).toThrow(new ChatGptExportError('invalidJson'))
    expect(() => parseChatGptExport(JSON.stringify([{ title: 'No mapping' }]))).toThrow(new ChatGptExportError('noConversations'))
    expect(() => parseChatGptExport(JSON.stringify([{ title: 'Empty mapping', mapping: {} }]))).toThrow(new ChatGptExportError('noConversations'))
    expect(() => parseChatGptExport(JSON.stringify([{ title: 'No messages', mapping: { root: { parent: null, children: [], message: null } } }]))).toThrow(new ChatGptExportError('noConversations'))
  })

  it('parses Cursor exported bold blocks and retains inner task Markdown', () => {
    const conversation = parseCursorExport([
      '# Fix parser', '', '**User**', 'Inspect this task.', '', '## Inner task', '', '- Keep this Markdown.', '- `inline code` stays intact.', '', '---', 'The rule stays inside the task.', '', '---', '', '**Cursor**', 'I found the issue.', '', '---', '',
    ].join('\n'))
    expect(conversation.events).toEqual([
      { role: 'user', text: 'Inspect this task.\n\n## Inner task\n\n- Keep this Markdown.\n- `inline code` stays intact.\n\n---\nThe rule stays inside the task.' }, { role: 'assistant', text: 'I found the issue.' },
    ])
  })

  it('parses legacy Cursor headings and formats attributed context for copy', () => {
    const conversation = parseCursorExport('# Fix parser\n\n## User\nInspect this\n\n## Assistant\nI found the issue.')
    expect(conversation.events).toEqual([
      { role: 'user', text: 'Inspect this' }, { role: 'assistant', text: 'I found the issue.' },
    ])
    expect(formatExternalContext(conversation, {
      heading: '[Quoted Cursor context]', title: 'Title', untitled: 'Untitled conversation',
      roles: { user: 'User', assistant: 'Assistant', system: 'System', tool: 'Tool' },
    })).toContain('[Quoted Cursor context]')
  })
})
