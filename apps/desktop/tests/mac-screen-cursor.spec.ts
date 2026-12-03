import { describe, expect, it } from 'vitest'
import { overlayMacCursor } from '../src/mac-screen-cursor.ts'

function bitmap(width: number, height: number, value = 17): Buffer {
  const output = Buffer.alloc(width * height * 4)
  for (let offset = 0; offset < output.length; offset += 4) {
    output[offset] = value
    output[offset + 1] = value + 1
    output[offset + 2] = value + 2
    output[offset + 3] = 255
  }
  return output
}

function pixel(value: Buffer, width: number, x: number, y: number): Buffer {
  return value.subarray((y * width + x) * 4, (y * width + x + 1) * 4)
}

describe('Mac Computer cursor compositing', () => {
  it('maps DIP coordinates to the actual thumbnail and writes BGRA arrow pixels', () => {
    const original = bitmap(40, 40)
    const rendered = overlayMacCursor(original, { width: 40, height: 40 },
      { x: 100, y: 200, width: 40, height: 40 }, { x: 110, y: 210 })

    expect(rendered).not.toBe(original)
    expect([...pixel(rendered, 40, 10, 10)]).toEqual([0, 0, 0, 255])
    expect([...pixel(rendered, 40, 12, 14)]).toEqual([255, 255, 255, 255])
    expect([...pixel(rendered, 40, 30, 30)]).toEqual([17, 18, 19, 255])
    expect([...pixel(original, 40, 10, 10)]).toEqual([17, 18, 19, 255])
  })

  it('scales the arrow for a Retina-sized thumbnail and clips at the lower-right edge', () => {
    const rendered = overlayMacCursor(bitmap(80, 80), { width: 80, height: 80 },
      { x: 0, y: 0, width: 40, height: 40 }, { x: 39, y: 39 })

    expect([...pixel(rendered, 80, 78, 78)]).toEqual([0, 0, 0, 255])
    expect([...pixel(rendered, 80, 79, 79)]).toEqual([0, 0, 0, 255])
  })

  it.each([
    { x: 99, y: 210 },
    { x: 140, y: 210 },
    { x: 110, y: 199 },
    { x: 110, y: 240 },
  ])('leaves a pointer on another display untouched (%o)', (cursor) => {
    const original = bitmap(40, 40)
    expect(overlayMacCursor(original, { width: 40, height: 40 },
      { x: 100, y: 200, width: 40, height: 40 }, cursor)).toBe(original)
  })

  it('leaves malformed bitmap bytes untouched', () => {
    const original = Buffer.alloc(3)
    expect(overlayMacCursor(original, { width: 1, height: 1 },
      { x: 0, y: 0, width: 1, height: 1 }, { x: 0, y: 0 })).toBe(original)
  })
})
