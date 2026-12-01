/** Reserve space for the macOS caption in the isolated Cloud Web document. */

import { ipcRenderer } from 'electron'
import { syncWindowFullscreen } from './preload-platform.ts'
import {
  CLOUD_BOT_STORAGE_KEY,
  CLOUD_NAVIGATION_CHANNEL,
  CLOUD_PANEL_STORAGE_KEY,
  readCloudNavigationState,
} from './cloud-navigation.ts'

function restoreCloudNavigation(): void {
  if (process.isMainFrame !== true) return
  let navigation: ReturnType<typeof readCloudNavigationState>
  try {
    const value: unknown = ipcRenderer.sendSync(CLOUD_NAVIGATION_CHANNEL)
    navigation = readCloudNavigationState(value)
  } catch {
    return
  }
  if (navigation === undefined) return
  try {
    if (navigation.panel !== null && sessionStorage.getItem(CLOUD_PANEL_STORAGE_KEY) === null) {
      sessionStorage.setItem(CLOUD_PANEL_STORAGE_KEY, navigation.panel)
    }
    if (navigation.bot !== null && sessionStorage.getItem(CLOUD_BOT_STORAGE_KEY) === null) {
      sessionStorage.setItem(CLOUD_BOT_STORAGE_KEY, navigation.bot)
    }
  } catch {
    // Cloud still loads when renderer storage is unavailable.
  }
}

restoreCloudNavigation()

syncWindowFullscreen()

// The Cloud document uses Web shortcuts and has no native keyboard bridge.
const installCaption = (): void => {
  const style = document.createElement('style')
  style.textContent = `
    html { --yh-cloud-caption-height: 36px; --dsh-frame-overlay-top: calc(20px + var(--yh-cloud-caption-height)); }
    html[data-fullscreen] { --yh-cloud-caption-height: 0px; }
    html body {
      box-sizing: border-box;
      padding-block-start: var(--yh-cloud-caption-height);
      background-color: var(--yh-alias-bg-base, var(--dsh-boot-bg, Canvas));
    }
    body::before {
      content: '';
      position: fixed;
      inset: 0 0 auto;
      height: var(--yh-cloud-caption-height);
      pointer-events: none;
      -webkit-app-region: drag;
    }
  `
  document.head.append(style)
}
if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', installCaption, { once: true })
else installCaption()
