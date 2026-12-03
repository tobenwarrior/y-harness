/**
 * Owner-approved, read-only access to one Mac folder from a connected Cloud chat.
 *
 * The Mac service owns the grant: a human picks the folder in a native dialog
 * and confirms the exact path. The Cloud chat cannot reach this process
 * directly. The Desktop polls only pending, scoped operations over its existing
 * authenticated Cloud connection and posts the result back; no listener, public
 * port, or SSH forwarding change is involved. Every read is re-canonicalized
 * and checked against the granted folder, and search returns bounded snippets
 * instead of a folder listing or whole files.
 */

import { constants, type Stats } from 'node:fs'
import { lstat, open, opendir, realpath, stat, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

/** Maximum number of matching lines one search returns. */
export const MAC_FILES_MAX_MATCHES = 50

/** Maximum number of files one search inspects. */
export const MAC_FILES_MAX_FILES = 2_000

/** Maximum bytes read from one file during search. */
export const MAC_FILES_MAX_SEARCH_FILE_BYTES = 1024 * 1024

/** Maximum bytes returned by one read. */
export const MAC_FILES_MAX_READ_BYTES = 64 * 1024

/** Maximum lines returned by one read. */
export const MAC_FILES_MAX_READ_LINES = 200

/** Maximum wall-clock time one search may use. */
export const MAC_FILES_MAX_SEARCH_MS = 5_000

const MAX_QUERY_CHARS = 200
const MAX_PATH_CHARS = 1024
const MAX_LINE_CHARS = 4_000
const MAX_SNIPPET_CHARS = 240
const MAX_DEPTH = 8
const SCOPE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/u
const IGNORED_DIRECTORIES = new Set(['.git', '.hg', '.svn', '.obsidian', '.trash', 'node_modules'])
const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.txt', '.canvas', '.json', '.yaml', '.yml', '.csv', '.org', '.tex',
  '.asm', '.bash', '.c', '.cc', '.cjs', '.cpp', '.cs', '.css', '.cu', '.dart', '.go', '.h', '.hh', '.hpp',
  '.html', '.java', '.js', '.jsx', '.kt', '.kts', '.lua', '.m', '.mjs', '.php', '.ps1', '.py', '.pyi',
  '.r', '.rb', '.rs', '.scala', '.sh', '.sql', '.svelte', '.swift', '.ts', '.tsx', '.vue', '.zig', '.zsh',
])
const DEFAULT_RETRY_MS = 1_000
const NEXT_TIMEOUT_MS = 30_000
const RESULT_TIMEOUT_MS = 10_000
const CLOSED_TIMEOUT_MS = 1_000

/** Reason one Mac service request could not be served. */
export type MacFilesErrorCode =
  | 'cancelled'
  | 'denied'
  | 'grant-held'
  | 'invalid-request'
  | 'no-grant'
  | 'not-a-file'
  | 'not-found'
  | 'out-of-scope'
  | 'too-large'
  | 'unsupported'

/** A typed, owner-safe failure returned to the Cloud client. */
export class MacFilesError extends Error {
  /**
   * @param code - stable failure code the Cloud tool maps to owner guidance.
   * @param message - non-secret text shown to the owner and model.
   */
  constructor(readonly code: MacFilesErrorCode, message: string) {
    super(message)
    this.name = 'MacFilesError'
  }
}

/** One active, read-only grant. */
export interface MacFilesGrant {
  readonly folder: string
  readonly label: string
  readonly readOnly: true
}

interface StoredGrant extends MacFilesGrant {
  readonly scope: string
  readonly device: number
  readonly inode: number
}

/** Grant state shown to the Cloud chat. */
export interface MacFilesStatus {
  readonly granted: boolean
  readonly readOnly: true
  readonly folder?: string
}

/** One bounded search hit. */
export interface MacFilesSearchMatch {
  readonly path: string
  readonly line: number
  readonly text: string
}

/** Bounded search response. */
export interface MacFilesSearchResult {
  readonly folder: string
  readonly query: string
  readonly matches: readonly MacFilesSearchMatch[]
  readonly filesScanned: number
  readonly truncated: boolean
}

/** One bounded read window. */
export interface MacFilesReadResult {
  readonly folder: string
  readonly path: string
  readonly offset: number
  readonly lines: readonly { readonly number: number; readonly text: string }[]
  readonly totalLines: number
  readonly truncated: boolean
}

/** Native operations and limits owned by the Electron shell. */
export interface MacFilesServiceOptions {
  /**
   * Mac-only folder choice. The owner can use a validated Obsidian vault or
   * choose another folder; returning undefined means the owner cancelled.
   */
  readonly pickFolder: (request: MacFilesSelectionRequest) => Promise<string | undefined>
  /** Native confirmation of the exact canonical folder, scope, and purpose. */
  readonly confirm: (folder: string, purpose: string | undefined, scope: string) => Promise<boolean>
  readonly maxMatches?: number
  readonly maxFiles?: number
  readonly maxSearchFileBytes?: number
  readonly maxReadBytes?: number
  readonly maxReadLines?: number
  readonly maxSearchMs?: number
  /** Deterministic test seam after content is read and before the final identity check. */
  readonly beforeContentCheck?: () => Promise<void>
}

/** Owner-visible context for one native Mac folder selection. */
export interface MacFilesSelectionRequest {
  /** Purpose text supplied by Cloud; shown to the owner as context only. */
  readonly purpose?: string
  /** Per-chat scope that will own the grant. */
  readonly scope: string
}

/** One pending operation pulled by the Desktop. */
export interface MacFilesRelayRequest {
  readonly id: string
  readonly scope: string
  readonly operation: 'grant' | 'read' | 'revoke' | 'search' | 'status'
  readonly payload: {
    readonly purpose?: string
    readonly query?: string
    readonly path?: string
    readonly offset?: number
    readonly limit?: number
  }
}

/** Result posted back for one pending operation. */
export interface MacFilesRelayResult {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { readonly code: string; readonly message: string }
}

/** Fetch and retry seams for the Cloud relay loop. */
export interface MacFilesRelayOptions {
  readonly fetch?: typeof fetch
  readonly retryMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function scopeOf(value: unknown): string {
  if (typeof value !== 'string' || !SCOPE_PATTERN.test(value)) {
    throw new MacFilesError('invalid-request', 'A valid Cloud chat scope is required.')
  }
  return value
}

function stringField(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\0')) {
    throw new MacFilesError('invalid-request', `${name} must be a non-empty string of at most ${String(max)} characters.`)
  }
  return value
}

function optionalInteger(value: unknown, name: string, minimum: number, maximum: number): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new MacFilesError('invalid-request', `${name} must be an integer between ${String(minimum)} and ${String(maximum)}.`)
  }
  return value
}

function relativePath(root: string, target: string): string {
  return relative(root, target).split(sep).join('/')
}

function assertContained(root: string, target: string): void {
  const rel = relative(root, target)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new MacFilesError('out-of-scope', 'That path is outside the granted Mac folder and was rejected.')
  }
}

function textFile(name: string): boolean {
  const dot = name.lastIndexOf('.')
  return dot >= 0 && TEXT_EXTENSIONS.has(name.slice(dot).toLowerCase())
}

function boundedLine(line: string): string {
  if (line.length <= MAX_SNIPPET_CHARS) return line
  return `${line.slice(0, MAX_SNIPPET_CHARS)}…`
}

const FILE_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

interface ContainedFile {
  readonly handle: FileHandle
  readonly path: string
  readonly target: string
  readonly device: number
  readonly inode: number
  readonly size: number
}

function sameIdentity(left: Pick<Stats, 'dev' | 'ino'>, right: Pick<Stats, 'dev' | 'ino'>): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

async function readBounded(handle: FileHandle, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = []
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes))
  let total = 0
  while (total < maxBytes) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, maxBytes - total), total)
    if (bytesRead === 0) break
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)))
    total += bytesRead
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

/**
 * Read-only, in-process Mac folder service. The Electron shell supplies the
 * native dialogs; only the authenticated Desktop relay calls these methods.
 */
export class MacFilesService {
  private grant: StoredGrant | undefined
  private granting: { readonly scope: string; readonly promise: Promise<MacFilesGrant> } | undefined
  private generation = 0

  /** @param options - native operations and bounds. */
  constructor(private readonly options: MacFilesServiceOptions) {}

  /**
   * Read grant state for one Cloud chat scope.
   * @param scope - random per-chat scope.
   * @returns the grant, or an unqualified absence that never reveals another chat's folder.
   */
  status(scope: string): MacFilesStatus {
    const requested = scopeOf(scope)
    return this.grant === undefined || this.grant.scope !== requested
      ? { granted: false, readOnly: true }
      : { granted: true, readOnly: true, folder: this.grant.folder }
  }

  /**
   * Ask the owner to choose and confirm one folder.
   * @param scope - random per-chat scope bound to the grant.
   * @param purpose - optional owner-visible reason supplied by the Cloud chat.
   * @returns the active read-only grant.
   */
  grantFromOwner(scope: string, purpose?: string): Promise<MacFilesGrant> {
    const requested = scopeOf(scope)
    if (purpose !== undefined) stringField(purpose, 'purpose', 500)
    if (this.grant !== undefined) {
      if (this.grant.scope !== requested) {
        return Promise.reject(new MacFilesError('grant-held',
          'Another Cloud chat already has a Mac folder grant. Revoke it from the Mac menu before granting this chat.'))
      }
      return Promise.resolve(this.publicGrant(this.grant))
    }
    if (this.granting !== undefined) {
      if (this.granting.scope !== requested) {
        return Promise.reject(new MacFilesError('grant-held',
          'Another Cloud chat is already requesting a Mac folder. Wait for that request to finish or cancel it.'))
      }
      return this.granting.promise
    }
    const promise = this.grantOnce(requested, purpose).finally(() => {
      if (this.granting?.promise === promise) this.granting = undefined
    })
    this.granting = { scope: requested, promise }
    return promise
  }

  private async grantOnce(scope: string, purpose?: string): Promise<MacFilesGrant> {
    const generation = this.generation
    const selection = purpose === undefined ? { scope } : { scope, purpose }
    const picked = await this.options.pickFolder(selection)
    if (picked === undefined) {
      throw new MacFilesError('cancelled', 'The owner cancelled Mac folder selection.')
    }
    let folder: string
    let device: number
    let inode: number
    try {
      folder = await realpath(picked)
      const info = await stat(folder)
      if (!info.isDirectory()) throw new MacFilesError('invalid-request', 'Select a folder, not a file.')
      device = info.dev
      inode = info.ino
    } catch (error) {
      if (error instanceof MacFilesError) throw error
      throw new MacFilesError('invalid-request', 'The selected folder is no longer available.')
    }
    const filesystemRoot = parse(folder).root
    const home = await realpath(homedir()).catch(() => undefined)
    if (folder === filesystemRoot || folder === home) {
      throw new MacFilesError('invalid-request', 'Select a specific folder, not the filesystem or your home folder.')
    }
    if (!await this.options.confirm(folder, purpose, scope)) {
      throw new MacFilesError('denied', 'The owner did not allow read-only access to that Mac folder.')
    }
    if (generation !== this.generation) {
      throw new MacFilesError('cancelled', 'Mac folder access was revoked while the confirmation was open.')
    }
    this.grant = {
      scope,
      folder,
      label: basename(folder) || folder,
      readOnly: true,
      device,
      inode,
    }
    return this.publicGrant(this.grant)
  }

  private publicGrant(grant: MacFilesGrant): MacFilesGrant {
    return { folder: grant.folder, label: grant.label, readOnly: true }
  }

  /**
   * Revoke the active grant, or only the grant owned by one scope.
   * @param scope - when supplied, another chat's grant is left untouched.
   * @returns Whether a matching grant existed.
   */
  revoke(scope?: string): boolean {
    const requested = scope === undefined ? undefined : scopeOf(scope)
    const ownsGrant = this.grant !== undefined && (requested === undefined || this.grant.scope === requested)
    const ownsPending = this.granting !== undefined && (requested === undefined || this.granting.scope === requested)
    if (!ownsGrant && !ownsPending) return false
    this.grant = undefined
    this.generation += 1
    return ownsGrant
  }

  private requireGrant(scope: string): StoredGrant {
    const requested = scopeOf(scope)
    if (this.grant === undefined || this.grant.scope !== requested) {
      throw new MacFilesError('no-grant', 'No Mac folder is granted. It may have been revoked. Ask the owner to grant a folder first.')
    }
    return this.grant
  }

  private assertGrantCurrent(grant: StoredGrant): void {
    if (this.grant !== grant) {
      throw new MacFilesError('no-grant', 'Mac folder access was revoked during the request; no content was returned.')
    }
  }

  private async assertRoot(grant: StoredGrant): Promise<void> {
    let canonical: string | undefined
    let info: Stats
    try {
      canonical = await realpath(grant.folder)
      info = await stat(canonical)
    } catch {
      throw new MacFilesError('out-of-scope', 'The granted Mac folder changed during the request; no content was returned.')
    }
    if (canonical !== grant.folder || info.dev !== grant.device || info.ino !== grant.inode) {
      throw new MacFilesError('out-of-scope', 'The granted Mac folder changed during the request; no content was returned.')
    }
  }

  private async openContainedFile(grant: StoredGrant, requested: string): Promise<ContainedFile> {
    if (isAbsolute(requested)) {
      throw new MacFilesError('out-of-scope', 'Use a path relative to the granted Mac folder.')
    }
    const candidate = resolve(grant.folder, requested)
    assertContained(grant.folder, candidate)
    let target: string
    try {
      target = await realpath(candidate)
    } catch {
      throw new MacFilesError('not-found', 'That file is not present in the granted Mac folder.')
    }
    assertContained(grant.folder, target)
    await this.assertRoot(grant)
    let handle: FileHandle
    try {
      handle = await open(candidate, FILE_OPEN_FLAGS)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ELOOP') {
        throw new MacFilesError('out-of-scope', 'Symbolic links are not followed inside the granted Mac folder.')
      }
      throw new MacFilesError('not-found', 'That file is not present in the granted Mac folder.')
    }
    try {
      const info = await handle.stat()
      if (!info.isFile()) throw new MacFilesError('not-a-file', 'That path is not a regular file.')
      const pathInfo = await stat(target)
      if (!sameIdentity(info, pathInfo)) {
        throw new MacFilesError('out-of-scope', 'The file changed while it was being opened; no content was returned.')
      }
      await this.assertRoot(grant)
      return {
        handle,
        path: relativePath(grant.folder, target),
        target,
        device: info.dev,
        inode: info.ino,
        size: info.size,
      }
    } catch (error) {
      await handle.close()
      throw error
    }
  }

  private async revalidateFile(grant: StoredGrant, file: ContainedFile): Promise<void> {
    await this.assertRoot(grant)
    let info: Stats
    let target: string
    try {
      info = await lstat(file.target)
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new MacFilesError('out-of-scope', 'The file changed during the request; no content was returned.')
      }
      target = await realpath(file.target)
      assertContained(grant.folder, target)
    } catch (error) {
      if (error instanceof MacFilesError) throw error
      throw new MacFilesError('out-of-scope', 'The file changed during the request; no content was returned.')
    }
    let realInfo: Stats
    try {
      realInfo = await stat(target)
    } catch {
      throw new MacFilesError('out-of-scope', 'The file changed during the request; no content was returned.')
    }
    if (!sameIdentity(realInfo, { dev: file.device, ino: file.inode }) || target !== file.target) {
      throw new MacFilesError('out-of-scope', 'The file changed during the request; no content was returned.')
    }
  }

  /**
   * Search the granted folder for matching lines.
   * @param scope - random per-chat scope.
   * @param query - case-insensitive text to find.
   * @returns bounded matching snippets.
   */
  async search(scope: string, query: string): Promise<MacFilesSearchResult> {
    const grant = this.requireGrant(scope)
    const needle = stringField(query, 'query', MAX_QUERY_CHARS).toLowerCase()
    const maxMatches = this.options.maxMatches ?? MAC_FILES_MAX_MATCHES
    const maxFiles = this.options.maxFiles ?? MAC_FILES_MAX_FILES
    const maxFileBytes = this.options.maxSearchFileBytes ?? MAC_FILES_MAX_SEARCH_FILE_BYTES
    const deadline = Date.now() + (this.options.maxSearchMs ?? MAC_FILES_MAX_SEARCH_MS)
    const matches: MacFilesSearchMatch[] = []
    const matchedFiles = new Map<string, ContainedFile>()
    let filesScanned = 0
    let truncated = false
    const queue: { readonly directory: string; readonly depth: number }[] = [{ directory: grant.folder, depth: 0 }]

    while (queue.length > 0) {
      if (Date.now() > deadline || matches.length >= maxMatches) {
        truncated = true
        break
      }
      const current = queue.shift()
      if (current === undefined) break
      let handle
      try {
        handle = await opendir(current.directory)
      } catch {
        continue
      }
      try {
        for await (const entry of handle) {
          if (Date.now() > deadline || matches.length >= maxMatches) {
            truncated = true
            break
          }
          if (entry.isSymbolicLink()) continue
          const full = join(current.directory, entry.name)
          if (entry.isDirectory()) {
            if (current.depth < MAX_DEPTH && !IGNORED_DIRECTORIES.has(entry.name)) {
              queue.push({ directory: full, depth: current.depth + 1 })
            }
            continue
          }
          if (!entry.isFile() || !textFile(entry.name)) continue
          filesScanned += 1
          if (filesScanned > maxFiles) {
            truncated = true
            break
          }
          let file: ContainedFile
          try {
            file = await this.openContainedFile(grant, relativePath(grant.folder, full))
          } catch (error) {
            if (error instanceof MacFilesError && error.code === 'out-of-scope') throw error
            continue
          }
          try {
            if (file.size > maxFileBytes) continue
            const content = await readBounded(file.handle, maxFileBytes)
            if (content.includes('\0')) continue
            const lines = content.split(/\r?\n/u)
            let found = false
            for (let index = 0; index < lines.length && matches.length < maxMatches; index += 1) {
              const line = lines[index] ?? ''
              if (!line.toLowerCase().includes(needle)) continue
              matches.push({ path: file.path, line: index + 1, text: boundedLine(line) })
              found = true
            }
            if (found) matchedFiles.set(file.path, file)
          } catch (error) {
            if (error instanceof MacFilesError && error.code === 'out-of-scope') throw error
          } finally {
            await file.handle.close()
          }
        }
      } catch (error) {
        // An unreadable directory is skipped; a containment failure is not.
        if (error instanceof MacFilesError) throw error
      }
    }

    await this.options.beforeContentCheck?.()
    this.assertGrantCurrent(grant)
    await this.assertRoot(grant)
    for (const file of matchedFiles.values()) await this.revalidateFile(grant, file)
    this.assertGrantCurrent(grant)
    return { folder: grant.folder, query, matches, filesScanned, truncated }
  }

  /**
   * Read one bounded window inside the granted folder.
   * @param scope - random per-chat scope.
   * @param requested - path relative to the granted folder.
   * @param offset - 1-based first line.
   * @param limit - maximum lines to return.
   * @returns the bounded read window.
   */
  async read(scope: string, requested: string, offset?: number, limit?: number): Promise<MacFilesReadResult> {
    const grant = this.requireGrant(scope)
    const path = stringField(requested, 'path', MAX_PATH_CHARS)
    const first = optionalInteger(offset, 'offset', 1, 100_000_000) ?? 1
    const maxLines = Math.min(optionalInteger(limit, 'limit', 1, this.options.maxReadLines ?? MAC_FILES_MAX_READ_LINES)
      ?? this.options.maxReadLines ?? MAC_FILES_MAX_READ_LINES,
    this.options.maxReadLines ?? MAC_FILES_MAX_READ_LINES)
    const file = await this.openContainedFile(grant, path)
    try {
      if (file.size > MAC_FILES_MAX_SEARCH_FILE_BYTES) {
        throw new MacFilesError('too-large', 'That file is too large for a read; use search to find relevant lines instead.')
      }
      const content = await readBounded(file.handle, MAC_FILES_MAX_SEARCH_FILE_BYTES)
      if (content.includes('\0')) {
        throw new MacFilesError('unsupported', 'That file is not UTF-8 text.')
      }
      const allLines = content.split(/\r?\n/u)
      const maxBytes = this.options.maxReadBytes ?? MAC_FILES_MAX_READ_BYTES
      const selected: { readonly number: number; readonly text: string }[] = []
      let bytes = 0
      let truncated = first - 1 + maxLines < allLines.length
      for (let index = first - 1; index < allLines.length && selected.length < maxLines; index += 1) {
        const raw = allLines[index] ?? ''
        const text = raw.length > MAX_LINE_CHARS ? raw.slice(0, MAX_LINE_CHARS) : raw
        const size = Buffer.byteLength(text, 'utf8') + 1
        if (bytes + size > maxBytes) {
          truncated = true
          break
        }
        selected.push({ number: index + 1, text })
        bytes += size
      }
      await this.options.beforeContentCheck?.()
      this.assertGrantCurrent(grant)
      await this.revalidateFile(grant, file)
      this.assertGrantCurrent(grant)
      return {
        folder: grant.folder,
        path: file.path,
        offset: first,
        lines: selected,
        totalLines: allLines.length,
        truncated,
      }
    } finally {
      await file.handle.close()
    }
  }
}

/**
 * Pull pending scoped operations over the existing authenticated Cloud
 * connection and post only their results. A relay-id change revokes grants
 * created against an earlier Cloud Host process.
 */
class MacFilesRelayLoop {
  private controller: AbortController | undefined
  private running: Promise<void> | undefined
  private generation = 0
  private origin: string | undefined
  private cookie: string | undefined

  /**
   * @param service - in-process Mac folder service.
   * @param options - fetch and retry seams.
   */
  constructor(private readonly service: MacFilesService, private readonly options: MacFilesRelayOptions = {}) {}

  /**
   * Start polling one Cloud origin.
   * @param origin - authenticated local-forward origin.
   * @param cookie - owner session cookie.
   * @param signal - connection lifetime.
   */
  start(origin: string, cookie: string, signal: AbortSignal): void {
    this.service.revoke()
    this.origin = origin
    this.cookie = cookie
    this.generation += 1
    const generation = this.generation
    this.controller?.abort()
    const controller = new AbortController()
    this.controller = controller
    const combined = AbortSignal.any([signal, controller.signal])
    this.running = this.loop(origin, cookie, combined, generation).finally(() => {
      if (this.controller === controller) this.controller = undefined
      if (generation === this.generation) this.service.revoke()
    })
  }

  /** Stop polling and wait for the owned loop to leave. */
  async stop(): Promise<void> {
    const generation = ++this.generation
    const origin = this.origin
    const cookie = this.cookie
    this.origin = undefined
    this.cookie = undefined
    const controller = this.controller
    this.controller = undefined
    controller?.abort()
    const running = this.running
    this.running = undefined
    if (running !== undefined) await running.catch(() => {})
    if (generation === this.generation && origin !== undefined && cookie !== undefined) {
      await this.notifyClosed(origin, cookie)
    }
  }

  private async loop(origin: string, cookie: string, signal: AbortSignal, generation: number): Promise<void> {
    let relayId: string | undefined
    while (!signal.aborted) {
      try {
        const response = await this.post(origin, '/api/mac-files/next', cookie, {}, signal, NEXT_TIMEOUT_MS)
        if (response.status === 204) continue
        if (!response.ok) {
          await this.pause(signal)
          continue
        }
        const body: unknown = await response.json()
        if (!isRecord(body) || typeof body.relayId !== 'string') {
          await this.pause(signal)
          continue
        }
        if (body.relayId !== relayId) {
          relayId = body.relayId
          this.service.revoke()
        }
        const request = body.request
        if (request === null || request === undefined) continue
        if (!isRecord(request) || typeof request.id !== 'string') continue
        const result = await this.handle(request)
        try {
          const resultResponse = await this.post(origin, '/api/mac-files/result', cookie,
            { id: request.id, ...result }, signal, RESULT_TIMEOUT_MS)
          if (!resultResponse.ok) this.revokeFailedGrant(request)
        } catch (error) {
          this.revokeFailedGrant(request)
          throw error
        }
      } catch {
        await this.pause(signal)
      }
    }
    if (generation === this.generation) {
      this.service.revoke()
      await this.notifyClosed(origin, cookie)
    }
  }

  private async handle(request: Record<string, unknown>): Promise<MacFilesRelayResult> {
    try {
      const scope = scopeOf(request.scope)
      const operation = request.operation
      const payload = isRecord(request.payload) ? request.payload : {}
      switch (operation) {
        case 'grant': {
          const purpose = payload.purpose === undefined ? undefined : stringField(payload.purpose, 'purpose', 500)
          return { ok: true, value: await this.service.grantFromOwner(scope, purpose) }
        }
        case 'search':
          return { ok: true, value: await this.service.search(scope, stringField(payload.query, 'query', MAX_QUERY_CHARS)) }
        case 'read':
          return {
            ok: true,
            value: await this.service.read(scope, stringField(payload.path, 'path', MAX_PATH_CHARS),
              optionalInteger(payload.offset, 'offset', 1, 100_000_000),
              optionalInteger(payload.limit, 'limit', 1, MAC_FILES_MAX_READ_LINES)),
          }
        case 'status':
          return { ok: true, value: this.service.status(scope) }
        case 'revoke':
          return { ok: true, value: { revoked: this.service.revoke(scope) } }
        default:
          throw new MacFilesError('invalid-request', 'Unknown Mac Files operation.')
      }
    } catch (error) {
      if (error instanceof MacFilesError) {
        return { ok: false, error: { code: error.code, message: error.message } }
      }
      return { ok: false, error: { code: 'internal', message: 'The Mac could not complete the request.' } }
    }
  }

  private revokeFailedGrant(request: Record<string, unknown>): void {
    if (request.operation !== 'grant' || typeof request.scope !== 'string') return
    try {
      this.service.revoke(request.scope)
    } catch {
      // An invalid scope was already rejected; no grant can exist for it.
    }
  }

  private post(
    origin: string,
    path: string,
    cookie: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<Response> {
    const doFetch = this.options.fetch ?? fetch
    const timeout = AbortSignal.timeout(timeoutMs)
    return doFetch(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([signal, timeout]),
    })
  }

  private pause(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, this.options.retryMs ?? DEFAULT_RETRY_MS)
      signal.addEventListener('abort', done, { once: true })
    })
  }

  private async notifyClosed(origin: string, cookie: string): Promise<void> {
    try {
      await this.post(origin, '/api/mac-files/closed', cookie, {}, AbortSignal.timeout(CLOSED_TIMEOUT_MS), CLOSED_TIMEOUT_MS)
    } catch {
      // Best effort: the Host also rejects pending work on its own deadline.
    }
  }
}

/** Combined Mac service and Cloud relay owned by the Electron shell. */
export class MacFilesHost {
  /** In-process Mac folder service. */
  readonly service: MacFilesService
  private readonly relay: MacFilesRelayLoop

  /**
   * @param options - native folder operations and limits.
   * @param relayOptions - fetch and retry seams for tests.
   */
  constructor(options: MacFilesServiceOptions, relayOptions: MacFilesRelayOptions = {}) {
    this.service = new MacFilesService(options)
    this.relay = new MacFilesRelayLoop(this.service, relayOptions)
  }

  /**
   * Start pulling pending operations from one authenticated Cloud connection.
   * @param origin - existing Cloud local-forward origin.
   * @param cookie - authenticated owner session cookie.
   * @param signal - connection lifetime.
   */
  startRelay(origin: string, cookie: string, signal: AbortSignal): void {
    this.relay.start(origin, cookie, signal)
  }

  /** Stop pulling and revoke any grant. */
  detach(): void {
    void this.relay.stop()
    this.service.revoke()
  }

  /** Revoke the current grant. @returns Whether one existed. */
  revoke(): boolean {
    return this.service.revoke()
  }

  /** Stop the relay and revoke any grant. */
  async stop(): Promise<void> {
    await this.relay.stop()
    this.service.revoke()
  }
}
