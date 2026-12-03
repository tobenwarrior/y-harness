/** Reject one ambiguous origin label from maintained tracked files. */

import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { historicalSchemaRegion } from './historical-schema-region.ts'

const root = resolve(import.meta.dirname, '..')
const blockedTerm = 'prove' + 'nance'
const excludedPrefixes = ['vendor/', '.agents/notes/archived/'] as const

/** One blocked term occurrence in a tracked path or text line. */
export interface ConcreteTermViolation {
  /** Repository-relative tracked path. */
  file: string
  /** One-based source line, or null when the path contains the term. */
  line: number | null
}

function isExcluded(file: string): boolean {
  return excludedPrefixes.some(prefix => file.startsWith(prefix))
    // Release snapshots retain the identifiers present in their pinned source;
    // historical-format pairing records key sections by those identifiers' headings.
    || /^docs\/persistence-changes\/releases\/dsh-v\d+\.\d+\.\d+-(?:alpha|rc)\.\d+\.schema\.json$/u.test(file)
    || /^docs\/persistence-changes\/historical-formats\/v(?:0|[1-9]\d*)\.(?:schema\.json|i18n\.yaml)$/u.test(file)
}

function containsBlockedTerm(value: string): boolean {
  return value.normalize('NFKC').toLowerCase().includes(blockedTerm)
}

// The pinned Claude SDK exposes this exact wire key. Only its syntax nodes in
// these audited boundary files are exempt, never comments, strings or prose.
const claudeWireFiles = new Set([
  'packages/session/coding-session/src/claude-source-worker.ts',
  'packages/session/coding-session/tests/claude-source-worker.e2e.ts',
  'packages/session/coding-session/tests/claude-sequential-source.spec.ts',
  'packages/session/coding-session/tests/claude-sequential-policy.spec.ts',
])

// This pinned GitHub Action has a required wire identity. Only its exact
// `uses:` value is exempt, never comments, labels, or other workflow text.
const githubActionWireValues = new Map([
  ['.github/workflows/cloud-release.yml', `actions/attest-build-${blockedTerm}@e8998f949152b193b063cb0ec769d69d929409be`],
])

function maskClaudeWireField(file: string, source: string): string {
  if (!claudeWireFiles.has(file)) return source
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const ranges: Array<[number, number]> = []
  function visit(node: ts.Node): void {
    if ((ts.isPropertyAssignment(node) || ts.isPropertyAccessExpression(node))
      && ts.isIdentifier(node.name) && node.name.text === blockedTerm
      && node.name.getText(tree) === blockedTerm) {
      ranges.push([node.name.getStart(tree), node.name.end])
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  let masked = source
  for (const [start, end] of ranges.reverse()) {
    masked = masked.slice(0, start) + ' '.repeat(end - start) + masked.slice(end)
  }
  return masked
}

function maskGithubActionWireValue(file: string, source: string): string {
  const identity = githubActionWireValues.get(file)
  if (identity === undefined) return source
  return source.split(/\r?\n/u).map((line) => {
    const match = /^\s*(?:-\s*)?uses:\s+(\S+)(?:\s+#.*)?$/u.exec(line)
    if (match?.[1] !== identity) return line
    return line.replace(identity, identity.replace(blockedTerm, ' '.repeat(blockedTerm.length)))
  }).join('\n')
}

/**
 * Find the blocked term in one maintained tracked file.
 * @param file - repository-relative tracked path.
 * @param source - text contents or symlink target.
 * @returns violations outside vendored sources, frozen Agent Notes, historical schemas and their checked generated regions.
 */
export function findConcreteTermViolations(file: string, source: string): ConcreteTermViolation[] {
  if (isExcluded(file)) return []
  const violations: ConcreteTermViolation[] = []
  if (containsBlockedTerm(file)) violations.push({ file, line: null })
  const lines = maskGithubActionWireValue(file, maskClaudeWireField(file, source)).split(/\r?\n/u)
  const schemaRegion = historicalSchemaRegion(file, source)
  for (const [index, line] of lines.entries()) {
    if (schemaRegion !== undefined && index >= schemaRegion[0] && index < schemaRegion[1]) continue
    if (containsBlockedTerm(line)) violations.push({ file, line: index + 1 })
  }
  return violations
}

function trackedFiles(repoRoot: string): string[] {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\0')
    .filter(file => file !== '')
  if (!files.includes('AGENTS.md')
    || !files.some(file => file.startsWith('packages/'))
    || !files.some(file => file.startsWith('docs/'))
    || !files.some(file => file.startsWith('vendor/'))
    || !files.some(file => file.startsWith('.agents/notes/archived/'))) {
    throw new Error('verify-concrete-terms: tracked-file discovery omitted a required repository area')
  }
  return files
}

/**
 * Read one tracked file without following a symlink to its target.
 * @param repoRoot - Repository root containing the tracked path.
 * @param file - Repository-relative tracked path.
 * @returns File text, the symlink target, or undefined when the path is absent or not a file.
 */
export function readTrackedSource(repoRoot: string, file: string): string | undefined {
  const path = resolve(repoRoot, file)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat === undefined) return undefined
  if (stat.isSymbolicLink()) return readlinkSync(path)
  return stat.isFile() ? readFileSync(path, 'utf8') : undefined
}

function scanRepository(repoRoot: string): ConcreteTermViolation[] {
  const violations: ConcreteTermViolation[] = []
  for (const file of trackedFiles(repoRoot)) {
    const source = readTrackedSource(repoRoot, file)
    if (source === undefined) continue
    violations.push(...findConcreteTermViolations(file, source))
  }
  return violations
}

const invokedPath = process.argv[1]
const isMain = invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href
if (isMain) {
  const violations = scanRepository(root)
  if (violations.length === 0) {
    console.log(`verify-concrete-terms: maintained tracked files contain no forbidden ${blockedTerm} outside audited boundaries.`)
  } else {
    console.error(`verify-concrete-terms: ${blockedTerm} is forbidden; name the exact source, field, identity, or evidence:`)
    for (const violation of violations) {
      console.error(violation.line === null
        ? `  ${violation.file} (path)`
        : `  ${violation.file}:${String(violation.line)}`)
    }
    process.exitCode = 1
  }
}
