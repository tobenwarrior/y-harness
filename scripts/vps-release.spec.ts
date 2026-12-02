import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it.skipIf(process.platform === 'win32').each([
  ['release approval and rollback', './vps-release-test.py'],
  ['Cloud broker registration, restart, and workload admission', './vps-admission-broker-test.py'],
  ['Cloud Host and broker wire compatibility', './cloud-admission-cross-language-test.py'],
])('verifies %s', (_name, path) => {
  const suite = fileURLToPath(new URL(path, import.meta.url))
  const result = spawnSync('python3', ['-B', suite], { encoding: 'utf8', timeout: 10_000 })
  expect(result.error).toBeUndefined()
  expect(result.signal).toBeNull()
  expect(result.status, result.stderr).toBe(0)
})
