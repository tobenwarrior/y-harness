import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBotSelectionStore } from '../src/client/selection-store.ts'

afterEach(() => { vi.unstubAllGlobals() })

describe('createBotSelectionStore', () => {
  it('persists and clears the selection in same-tab storage', () => {
    const backing = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => { backing.set(key, value) },
      removeItem: (key: string) => { backing.delete(key) },
    })
    const store = createBotSelectionStore()
    expect(store.read()).toBeNull()
    store.write('bot-a')
    expect(store.read()).toBe('bot-a')
    store.write(null)
    expect(store.read()).toBeNull()
  })

  it('disables persistence when storage is unavailable or fails', () => {
    vi.stubGlobal('sessionStorage', undefined)
    const unavailable = createBotSelectionStore()
    expect(unavailable.read()).toBeNull()
    expect(() => { unavailable.write('bot-a') }).not.toThrow()
    vi.stubGlobal('sessionStorage', {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('denied') },
      removeItem: () => { throw new Error('denied') },
    })
    const failing = createBotSelectionStore()
    expect(failing.read()).toBeNull()
    expect(() => { failing.write('bot-a') }).not.toThrow()
    expect(() => { failing.write(null) }).not.toThrow()
  })
})
