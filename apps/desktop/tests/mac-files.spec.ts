import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { MacFilesHost, MacFilesService } from '../src/mac-files.ts'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-obsidian-vault', import.meta.url))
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

  it('distinguishes owner cancellation from denial', async () => {
    const root = await temporaryRoot()
    const folder = await vault(root)
    const cancelled = service(root, { pickFolder: async () => undefined })
    await expect(cancelled.grantFromOwner(SCOPE_A)).rejects.toMatchObject({ code: 'cancelled' })
    const denied = service(root, { pickFolder: async () => folder, confirm: async () => false })
    await expect(denied.grantFromOwner(SCOPE_A)).rejects.toMatchObject({ code: 'denied' })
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

async function relayServer(): Promise<{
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
