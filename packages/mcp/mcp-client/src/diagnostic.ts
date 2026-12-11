/**
 * Narrow diagnostics for Streamable HTTP failures that require replacing an
 * MCP session rather than relying on the transport's ordinary recovery.
 *
 * @module
 */

import { SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client'

/** Stable message for requests that were in flight when a remote session expired. */
export const SESSION_EXPIRED_MESSAGE =
  'MCP server session expired; this call returned no result and may not have run. A new call may succeed after the client reconnects. State the server kept for the expired session may be lost.'

/** Wording servers use in an HTTP 400 response when they no longer know a session. */
const SESSION_REJECTION = /session|not initialized/i

/**
 * Check whether an SDK HTTP error says that a Streamable HTTP session is gone.
 * HTTP 404 is the specified response. HTTP 400 is accepted only when the body
 * names the session or an uninitialized server, because malformed requests
 * also use HTTP 400.
 *
 * @param error - Error reported by the MCP SDK.
 * @returns Whether a new initialize request is required.
 */
export function sessionRejected(error: unknown): boolean {
  if (!(error instanceof SdkHttpError) || error.code !== SdkErrorCode.ClientHttpNotImplemented) return false
  if (error.status === 404) return true
  const body = error.data.text
  return error.status === 400 && typeof body === 'string' && SESSION_REJECTION.test(body)
}

/**
 * Check whether an SDK HTTP error only reports a refused event-stream GET.
 * The GET alone does not prove that the session is gone; the caller must ping.
 *
 * @param error - Error reported by the MCP SDK.
 * @returns Whether the event stream was refused.
 */
export function eventStreamRefused(error: unknown): boolean {
  return error instanceof SdkHttpError && error.code === SdkErrorCode.ClientHttpFailedToOpenStream
}
