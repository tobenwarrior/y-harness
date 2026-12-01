import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import ts from 'typescript'
import {
  CLIENT_BUILD_RECORD_PATH,
  CLIENT_BUILD_PROFILE_SELECTOR,
  clientBuildProcessEnvironment,
  repositoryClientBuildEnvironment,
  resolveClientBuildEnvironment,
  writeClientBuildRecord,
} from './client-build-environment.ts'
import { pnpmInvocation } from './pnpm-invocation.ts'

const root = process.cwd()
const tsc = resolve(root, 'node_modules/typescript/bin/tsc')
const cli = parseArgs({ options: { 'checks-only': { type: 'boolean' } }, allowPositionals: false })
const clientEnv = resolveClientBuildEnvironment(
  repositoryClientBuildEnvironment(root, process.env),
  process.env[CLIENT_BUILD_PROFILE_SELECTOR],
)
const env = clientBuildProcessEnvironment(process.env, clientEnv)
const scratch = mkdtempSync(join(tmpdir(), 'yh-build-speed-prototype-'))
const faces = ['host', 'client']

function checkedSpawn(command, args) {
  const result = spawnSync(command, args, { env, cwd: root, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited ${String(result.status ?? result.signal)}`)
}

function pnpm(args) {
  const invocation = pnpmInvocation(args, env)
  checkedSpawn(invocation.command, invocation.args)
}

function emitProjectReferences(face) {
  const aggregate = resolve(root, `tsconfig.${face}.json`)
  const { config, error } = ts.readConfigFile(aggregate, ts.sys.readFile)
  if (error !== undefined) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'))
  const output = join(scratch, `tsconfig.${face}.emit.json`)
  const references = config.references.map((reference) => ({
    ...reference,
    path: resolve(dirname(aggregate), reference.path),
  }))
  writeFileSync(output, JSON.stringify({ files: [], references }))
  checkedSpawn(process.execPath, ['--max-old-space-size=5120', tsc, '-b', output])
}

function checkAggregate(face) {
  return new Promise((done) => {
    const processCheck = spawn(process.execPath, [
      '--max-old-space-size=4096', tsc, '-p', `tsconfig.${face}.json`,
      '--tsBuildInfoFile', join(scratch, `${face}.tsbuildinfo`),
    ], { env, cwd: root, stdio: 'inherit' })
    processCheck.once('error', (error) => done(`${face}: ${error.message}`))
    processCheck.once('close', (status, signal) => done(status === 0 ? null : `${face}: ${String(status ?? signal)}`))
  })
}

const started = performance.now()
try {
  if (!cli.values['checks-only']) {
    rmSync(resolve(root, CLIENT_BUILD_RECORD_PATH), { force: true })
    pnpm(['run', 'build:native-system'])
    for (const face of faces) {
      emitProjectReferences(face)
      pnpm(['exec', 'tsdown', '--config-loader', 'native', `--env.DSH_BUILD_FACE`, face])
      if (face === 'host') pnpm(['--filter', '@yharness/desktop', 'run', 'bundle'])
    }
  }
  const checksStarted = performance.now()
  const checks = (await Promise.all(faces.map(checkAggregate))).filter((problem) => problem !== null)
  if (checks.length > 0) throw new Error(`Type verification failed (${checks.join(', ')})`)
  console.log(`Cloud aggregate checks passed in ${((performance.now() - checksStarted) / 1000).toFixed(2)}s`)
  if (!cli.values['checks-only']) {
    pnpm(['run', 'build:web'])
    const record = writeClientBuildRecord(root, clientEnv)
    console.log(`Cloud prototype recorded ${record.artifacts.fileCount} assets`)
  }
  console.log(`Cloud build prototype passed in ${((performance.now() - started) / 1000).toFixed(2)}s`)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
