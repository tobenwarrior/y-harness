/**
 * Read and parse a bounded JSON request body.
 * @param request - request whose body is consumed.
 * @param limit - maximum number of bytes accepted from the body.
 * @returns the parsed JSON value, or undefined when the request has no body or exceeds the limit.
 */
export async function readJsonPayload(request: Request, limit: number): Promise<unknown> {
  const reader = request.body?.getReader()
  if (reader === undefined) return undefined
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > limit) {
        await reader.cancel()
        return undefined
      }
      chunks.push(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
  return JSON.parse(text)
}
