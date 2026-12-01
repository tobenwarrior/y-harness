/** Built preloads must execute with only Electron's sandbox-supported require. */
import { existsSync, readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { CLOUD_BOT_STORAGE_KEY, CLOUD_PANEL_STORAGE_KEY } from '../src/cloud-navigation.ts'

const preload = (name: string): string => fileURLToPath(new URL(`../lib/${name}.cjs`, import.meta.url))

/**
 * Browser globals a sandboxed Electron preload sees. A preload runs while the
 * document is still loading, so the theme preload defers its first read to
 * `DOMContentLoaded` and observes later `html[data-ds-theme-source]` changes.
 * @returns context globals plus the root attribute transitions the Web UI performs.
 */
function browserEnvironment() {
  const attributes = new Map<string, string>()
  const listeners = new Map<string, Array<() => void>>()
  const observers: Array<() => void> = []
  const document = {
    readyState: 'loading',
    documentElement: {
      dataset: {} as Record<string, string>,
      getAttribute: (name: string): string | null => attributes.get(name) ?? null,
      setAttribute: (name: string, value: string): void => { attributes.set(name, value) },
    },
  }
  const window = {
    addEventListener: (type: string, listener: () => void): void => {
      listeners.set(type, [...listeners.get(type) ?? [], listener])
    },
  }
  class SandboxMutationObserver {
    constructor(callback: () => void) { observers.push(callback) }
    observe(): void {}
  }
  return {
    globals: { document, window, MutationObserver: SandboxMutationObserver },
    /** Writes the theme root attribute and settles the document, as the theme bootstrap does before DOMContentLoaded. */
    loadTheme(value: string): void {
      attributes.set('data-ds-theme-source', value)
      for (const listener of listeners.get('DOMContentLoaded') ?? []) listener()
    },
    /** Applies a later theme preference change through the observer the preload registered. */
    changeTheme(value: string): void {
      attributes.set('data-ds-theme-source', value)
      for (const observer of observers) observer()
    },
  }
}

describe.skipIf(!existsSync(preload('preload-app')))('built sandboxed Desktop preloads', () => {
  it('seeds missing Cloud navigation before the page starts', () => {
    const browser = browserEnvironment()
    const values = new Map<string, string>()
    const sessionStorage = {
      getItem: (key: string): string | null => values.get(key) ?? null,
      setItem: (key: string, value: string): void => { values.set(key, value) },
    }
    const sendSync = vi.fn(() => ({ panel: 'bots', bot: 'bot-chief-of-staff' }))
    runInNewContext(readFileSync(preload('preload-cloud-workspace'), 'utf8'), {
      ...browser.globals,
      require: (id: string) => {
        if (id !== 'electron') throw new Error(`sandbox cannot load ${id}`)
        return { ipcRenderer: { on: vi.fn(), sendSync } }
      },
      process: { platform: 'darwin', isMainFrame: true },
      sessionStorage,
      exports: {},
    })
    expect(sendSync).toHaveBeenCalledTimes(1)
    expect(values).toEqual(new Map([
      [CLOUD_PANEL_STORAGE_KEY, 'bots'],
      [CLOUD_BOT_STORAGE_KEY, 'bot-chief-of-staff'],
    ]))
  })

  it.each([
    ['does not seed when the main process has no state', undefined, true],
    ['does not seed a subframe', { panel: 'bots', bot: 'bot-chief-of-staff' }, false],
  ])('%s', (_name, response, isMainFrame) => {
    const browser = browserEnvironment()
    const values = new Map<string, string>([
      [CLOUD_PANEL_STORAGE_KEY, 'existing-panel'],
      [CLOUD_BOT_STORAGE_KEY, 'existing-bot'],
    ])
    const sendSync = vi.fn(() => response)
    runInNewContext(readFileSync(preload('preload-cloud-workspace'), 'utf8'), {
      ...browser.globals,
      require: (id: string) => {
        if (id !== 'electron') throw new Error(`sandbox cannot load ${id}`)
        return { ipcRenderer: { on: vi.fn(), sendSync } }
      },
      process: { platform: 'darwin', isMainFrame },
      sessionStorage: {
        getItem: (key: string): string | null => values.get(key) ?? null,
        setItem: (key: string, value: string): void => { values.set(key, value) },
      },
      exports: {},
    })
    expect(values).toEqual(new Map([
      [CLOUD_PANEL_STORAGE_KEY, 'existing-panel'],
      [CLOUD_BOT_STORAGE_KEY, 'existing-bot'],
    ]))
    expect(sendSync).toHaveBeenCalledTimes(isMainFrame ? 1 : 0)
  })

  it('keeps committed Cloud navigation when the pre-script receives newer state', () => {
    const browser = browserEnvironment()
    const values = new Map<string, string>([
      [CLOUD_PANEL_STORAGE_KEY, 'committed-panel'],
    ])
    const sendSync = vi.fn(() => ({ panel: 'stale-panel', bot: 'bot-fresh' }))
    runInNewContext(readFileSync(preload('preload-cloud-workspace'), 'utf8'), {
      ...browser.globals,
      require: (id: string) => {
        if (id !== 'electron') throw new Error(`sandbox cannot load ${id}`)
        return { ipcRenderer: { on: vi.fn(), sendSync } }
      },
      process: { platform: 'darwin', isMainFrame: true },
      sessionStorage: {
        getItem: (key: string): string | null => values.get(key) ?? null,
        setItem: (key: string, value: string): void => { values.set(key, value) },
      },
      exports: {},
    })
    expect(values).toEqual(new Map([
      [CLOUD_PANEL_STORAGE_KEY, 'committed-panel'],
      [CLOUD_BOT_STORAGE_KEY, 'bot-fresh'],
    ]))
  })

  it('shares the macOS caption layout with Cloud without exposing a desktop bridge', () => {
    const browser = browserEnvironment()
    const ipcRenderer = new EventEmitter()
    const sheet = { textContent: '' }
    const head = { append: vi.fn() }
    runInNewContext(readFileSync(preload('preload-cloud-workspace'), 'utf8'), {
      ...browser.globals,
      document: { ...browser.globals.document, head, createElement: () => sheet },
      require: (id: string) => {
        if (id !== 'electron') throw new Error(`sandbox cannot load ${id}`)
        return { ipcRenderer }
      },
      process: { platform: 'darwin' },
      exports: {},
    })
    const { dataset } = browser.globals.document.documentElement
    browser.loadTheme('dark')
    expect(head.append).toHaveBeenCalledWith(sheet)
    expect(sheet.textContent).toContain('-webkit-app-region: drag')
    expect(dataset).toEqual({})
    ipcRenderer.emit('dsh-desktop:window-fullscreen', {}, true)
    expect(dataset.fullscreen).toBe('true')
    ipcRenderer.emit('dsh-desktop:window-fullscreen', {}, false)
    expect(dataset).toEqual({})
  })

  it.each(['preload-app', 'preload-welcome'])('%s loads without filesystem module access', async (name) => {
    const exposed = new Map<string, Record<string, unknown>>()
    const invoke = vi.fn<(...args: unknown[]) => Promise<unknown>>(() => Promise.resolve({ languages: ['en-US'], preference: 'zh' }))
    const send = vi.fn()
    const browser = browserEnvironment()
    const electron = {
      contextBridge: { exposeInMainWorld: (key: string, value: Record<string, unknown>) => { exposed.set(key, value) } },
      ipcRenderer: { invoke, send, on: vi.fn(), off: vi.fn() },
    }
    runInNewContext(readFileSync(preload(name), 'utf8'), {
      ...browser.globals,
      require: (id: string) => {
        if (id !== 'electron') throw new Error(`sandbox cannot load ${id}`)
        return electron
      },
      process: { argv: ['electron', '--dsh-welcome-locale=en'], isMainFrame: true },
      location: new URL('dsh-app://app/'),
      exports: {},
    })
    if (name === 'preload-app') {
      const product = exposed.get('dshDesktop') as { deviceInfo(): Promise<string> }
      invoke.mockResolvedValueOnce('platform=darwin; memory_gib=32.0')
      await expect(product.deviceInfo()).resolves.toBe('platform=darwin; memory_gib=32.0')
      expect(invoke).toHaveBeenCalledWith('dsh-desktop:device-info')
      browser.loadTheme('dark')
      expect(send).toHaveBeenCalledWith('dsh-desktop:native-theme-set', 'dark')
      browser.changeTheme('light')
      expect(send).toHaveBeenCalledWith('dsh-desktop:native-theme-set', 'light')
      const bridge = exposed.get('__DSH_LOCALE__') as { read(): unknown; onChange(locale: string): void }
      bridge.read()
      expect(invoke).toHaveBeenCalledWith('dsh-desktop:locale-bootstrap')
      bridge.onChange('zh')
      expect(send).toHaveBeenCalledWith('dsh-desktop:locale-changed', 'zh')
    } else {
      expect(exposed.has('dshWelcome')).toBe(true)
      const bridge = exposed.get('dshWelcome') as { takeNotice(): Promise<unknown> }
      void bridge.takeNotice()
      expect(invoke).toHaveBeenCalledWith('dsh-welcome:take-notice')
    }
  })
})
