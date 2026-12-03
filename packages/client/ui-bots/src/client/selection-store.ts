/** Same-tab persistence for the selected Bot. */

/** Browser storage key for the selected Bot. */
const SELECTED_BOT_STORAGE_KEY = 'dsh.bots.selected.v1'

/** Durable selected-Bot value shared by controller instances in one browser tab. */
export interface BotSelectionStore {
  /** @returns the saved Bot id, or null when storage is unavailable or empty. */
  read(): string | null
  /** @param botId - selected Bot id, or null to clear the saved selection. */
  write(botId: string | null): void
}

/**
 * Create the browser-backed selected-Bot store.
 * @returns a store backed by sessionStorage, or a no-op when storage is unavailable.
 */
export function createBotSelectionStore(): BotSelectionStore {
  return {
    read: () => {
      try {
        return globalThis.sessionStorage?.getItem(SELECTED_BOT_STORAGE_KEY) ?? null
      } catch {
        return null
      }
    },
    write: (botId) => {
      try {
        if (botId === null) globalThis.sessionStorage?.removeItem(SELECTED_BOT_STORAGE_KEY)
        else globalThis.sessionStorage?.setItem(SELECTED_BOT_STORAGE_KEY, botId)
      } catch {
        // Storage failures only disable restoration.
      }
    },
  }
}
