import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MacFilesHost, MacFilesService } from '../src/mac-files.ts'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-obsidian-vault', import.meta.url))
const UNRELATED_FIXTURE = fileURLToPath(new URL('./fixtures/unrelated-folder', import.meta.url))
const SCOPE_A = 'a'.repeat(32)
const SCOPE_B = 'b'.repeat(32)
const roots: string[] = []

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-mac-files-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function service(root: string, overrides: Partial<ConstructorParameters<typeof MacFilesService>[0]> = {}): MacFilesService {
  return new MacFilesService({
    pickFolder: async () => join(root, 'FakeVault'),
    confirm: async () => true,
    ...overrides,
  })
}

async function vault(root: string): Promise<string> {
  const path = join(root, 'FakeVault')
  await cp(FIXTURE, path, { recursive: true })
  return realpath(path)
}

describe('Mac files service', () => {
  it('serves an approved read and bounded search from a fake Obsidian vault', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const files = service(root)
    const grant = await files.grantFromOwner(SCOPE_A, 'Find the launch plan')
    expect(grant).toEqual({ folder, label: 'FakeVault', readOnly: true })

    const read = await files.read(SCOPE_A, 'Projects/Northstar.md')
    expect(read.path).toBe('Projects/Northstar.md')
    expect(read.folder).toBe(folder)
    expect(read.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: '- Confirm the fake launch date.' }),
    ]))
    expect(read.totalLines).toBeGreaterThan(1)

    const search = await files.search(SCOPE_A, 'launch')
    expect(search.matches).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'Welcome.md' }),
      expect.objectContaining({ path: 'Projects/Northstar.md' }),
    ]))
    expect(search.matches.length).toBeLessThanOrEqual(50)
    expect(search.matches.every(match => match.text.length <= 241)).toBe(true)

    expect(files.status(SCOPE_A)).toEqual({ granted: true, readOnly: true, folder })
  })

  it('passes the exact canonical folder and purpose to native confirmation', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const confirm = vi.fn(async () => true)
    const files = new MacFilesService({ pickFolder: async () => folder, confirm })
    await files.grantFromOwner(SCOPE_A, 'Find the launch plan')
    expect(confirm).toHaveBeenCalledWith(folder, 'Find the launch plan', SCOPE_A)
  })

  it('uses the chosen Obsidian vault instead of a Downloads default', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const downloads = join(root, 'Downloads')
    await mkdir(downloads)
    await writeFile(join(downloads, 'Downloaded.md'), '# Downloaded\n\nnot the requested vault\n')
    const confirm = vi.fn(async () => true)
    const pickFolder = vi.fn(async () => folder)
    const files = new MacFilesService({ pickFolder, confirm })
    const purpose = `Find the launch plan in ${downloads}`
    const grant = await files.grantFromOwner(SCOPE_A, purpose)
    expect(grant).toEqual({ folder, label: 'FakeVault', readOnly: true })
    expect(pickFolder).toHaveBeenCalledWith({ scope: SCOPE_A, purpose })
    expect(confirm).toHaveBeenCalledWith(folder, purpose, SCOPE_A)
    expect(files.status(SCOPE_A)).toEqual({ granted: true, readOnly: true, folder })
    expect(JSON.stringify(files.status(SCOPE_A))).not.toContain(downloads)
  })

  it('returns no grant when the owner cancels the Obsidian choice', async () => {
    const root = await temporaryRoot()
    await vault(root)
    const confirm = vi.fn(async () => true)
    const files = new MacFilesService({ pickFolder: async () => undefined, confirm })
    await expect(files.grantFromOwner(SCOPE_A, 'Read the vault')).rejects.toMatchObject({ code: 'cancelled' })
    expect(confirm).not.toHaveBeenCalled()
    expect(files.status(SCOPE_A)).toEqual({ granted: false, readOnly: true })
    await expect(files.read(SCOPE_A, 'Welcome.md')).rejects.toMatchObject({ code: 'no-grant' })
    await expect(files.search(SCOPE_A, 'launch')).rejects.toMatchObject({ code: 'no-grant' })
    expect(files.revoke(SCOPE_A)).toBe(false)
  })

  it('cancels the grant when access is revoked while the confirmation is open', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const files = new MacFilesService({
      pickFolder: async () => folder,
      confirm: async () => {
        files.revoke(SCOPE_A)
        return true
      },
    })
    await expect(files.grantFromOwner(SCOPE_A)).rejects.toMatchObject({ code: 'cancelled' })
    expect(files.status(SCOPE_A)).toEqual({ granted: false, readOnly: true })
  })

  it('grants an unrelated folder, not only an Obsidian vault', async () => {
    const root = await temporaryRoot()
    const folder = join(root, 'Shared')
    await cp(UNRELATED_FIXTURE, folder, { recursive: true })
    const files = service(root, { pickFolder: async () => folder })
    const grant = await files.grantFromOwner(SCOPE_A, 'Budget notes')
    expect(grant).toEqual({ folder: await realpath(folder), label: 'Shared', readOnly: true })
    const read = await files.read(SCOPE_A, 'notes.txt')
    expect(read.path).toBe('notes.txt')
    expect(read.lines.map(line => line.text)).toContain('The budget review meets on Thursday.')
    await expect(files.search(SCOPE_A, 'budget')).resolves.toMatchObject({
      matches: [expect.objectContaining({ path: 'notes.txt' })],
    })
  })

  it('never returns content before the owner grants a folder', async () => {
    const root = await temporaryRoot()
    await vault(root)
    const files = service(root)
    expect(files.status(SCOPE_A)).toEqual({ granted: false, readOnly: true })
    await expect(files.read(SCOPE_A, 'Welcome.md')).rejects.toMatchObject({ code: 'no-grant' })
    await expect(files.search(SCOPE_A, 'launch')).rejects.toMatchObject({ code: 'no-grant' })
  })

  it('finds source inside the approved project without searching installed dependencies', async () => {
    const root = await temporaryRoot()
    const project = join(root, 'Project')
    await Promise.all(['src', 'node_modules'].map(name => mkdir(join(project, name), { recursive: true })))
    await Promise.all([
      writeFile(join(project, 'src', 'index.ts'), 'export const projectMarker = true\n'),
      writeFile(join(project, 'node_modules', 'index.js'), 'const projectMarker = false\n'),
    ])
    const files = service(root, { pickFolder: async () => project })
    await files.grantFromOwner(SCOPE_A)
    await expect(files.search(SCOPE_A, 'projectMarker')).resolves.toMatchObject({
      matches: [{ path: 'src/index.ts', line: 1, text: 'export const projectMarker = true' }],
    })
    await expect(files.read(SCOPE_A, 'src/index.ts')).resolves.toMatchObject({
      lines: expect.arrayContaining([{ number: 1, text: 'export const projectMarker = true' }]),
    })
  })

  it('invalidates a read and search when the owner revokes during the awaited gate', async () => {
    const root = await temporaryRoot()
    await vault(root)
    const reading = service(root, { beforeContentCheck: async () => { reading.revoke(SCOPE_A) } })
    await reading.grantFromOwner(SCOPE_A)
    await expect(reading.read(SCOPE_A, 'Welcome.md')).rejects.toMatchObject({ code: 'no-grant' })

    const searching = service(root, { beforeContentCheck: async () => { searching.revoke(SCOPE_A) } })
    await searching.grantFromOwner(SCOPE_A)
    await expect(searching.search(SCOPE_A, 'launch')).rejects.toMatchObject({ code: 'no-grant' })
  })

  it('fails closed when a parent is replaced before read or search content returns', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const outside = join(root, 'Outside')
    await mkdir(outside)
    await writeFile(join(outside, 'Welcome.md'), '# Outside\n\nnot the granted folder\n')
    const replace = async (): Promise<void> => {
      await rename(folder, `${folder}-old`)
      await symlink(outside, folder)
    }
    const reading = service(root, { pickFolder: async () => folder, beforeContentCheck: replace })
    await reading.grantFromOwner(SCOPE_A)
    await expect(reading.read(SCOPE_A, 'Welcome.md')).rejects.toMatchObject({ code: 'out-of-scope' })

    const searchRoot = await temporaryRoot()
    const searchFolder = await vault(searchRoot)
    const searchOutside = join(searchRoot, 'Outside')
    await mkdir(searchOutside)
    await writeFile(join(searchOutside, 'Welcome.md'), '# Outside\n\nlaunch outside\n')
    const replaceSearch = async (): Promise<void> => {
      await rename(searchFolder, `${searchFolder}-old`)
      await symlink(searchOutside, searchFolder)
    }
    const searching = service(searchRoot, { pickFolder: async () => searchFolder, beforeContentCheck: replaceSearch })
    await searching.grantFromOwner(SCOPE_A)
    await expect(searching.search(SCOPE_A, 'launch')).rejects.toMatchObject({ code: 'out-of-scope' })
  })

  it('binds a grant to one chat scope and drops it on revoke', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const files = service(root)
    await files.grantFromOwner(SCOPE_A)

    expect(files.status(SCOPE_B)).toEqual({ granted: false, readOnly: true })
    expect(JSON.stringify(files.status(SCOPE_B))).not.toContain(folder)
    await expect(files.read(SCOPE_B, 'Welcome.md')).rejects.toMatchObject({ code: 'no-grant' })
    await expect(files.grantFromOwner(SCOPE_B)).rejects.toMatchObject({ code: 'grant-held' })
    expect(files.revoke(SCOPE_B)).toBe(false)
    await expect(files.read(SCOPE_A, 'Welcome.md')).resolves.toBeDefined()

    expect(files.revoke(SCOPE_A)).toBe(true)
    await expect(files.read(SCOPE_A, 'Welcome.md')).rejects.toMatchObject({ code: 'no-grant' })
  })

  it('rejects traversal, absolute paths, and symlinks that leave the granted folder', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const outside = join(root, 'Outside')
    await mkdir(outside)
    await writeFile(join(outside, 'Secret.md'), '# Outside\n\nlaunch secret that must not be readable.\n')
    await symlink(outside, join(folder, 'escape'))
    const files = service(root)
    await files.grantFromOwner(SCOPE_A)

    await expect(files.read(SCOPE_A, '../Outside/Secret.md')).rejects.toMatchObject({ code: 'out-of-scope' })
    await expect(files.read(SCOPE_A, join(outside, 'Secret.md'))).rejects.toMatchObject({ code: 'out-of-scope' })
    await expect(files.read(SCOPE_A, 'escape/Secret.md')).rejects.toMatchObject({ code: 'out-of-scope' })
    await expect(files.search(SCOPE_A, 'secret')).resolves.toMatchObject({ matches: [] })
  })

  it('keeps search and read bounded instead of exporting a folder', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    for (let index = 0; index < 6; index += 1) {
      await writeFile(join(folder, `Extra-${String(index)}.md`), `# Extra ${String(index)}\n\nlaunch line ${String(index)}\n`)
    }
    const files = service(root, { maxMatches: 3, maxReadLines: 3 })
    await files.grantFromOwner(SCOPE_A)
    const search = await files.search(SCOPE_A, 'launch')
    expect(search.matches).toHaveLength(3)
    expect(search.truncated).toBe(true)

    const read = await files.read(SCOPE_A, 'Welcome.md')
    expect(read.lines).toHaveLength(3)
    expect(read.truncated).toBe(true)
  })

  it('rejects a non-regular file without blocking on open', async () => {
    if (process.platform === 'win32') return
    const root = await temporaryRoot()
    const folder = await vault(root)
    execFileSync('mkfifo', [join(folder, 'pipe')])
    const files = service(root)
    await files.grantFromOwner(SCOPE_A)
    await expect(files.read(SCOPE_A, 'pipe')).rejects.toMatchObject({ code: 'not-a-file' })
  })

  it('distinguishes owner cancellation from denial', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const cancelled = service(root, { pickFolder: async () => undefined })
    await expect(cancelled.grantFromOwner(SCOPE_A)).rejects.toMatchObject({ code: 'cancelled' })
    expect(cancelled.status(SCOPE_A)).toEqual({ granted: false, readOnly: true })
    const denied = service(root, { pickFolder: async () => folder, confirm: async () => false })
    await expect(denied.grantFromOwner(SCOPE_A)).rejects.toMatchObject({ code: 'denied' })
    expect(denied.status(SCOPE_A)).toEqual({ granted: false, readOnly: true })
  })
})

interface RelayCapture {
  readonly id: string
  readonly ok: boolean
  readonly value?: unknown
}

function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) })
  res.end(body)
}

async function relayServer(options: { readonly rejectResults?: boolean; readonly dropResults?: boolean } = {}): Promise<{
  origin: string
  results: RelayCapture[]
  requests: IncomingMessage[]
  close: () => Promise<void>
}> {
  const results: RelayCapture[] = []
  const requests: IncomingMessage[] = []
  const nextQueue: Record<string, unknown>[] = [
    {
      relayId: 'relay-1',
      request: { id: 'grant-1', scope: SCOPE_A, operation: 'grant', payload: { purpose: 'fixture' } },
    },
    {
      relayId: 'relay-1',
      request: { id: 'read-1', scope: SCOPE_A, operation: 'read', payload: { path: 'Welcome.md' } },
    },
    { relayId: 'relay-2', request: null },
  ]
  const server = createServer((req, res) => {
    requests.push(req)
    let text = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => { text += chunk })
    req.on('end', () => {
      if (req.headers.cookie !== 'dsh-auth-test=1') {
        json(res, 401, { error: 'unauthorized' })
        return
      }
      const body = text === '' ? {} : JSON.parse(text) as Record<string, unknown>
      if (req.url === '/api/mac-files/next') {
        const next = nextQueue.shift()
        if (next !== undefined) {
          json(res, 200, next)
          return
        }
        const timer = setTimeout(() => {
          if (!res.writableEnded) json(res, 204, {})
        }, 2_000)
        req.once('close', () => { clearTimeout(timer) })
        return
      }
      if (req.url === '/api/mac-files/result') {
        results.push({ id: String(body.id), ok: body.ok === true, ...body.value === undefined ? {} : { value: body.value } })
        if (options.dropResults === true) {
          res.destroy()
          return
        }
        if (options.rejectResults === true) {
          json(res, 409, { error: 'not-active' })
          return
        }
        json(res, 200, { ok: true })
        return
      }
      if (req.url === '/api/mac-files/closed') {
        json(res, 200, { ok: true })
        return
      }
      json(res, 404, { error: 'not-found' })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { resolve() })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('relay server did not bind')
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    results,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.close(() => { resolve() })
      server.closeAllConnections()
    }),
  }
}

describe('Mac files relay', () => {
  it('cancels a pending native dialog on detach and does not revive it', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    let release!: (value: string | undefined) => void
    const picked = new Promise<string | undefined>((resolve) => { release = resolve })
    const host = new MacFilesHost(
      { pickFolder: async () => picked, confirm: async () => true },
      { fetch: async () => { throw new Error('offline') }, retryMs: 5 },
    )
    const controller = new AbortController()
    try {
      const pending = host.service.grantFromOwner(SCOPE_A)
      await new Promise(resolve => setTimeout(resolve, 10))
      host.detach()
      host.startRelay('http://127.0.0.1:1', 'cookie', controller.signal)
      release(folder)
      await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
      expect(host.service.status(SCOPE_A)).toEqual({ granted: false, readOnly: true })
    } finally {
      controller.abort()
      await host.stop()
    }
  })

  it('does not let a late stop close a newer relay', async () => {
    const calls: string[] = []
    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push(url)
      if (url.endsWith('/next')) {
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
          if (url.includes('origin-new')) setTimeout(() => { resolve(Response.json({ relayId: 'new', request: null })) }, 0)
        })
      }
      return Promise.resolve(Response.json({ ok: true }))
    }
    const host = new MacFilesHost(
      { pickFolder: async () => undefined, confirm: async () => false },
      { fetch: fakeFetch, retryMs: 5 },
    )
    const oldController = new AbortController()
    const newController = new AbortController()
    try {
      host.startRelay('http://origin-old', 'old', oldController.signal)
      for (let index = 0; index < 50 && !calls.some(url => url.includes('origin-old') && url.endsWith('/next')); index += 1) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      host.detach()
      host.startRelay('http://origin-new', 'new', newController.signal)
      for (let index = 0; index < 50 && !calls.some(url => url.includes('origin-new') && url.endsWith('/next')); index += 1) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(calls.filter(url => url.endsWith('/closed'))).toEqual([])
    } finally {
      oldController.abort()
      newController.abort()
      await host.stop()
    }
  })

  it('does not revive a revoked grant when the relay restarts', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const host = new MacFilesHost(
      { pickFolder: async () => folder, confirm: async () => true },
      { fetch: async () => { throw new Error('offline') }, retryMs: 5 },
    )
    try {
      await host.service.grantFromOwner(SCOPE_A)
      expect(host.service.status(SCOPE_A)).toMatchObject({ granted: true })
      host.service.revoke(SCOPE_A)
      const controller = new AbortController()
      host.startRelay('http://127.0.0.1:1', 'cookie', controller.signal)
      expect(host.service.status(SCOPE_A)).toEqual({ granted: false, readOnly: true })
      controller.abort()
    } finally {
      await host.stop()
    }
  })

  it('does not pull without the owner Cloud cookie', async () => {
    const server = await relayServer()
    const host = new MacFilesHost({ pickFolder: async () => undefined, confirm: async () => false })
    const controller = new AbortController()
    try {
      host.startRelay(server.origin, 'wrong-cookie', controller.signal)
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(server.requests.length).toBeGreaterThan(0)
      expect(server.results).toEqual([])
    } finally {
      controller.abort()
      await host.stop()
      await server.close()
    }
  })

  it('revokes a grant when the Cloud operation is no longer active', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const server = await relayServer({ rejectResults: true })
    const host = new MacFilesHost({ pickFolder: async () => folder, confirm: async () => true })
    const controller = new AbortController()
    try {
      host.startRelay(server.origin, 'dsh-auth-test=1', controller.signal)
      for (let index = 0; index < 100 && server.results.length === 0; index += 1) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      expect(server.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'grant-1', ok: true }),
      ]))
      for (let index = 0; index < 100 && host.service.status(SCOPE_A).granted; index += 1) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      expect(host.service.status(SCOPE_A)).toEqual({ granted: false, readOnly: true })
    } finally {
      controller.abort()
      await host.stop()
      await server.close()
    }
  })

  it('revokes a newly approved grant when result delivery throws', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const server = await relayServer({ dropResults: true })
    const host = new MacFilesHost({ pickFolder: async () => folder, confirm: async () => true })
    const controller = new AbortController()
    try {
      host.startRelay(server.origin, 'dsh-auth-test=1', controller.signal)
      for (let index = 0; index < 100 && server.results.length === 0; index += 1) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      for (let index = 0; index < 100 && host.service.status(SCOPE_A).granted; index += 1) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      expect(server.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'grant-1', ok: true }),
      ]))
      expect(host.service.status(SCOPE_A)).toEqual({ granted: false, readOnly: true })
    } finally {
      controller.abort()
      await host.stop()
      await server.close()
    }
  })

  it('pulls only pending scoped operations over the authenticated Cloud origin', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const server = await relayServer()
    const host = new MacFilesHost({ pickFolder: async () => folder, confirm: async () => true })
    const controller = new AbortController()
    try {
      host.startRelay(server.origin, 'dsh-auth-test=1', controller.signal)
      for (let index = 0; index < 100 && (server.results.length < 2 || host.service.status(SCOPE_A).granted); index += 1) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      expect(server.requests.every(request => request.headers.cookie === 'dsh-auth-test=1')).toBe(true)
      expect(server.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'grant-1', ok: true }),
        expect.objectContaining({ id: 'read-1', ok: true }),
      ]))
      const read = server.results.find(result => result.id === 'read-1')
      expect(JSON.stringify(read?.value)).toContain('Fake Vault Home')
      expect(host.service.status(SCOPE_A)).toEqual({ granted: false, readOnly: true })
    } finally {
      controller.abort()
      await host.stop()
      await server.close()
    }
  })
})
