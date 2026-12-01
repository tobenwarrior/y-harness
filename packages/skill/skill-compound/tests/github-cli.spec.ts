import { afterEach, expect, it, vi } from 'vitest'

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }))
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), execFile,
}))

import { githubCliRequest } from '../src/github-cli.ts'

const commitUrl = 'https://api.github.com/repos/tobenwarrior/compound-skills/commits/main'
type CliCallback = (error: (Error & { code: number | string }) | null, stdout: Buffer) => void

function complete(stdout: Buffer, code?: number | string): void {
  execFile.mockImplementationOnce((_binary, _args, _options, callback: CliCallback) => {
    callback(code === undefined ? null : Object.assign(new Error('private CLI output'), { code }), stdout)
    return {}
  })
}

afterEach(() => { execFile.mockReset() })

it('uses a noninteractive, repository-scoped GET and preserves binary response bytes', async () => {
  const body = Uint8Array.from([0, 255, 1, 10])
  complete(Buffer.concat([
    Buffer.from('HTTP/2 200 OK\r\ncontent-type: application/octet-stream\r\n\r\n'), body,
  ]))
  const response = await githubCliRequest(commitUrl, undefined, 'application/octet-stream')
  expect(response?.status).toBe(200)
  expect(new Uint8Array(await response!.arrayBuffer())).toEqual(body)
  expect(execFile).toHaveBeenCalledWith('gh', [
    'api', '--hostname', 'github.com', '--method', 'GET', '--include',
    '--header', 'Accept:application/octet-stream', '/repos/tobenwarrior/compound-skills/commits/main',
  ], expect.objectContaining({
    encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    env: expect.objectContaining({ GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' }),
  }), expect.any(Function))
  const environment = execFile.mock.calls[0]?.[2].env
  expect(environment).not.toHaveProperty('GH_TOKEN')
  expect(environment).not.toHaveProperty('GITHUB_TOKEN')
  expect(environment).not.toHaveProperty('GH_DEBUG')
})

it('keeps the GitHub status when the CLI exits nonzero on an HTTP error', async () => {
  complete(Buffer.from('HTTP/2 404 Not Found\ncontent-type: application/json\n\n{"message":"not found"}'), 1)
  const response = await githubCliRequest(commitUrl)
  expect(response?.status).toBe(404)
  await expect(response?.json()).resolves.toEqual({ message: 'not found' })
})

it('falls back when the CLI cannot provide an HTTP response', async () => {
  complete(Buffer.alloc(0), 'ENOENT')
  await expect(githubCliRequest(commitUrl)).resolves.toBeUndefined()
  complete(Buffer.alloc(0), 4)
  await expect(githubCliRequest(commitUrl)).resolves.toBeUndefined()
  complete(Buffer.from('unexpected output'))
  await expect(githubCliRequest(commitUrl)).resolves.toBeUndefined()
})

it('rejects excessive output without revealing CLI diagnostics', async () => {
  complete(Buffer.alloc(0), 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
  await expect(githubCliRequest(commitUrl)).rejects.toThrow('GitHub CLI response exceeded its size limit')
})

it('rejects foreign URLs and header injection before calling the CLI', async () => {
  for (const url of [
    'http://api.github.com/repos/tobenwarrior/compound-skills/commits/main',
    'https://example.net/repos/tobenwarrior/compound-skills/commits/main',
    'https://api.github.com/repos/tobenwarrior/compound-skills-other/commits/main',
    'https://api.github.com/repos/tobenwarrior/compound-skills/../other',
  ]) await expect(githubCliRequest(url)).rejects.toThrow()
  await expect(githubCliRequest(commitUrl, undefined, 'application/json\r\nAuthorization: secret')).rejects.toThrow()
  expect(execFile).not.toHaveBeenCalled()
})

it('forwards caller cancellation to the process and preserves the reason', async () => {
  const controller = new AbortController()
  const reason = new Error('caller stopped')
  let childSignal: AbortSignal | undefined
  execFile.mockImplementationOnce((_binary, _args, options: { signal: AbortSignal }, callback: CliCallback) => {
    childSignal = options.signal
    childSignal.addEventListener('abort', () => callback(null, Buffer.alloc(0)), { once: true })
    return {}
  })
  const request = githubCliRequest(commitUrl, controller.signal)
  controller.abort(reason)
  await expect(request).rejects.toBe(reason)
  expect(childSignal?.aborted).toBe(true)
  await expect(githubCliRequest(commitUrl, controller.signal)).rejects.toBe(reason)
  expect(execFile).toHaveBeenCalledTimes(1)
})
