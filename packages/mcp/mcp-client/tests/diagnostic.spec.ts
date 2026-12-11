import { describe, expect, it } from 'vitest'
import { SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client'
import { eventStreamRefused, sessionRejected } from '@yharness/mcp-client/src/diagnostic.ts'

function post(status: number, text: string | null): SdkHttpError {
  return new SdkHttpError(
    SdkErrorCode.ClientHttpNotImplemented,
    `Error POSTing to endpoint: ${text ?? ''}`,
    { status, text },
  )
}

describe('Streamable HTTP session diagnostics', () => {
  it.each([
    [404, 'Session not found'],
    [404, null],
    [400, 'Bad Request: No valid session ID provided'],
    [400, 'Bad Request: Server not initialized'],
  ])('recognizes session rejection %i %s', (status, text) => {
    expect(sessionRejected(post(status, text))).toBe(true)
  })

  it.each([
    [400, 'Bad Request: invalid JSON'],
    [400, null],
    [500, 'session store unavailable'],
  ])('does not classify ordinary HTTP failure %i %s as session rejection', (status, text) => {
    expect(sessionRejected(post(status, text))).toBe(false)
  })

  it('keeps an event-stream refusal separate from session expiry', () => {
    const stream = new SdkHttpError(
      SdkErrorCode.ClientHttpFailedToOpenStream,
      'Failed to open SSE stream: Not Found',
      { status: 404 },
    )
    expect(sessionRejected(stream)).toBe(false)
    expect(eventStreamRefused(stream)).toBe(true)
    expect(eventStreamRefused(post(404, 'Session not found'))).toBe(false)
    expect(sessionRejected(new TypeError('fetch failed'))).toBe(false)
    expect(eventStreamRefused(new TypeError('fetch failed'))).toBe(false)
  })
})
