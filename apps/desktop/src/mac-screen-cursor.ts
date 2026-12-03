/**
 * Bitmap cursor compositing for the native Mac Computer screenshot.
 *
 * Electron exposes screen positions in display-independent points while a
 * NativeImage bitmap is in physical pixels. This module keeps that conversion
 * explicit and only writes opaque BGRA pixels into a copied bitmap.
 */

interface Size {
  readonly width: number
  readonly height: number
}

interface Rectangle extends Size {
  readonly x: number
  readonly y: number
}

interface Point {
  readonly x: number
  readonly y: number
}

interface CursorVertex {
  readonly x: number
  readonly y: number
}

const BYTES_PER_PIXEL = 4
const ARROW_WIDTH = 16
const ARROW_HEIGHT = 21

// A compact arrow with a black outline and white fill. The first vertex is the
// pointer hotspot; all other vertices stay below and to the right so the tip
// remains exact when the arrow is clipped at a display edge.
const OUTER_ARROW: readonly CursorVertex[] = [
  { x: 0, y: 0 }, { x: 0, y: 18 }, { x: 4.5, y: 13.5 },
  { x: 8.8, y: 21 }, { x: 13, y: 18.8 }, { x: 8.9, y: 10.5 }, { x: 16, y: 10.5 },
]
const INNER_ARROW: readonly CursorVertex[] = [
  { x: 2.4, y: 4.1 }, { x: 2.4, y: 12.8 }, { x: 5.6, y: 10.2 },
  { x: 9.7, y: 18.2 }, { x: 10.8, y: 17.6 }, { x: 6.6, y: 8.5 }, { x: 12.3, y: 8.5 },
]

function insidePolygon(x: number, y: number, polygon: readonly CursorVertex[]): boolean {
  const last = polygon[polygon.length - 1]
  if (last === undefined) return false
  let inside = false
  let prior = last
  for (const current of polygon) {
    const crosses = (current.y > y) !== (prior.y > y)
    if (crosses && x < ((prior.x - current.x) * (y - current.y)) / (prior.y - current.y) + current.x) inside = !inside
    prior = current
  }
  return inside
}

function writeOpaquePixel(bitmap: Buffer, offset: number, red: number, green: number, blue: number): void {
  bitmap[offset] = blue
  bitmap[offset + 1] = green
  bitmap[offset + 2] = red
  bitmap[offset + 3] = 255
}

/**
 * Composite the current pointer into a screenshot bitmap.
 * @param bitmap - BGRA bytes in row-major order.
 * @param imageSize - physical pixel dimensions of `bitmap`.
 * @param displayBounds - primary display bounds in DIP coordinates.
 * @param cursor - current screen position in DIP coordinates.
 * @returns a copied bitmap with the arrow, or the original bitmap when the pointer is off the display or the byte length is invalid.
 */
export function overlayMacCursor(bitmap: Buffer, imageSize: Size, displayBounds: Rectangle, cursor: Point): Buffer {
  const { width, height } = imageSize
  if (width < 1 || height < 1 || bitmap.length !== width * height * BYTES_PER_PIXEL
    || displayBounds.width < 1 || displayBounds.height < 1
    || cursor.x < displayBounds.x || cursor.y < displayBounds.y
    || cursor.x >= displayBounds.x + displayBounds.width || cursor.y >= displayBounds.y + displayBounds.height) {
    return bitmap
  }

  const scaleX = width / displayBounds.width
  const scaleY = height / displayBounds.height
  const pointerX = (cursor.x - displayBounds.x) * scaleX
  const pointerY = (cursor.y - displayBounds.y) * scaleY
  const output = Buffer.from(bitmap)
  const minX = Math.max(0, Math.floor(pointerX))
  const minY = Math.max(0, Math.floor(pointerY))
  const maxX = Math.min(width - 1, Math.ceil(pointerX + ARROW_WIDTH * scaleX))
  const maxY = Math.min(height - 1, Math.ceil(pointerY + ARROW_HEIGHT * scaleY))
  let painted = false

  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const localX = (x + 0.5 - pointerX) / scaleX
      const localY = (y + 0.5 - pointerY) / scaleY
      if (insidePolygon(localX, localY, OUTER_ARROW)) {
        const offset = (y * width + x) * BYTES_PER_PIXEL
        const color = insidePolygon(localX, localY, INNER_ARROW) ? 255 : 0
        writeOpaquePixel(output, offset, color, color, color)
        painted = true
      }
    }
  }
  if (!painted) writeOpaquePixel(output, (Math.floor(pointerY) * width + Math.floor(pointerX)) * BYTES_PER_PIXEL, 0, 0, 0)
  return output
}
