/** The two page selections the Web app already keeps in each Cloud tab. */

/** Sandbox preload argument for a new Cloud view with a saved selection. */
export const CLOUD_NAVIGATION_ARGUMENT = '--yh-cloud-navigation='
/** Per-tab marker that prevents replay after a regular Cloud reload. */
export const CLOUD_NAVIGATION_RESTORED_KEY = 'yh.desktop.cloud-navigation-restored.v1'
/** Session storage key owned by the Web layout. */
export const CLOUD_PANEL_STORAGE_KEY = 'dsh.layout.activePanel.v1'
/** Session storage key owned by the Web Bot controller. */
export const CLOUD_BOT_STORAGE_KEY = 'dsh.bots.selected.v1'

/** Selected Cloud UI state. Null is the default view or no explicit Bot selection. */
export interface CloudNavigationState {
  readonly panel: string | null
  readonly bot: string | null
}

/** Validate navigation from the Cloud renderer or from a previous app run.
 * @param value - untrusted snapshot containing the selected panel and Bot.
 * @returns a bounded snapshot, or undefined when validation fails.
 */
export function readCloudNavigationState(value: unknown): CloudNavigationState | undefined {
  if (typeof value !== 'object' || value === null || !('panel' in value) || !('bot' in value)) return undefined
  const { panel, bot } = value
  if (panel !== null && (typeof panel !== 'string' || panel.length === 0 || panel.length > 128)) return undefined
  if (bot !== null && (typeof bot !== 'string' || bot.length > 128 || !/^bot-[A-Za-z0-9][A-Za-z0-9-]*$/u.test(bot))) return undefined
  return { panel, bot }
}
