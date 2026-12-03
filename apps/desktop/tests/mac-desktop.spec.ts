import { afterEach, describe, expect, it, vi } from 'vitest'
import { en } from '../src/locale.ts'

const native = vi.hoisted(() => ({
  desktopCapturer: { getSources: vi.fn() },
  dialog: { showMessageBox: vi.fn() },
  nativeImage: { createFromBitmap: vi.fn() },
  screen: { getPrimaryDisplay: vi.fn(), getCursorScreenPoint: vi.fn() },
  shell: { openExternal: vi.fn() },
  systemPreferences: { getMediaAccessStatus: vi.fn() },
}))
const koffi = vi.hoisted(() => ({
  load: vi.fn(() => ({ func: vi.fn(() => vi.fn()) })),
  struct: vi.fn(),
}))

vi.mock('electron', () => native)
vi.mock('koffi', () => ({ default: koffi }))

afterEach(() => {
  vi.resetModules()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function adapter() {
  vi.stubGlobal('process', { ...process, getSystemVersion: () => '15.6' })
  const { macDesktop } = await import('../src/mac-desktop.ts')
  return macDesktop(() => undefined, () => en, async () => undefined)
}

function source(width: number, height: number) {
  const bitmap = Buffer.alloc(width * height * 4, 7)
  return {
    thumbnail: {
      isEmpty: () => false,
      getSize: () => ({ width, height }),
      toBitmap: () => bitmap,
      toJPEG: vi.fn(() => Buffer.from('raw')),
    },
  }
}

describe('macOS desktop capture', () => {
  it('composites the DIP cursor into the actual NativeImage bitmap before encoding', async () => {
    const display = { id: 42, bounds: { x: 100, y: 200, width: 100, height: 50 } }
    const captured = source(200, 100)
    const encoded = { toJPEG: vi.fn(() => Buffer.from('cursor')) }
    native.screen.getPrimaryDisplay.mockReturnValue(display)
    native.screen.getCursorScreenPoint.mockReturnValue({ x: 150, y: 225 })
    native.desktopCapturer.getSources.mockResolvedValue([{ display_id: '42', ...captured }])
    native.nativeImage.createFromBitmap.mockReturnValue(encoded)

    const frame = await (await adapter()).capture()

    expect(native.desktopCapturer.getSources).toHaveBeenCalledWith(expect.objectContaining({
      types: ['screen'], thumbnailSize: { width: 100, height: 50 },
    }))
    expect(native.nativeImage.createFromBitmap).toHaveBeenCalledWith(expect.any(Buffer), { width: 200, height: 100 })
    expect(encoded.toJPEG).toHaveBeenCalledExactlyOnceWith(76)
    expect(frame).toEqual({ jpeg: Buffer.from('cursor').toString('base64'), width: 100, height: 50 })
  })

  it('keeps the captured NativeImage when the cursor is on another display', async () => {
    const display = { id: 42, bounds: { x: 100, y: 200, width: 100, height: 50 } }
    const captured = source(200, 100)
    native.screen.getPrimaryDisplay.mockReturnValue(display)
    native.screen.getCursorScreenPoint.mockReturnValue({ x: 0, y: 0 })
    native.desktopCapturer.getSources.mockResolvedValue([{ display_id: '42', ...captured }])

    const frame = await (await adapter()).capture()

    expect(native.nativeImage.createFromBitmap).not.toHaveBeenCalled()
    expect(captured.thumbnail.toJPEG).toHaveBeenCalledExactlyOnceWith(76)
    expect(frame).toEqual({ jpeg: Buffer.from('raw').toString('base64'), width: 100, height: 50 })
  })
})
