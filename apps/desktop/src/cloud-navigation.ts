/** Navigation identifiers saved by the Cloud workspace. */

/** Sandbox preload argument for a new Cloud view with a saved selection. */
export const CLOUD_NAVIGATION_ARGUMENT = '--yh-cloud-navigation='
/** Per-tab marker that prevents replay after a regular Cloud reload. */
export const CLOUD_NAVIGATION_RESTORED_KEY = 'yh.desktop.cloud-navigation-restored.v1'
/** Session storage key owned by the Web layout. */
export const CLOUD_PANEL_STORAGE_KEY = 'dsh.layout.activePanel.v1'
/** Session storage key owned by the Web Bot controller. */
export const CLOUD_BOT_STORAGE_KEY = 'dsh.bots.selected.v1'
/** Local storage key owned by the Web Workspace navigation service. */
export const CLOUD_CODE_SELECTION_KEY = 'dsh.sessions.current'

interface CloudSessionSelection {
  readonly sessionId: string
  readonly subagentAddress?: {
    readonly parentSessionId: string
    readonly childSessionId: string
    readonly mode: 'one-shot' | 'continuable' | 'unknown'
  }
}

/** Selected Cloud UI state. Null is the default view or no explicit Bot selection. */
export interface CloudNavigationState {
  readonly panel: string | null
  readonly bot: string | null
  readonly session?: CloudSessionSelection
}

function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
}

function readSessionSelection(value: unknown): CloudSessionSelection | undefined {
  if (typeof value !== 'object' || value === null || !('sessionId' in value) || !isSessionId(value.sessionId)) return undefined
  const { sessionId } = value
  const address = 'subagentAddress' in value ? value.subagentAddress : undefined
  if (typeof address !== 'object' || address === null || !('parentSessionId' in address)
    || !isSessionId(address.parentSessionId) || address.parentSessionId === sessionId
    || !('childSessionId' in address) || address.childSessionId !== sessionId || !('mode' in address)
    || (address.mode !== 'one-shot' && address.mode !== 'continuable' && address.mode !== 'unknown')) return { sessionId }
  const { parentSessionId, childSessionId, mode } = address
  return { sessionId, subagentAddress: { parentSessionId, childSessionId, mode } }
}

/** Validate navigation from the Cloud renderer or from a previous app run.
 * @param value - untrusted snapshot containing the selected panel, Bot, and optional Session.
 * @returns a bounded snapshot, or undefined when validation fails.
 */
export function readCloudNavigationState(value: unknown): CloudNavigationState | undefined {
  if (typeof value !== 'object' || value === null || !('panel' in value) || !('bot' in value)) return undefined
  const { panel, bot } = value
  if (panel !== null && (typeof panel !== 'string' || panel.length === 0 || panel.length > 128)) return undefined
  if (bot !== null && (typeof bot !== 'string' || bot.length > 128 || !/^bot-[A-Za-z0-9][A-Za-z0-9-]*$/u.test(bot))) return undefined
  const session = 'session' in value ? readSessionSelection(value.session) : undefined
  return { panel, bot, ...(session === undefined ? {} : { session }) }
}
