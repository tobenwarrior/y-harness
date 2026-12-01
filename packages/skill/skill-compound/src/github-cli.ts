/** Read the private Compound repository through an existing GitHub CLI login. */

import { execFile } from 'node:child_process'

/** Marker selecting the host's existing `gh` login instead of a token. */
export const GITHUB_CLI = Symbol('@yharness/skill-compound.github-cli')

const GITHUB_API_HOST = 'api.github.com'
const GITHUB_CLI_HOST = 'github.com'
const REPOSITORY_PATH = '/repos/tobenwarrior/compound-skills'
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 30_000

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error
    ? reason
    : new Error(typeof reason === 'string' ? reason : 'The operation was aborted')
}

function validateUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('GitHub CLI request URL is invalid')
  }
  if (
    url.protocol !== 'https:'
    || url.hostname !== GITHUB_API_HOST
    || url.port !== ''
    || url.username !== ''
    || url.password !== ''
    || url.hash !== ''
    || (url.pathname !== REPOSITORY_PATH && !url.pathname.startsWith(`${REPOSITORY_PATH}/`))
  ) throw new Error('GitHub CLI request URL is outside the Compound repository')
  return url
}

function validateAccept(accept: string): string {
  if (accept.length === 0 || /[\r\n]/u.test(accept)) throw new Error('GitHub CLI Accept header is invalid')
  return accept
}

/** Keep the CLI able to find its host login while excluding ambient credentials and debug flags. */
function cliEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    LANG: 'C',
    LC_ALL: 'C',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_PAGER: 'cat',
    PAGER: 'cat',
    NO_COLOR: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
  }
}

function headerSeparator(output: Buffer): { index: number; length: number } | undefined {
  const crlf = output.indexOf(Buffer.from('\r\n\r\n'))
  const lf = output.indexOf(Buffer.from('\n\n'))
  if (crlf < 0 && lf < 0) return undefined
  if (crlf < 0) return { index: lf, length: 2 }
  if (lf < 0 || crlf <= lf) return { index: crlf, length: 4 }
  return { index: lf, length: 2 }
}

/** Parse the `gh api --include` wire response without decoding the body. */
function parseResponse(output: Buffer): Response | undefined {
  const separator = headerSeparator(output)
  if (separator === undefined) return undefined
  const headerText = output.subarray(0, separator.index).toString('latin1')
  const lines = headerText.split(/\r?\n/u)
  const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s|$)/u.exec(lines.shift() ?? '')?.[1]
  if (status === undefined) return undefined
  const code = Number(status)
  const headers = new Headers()
  try {
    for (const line of lines) {
      const separatorIndex = line.indexOf(':')
      if (separatorIndex <= 0) continue
      headers.append(line.slice(0, separatorIndex), line.slice(separatorIndex + 1).trim())
    }
    const body = code === 204 || code === 205 || code === 304
      ? null
      : Uint8Array.from(output.subarray(separator.index + separator.length))
    return new Response(body, { status: code, headers })
  } catch {
    return undefined
  }
}

/**
 * Run the host's authenticated GitHub CLI for one fixed repository URL.
 *
 * A parsed HTTP response is returned even when `gh` exits non-zero for an HTTP
 * error. `undefined` means that the CLI could not provide an HTTP response,
 * such as when it is absent, logged out, or does not support the invocation.
 *
 * @param url - HTTPS API URL under the exact Compound repository path.
 * @param signal - optional caller cancellation signal.
 * @param accept - response media type sent to GitHub.
 * @returns the parsed GitHub response, or `undefined` when CLI access is unavailable.
 */
export async function githubCliRequest(
  url: string,
  signal?: AbortSignal,
  accept = 'application/vnd.github+json',
): Promise<Response | undefined> {
  const parsed = validateUrl(url)
  const mediaType = validateAccept(accept)
  if (signal?.aborted) throw abortError(signal)
  const endpoint = `${parsed.pathname}${parsed.search}`
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])

  return new Promise<Response | undefined>((resolve, reject) => {
    const child = execFile('gh', [
      'api', '--hostname', GITHUB_CLI_HOST, '--method', 'GET', '--include', '--header', `Accept:${mediaType}`, endpoint,
    ], {
      env: cliEnvironment(), encoding: 'buffer', maxBuffer: MAX_OUTPUT_BYTES, signal: requestSignal, windowsHide: true,
    }, (error, stdout) => {
      if (requestSignal.aborted) {
        reject(abortError(requestSignal))
      } else if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        reject(new Error('GitHub CLI response exceeded its size limit'))
      } else {
        // GitHub HTTP errors also exit nonzero and still carry their response on stdout.
        resolve(parseResponse(stdout))
      }
    })
    child.stdin?.end()
  })
}
