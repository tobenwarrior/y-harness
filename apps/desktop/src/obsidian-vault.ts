/**
 * Mac-only Obsidian vault discovery for the owner's folder grant.
 *
 * Discovery reads only Obsidian's local vault list and folder metadata. It
 * never lists or reads vault contents. The selected path is canonicalized and
 * shown to the owner; Cloud purpose text is never used to choose a path.
 */

import type { Stats } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

const MAX_CONFIG_BYTES = 1024 * 1024

/** Why a conventional or configured Obsidian vault could not be offered. */
export type ObsidianVaultProblem =
  | 'config-invalid'
  | 'config-unreadable'
  | 'not-directory'
  | 'not-found'
  | 'not-vault'

/** A validated Obsidian vault and where its path came from. */
export interface ObsidianVault {
  readonly path: string
  readonly source: 'config' | 'convention'
}

/** Result of looking for the owner's local Obsidian vault. */
export type ObsidianVaultDiscovery =
  | { readonly state: 'ready'; readonly vault: ObsidianVault }
  | { readonly state: 'unavailable'; readonly problem: ObsidianVaultProblem }

/** Owner-visible context for one Cloud folder request. */
export interface MacFolderChoiceContext {
  /** Purpose text supplied by Cloud; displayed as context, never parsed as a path. */
  readonly purpose?: string
  /** Per-chat scope that will own the grant. */
  readonly scope: string
}

/** Native decisions supplied by the Electron shell. */
export interface MacFolderChoiceNative {
  /** Ask whether to use the validated vault, choose another folder, or cancel. */
  readonly chooseVault: (vault: ObsidianVault, context: MacFolderChoiceContext) => Promise<'cancel' | 'manual' | 'vault'>
  /** Explain why no vault is available, then choose a folder manually or cancel. */
  readonly chooseManual: (problem: ObsidianVaultProblem, context: MacFolderChoiceContext) => Promise<'cancel' | 'manual'>
  /** Native folder picker. Returning undefined means the owner cancelled. */
  readonly pickFolder: () => Promise<string | undefined>
}

/** Paths used to find a vault on this Mac. */
export interface ObsidianVaultOptions {
  /** Obsidian's local `obsidian.json` vault list. */
  readonly configFile: string
  /** Owner convention: `~/Documents/memory`. */
  readonly conventionPath: string
}

interface ConfiguredVault {
  readonly open: boolean
  readonly path: string
  readonly timestamp: number
}

interface VaultInspection {
  readonly canonical?: string
  readonly problem?: ObsidianVaultProblem
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function inspectVault(path: string): Promise<VaultInspection> {
  let canonical: string
  let info: Stats
  try {
    canonical = await realpath(path)
    info = await stat(canonical)
  } catch {
    return { problem: 'not-found' }
  }
  if (!info.isDirectory()) return { problem: 'not-directory' }
  try {
    const marker = await stat(join(canonical, '.obsidian'))
    if (!marker.isDirectory()) return { problem: 'not-vault' }
  } catch {
    return { problem: 'not-vault' }
  }
  return { canonical }
}

async function configuredVaults(configFile: string): Promise<{
  readonly paths: readonly string[]
  readonly problem?: ObsidianVaultProblem
}> {
  let info: Stats
  try {
    info = await stat(configFile)
  } catch {
    return { paths: [] }
  }
  if (!info.isFile() || info.size > MAX_CONFIG_BYTES) {
    return { paths: [], problem: 'config-invalid' }
  }
  let text: string
  try {
    text = await readFile(configFile, 'utf8')
  } catch {
    return { paths: [], problem: 'config-unreadable' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { paths: [], problem: 'config-invalid' }
  }
  if (!isRecord(parsed) || !isRecord(parsed.vaults)) {
    return { paths: [], problem: 'config-invalid' }
  }
  const found: ConfiguredVault[] = []
  for (const value of Object.values(parsed.vaults)) {
    if (!isRecord(value) || typeof value.path !== 'string') continue
    const path = value.path
    if (!isAbsolute(path) || path.includes('\0') || path.length > 4096) continue
    found.push({
      open: value.open === true,
      path,
      timestamp: typeof value.ts === 'number' && Number.isFinite(value.ts) ? value.ts : 0,
    })
  }
  found.sort((left, right) => Number(right.open) - Number(left.open) || right.timestamp - left.timestamp)
  return { paths: found.map(vault => vault.path) }
}

/**
 * Find one validated Obsidian vault without reading vault contents.
 *
 * The `~/Documents/memory` convention is checked first because it is the
 * owner's established vault location. A validated local Obsidian vault list is
 * the fallback. Only the path, directory metadata, and the `.obsidian` marker
 * are inspected.
 * @param options - local vault list and conventional vault path.
 * @returns a canonical vault, or a reason it could not be offered.
 */
export async function discoverObsidianVault(options: ObsidianVaultOptions): Promise<ObsidianVaultDiscovery> {
  const convention = await inspectVault(options.conventionPath)
  if (convention.canonical !== undefined) {
    return { state: 'ready', vault: { path: convention.canonical, source: 'convention' } }
  }

  const configured = await configuredVaults(options.configFile)
  for (const path of configured.paths) {
    const vault = await inspectVault(path)
    if (vault.canonical !== undefined) return { state: 'ready', vault: { path: vault.canonical, source: 'config' } }
  }
  const problem = convention.problem === undefined || convention.problem === 'not-found'
    ? configured.problem ?? 'not-found'
    : convention.problem
  return { state: 'unavailable', problem }
}

/**
 * Ask the owner to use a validated vault or choose a folder manually.
 * @param discovery - validated vault or unavailable reason.
 * @param context - Cloud chat scope and optional purpose text.
 * @param native - native dialogs and folder picker.
 * @returns the selected folder, or undefined when the owner cancelled.
 */
export async function chooseMacFolder(
  discovery: ObsidianVaultDiscovery,
  context: MacFolderChoiceContext,
  native: MacFolderChoiceNative,
): Promise<string | undefined> {
  if (discovery.state === 'unavailable') {
    if (await native.chooseManual(discovery.problem, context) === 'cancel') return undefined
    return native.pickFolder()
  }
  switch (await native.chooseVault(discovery.vault, context)) {
    case 'vault': return discovery.vault.path
    case 'cancel': return undefined
    case 'manual': return native.pickFolder()
  }
}
