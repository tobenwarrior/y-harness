/** Built preloads must execute with only Electron's sandbox-supported require. */
import { existsSync, readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import {
  CLOUD_BOT_STORAGE_KEY,
  CLOUD_CODE_SELECTION_KEY,
  type CloudNavigationState,
  CLOUD_NAVIGATION_ARGUMENT,
  CLOUD_NAVIGATION_RESTORED_KEY,
  CLOUD_PANEL_STORAGE_KEY,
} from '../src/cloud-navigation.ts'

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
  const cloudOrigin = 'https://cloud.example.test'
  const navigationArgument = (origin: string, navigation: CloudNavigationState): string =>
    CLOUD_NAVIGATION_ARGUMENT + encodeURIComponent(JSON.stringify({ origin, navigation }))

  const runCloudPreload = (values: Map<string, string>, options: {
    origin?: string
    pathname?: string
    isMainFrame?: boolean
    navigation?: CloudNavigationState
    coding?: Map<string, string>
  } = {}): void => {
    const browser = browserEnvironment()
    const origin = options.origin ?? cloudOrigin
    const pathname = options.pathname ?? '/'
    runInNewContext(readFileSync(preload('preload-cloud-workspace'), 'utf8'), {
      ...browser.globals,
      require: (id: string) => {
        if (id !== 'electron') throw new Error(`sandbox cannot load ${id}`)
        return { ipcRenderer: { on: vi.fn() } }
      },
      process: {
        platform: 'darwin',
        isMainFrame: options.isMainFrame ?? true,
        argv: options.navigation === undefined ? [] : ['electron', navigationArgument(cloudOrigin, options.navigation)],
      },
      location: new URL(origin + pathname),
      sessionStorage: {
        getItem: (key: string): string | null => values.get(key) ?? null,
        setItem: (key: string, value: string): void => { values.set(key, value) },
      },
      localStorage: {
        getItem: (key: string): string | null => options.coding?.get(key) ?? null,
        setItem: (key: string, value: string): void => { options.coding?.set(key, value) },
      },
      exports: {},
    })
  }

  it('seeds missing Cloud navigation before the page starts', () => {
    const values = new Map<string, string>()
    runCloudPreload(values, { navigation: { panel: 'bots', bot: 'bot-chief-of-staff' } })
    expect(values).toEqual(new Map([
      [CLOUD_PANEL_STORAGE_KEY, 'bots'],
      [CLOUD_BOT_STORAGE_KEY, 'bot-chief-of-staff'],
      [CLOUD_NAVIGATION_RESTORED_KEY, '1'],
    ]))
  })

  it('restores the selected coding subagent before the Workspace reads the new origin', () => {
    const coding = new Map<string, string>()
    const session = {
      sessionId: 'session-child',
      subagentAddress: { parentSessionId: 'session-parent', childSessionId: 'session-child', mode: 'continuable' as const },
    }
    const navigation = { panel: null, bot: null, session }
    const values = new Map<string, string>()
    runCloudPreload(values, { navigation, coding })
    expect(coding.get(CLOUD_CODE_SELECTION_KEY)).toBe(JSON.stringify(session))

    const latest = JSON.stringify({ sessionId: 'session-latest' })
    coding.set(CLOUD_CODE_SELECTION_KEY, latest)
    runCloudPreload(values, { navigation, coding })
    expect(coding.get(CLOUD_CODE_SELECTION_KEY)).toBe(latest)
  })

  it.each([
    ['does not seed another origin', { origin: 'https://other.example.test', isMainFrame: true }],
    ['does not seed a subframe', { origin: cloudOrigin, isMainFrame: false }],
    ['does not seed another path', { origin: cloudOrigin, pathname: '/settings', isMainFrame: true }],
  ])('%s', (_name, options) => {
    const values = new Map<string, string>([
      [CLOUD_PANEL_STORAGE_KEY, 'existing-panel'],
      [CLOUD_BOT_STORAGE_KEY, 'existing-bot'],
    ])
    const coding = new Map<string, string>()
    runCloudPreload(values, { ...options, coding, navigation: {
      panel: 'bots', bot: 'bot-chief-of-staff', session: { sessionId: 'session-coding' },
    } })
    expect(coding.size).toBe(0)
    expect(values).toEqual(new Map([
      [CLOUD_PANEL_STORAGE_KEY, 'existing-panel'],
      [CLOUD_BOT_STORAGE_KEY, 'existing-bot'],
    ]))
  })

  it('does not restore over Code explicitly selected after the first load', () => {
    const values = new Map<string, string>([
      [CLOUD_PANEL_STORAGE_KEY, 'bots'],
      [CLOUD_BOT_STORAGE_KEY, 'bot-chief-of-staff'],
    ])
    const navigation = { panel: 'bots', bot: 'bot-chief-of-staff' }
    runCloudPreload(values, { navigation })
    values.delete(CLOUD_PANEL_STORAGE_KEY)
    values.delete(CLOUD_BOT_STORAGE_KEY)
    runCloudPreload(values, { navigation })
    expect(values).toEqual(new Map([[CLOUD_NAVIGATION_RESTORED_KEY, '1']]))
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
      process: { platform: 'darwin', isMainFrame: true, argv: [] },
      location: new URL(cloudOrigin),
      exports: {},
    })
    const { dataset } = browser.globals.document.documentElement
    browser.loadTheme('dark')
    expect(dataset).toEqual({ platform: 'darwin', cloudDesktop: '' })
    expect(head.append).not.toHaveBeenCalled()
    ipcRenderer.emit('dsh-desktop:window-fullscreen', {}, true)
    expect(dataset.fullscreen).toBe('true')
    ipcRenderer.emit('dsh-desktop:window-fullscreen', {}, false)
    expect(dataset).toEqual({ platform: 'darwin', cloudDesktop: '' })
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
