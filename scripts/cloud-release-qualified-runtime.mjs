/** Boot the packed Cloud release with the build's frozen dependencies and no workspace sources. */
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, constants, cpSync, existsSync, globSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'

const webRequire = createRequire(new URL('../apps/web/package.json', import.meta.url))
const { chromium } = webRequire('playwright')
const missingModule = '@yharness/cloud-qualification-missing-dependency'

function copyFrozenDependencies(source, target) {
  // Preserve pnpm's relative workspace links and native dependency binaries.
  const dependencies = globSync([
    'node_modules', 'apps/*/node_modules', 'packages/*/*/node_modules', 'vendor/*/node_modules',
    'native/*/node_modules', 'native/*/packages/*/node_modules',
  ], { cwd: source }).filter(path => !path.startsWith('apps/desktop/'))
  for (const path of dependencies) {
    const destination = join(target, path)
    mkdirSync(dirname(destination), { recursive: true })
    cpSync(join(source, path), destination, {
      recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
    })
  }
}

async function withRuntime(release, profile, verify) {
  const child = spawn(process.execPath, [join(release, 'apps/cli/lib/bin.js'), '--profile', 'web', '--no-open', '--port', '0'], {
    cwd: release,
    env: {
      PATH: process.env.PATH, HOME: profile, YH_HOME: join(profile, 'harness'),
      DSH_TELEMETRY_DISABLED: '1', LANG: 'en_US.UTF-8', NO_COLOR: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  let finish
  const closed = new Promise(resolveClosed => { finish = resolveClosed })
  child.once('close', finish)
  let timeout
  try {
    const url = await new Promise((ready, reject) => {
      timeout = setTimeout(() => reject(new Error('Cloud runtime readiness timed out')), 60_000)
      child.once('error', reject)
      child.once('close', code => reject(new Error(`Cloud runtime exited before readiness (${code})`)))
      const collect = chunk => {
        output = (output + String(chunk)).slice(-64_000)
        const match = /^yharness web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)[\s]/mu.exec(output)
        if (match !== null) ready(match[1])
      }
      child.stdout.on('data', collect)
      child.stderr.on('data', collect)
    })
    clearTimeout(timeout)
    const result = await verify(url)
    if (/ERR_MODULE_NOT_FOUND|Cannot find package/u.test(output)) throw new Error('Cloud startup could not resolve a runtime dependency')
    if (/skill-compound \(@yharness\/skill-compound\):/u.test(output)) throw new Error('Packaged Compound skills failed to load')
    return result
  } catch (error) {
    const message = `${error.message}\n${output}`.replace(/([?&]token=)[A-Za-z0-9_-]+/gu, '$1<redacted>')
    throw new Error(message)
  } finally {
    clearTimeout(timeout)
    const force = setTimeout(() => child.kill('SIGKILL'), 5_000)
    child.kill('SIGTERM')
    await closed
    clearTimeout(force)
  }
}

async function verifyWorkspace(url, profile, retainedSessionId) {
  const login = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) })
  const cookie = login.headers.get('set-cookie')?.split(';', 1)[0]
  if (login.status !== 303 || !cookie) throw new Error('Cloud sign-in failed')
  async function sessionRpc(method, args) {
    const response = await fetch(new URL(`/api/${method}`, url), {
      method: 'POST', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        type: 'client-request', rpcId: `cloud-deploy-${randomUUID()}`, method,
        payload: { args },
      }),
    })
    const result = response.ok ? (await response.json()).result : undefined
    if (result?.ok !== true) throw new Error(`Cloud updater ${method} failed (HTTP ${response.status})`)
    return result.value
  }
  const { items } = await sessionRpc('session/list', { _request: {} })
  if (!Array.isArray(items) || !items.every(item => item?.running === false)) {
    throw new Error('Cloud updater session list did not return idle sessions')
  }
  if (retainedSessionId !== undefined) {
    if (!items.some(item => item.sessionId === retainedSessionId && item.agentAvailable === false)) {
      throw new Error('Cloud updater did not restore the retained session as idle')
    }
    await verifyMacStatus(url, cookie, retainedSessionId)
    return retainedSessionId
  }
  const relayUrl = new URL('/api/mac-computer/admit', url)
  const permit = headers => fetch(relayUrl, {
    method: 'POST', signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ id: randomUUID() }),
  })
  const unauthorized = await permit({})
  if (unauthorized.status !== 401 && unauthorized.status !== 403) {
    throw new Error(`Mac Computer accepted an unauthenticated request (HTTP ${unauthorized.status})`)
  }
  const stale = await permit({ cookie })
  if (stale.status !== 409 || (await stale.json()).error !== 'stale-request') {
    throw new Error(`Mac Computer did not reject an unused execution permit (HTTP ${stale.status})`)
  }
  const macFilesStatusUrl = new URL('/api/mac-files/chat-status', url)
  const anonymousStatus = await fetch(macFilesStatusUrl, { signal: AbortSignal.timeout(15_000) })
  if (anonymousStatus.status !== 401 && anonymousStatus.status !== 403) {
    throw new Error(`Mac folder status accepted an unauthenticated request (HTTP ${anonymousStatus.status})`)
  }
  const missingSession = await fetch(macFilesStatusUrl, { headers: { cookie }, signal: AbortSignal.timeout(15_000) })
  if (missingSession.status !== 400 || (await missingSession.json()).error !== 'invalid-request') {
    throw new Error(`Mac folder status route did not reject a missing chat (HTTP ${missingSession.status})`)
  }
  const { sessionId } = await sessionRpc('session/create', { request: { cwd: profile } })
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('Cloud updater did not create a session')
  await sessionRpc('session/rename', { request: { sessionId, title: 'Mac status smoke check' } })
  await verifyMacStatus(url, cookie, sessionId)
  const browser = await chromium.launch({ headless: true, timeout: 30_000 })
  try {
    const page = await browser.newPage({ locale: 'en-US' })
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    await page.locator('button[data-yh-part="new-session"]').waitFor({ state: 'visible', timeout: 30_000 })
  } finally {
    await browser.close()
  }
  return sessionId
}

async function verifyMacStatus(url, cookie, sessionId) {
  const macFilesStatusUrl = new URL('/api/mac-files/chat-status', url)
  macFilesStatusUrl.searchParams.set('session', sessionId)
  const sessionStatus = await fetch(macFilesStatusUrl, { headers: { cookie }, signal: AbortSignal.timeout(15_000) })
  const status = sessionStatus.ok ? await sessionStatus.json() : undefined
  if (status?.online !== false || status.folder !== null) {
    throw new Error(`Mac folder status did not report an unpaired Mac for an ordinary chat (HTTP ${sessionStatus.status})`)
  }
}

const archive = process.argv[2]
if (archive === undefined) throw new Error('Pass the packed Cloud release archive')
const started = performance.now()
const release = mkdtempSync(join(tmpdir(), 'yh-cloud-built-'))
const profile = mkdtempSync(join(tmpdir(), 'yh-cloud-profile-'))
try {
  execFileSync('tar', ['-xzf', resolve(archive), '-C', release])
  copyFrozenDependencies(process.cwd(), release)
  if (!existsSync(join(release, 'apps/web/dist/index.html'))) throw new Error('Packed workspace is missing its web page')
  const sessionId = await withRuntime(release, profile, url => verifyWorkspace(url, profile))
  await withRuntime(release, profile, url => verifyWorkspace(url, profile, sessionId))
  const cli = join(release, 'apps/cli/lib/bin.js')
  appendFileSync(cli, `\nimport '${missingModule}';\n`)
  let rejected = false
  try {
    await withRuntime(release, profile, () => undefined)
  } catch (error) {
    if (!error.message.includes('ERR_MODULE_NOT_FOUND') || !error.message.includes(missingModule)) throw error
    rejected = true
  }
  if (!rejected) throw new Error('Cloud runtime smoke accepted a missing dependency')
  console.log(`Cloud smoke passed sign-in, session listing, retained-chat Mac status, workspace rendering, and missing dependency regression in ${Math.round(performance.now() - started)} ms`)
} finally {
  rmSync(profile, { recursive: true, force: true })
  rmSync(release, { recursive: true, force: true })
}
