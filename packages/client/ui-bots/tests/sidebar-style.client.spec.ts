/** Sidebar-owned bot styling contracts for the compact roster. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const workspaceCss = readFileSync(fileURLToPath(new URL('../src/client/BotWorkspace.module.css', import.meta.url)), 'utf8')
const avatarCss = readFileSync(fileURLToPath(new URL('../src/client/BotAvatar.module.css', import.meta.url)), 'utf8')

/**
 * Read declarations from one exact CSS selector.
 * @param source - stylesheet source text.
 * @param selector - selector to inspect.
 * @returns normalized declarations for the selector, or undefined when absent.
 */
function declarations(source: string, selector: string): Map<string, string> | undefined {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, ' ')
  for (const [, selectorList = '', body = ''] of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectorList.split(',').map(value => value.trim()).includes(selector)) continue
    const found = new Map<string, string>()
    for (const part of body.split(';')) {
      const colon = part.indexOf(':')
      if (colon === -1) continue
      found.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim().replace(/\s+/g, ' '))
    }
    return found
  }
  return undefined
}

describe('BotWorkspace sidebar styling', () => {
  it('uses the sidebar surface and compact roster metrics consistently', () => {
    expect(declarations(workspaceCss, '.roster')?.get('background'))
      .toBe('var(--yh-sidebar-surface, var(--yh-specific-sidebar-fill, var(--yh-workspace-navigation)))')
    expect(declarations(workspaceCss, '.rosterTitle')?.get('font')).toBe('var(--yh-chrome-label)')
    expect(declarations(workspaceCss, '.botRow')?.get('min-height')).toBe('50px')
    expect(declarations(workspaceCss, '.botRowMain')?.get('--yh-bot-avatar-size')).toBe('32px')
    expect(declarations(workspaceCss, '.botRowMain')?.get('gap')).toBe('8px')
    expect(declarations(workspaceCss, '.groupRow')?.get('--yh-bot-avatar-size')).toBe('28px')
    expect(declarations(workspaceCss, '.groupRow')?.get('min-height')).toBe('52px')
  })

  it('keeps the avatar status ring inside the same sidebar surface', () => {
    expect(declarations(avatarCss, '.avatar::after')?.get('border'))
      .toBe('2px solid var(--yh-avatar-status-ring)')
    expect(declarations(avatarCss, '.small')?.get('width'))
      .toBe('var(--yh-bot-avatar-size, 32px)')
    expect(declarations(avatarCss, '.small')?.get('height'))
      .toBe('var(--yh-bot-avatar-size, 32px)')
  })
})
